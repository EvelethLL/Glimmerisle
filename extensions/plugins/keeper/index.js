/**
 * 守夜（keeper）—— 看门狗 + 滚动备份（v1.0.2）
 *
 * ── 一句话 ────────────────────────────────────────────────────────────────
 * 把「失败静默」变成「会喊疼」：定时扫日志里的重复告警与错误、盯着「她的生活」
 * 当日计划有没有按时生成，出问题就私聊提醒主人；同时给关键存档做滚动快照，
 * 出事能回到几十分钟前。
 *
 * ── 为什么 ────────────────────────────────────────────────────────────────
 * 这套框架最大的结构性风险不是崩溃，而是「悄悄不干活」：生成走了兜底、模型
 * 502 重试到失败、插件被摘掉能力、文件监听反复重载 —— 全都只写进日志，
 * 没人翻就没人知道。看门狗就是把日志变成主动通知。
 *
 * ── 权限 ──────────────────────────────────────────────────────────────────
 * · qq.send              私聊提醒（只发 private:，且只发给确定的主人）
 * · fs.outsideNamespace  读 data/logs/*.log、别的插件 kv.json、data/config.json
 *   两个都没批时插件照样加载、工具照样能查状态，只是不读盘不发通知，
 *   并在日志与「守夜状态」工具里明说缺哪个授权 —— 不静默。
 *
 * ── 边界 ──────────────────────────────────────────────────────────────────
 * · 不是权限沙箱：本插件只读、只写自己目录，不碰别人的文件。
 * · 不主动修东西：只报告，不改配置、不重启插件（避免二次事故）。
 * · 提醒有冷却（默认 6 小时/类），同类问题不会刷屏。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const BUILD_TAG = 'v1.0.5'; // 必须与 plugin.json 的 version 同步（宿主 ctx 不暴露自身版本，只能手写）
const LOG_TAG = '守夜';
const BJ_OFFSET_MS = 8 * 3600 * 1000;

const DEFAULTS = {
  enabled: true,
  ownerQq: '',                 // 留空 = 跟随「她的生活」的主人 QQ → 伴侣认证
  checkMinutes: 10,            // 巡检间隔
  warnRepeatThreshold: 3,      // 同类 warn 累计多少次才提醒
  alertCooldownHours: 6,       // 同一类问题多久内不重复提醒
  ignorePatterns: '',          // 逗号/换行分隔的忽略子串
  reloadAlertThreshold: 8,     // 单轮巡检内 loader 重载达到多少次算「重载风暴」
  planCheckHour: 10,           // 几点之后还没生成当天计划才提醒
  backupEnabled: true,
  backupMinutes: 10,           // 备份扫描间隔
  backupKeep: 24,              // 每个源文件保留多少份
  backupMaxMb: 300,            // 备份目录总大小上限（MB）
  backupTargets: 'data/plugins/*/kv.json,data/messages/*.json,data/memory/*/*.json,data/usage-days/*.json',
};

let ctxRef = null;
let log = () => {};
let warn = () => {};

/* ═══════════════════════════ 小工具 ═══════════════════════════ */

const num = (v, dflt, min = -Infinity, max = Infinity) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(min, Math.min(max, n));
};
const cap = (s, n) => (String(s ?? '').length > n ? `${String(s).slice(0, n)}…` : String(s ?? ''));

const dayKeyOf = (ts = Date.now()) => {
  const d = new Date(ts + BJ_OFFSET_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
};
const utcDayKeyOf = (ts = Date.now()) => new Date(ts).toISOString().slice(0, 10);
const hhmm = (ts) => {
  if (!Number(ts)) return '';
  const d = new Date(Number(ts) + BJ_OFFSET_MS);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
};
const hourOf = (ts = Date.now()) => new Date(ts + BJ_OFFSET_MS).getUTCHours();
const stampOf = (ts = Date.now()) => {
  const d = new Date(ts + BJ_OFFSET_MS);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
};
const agoLabel = (ts, now) => {
  const m = Math.round((now - Number(ts)) / 60000);
  if (!Number(ts) || m < 0) return '未知';
  if (m < 1) return '刚刚';
  if (m < 60) return `${m} 分钟前`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h} 小时前` : `${Math.floor(h / 24)} 天前`;
};

function settings() {
  let raw = {};
  try {
    raw = (ctxRef?.config && typeof ctxRef.config.all === 'function' ? ctxRef.config.all() : null) || {};
  } catch { raw = {}; }
  const s = { ...DEFAULTS };
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || v === null) continue;
    if (k in DEFAULTS && typeof DEFAULTS[k] === 'number') {
      const n = Number(v);
      if (Number.isFinite(n)) s[k] = n;
      continue;
    }
    if (k in DEFAULTS) s[k] = v;
  }
  return s;
}

/** 判定某个 scope 能不能真用。
 *  0.5.0：只有用户显式批准（override=allow）才算有权限；ask/deny 一律按「没有」处理。
 *  0.5.1：授权模型换成「启用即放行清单内全部 scope」（permissions.js enabledAuthorizes），
 *         此时 override 恒为 null —— 旧判据会把一个正常启用的扩展判成无权限，
 *         结果是备份循环和日志巡检都被自己闸掉（看着 active，其实不动）。
 *  所以：显式 deny 才算没有；显式 allow 算有；null 交给调用时权限检查决定（不再预先拒绝）。 */
function scopeGranted(scope) {
  try {
    // permissions.status() 的 override 是 'allow' / 'deny' / null（指纹不匹配时也是 null）
    const st = ctxRef?.permissions?.status?.(scope);
    if (st?.override === 'deny') return false;
    return true;
  } catch { return false; }
}

/** 路径推导：storage.dir = <root>/data/plugins/<id>。 */
function dirs() {
  let own = '';
  try { own = String(ctxRef?.storage?.dir || ''); } catch { own = ''; }
  const dataDir = path.resolve(own, '..', '..');
  const rootDir = path.dirname(dataDir);
  return { own, dataDir, rootDir, backupDir: path.join(own, 'backups') };
}

const parseIds = (str) => [...new Set(String(str ?? '').split(/[,，;；\s]+/).map((x) => x.trim().replace(/[^0-9]/g, '')).filter(Boolean))];

/** 提醒对象：设置指定 → 跟随「她的生活」主人 → 伴侣认证。绝不瞎猜。 */
function ownerOf() {
  const s = settings();
  const manual = parseIds(s.ownerQq);
  if (manual.length) return { qq: manual[0], via: 'settings' };
  if (scopeGranted('fs.outsideNamespace')) {
    try {
      const { dataDir } = dirs();
      // 只取这一个字段；config.json 里其它内容（含密钥）绝不外读、不外记。
      const raw = fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8').replace(/^\uFEFF/, '');
      const id = parseIds(JSON.parse(raw)?.skills?.['her-life']?.settings?.targets)[0];
      if (id) return { qq: id, via: 'her-life' };
    } catch { /* 读不到就往下走 */ }
  }
  try {
    const capFn = ctxRef?.capability?.('soulmate.cert');
    const cert = typeof capFn === 'function' ? capFn() : capFn;
    const qq = String(cert?.partnerQq ?? '');
    if (cert?.certified && /^[1-9][0-9]{4,14}$/.test(qq)) return { qq, via: 'soulmate' };
  } catch { /* 邻居没装就算了 */ }
  return { qq: '', via: 'none' };
}

/* ═══════════════════════════ 存档 ═══════════════════════════ */

const emptyState = () => ({
  version: 1,
  lastCheckAt: 0,
  lastCheckResult: '',
  lastAlertAt: 0,
  lastWarnLogAt: 0,
  pending: {},       // sig -> { count, firstAt, lastAt, sample, level, src, force }
  alerted: {},       // sig -> 最近一次提醒时刻
  daily: {},         // 'dayKey/sig' -> true（特殊检查每天只报一次）
  logOffsets: {},    // 'YYYY-MM-DD.log' -> 已读到的字节偏移
  lastBackupAt: 0,
  backupHashes: {},  // 源文件 key -> 内容 sha256
  backupStats: { created: 0, pruned: 0, lastCreated: 0, lastPruned: 0 },
});

function readState() {
  let data = emptyState();
  try {
    const j = ctxRef?.storage?.get?.('state');
    if (j && typeof j === 'object' && !Array.isArray(j)) {
      data = { ...emptyState(), ...j };
      for (const key of ['pending', 'alerted', 'daily', 'logOffsets', 'backupHashes']) {
        if (!data[key] || typeof data[key] !== 'object' || Array.isArray(data[key])) data[key] = {};
      }
      data.backupStats = { ...emptyState().backupStats, ...(j.backupStats || {}) };
    }
  } catch (e) {
    warn(`存档读取失败（将重建）：${e?.message ?? e}`);
  }
  return data;
}

function writeState(state) {
  try {
    ctxRef?.storage?.set?.('state', state);
    return true;
  } catch (e) {
    warn(`存档写入失败：${e?.message ?? e}`);
    return false;
  }
}

/* ═══════════════════════════ 日志扫描（纯函数，测试出口）═══════════════════════════ */

/** 去掉时间、数字、空白，把「同类」告警归并成一个签名。 */
export function normalizeSig(msg) {
  return String(msg ?? '')
    .replace(/\d{1,2}:\d{2}(?::\d{2})?/g, 'T')
    .replace(/\d+/g, 'N')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
}

export function parseLogLine(line) {
  try {
    const j = JSON.parse(line);
    if (!j || typeof j !== 'object') return null;
    return { at: Number(j.at) || Date.parse(j.at) || 0, level: String(j.level || ''), src: String(j.src || ''), msg: String(j.msg || '') };
  } catch { return null; }
}

function ignored(msg, s) {
  const list = String(s.ignorePatterns || '').split(/[,，\n]/).map((x) => x.trim()).filter(Boolean);
  return list.some((p) => msg.includes(p));
}

/**
 * 扫一批日志行 → 按签名归并的 warn/error，以及 loader 重载次数。
 * info 不计；explain=「[loader] 开始装载」单独计数（它不是错误，是重载风暴的指标）。
 */
export function scanLines(lines, s = DEFAULTS) {
  const issues = new Map();
  let loaderCount = 0;
  for (const line of lines) {
    const rec = parseLogLine(line);
    if (!rec) continue;
    if (rec.msg.includes('[loader] 开始装载')) { loaderCount += 1; continue; }
    // 自己的日志不自我告警：否则「授权不全」这类提示会被自己抓成问题，形成回音
    if (rec.src === 'plugin:keeper') continue;
    if (rec.level !== 'warn' && rec.level !== 'error') continue;
    if (ignored(rec.msg, s)) continue;
    const sig = normalizeSig(rec.msg);
    if (!sig) continue;
    const cur = issues.get(sig) || { sig, count: 0, level: rec.level, src: rec.src, sample: rec.msg, lastAt: rec.at || 0 };
    cur.count += 1;
    cur.lastAt = rec.at || cur.lastAt;
    if (rec.level === 'error') cur.level = 'error';
    issues.set(sig, cur);
  }
  return { issues, loaderCount };
}

/** 摘要里的一行说明：先剥掉 [来源] 前缀、宿主重试话术和长数字（群号/QQ），再按字数截断，别把关键错因截没。 */
export function shortenForDigest(msg, n = 56) {
  let s = String(msg ?? '')
    .replace(/^\s*\[[^\]]{1,14}\]\s*/, '')
    .replace(/第\s*\d+\s*次失败[，,]?\s*\d*\s*ms?\s*后原地重试[：:]?\s*/, '')
    .replace(/^(?:group|private):[\d…]+\s*/, '')
    .replace(/\d{6,}/g, '…');
  return cap(s, n);
}

export function digestText(alerts, now, tail = '', logRelPath = '') {
  const lines = [`🛡 守夜巡检 · ${hhmm(now)}`];
  const total = alerts.reduce((n, a) => n + (Number(a.count) || 1), 0);
  lines.push(`检出 ${alerts.length} 类问题${total > alerts.length ? `（共 ${total} 次）` : ''}：`);
  for (const a of alerts) {
    const tag = a.level === 'error' ? '❗' : '·';
    lines.push(`${tag} ${shortenForDigest(a.sample)}${Number(a.count) > 1 ? ` ×${a.count}` : ''}`);
  }
  if (tail) lines.push(tail);
  lines.push(`详情：${logRelPath || `data/logs/${utcDayKeyOf(now)}.log`}`);
  return lines.join('\n').slice(0, 900);
}

/* ═══════════════════════════ 读新日志 ═══════════════════════════ */

function readTailLines(file, state, name) {
  let size = 0;
  try { size = fs.statSync(file).size; } catch { return { lines: [], missing: true }; }
  let offset = Number(state.logOffsets[name]) || 0;
  if (offset > size) offset = 0;                     // 被清空/轮转
  if (offset >= size) {
    state.logOffsets[name] = size;
    return { lines: [], missing: false };
  }
  const capBytes = 4 * 1024 * 1024;
  const start = Math.max(offset, size - capBytes);
  let text = '';
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      text = buf.toString('utf8');
    } finally { fs.closeSync(fd); }
  } catch { return { lines: [], missing: false }; }
  state.logOffsets[name] = size;
  return { lines: text.split('\n').filter(Boolean), missing: false };
}

function readNewLogLines(state, now) {
  const { dataDir } = dirs();
  const logsDir = path.join(dataDir, 'logs');
  const name = `${utcDayKeyOf(now)}.log`;
  const prevName = `${utcDayKeyOf(now - 86_400_000)}.log`;
  const allLines = [];
  if (prevName !== name && Object.prototype.hasOwnProperty.call(state.logOffsets, prevName)) {
    const prevRes = readTailLines(path.join(logsDir, prevName), state, prevName);
    allLines.push(...prevRes.lines);
  }
  const curRes = readTailLines(path.join(logsDir, name), state, name);
  allLines.push(...curRes.lines);
  const keys = Object.keys(state.logOffsets).sort();
  while (keys.length > 2) delete state.logOffsets[keys.shift()];
  const logFileName = !curRes.missing ? name : (allLines.length > 0 ? prevName : name);
  return { lines: allLines, missing: curRes.missing && allLines.length === 0, logFileName };
}

/* ═══════════════════════════ 巡检 ═══════════════════════════ */

function addPending(state, item, now) {
  const p = state.pending[item.sig] || {
    count: 0, firstAt: now, lastAt: now, sample: item.sample, level: item.level, src: item.src, force: false,
  };
  p.count += Number(item.count) || 1;
  p.lastAt = item.lastAt || now;
  if (item.level === 'error') p.level = 'error';
  if (item.force) p.force = true;
  if (!p.sample) p.sample = item.sample;
  state.pending[item.sig] = p;
}

/** 「她的生活」当日计划：该生成没生成、或条数异常，都值得喊一声。 */
function specialIssues(state, s, now) {
  const out = [];
  const { dataDir } = dirs();
  const file = path.join(dataDir, 'plugins', 'her-life', 'kv.json');
  let exists = false;
  try { exists = fs.statSync(file).isFile(); } catch { exists = false; }
  if (!exists) return out;                            // 没装/没跑过：不报
  let plan = null;
  let broken = false;
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    plan = j?.state?.plan ?? null;
  } catch { broken = true; }
  if (broken) {
    out.push({ sig: 'her-life-kv-unreadable', level: 'error', count: 1, force: true, sample: '「她的生活」存档读不出来（可能写坏了）' });
    return out;
  }
  const dayKey = dayKeyOf(now);
  if (hourOf(now) >= num(s.planCheckHour, 10, 0, 23) && (!plan || plan.dayKey !== dayKey)) {
    out.push({
      sig: 'her-life-plan-stale', level: 'warn', count: 1, force: true,
      sample: `今天的安排还没生成（存档里是 ${plan?.dayKey || '空'}）`,
    });
    return out;
  }
  if (plan && plan.dayKey === dayKey) {
    const n = Array.isArray(plan.events) ? plan.events.length : 0;
    if (n < 6 || n > 16) {
      out.push({ sig: 'her-life-plan-shape', level: 'warn', count: 1, force: true, sample: `今天的安排数量异常（当前 ${n} 条，正常 8~10 条）` });
    }
  }
  return out;
}

function pickAlerts(state, s, now) {
  const threshold = num(s.warnRepeatThreshold, 3, 1, 100);
  const cooldownMs = num(s.alertCooldownHours, 6, 0, 72) * 3_600_000;
  const dayKey = dayKeyOf(now);
  const out = [];
  for (const [sig, p] of Object.entries(state.pending)) {
    const enough = p.level === 'error' || p.force || Number(p.count) >= threshold;
    if (!enough) continue;
    if (state.daily[`${dayKey}/${sig}`]) continue;     // 特殊检查每天只报一次
    const last = Number(state.alerted[sig]) || 0;
    if (cooldownMs > 0 && last && now - last < cooldownMs) continue;
    out.push({ sig, ...p });
  }
  out.sort((a, b) => (b.level === 'error' ? 1 : 0) - (a.level === 'error' ? 1 : 0) || b.count - a.count);
  return out.slice(0, 5);
}

async function sendAlert(text) {
  const owner = ownerOf();
  if (!owner.qq) return { ok: false, hard: true, reason: '没有确定提醒对象（设置 ownerQq，或让「她的生活」填主人 QQ）' };
  if (!scopeGranted('qq.send')) return { ok: false, hard: true, reason: '没有 qq.send 授权（插件页 → 宿主授权）' };
  try {
    const receipt = await ctxRef.send(`private:${owner.qq}`, [{ type: 'text', text }], { signal: ctxRef.lifecycle.signal });
    if (receipt?.ok) return { ok: true, via: owner.via };
    return { ok: false, hard: false, reason: `发送回执异常：${receipt?.failed?.[0]?.error ?? '未成功'}` };
  } catch (e) {
    return { ok: false, hard: false, reason: String(e?.message ?? e) };
  }
}

async function runCheck({ dryRun = false } = {}) {
  const s = settings();
  const now = Date.now();
  const state = readState();
  state.lastCheckAt = now;

  if (!scopeGranted('fs.outsideNamespace')) {
    state.lastCheckResult = '跳过：没有 fs.outsideNamespace 授权（读不到日志与存档）';
    writeState(state);
    return { ok: false, degraded: true, reason: state.lastCheckResult, alerts: [] };
  }

  const readRes = readNewLogLines(state, now);
  const { lines } = readRes;
  const scanned = scanLines(lines, s);
  for (const item of scanned.issues.values()) addPending(state, item, now);

  // 重载风暴：本轮窗口内 loader 连续重载的次数
  const reloadThreshold = num(s.reloadAlertThreshold, 8, 1, 100);
  if (scanned.loaderCount >= reloadThreshold) {
    addPending(state, {
      sig: 'loader-reload-storm', level: 'warn', count: scanned.loaderCount,
      sample: `文件监听连续触发重载 ${scanned.loaderCount} 次（插件被反复重启，计时器会跟着重置）`,
    }, now);
  }

  // 特殊检查（每天一次）
  for (const item of specialIssues(state, s, now)) addPending(state, item, now);

  const alerts = pickAlerts(state, s, now);
  let result = alerts.length ? `待提醒 ${alerts.length} 类` : (lines.length ? '本轮无新问题' : '没有新日志');

  if (alerts.length && !dryRun) {
    const dataDirName = path.basename(dirs().dataDir) || 'data';
    const logRelPath = `${dataDirName}/logs/${readRes.logFileName || `${utcDayKeyOf(now)}.log`}`;
    const sent = await sendAlert(digestText(alerts, now, '', logRelPath));
    if (sent.ok) {
      for (const a of alerts) {
        state.alerted[a.sig] = now;
        delete state.pending[a.sig];
        if (a.force) state.daily[`${dayKeyOf(now)}/${a.sig}`] = true;
      }
      state.lastAlertAt = now;
      result = `已提醒 ${alerts.length} 类（共 ${alerts.reduce((n, a) => n + Number(a.count || 1), 0)} 次）`;
      log(`已发提醒：${alerts.map((a) => a.sig).join('、')}`);
    } else if (sent.hard) {
      // 没通道：留着 pending，等授权/填好对象后下一轮自动补发；日志每小时最多念一次
      result = `有 ${alerts.length} 类问题，但提醒发不出去：${sent.reason}`;
      if (!state.lastWarnLogAt || now - state.lastWarnLogAt > 3_600_000) {
        state.lastWarnLogAt = now;
        warn(result);
      }
    } else {
      result = `有 ${alerts.length} 类问题，但提醒发不出去：${sent.reason}`;
      if (!state.lastWarnLogAt || now - state.lastWarnLogAt > 3_600_000) {
        state.lastWarnLogAt = now;
        warn(result);
      }
    }
  } else if (alerts.length && dryRun) {
    result = `检出 ${alerts.length} 类问题（演练，未发送）`;
  }

  state.lastCheckResult = result;
  writeState(state);
  return {
    ok: true, degraded: false, reason: result,
    alerts: alerts.map((a) => ({ sig: a.sig, level: a.level, count: a.count, sample: a.sample })),
  };
}

/* ═══════════════════════════ 备份 ═══════════════════════════ */

const escapeRx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SENSITIVE_DATA_FILES = new Set(['config.json', 'accounts.json']);

function expandSegments(baseDir, segs, idx, out) {
  if (idx >= segs.length) {
    try { if (fs.statSync(baseDir).isFile()) out.add(baseDir); } catch { /* 不存在跳过 */ }
    return;
  }
  const seg = segs[idx];
  if (!seg.includes('*')) {
    expandSegments(path.join(baseDir, seg), segs, idx + 1, out);
    return;
  }
  let names = [];
  try { names = fs.readdirSync(baseDir); } catch { return; }
  const rx = new RegExp(`^${seg.split('*').map(escapeRx).join('.*')}$`);
  const isLast = idx === segs.length - 1;
  for (const name of names) {
    if (!rx.test(name)) continue;
    const nextPath = path.join(baseDir, name);
    if (isLast) {
      try { if (fs.statSync(nextPath).isFile()) out.add(nextPath); } catch { /* skip */ }
    } else {
      try { if (fs.statSync(nextPath).isDirectory()) expandSegments(nextPath, segs, idx + 1, out); } catch { /* skip */ }
    }
  }
}

/** 展开 backupTargets（支持多层 `*` 通配，如 data/memory/*\/*.json），排除自己。 */
export function expandTargets(patternText, rootDir, selfDir) {
  const out = new Set();
  const patterns = String(patternText || '').split(/[,，\n]/).map((x) => x.trim()).filter(Boolean);
  for (const p of patterns) {
    const abs = path.resolve(path.isAbsolute(p) ? p : path.join(rootDir, p));
    const parsed = path.parse(abs);
    const segs = abs.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
    expandSegments(parsed.root, segs, 0, out);
  }
  const selfPrefix = selfDir ? path.resolve(selfDir) + path.sep : '';
  return [...out].filter((f) => !selfPrefix || !path.resolve(f).startsWith(selfPrefix));
}

const keyOf = (file, rootDir) => path.relative(rootDir, file).replace(/\.[^.\\/]+$/, '').replace(/[\\/]+/g, '_');
const baseOf = (file) => path.basename(file).replace(/\.[^.]+$/, '');

function prune(backupDir, s) {
  const keep = num(s.backupKeep, 24, 1, 500);
  const maxBytes = num(s.backupMaxMb, 300, 1, 2000) * 1024 * 1024;
  let removed = 0;
  if (!fs.existsSync(backupDir)) return 0;
  const trimmable = [];
  let total = 0;
  for (const name of fs.readdirSync(backupDir)) {
    const dir = path.join(backupDir, name);
    let st = null;
    try { st = fs.statSync(dir); } catch { continue; }
    if (!st.isDirectory()) continue;
    const items = [];
    for (const f of fs.readdirSync(dir)) {
      const full = path.join(dir, f);
      try { const s2 = fs.statSync(full); if (s2.isFile()) items.push({ full, mtime: s2.mtimeMs, size: s2.size }); } catch { /* skip */ }
    }
    items.sort((a, b) => b.full.localeCompare(a.full));   // 文件名带时间戳，字典序=时间序（最新在 index 0）
    items.forEach((it, i) => {
      if (i >= keep) {
        try { fs.unlinkSync(it.full); removed += 1; } catch { /* skip */ }
      } else {
        total += it.size;
        // 每个源文件目录至少保底保留最新 1 份快照，只裁剪较旧版本
        if (i >= 1) trimmable.push(it);
      }
    });
  }
  if (total > maxBytes) {
    trimmable.sort((a, b) => a.mtime - b.mtime);
    for (const it of trimmable) {
      if (total <= maxBytes) break;
      try { fs.unlinkSync(it.full); total -= it.size; removed += 1; } catch { /* skip */ }
    }
  }
  return removed;
}

let skippedSensitiveLogged = false;

function runBackup() {
  const s = settings();
  if (!scopeGranted('fs.outsideNamespace')) {
    return { ok: false, reason: '跳过：没有 fs.outsideNamespace 授权（读不到备份源）', created: 0, skipped: 0, pruned: 0 };
  }
  const now = Date.now();
  const state = readState();
  const { dataDir, backupDir } = dirs();
  const resolvedDataDir = path.resolve(dataDir);
  const stats = { created: 0, skipped: 0, pruned: 0, errors: [] };
  // 备份目标里的 `data/...` 是 0.5.0 的写法（那时 dataDir 就叫 data）。
  // 0.5.1 数据目录是 data-v05，所以先剥掉前缀，再以 dataDir 为基准解析——
  // 两种布局都能对上，绝对路径不受影响。
  const targets = String(s.backupTargets || '')
    .split(/[,，\n]/).map((x) => x.trim()).filter(Boolean)
    .map((p) => (path.isAbsolute(p) ? p : p.replace(/^data[\\/]+/i, '')))
    .join(',');
  for (const file of expandTargets(targets, dataDir, path.dirname(backupDir))) {
    const resolvedFile = path.resolve(file);
    if (path.dirname(resolvedFile) === resolvedDataDir && SENSITIVE_DATA_FILES.has(path.basename(resolvedFile).toLowerCase())) {
      if (!skippedSensitiveLogged) {
        skippedSensitiveLogged = true;
        log(`备份安全护栏：已自动跳过含明文凭据的 ${path.basename(resolvedFile)}`);
      }
      continue;
    }
    try {
      const buf = fs.readFileSync(file);
      const hash = crypto.createHash('sha256').update(buf).digest('hex');
      const key = keyOf(file, dataDir);
      if (state.backupHashes[key] === hash) { stats.skipped += 1; continue; }
      const dir = path.join(backupDir, key);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${baseOf(file)}.${stampOf(now)}.${hash.slice(0, 8)}.json`), buf);
      state.backupHashes[key] = hash;
      stats.created += 1;
    } catch (e) {
      stats.errors.push(`${path.basename(file)}：${e?.message ?? e}`);
    }
  }
  stats.pruned = prune(backupDir, s);
  state.lastBackupAt = now;
  state.backupStats = {
    ...state.backupStats,
    created: Number(state.backupStats.created) + stats.created,
    pruned: Number(state.backupStats.pruned) + stats.pruned,
    lastCreated: stats.created,
    lastPruned: stats.pruned,
  };
  writeState(state);
  if (stats.created) log(`备份：新增 ${stats.created} 份，清理 ${stats.pruned} 份`);
  if (stats.errors.length) warn(`备份有 ${stats.errors.length} 个文件失败：${stats.errors.slice(0, 3).join('；')}`);
  return { ok: true, ...stats };
}

/* ═══════════════════════════ 定时器 ═══════════════════════════ */

let checkTask = null;
let backupTask = null;
let checkBusy = false;
let backupBusy = false;

function reschedule() {
  for (const t of [checkTask, backupTask]) { try { t?.stop?.(); } catch { /* ignore */ } }
  checkTask = null;
  backupTask = null;
  const s = settings();
  if (s.enabled === false) return;
  const checkMs = Math.max(60_000, num(s.checkMinutes, 10, 1, 1440) * 60_000);
  checkTask = ctxRef.scheduler.every(checkMs, async () => {
    if (checkBusy) return;
    checkBusy = true;
    try { await runCheck({ dryRun: false }); } catch (e) { warn(`巡检出错（不影响下一轮）：${e?.message ?? e}`); }
    finally { checkBusy = false; }
  }, { name: 'keeper-check' });

  if (s.backupEnabled !== false) {
    const backupMs = Math.max(60_000, num(s.backupMinutes, 10, 1, 1440) * 60_000);
    backupTask = ctxRef.scheduler.every(backupMs, () => {
      if (backupBusy) return;
      backupBusy = true;
      try { runBackup(); } catch (e) { warn(`备份出错（不影响下一轮）：${e?.message ?? e}`); }
      finally { backupBusy = false; }
    }, { name: 'keeper-backup' });
    log(`循环已启动（${BUILD_TAG}）：巡检每 ${Math.round(checkMs / 60000)} 分钟；备份每 ${Math.round(backupMs / 60000)} 分钟（保留 ${num(s.backupKeep, 24, 1, 500)} 份 / ≤${num(s.backupMaxMb, 300, 1, 2000)}MB）`);
  } else {
    log(`循环已启动（${BUILD_TAG}）：巡检每 ${Math.round(checkMs / 60000)} 分钟；备份已关闭`);
  }
}

/* ═══════════════════════════ 工具 ═══════════════════════════ */

function statusLines() {
  const s = settings();
  const state = readState();
  const now = Date.now();
  const owner = ownerOf();
  const d = dirs();
  const fsOk = scopeGranted('fs.outsideNamespace');
  const sendOk = scopeGranted('qq.send');
  const pendingCount = Object.keys(state.pending).length;
  return [
    `状态：${s.enabled === false ? '已关闭' : '运行中'}（${BUILD_TAG}）`,
    `巡检：每 ${num(s.checkMinutes, 10, 1, 1440)} 分钟｜上次 ${state.lastCheckAt ? `${hhmm(state.lastCheckAt)}（${agoLabel(state.lastCheckAt, now)}）：${cap(state.lastCheckResult || '无结论', 50)}` : '还没跑过'}`,
    `提醒对象：${owner.qq ? `private:${owner.qq}（${owner.via === 'settings' ? '设置指定' : owner.via === 'her-life' ? '跟随她的生活' : '伴侣认证'}）` : '⚠️ 没有提醒对象（填 ownerQq，或让「她的生活」填主人 QQ）'}`,
    `授权：读日志/存档 ${fsOk ? '✓ 已批' : '✗ 未授权（需要 fs.outsideNamespace）'}｜私聊提醒 ${sendOk ? '✓ 已批' : '✗ 未授权（需要 qq.send）'}`,
    `待提醒：${pendingCount ? `${pendingCount} 类在攒（达到阈值且过了冷却就发）` : '无'}`,
    `备份：${s.backupEnabled === false ? '已关闭' : `每 ${num(s.backupMinutes, 10, 1, 1440)} 分钟，保留 ${num(s.backupKeep, 24, 1, 500)} 份 / ≤${num(s.backupMaxMb, 300, 1, 2000)}MB`}｜上次 ${state.lastBackupAt ? `${hhmm(state.lastBackupAt)}（${agoLabel(state.lastBackupAt, now)}，新增 ${Number(state.backupStats.lastCreated) || 0} 份）` : '还没跑过'}`,
    `备份目录：${d.backupDir}`,
  ];
}

export default {
  setup(ctx) {
    ctxRef = ctx;
    log = (...a) => { try { ctx.log?.info?.(LOG_TAG, ...a); } catch { /* ignore */ } };
    warn = (...a) => { try { ctx.log?.warn?.(LOG_TAG, ...a); } catch { /* ignore */ } };

    ctx.registerTool({
      id: 'status',
      name: '守夜状态',
      description: '查看「守夜」插件状态（只读）：授权、提醒对象、上次巡检结论、备份情况、积压的待提醒问题。排查「为什么没收到提醒」时用。',
      category: 'query',
      scopes: [],
      params: { type: 'object', properties: {}, additionalProperties: false },
      handler(args, execution) {
        execution?.signal?.throwIfAborted?.();
        const lines = statusLines();
        const s = settings();
        const state = readState();
        return {
          content: lines.join('\n'),
          enabled: s.enabled !== false,
          fsGranted: scopeGranted('fs.outsideNamespace'),
          sendGranted: scopeGranted('qq.send'),
          owner: ownerOf().qq,
          pending: Object.keys(state.pending).length,
          lastCheckAt: state.lastCheckAt,
          lastBackupAt: state.lastBackupAt,
        };
      },
    });

    ctx.registerTool({
      id: 'check',
      name: '立即巡检（演练）',
      description: '「守夜」的本机诊断接口：立刻扫一遍日志并返回发现的问题，不发送任何消息。仅限本机，聊天里拒绝。',
      category: 'utility',
      scopes: [],
      params: {
        type: 'object',
        properties: { send: { type: 'boolean', description: 'true=按正常流程真的发提醒（默认 false，只演练）' } },
        additionalProperties: false,
      },
      async handler(args, execution) {
        execution?.signal?.throwIfAborted?.();
        if (execution?.chatKey) return { content: '这是本机诊断接口，不能在聊天里调用。', isError: true };
        const r = await runCheck({ dryRun: args?.send !== true });
        const lines = [r.reason];
        for (const a of r.alerts) lines.push(`· [${a.level}] ${cap(a.sample, 70)}${a.count > 1 ? ` ×${a.count}` : ''}`);
        return { content: lines.join('\n'), ...r };
      },
    });

    ctx.registerTool({
      id: 'backup',
      name: '立即备份',
      description: '「守夜」的本机诊断接口：立刻对比并快照一次关键存档（内容没变就跳过），返回新增/跳过/清理数量。仅限本机，聊天里拒绝。',
      category: 'utility',
      scopes: [],
      params: { type: 'object', properties: {}, additionalProperties: false },
      handler(args, execution) {
        execution?.signal?.throwIfAborted?.();
        if (execution?.chatKey) return { content: '这是本机诊断接口，不能在聊天里调用。', isError: true };
        const r = runBackup();
        const content = r.ok
          ? `备份完成：新增 ${r.created} 份，跳过 ${r.skipped} 份（内容未变），清理 ${r.pruned} 份${r.errors?.length ? `；${r.errors.length} 个文件失败` : ''}`
          : r.reason;
        return { content, ...r };
      },
    });

    ctx.config.onChange(() => reschedule());
    reschedule();
    const s = settings();
    log(`已加载（${BUILD_TAG}）｜看门狗 + 滚动备份｜日志读取 ${scopeGranted('fs.outsideNamespace') ? '已授权' : '未授权'}｜私聊提醒 ${scopeGranted('qq.send') ? '已授权' : '未授权'}｜提醒对象 ${ownerOf().qq || '（未确定）'}`);
    if (!scopeGranted('fs.outsideNamespace') || !scopeGranted('qq.send')) {
      warn('授权不全：读不了日志就不会巡检，没 qq.send 就发不出提醒。请到插件页 → 宿主授权 里批准后生效。');
    }
    if (s.enabled === false) log('总开关已关闭：定时器不启动，工具仍可用。');
  },
};

/* 排障/测试出口（不进提示词、不占 token）。 */
export const internals = {
  BUILD_TAG,
  DEFAULTS,
  dayKeyOf,
  utcDayKeyOf,
  stampOf,
  keyOf,
  baseOf,
  normalizeSig,
  scanLines,
  digestText,
  readNewLogLines,
  expandTargets,
  prune,
  specialIssues,
  pickAlerts,
  readState,
};
