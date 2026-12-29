/**
 * 她的生活（her-life）—— Glimmerisle 原生插件（由 0.4 v1.1.1 迁移，v2.0.0）
 *
 * ── 一句话 ────────────────────────────────────────────────────────────────
 * 给她一份属于自己的生活与内心世界：每天有一套真实作息，你很久没找她、或说了
 * 「我去上班／吃饭／洗澡／睡了」之后，她会自己琢磨事情，然后主动发私聊跟你分享。
 *
 * ── 0.5 迁移对照（域逻辑照搬，接线全部改为公开合同）────────────────────────
 *   · import src/config.js（getConfig/personaForChat） → 删除；名字/人设由本插件
 *     设置（herName / personaHint）提供。0.5 插件沙盒里没有宿主源码。
 *   · 主动发送：0.4 裸发 OneBot HTTP + 手动 appendSelf 留档
 *     → ctx.send()（宿主队列自动限频/去重/留档），需 qq.send 权限；仍只允许 private:。
 *   · 生成"她想说的话"：0.4 全局 fetch 直连模型 + 翻配置目录拿密钥
 *     → ctx.capability('llm.client').complete({messages, signal})（用宿主已配渠道，
 *     需 net.outbound）。公开层不暴露 temperature/maxTokens/thinking 开关，用渠道默认值；
 *     输出解析本就容错（非 JSON 按正文发送），行为差异已在此消化。
 *   · "她的近况"：0.4 直读 data/messages/*.json → data.messages.recent（需 data.sessions.read）；
 *     群里 @ 她的兜底扫描 → before-context 钩子对主人出现的**任何**会话记账（覆盖更全）。
 *   · 相处片段 / 近期事件 / 好感度 / 情绪输入：0.5 无对应公开数据源，按确认范围砍除；
 *     她的心情由每日作息里的"今天心情"承担。相关读档代码不再保留。
 *   · 定时器：0.4 自管 setTimeout 链 → ctx.scheduler.every（间隔取醒来的区间中值，
 *     配置变更经 config.onChange 重建）；异步周期用 busy 防重入。
 *   · 睡眠记账钩子：模块级导出 → setup 里 ctx.hooks.on 显式注册。
 *   · 存档：0.4 直写 data/her-life.json（原子写+EPERM 重试）→ ctx.storage 单键 JSON，
 *     由宿主持久化；0.4 旧档不迁移（均为可再生数据）。
 *   · status.* 状态栏（0.5 无消费者）→ 只读 preview 工具 + manage 管理工具。
 *   · 对群聊人格的输出：注册自定义能力 life.state（0.5 扩展间通信的正路），
 *     供 group-persona v1.1.1+ 消费。
 */

import fs from 'node:fs';
import path from 'node:path';
import { describeDay } from './lib/calendar-cn.js';
import {
  buildAuthHeaders,
  fetchWeatherBundle,
  formatWeatherForChat,
  formatWeatherForChatDetail,
  formatWeatherForLife,
  formatWeatherForUi,
  hasWeatherShift,
  normalizeHost,
  weatherSignature,
} from './lib/qweather.js';

const BUILD_TAG = 'v2.6.5'; // 必须与 plugin.json 的 version 同步（宿主 ctx 不暴露自身版本，只能手写）   // 2026-12-25：精准群聊互动检测（QQ+TG）+ 睡醒重置冷场计时 + 修复 awaiting/晚安出门误判
const LOG_TAG = '她的生活';
const BJ_OFFSET_MS = 8 * 3600 * 1000;
const AMBIENT_CHAT_KEEP = 30;
const WEATHER_MAX_AGE_MS = 12 * 3600 * 1000;
const RECENT_TRIGGER_TTL_MS = 90_000;
const RECENT_TRIGGER_KEEP = 30;
const AMBIENT_TOPIC_RE = /(?:天气|气温|温度|几度|多少度|下雨|有雨|降雨|下雪|刮风|大风|台风|暴雨|回南天|冷不冷|热不热|暖不暖|冷吗|热吗|穿什么|穿衣|加衣|带伞|降温|升温|气象|预警|节气|放假|调休|几号|星期几|周几|农历)/;

export const DEFAULTS = {
  enabled: true,
  targets: '',                    // 主人 QQ（留空 = 不主动发，日志会说明）
  linkSoulmate: true,             // 联动伴侣认证：targets 留空时自动认 soulmate.cert 里的伴侣为主人
  herName: '',                    // 她的名字（生成提示词用；留空 = 「她」）
  personaHint: '',                // 人设补充（生成提示词里的人设段；留空 = 不带）
  idleTriggerMinutes: 180,        // 她多久没找她，才算"很久"
  departureEnabled: true,         // 她说"我去上班/吃饭/洗澡/睡了"之后，她会自己过日子
  departureDelayRange: '8-30',    // 出门后隔多久开始琢磨（分钟，随机区间）
  departureActiveHours: 12,       // 出门由头最多持续多少小时
  wakeRange: '20-45',             // 醒来间隔（分钟）
  quietRange: '',                 // 静默时段；留空 = 不限制（她想发就发）
  maxPerDay: 10,                  // 每日上限；0 = 无上限。默认 10：设 0 时她会每 33 分钟一条连发一整天
  idleChanceBase: 32,             // 刚过"很久没找她"门槛时，这一轮开口的概率（%）
  idleChanceSpanMin: 240,         // 再等这么多分钟，开口概率线性升到上限（分钟）
  cooldownMinutes: 30,            // 两次主动之间最少隔多久
  askBackoffMinutes: 40,          // 上一轮她决定"不发"后，隔多久再问（省 token）
  replyGuardMinutes: 15,          // 她刚说过话的这段时间内不主动打扰
  noRepeatWhenUnreplied: false,   // 她主动过、她还没回时是否暂停（默认不暂停）
  generateDayPlan: true,          // 每天用模型生成一套生活（关掉=本地模板，省 token）
  planMaxRepeatDays: 2,           // 同一件具体的事最多连续出现几天（超过须写进展或换新事）
  musingEnabled: true,            // 让她"自己琢磨事情"（心里话只存档、不发送）
  shareMaxChars: 120,             // 一条分享最多多少字
  keepLifeDays: 7,                // 生活日志保留几天
  // ── 睡眠 ─────────────────────────────────────────────────────────────
  sleepEnabled: true,             // 启用睡眠：互道晚安后她会去睡，睡着不主动发消息
  goodnightDelayMin: 10,          // 互道晚安后多久入睡（分钟）
  goodnightMaxAgeHours: 3,        // 晚安过后多久就不再补睡（小时）：防关机后白天补睡
  sleepMinHours: 6,               // 最短睡多久（小时）
  sleepMaxHours: 8.5,             // 最长睡多久 —— 醒来时间在这个区间里随机
  sleepLatestHour: 9,             // 最晚睡到早上几点（0~12，超过就按这个点醒）
  midWakeChance: 0.3,             // **整晚**半夜醒来的概率（0~1；入睡时掷一次决定）
  midWakeMinutes: 5,              // 半夜醒来后多久又睡回去（分钟）
  midWakeMaxPerNight: 1,          // 每晚最多醒几次（0 = 不醒）
  midWakeAllowShare: false,       // 半夜醒着的时候会不会主动找她（默认不会，怕吵到她）
  sleepNightStartHour: 20,        // 几点之后才算"道晚安的时间"
  sleepNightEndHour: 6,           // 到几点为止（跨零点）
  ownerWakeMinutes: 15,           // 主人发消息把她叫醒后，清醒多久再睡回去（分钟）
  // ── 因果链（v2.4.0）──────────────────────────────────────────────────
  ongoingSoftDays: 3,             // 同一件"延续的事"写到第几天就该给出看得见的结果
  ongoingHardDays: 5,             // 到第几天强制收尾（不许再带进新的一天）
  ongoingLongTermFactor: 2,       // 长期线（每天浇水/记账这类习惯）的阈值放大倍数
  carryOverEnabled: true,         // 出门回来带的东西影响之后的生活（因果联动）
  carryOverKeepDays: 2,           // 带回来的东西最多影响几天
  seedPoolEnabled: true,          // 主动开口时从话题种子池挑新鲜事（防炒冷饭）
  seedCooldownHours: 36,          // 一颗种子用过之后多久不再用
  seedPickCount: 3,               // 每次主动开口给模型几颗备选种子
  // ── 天气与节假日（v2.6.0）────────────────────────────────────────────
  calendarEnabled: true,          // 本地节假日、调休补班与二十四节气
  weatherEnabled: true,           // 和风天气后台拉取
  weatherHost: '',                // 和风专属 API Host
  weatherLocation: '',            // 城市名 / LocationID / 经纬度
  weatherDeveloperId: '',         // 和风 Developer ID (iss, 通常 Q 开头 10 位)
  weatherProjectId: '',           // 和风 Project ID (sub)
  weatherKeyId: '',               // 和风 Credential ID (kid)
  weatherPrivateKey: '',          // Ed25519 私钥路径或 PEM
  weatherApiKey: '',              // 可选 API KEY 兜底
  weatherRefreshMinutes: 150,     // 后台刷新间隔（分钟）
  chatAmbientEnabled: true,       // 主聊天方案 B 低频背景备忘
  chatAmbientCooldownHours: 4,    // 主聊天同会话冷却（小时）
  privateLifeInjectEnabled: true, // 私聊末尾轻带此刻独处状态
  countGroupInteraction: true,    // 群里 @ 或引用回复她算交流（重置冷场计时与解除未回暂停）
  resetIdleOnWake: true           // 睡醒后从醒来时刻重新计算冷场时长
};

const OUT_PLAN_TOKENS = 2800;     // 生成一天生活的输出上限（条数多了要给足，否则 JSON 被截断会白跑）
const OUT_SHARE_TOKENS = 500;     // 判断+写字一次的输出上限
const PLAN_EVENTS_MIN = 8;        // 一天至少安排几件事（瘦身防超时）
const PLAN_EVENTS_MAX = 10;       // 最多几件（同时也是切分上限）
const PLAN_EVENT_MAX_GAP_MIN = 150;  // 醒着时相邻两件最多隔多久（分钟）
const PLAN_RETRY_DELAYS_MIN = [10, 20, 40, 60]; // 生成失败后的阶梯补试冷却（分钟）
const PLAN_RETRY_MAX_ATTEMPTS = 6;   // 每天最多自动补生成次数
const PLAN_RETRY_CUTOFF_HOUR = 21;   // 21:00 后不再补当天生活，留待明天
const PLAN_DOING_STALE_MIN = 180;    // 「手上在做」距上一条超过这么久就不硬撑（免得一件小事挂一整天）
const INNER_KEEP = 5;             // 心里话保留最近几条
const ONGOING_SAME = 0.45;        // 两条 ongoing 的相似度到这个程度就算"还是同一件事"
const ONGOING_BOOK_KEEP = 14;     // 延续账本最多留几天前的条目（防无限膨胀）
const CARRY_KEEP = 5;             // 带回来的东西最多留几条
const SEED_KEEP = 12;             // 种子池最多留几颗
const SEED_MIN_CHARS = 6;         // 太短的种子没有信息量，直接丢

let ctxRef = null;                // 0.5 SDK 上下文（setup 闭包持有）
let log = () => {};
let warn = () => {};
let lastCycle = { at: 0, result: '' };
let warnedNoChat = false;
let skipNote = { key: '', at: 0 };

/** 没开口也要留痕。同一个原因（数字归一后）一小时内只记一次，避免每 33 分钟刷一行。
 *  2026-11-10 她 11:05 之后 3.7 小时没说话，日志里一个字都没有，只能读源码倒推。 */
function noteSkip(reason) {
  const now = Date.now();
  const key = String(reason || '').replace(/\d+/g, 'N');
  if (key === skipNote.key && now - skipNote.at < 3600000) return;
  skipNote = { key, at: now };
  log(`这轮没开口：${reason}`);
}
let warnedNoTarget = false;
let cycleBusy = false;            // scheduler.every 不等上一次 Promise，防重入

/* ═══════════════════════════ 小工具 ═══════════════════════════ */

const num = (v, dflt, min = -Infinity, max = Infinity) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(min, Math.min(max, n));
};
const rand = (a, b) => a + Math.random() * Math.max(0, b - a);
const cap = (s, n) => (String(s ?? '').length > n ? `${String(s).slice(0, n)}…` : String(s ?? ''));

const dayKeyOf = (ts = Date.now()) => {
  const d = new Date(ts + BJ_OFFSET_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
};
const hourOf = (ts = Date.now()) => new Date(ts + BJ_OFFSET_MS).getUTCHours();
const minuteOf = (ts = Date.now()) => new Date(ts + BJ_OFFSET_MS).getUTCMinutes();
const hhmm = (ts) => new Date(Number(ts) + BJ_OFFSET_MS).toISOString().slice(11, 16);
const weekdayCnOf = (ts = Date.now()) => '日一二三四五六'[new Date(Number(ts) + BJ_OFFSET_MS).getUTCDay()];
const dateLabelOf = (ts = Date.now()) => {
  const d = new Date(Number(ts) + BJ_OFFSET_MS);
  return `${d.getUTCFullYear()}年${d.getUTCMonth() + 1}月${d.getUTCDate()}日`;
};

/** 时段：凌晨/清晨/上午/中午/下午/傍晚/晚上/深夜 —— 直接进提示词，让她有话头。 */
function timeOfDayOf(ts = Date.now()) {
  const h = hourOf(ts);
  if (h < 5) return '凌晨';
  if (h < 8) return '清晨';
  if (h < 11) return '上午';
  if (h < 13) return '中午';
  if (h < 17) return '下午';
  if (h < 19) return '傍晚';
  if (h < 23) return '晚上';
  return '深夜';
}

/** 季节（按月份），给她的生活一点季节感。 */
function seasonOf(ts = Date.now()) {
  const m = new Date(Number(ts) + BJ_OFFSET_MS).getUTCMonth() + 1;
  if (m <= 2 || m === 12) return '冬天';
  if (m <= 5) return '春天';
  if (m <= 8) return '夏天';
  return '秋天';
}

/** 给人看的"多久以前"。 */
function agoLabel(ts, now = Date.now()) {
  const d = now - Number(ts || 0);
  if (!Number.isFinite(d) || d < 0) return '';
  const min = Math.floor(d / 60000);
  if (min < 2) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} 小时前`;
  return `${Math.floor(h / 24)} 天前`;
}

/** 给人看的时长（不带「前」字）。 */
function durationLabel(ms) {
  const d = Number(ms);
  if (!Number.isFinite(d) || d < 0) return '';
  const min = Math.floor(d / 60000);
  if (min < 2) return '刚一会儿';
  if (min < 60) return `${min} 分钟`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} 小时`;
  return `${Math.floor(h / 24)} 天`;
}

/** 解析 "8-30" / "8~30" / "20" → {min,max} 分钟。 */
function parseRange(str, dMin, dMax, hardMin = 1, hardMax = 24 * 60) {
  const text = String(str ?? '').replace(/[~～—–至]|(?:到|至)/g, '-').replace(/\s+/g, '').replace(/-+/g, '-').trim();
  if (!text) return { min: dMin, max: dMax };
  let m = /^(\d{1,4})-(\d{1,4})$/.exec(text);
  if (m) {
    let min = num(m[1], dMin, hardMin, hardMax);
    let max = num(m[2], dMax, hardMin, hardMax);
    if (max < min) [min, max] = [max, min];
    return { min, max };
  }
  m = /^(\d{1,4})$/.exec(text);
  if (m) { const v = num(m[1], dMin, hardMin, hardMax); return { min: v, max: v }; }
  warn(`区间写法看不懂 →「${str}」，已按 ${dMin}-${dMax} 处理`);
  return { min: dMin, max: dMax };
}

const clock = (mins) => `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;

/** "9:00"/"0900"/"9" → 分钟数；看不懂返回 null。 */
function toMinutes(str) {
  const t = String(str ?? '').trim();
  if (!t) return null;
  let h; let mm;
  let m = /^(\d{1,2}):(\d{1,2})$/.exec(t);
  if (m) { h = Number(m[1]); mm = Number(m[2]); }
  else if (/^\d{3,4}$/.test(t)) { h = Number(t.slice(0, t.length - 2)); mm = Number(t.slice(-2)); }
  else if (/^\d{1,2}$/.test(t)) { h = Number(t); mm = 0; }
  else return null;
  if (!Number.isFinite(h) || !Number.isFinite(mm) || h > 23 || mm > 59) return null;
  return h * 60 + mm;
}

/** 解析静默时段："23:30-07:00"；空串或看不懂 → null（= 不限制）。 */
function parseQuietRange(str) {
  const text = String(str ?? '')
    .replace(/[~～→—–至]|(?:到|至)/g, '-')
    .replace(/[：]/g, ':')
    .replace(/\s+/g, '')
    .replace(/-+/g, '-')
    .trim();
  if (!text) return null;
  const m = /^(\d{3,4}|\d{1,2}(?::\d{1,2})?)(?:-)(?:次日)?(\d{3,4}|\d{1,2}(?::\d{1,2})?)$/.exec(text);
  if (!m) {
    warn(`静默时段写法看不懂 →「${str}」，已按"不限制"处理（正确写法：23:30-07:00）`);
    return null;
  }
  const start = toMinutes(m[1]);
  const end = toMinutes(m[2]);
  if (start === null || end === null || start === end) return null;
  return { start, end, label: `${clock(start)}-${clock(end)}` };
}

function inQuietNow(s, now = Date.now()) {
  const r = parseQuietRange(s.quietRange);
  if (!r) return { active: false, reason: '' };
  const mins = hourOf(now) * 60 + minuteOf(now);
  const hit = r.start < r.end ? (mins >= r.start && mins < r.end) : (mins >= r.start || mins < r.end);
  return hit ? { active: true, reason: r.label } : { active: false, reason: '' };
}

/** 逗号/空格/分号分隔的 QQ 号串 → 去重数组。 */
function parseIds(str) {
  return [...new Set(String(str ?? '').split(/[,，;；\s]+/).map((x) => x.trim().replace(/[^0-9]/g, '')).filter(Boolean))];
}

function settings() {
  let raw = {};
  try {
    raw = (ctxRef?.config && typeof ctxRef.config.all === 'function' ? ctxRef.config.all() : null) || {};
  } catch { raw = {}; }
  const s = { ...DEFAULTS };
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || v === null) continue;
    if (k in DEFAULTS && typeof DEFAULTS[k] === 'number' && typeof v === 'string') {
      const n = Number(v);
      s[k] = Number.isFinite(n) ? n : DEFAULTS[k];
      continue;
    }
    if (k in DEFAULTS) s[k] = v;
  }
  return s;
}

/* ═══════════════════════════ 目标（只发私聊给主人）═══════════════════════════ */

/**
 * 联动伴侣认证（纯函数，可测）：主人资格的判定顺序——
 *   1) 设置里显式填了 targets → 以它为准（手动优先，绝不覆盖管理员的决定）；
 *   2) 没填且 linkSoulmate 未关 → 用邻居插件 soulmate.cert 给出的认证伴侣；
 *   3) 都没有 → 空（绝不瞎猜一个人去发）。
 */
export function resolveOwner(s, cert) {
  const manual = parseIds(s?.targets);
  if (manual.length) return { qq: manual[0], via: 'manual', certified: false, title: '', certifiedAt: 0 };
  if (s?.linkSoulmate !== false && cert && cert.certified && /^[1-9][0-9]{4,14}$/.test(String(cert.partnerQq ?? ''))) {
    return { qq: String(cert.partnerQq), via: 'soulmate', certified: true, title: String(cert.title ?? ''), certifiedAt: Number(cert.certifiedAt) || 0 };
  }
  return { qq: '', via: 'none', certified: false, title: '', certifiedAt: 0 };
}

/** 读邻居的认证状态（软依赖）：伴侣认证插件未启用/未注册时安静返回 null，互不影响。 */
function readSoulmateCert() {
  try {
    const cap = ctxRef?.capability?.('soulmate.cert');
    const info = typeof cap === 'function' ? cap() : cap;
    return info && typeof info === 'object' ? info : null;
  } catch { return null; }
}

function readLinkedTgIds(qqIds) {
  if (typeof internals.linkedTgIdsOverride === 'function') return internals.linkedTgIdsOverride(qqIds);
  try {
    if (!ctxRef?.storage?.dir) return [];
    const dataDir = path.resolve(ctxRef.storage.dir, '..', '..');
    const cfgPath = path.join(dataDir, 'config.json');
    if (!fs.existsSync(cfgPath)) return [];
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const links = Array.isArray(parsed?.telegram?.ownerLinks) ? parsed.telegram.ownerLinks : [];
    const out = [];
    for (const item of links) {
      const q = String(item?.qqId ?? item?.qq ?? '').trim();
      const t = String(item?.tgId ?? item?.tg ?? '').trim();
      if (q && t && qqIds.includes(q) && !out.includes(t)) out.push(t);
    }
    return out;
  } catch { return []; }
}

function isGroupChat(chatKey) {
  return /^(?:[a-z][a-z0-9_-]*:)?group:/i.test(String(chatKey || '').trim());
}

function ownerPrivateChatKeys() {
  const base = ownerIds();
  if (!base.length) return [];
  const linked = readLinkedTgIds(base);
  return [...new Set([...base.map((id) => `private:${id}`), ...linked.map((id) => `tg:private:${id}`)])];
}

function isOwnerPrivateChat(chatKey) {
  const key = String(chatKey || '').trim();
  return Boolean(key) && ownerPrivateChatKeys().includes(key);
}

function isGroupDirectToBotSync(entry, msgs = null) {
  if (!entry || entry.self === true || entry.senderId === 'self' || entry.recalled === true || entry.isPoke === true) {
    return false;
  }
  if (entry.atMe === true || entry.reply?.toSelf === true) return true;
  if (entry.reply && entry.reply.mid != null && entry.reply.toSelf !== false && Array.isArray(msgs)) {
    const targetMid = String(entry.reply.mid);
    const src = msgs.find((x) => x && x.mid != null && String(x.mid) === targetMid);
    if (src) return Boolean(src.self === true && !src.recalled);
  }
  return false;
}

async function isGroupDirectToBot(entry, msgs, store, chatKey) {
  if (isGroupDirectToBotSync(entry, msgs)) return true;
  if (
    entry && entry.self !== true && entry.senderId !== 'self'
    && entry.recalled !== true && entry.isPoke !== true
    && entry.reply && entry.reply.mid != null && entry.reply.toSelf !== false
    && typeof store?.findByMid === 'function'
  ) {
    try {
      const src = await store.findByMid(chatKey, entry.reply.mid);
      return Boolean(src && src.self === true && !src.recalled);
    } catch { return false; }
  }
  return false;
}

/** 主动对象 = 设置里填的主人 QQ，或（联动开启时）伴侣认证记录。都没有就绝不瞎猜一个人去发。 */
function ownerIds() {
  const owner = resolveOwner(settings(), readSoulmateCert());
  return owner.qq ? [owner.qq] : [];
}

function allOwnerIds() {
  const base = ownerIds();
  if (!base.length) return [];
  const linked = readLinkedTgIds(base);
  return [...new Set([...base, ...linked])];
}

function ownerChatKey() {
  const ids = ownerIds();
  return ids.length ? `private:${ids[0]}` : '';
}

/* ═══════════════════════════ 存档（0.5：ctx.storage 单键 JSON）═══════════════════════════ */

const emptyState = () => ({
  version: 2,
  dayKey: '',
  plan: null,                 // { dayKey, mood, ongoing[], events[{time,what,detail}] }
  inner: { thought: '', at: 0, history: [] },   // 她自己琢磨的事（不发送）
  lifeLog: [],                // 往天的生活一句话留档
  departure: null,            // { at, intent, phrase, nextMuseAt, shares }
  friend: {
    name: '', lastIncomingAt: 0, lastIncomingText: '', lastSeenUserAt: 0,
    lastGroupInteractAt: 0, lastGroupChatKey: '', lastGroupText: '', lastInteractSource: ''
  },
  // 睡眠状态机：asleep 睡着中；awakeUntil>now 表示"半夜醒着的窗口内"；
  // wokeCount 记今晚醒了几次（跨夜重置）；goodnightAt 是互道晚安的时刻；lastWakeAt 是自然醒来时刻。
  sleep: {
    asleep: false, since: 0, wakeAt: 0, awakeUntil: 0,
    wokeCount: 0, nightKey: '', goodnightAt: 0, lastWokeAt: 0, lastWakeAt: 0, lastMidWakeCheckAt: 0,
    willMidWake: false, midWakeAt: 0
  },
  sent: { dayKey: '', dayCount: 0, lastSentAt: 0, lastText: '', lastProactiveAt: 0, awaiting: false },
  // ── 因果链（v2.4.0）──────────────────────────────────────────────────
  // ongoingBook：延续的事的跨天账本，解决"药物代谢那部分"能写一个月的问题。
  ongoingBook: [],            // [{ key, text, firstDay, lastDay, days }]
  carryOver: [],              // 出门带回来的东西 [{ text, intent, at, dayKey, usedAt }]
  topicSeeds: [],             // 话题种子池 [{ id, text, source, createdAt, lastUsedAt, uses }]
  // ── 环境感知缓存（v2.6.0，只存脱敏结果，绝不存密钥）────────────────
  calendar: null,             // describeDay() 最新快照
  weather: null,              // fetchWeatherBundle() 脱敏缓存
  weatherMeta: { lastAttemptAt: 0, lastError: '' },
  ambientInjected: {},        // { [chatKey]: { at, dayKey, temp, rainFlag, warningIds } }
  planRetry: { dayKey: '', attempts: 0, lastAttemptAt: 0, nextRetryAt: 0, lastError: '', stopped: false, stopReason: '' },
  lastAskAt: 0,
  lastAskResult: '',
  lastCheckAt: 0
});

function readState() {
  let data = emptyState();
  try {
    const j = ctxRef?.storage?.get?.('state');
    if (j && typeof j === 'object' && !Array.isArray(j)) {
      data = { ...emptyState(), ...j };
      data.inner = { ...emptyState().inner, ...(j.inner || {}) };
      data.friend = { ...emptyState().friend, ...(j.friend || {}) };
      data.sleep = { ...emptyState().sleep, ...(j.sleep || {}) };
      data.sent = { ...emptyState().sent, ...(j.sent || {}) };
      data.weatherMeta = { ...emptyState().weatherMeta, ...(j.weatherMeta && typeof j.weatherMeta === 'object' ? j.weatherMeta : {}) };
      data.planRetry = { ...emptyState().planRetry, ...(j.planRetry && typeof j.planRetry === 'object' ? j.planRetry : {}) };
      data.ambientInjected = j.ambientInjected && typeof j.ambientInjected === 'object' && !Array.isArray(j.ambientInjected)
        ? j.ambientInjected
        : {};
      if (!Array.isArray(data.lifeLog)) data.lifeLog = [];
      if (!Array.isArray(data.inner.history)) data.inner.history = [];
      // 老存档补新字段（v2.4.0 起）：缺了就补空数组，不重置已有内容
      for (const k of ['ongoingBook', 'carryOver', 'topicSeeds']) {
        if (!Array.isArray(data[k])) data[k] = [];
      }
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

/** "她的近况"来源：0.5 公开的 data.messages（钩子之外的兜底；钩子只在有会话被唤醒时才跑）。 */
async function recentMessages(chatKey, limit = 20) {
  try {
    if (!ctxRef?.hasCapability?.('data.messages')) return [];
    const store = ctxRef.capability('data.messages');
    const list = await store.recent(chatKey, limit);
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}

/**
 * 同步"她的近况"：扫主人 QQ 私聊 + 绑定 TG 私聊，并在开启 countGroupInteraction 时兜底扫描
 * QQ 群 / TG 群里主人明确 @ 或引用回复她的记录，防止钩子漏记。
 */
async function refreshFriend(state, s, now) {
  const ids = allOwnerIds();
  if (!ids.length) return;
  let store = null;
  try {
    if (ctxRef?.hasCapability?.('data.messages')) store = ctxRef.capability('data.messages');
  } catch { store = null; }
  if (!store) return;

  // 1) 主人私聊（QQ + 已绑定 TG）
  const privateKeys = ownerPrivateChatKeys();
  for (const chatKey of privateKeys) {
    const msgs = await recentMessages(chatKey, 20);
    const lastIn = [...msgs].reverse().find((m) => {
      if (!m || m.self === true || m.senderId === 'self' || m.recalled === true || m.isPoke === true) return false;
      const sid = String(m.senderId ?? '').replace(/[^0-9]/g, '');
      return Boolean(sid) && ids.includes(sid);
    });
    if (!lastIn) continue;
    const ts = Number(lastIn.ts) || 0;
    if (!ts) continue;
    if (ts > Number(state.friend.lastIncomingAt || 0)) {
      state.friend.lastIncomingAt = ts;
      state.friend.lastIncomingText = cap(String(lastIn.text || ''), 200);
      state.friend.name = String(lastIn.senderName || state.friend.name || '').trim() || state.friend.name;
    }
    if (ts > Number(state.friend.lastSeenUserAt || 0)) state.friend.lastSeenUserAt = ts;
    if (ts >= Number(state.friend.lastGroupInteractAt || 0)) state.friend.lastInteractSource = 'private';
    // 她说话了 → 严格晚于出门/上次主动时刻才结束出门由头与等待回复
    if (state.departure && ts > Number(state.departure.at || 0)) endDeparture(state, ts);
    if (state.sent?.awaiting && ts > Number(state.sent?.lastProactiveAt || 0)) state.sent.awaiting = false;
    // 兜底补一次"我要出门了"（排除晚安与入睡前的旧消息）
    if (s.departureEnabled !== false && !(s.sleepEnabled !== false && matchGoodnight(lastIn.text, ts, s))) {
      const dep = matchDeparture(lastIn.text);
      const depAge = now - ts;
      if (
        dep
        && (!state.departure || ts > Number(state.departure.at || 0))
        && depAge < 2 * 3600 * 1000
        && ts > Number(state.sleep?.since || 0)
      ) {
        const { min, max } = parseRange(s.departureDelayRange, 8, 30, 1, 24 * 60);
        state.departure = { at: ts, intent: dep.intent, phrase: dep.phrase, nextMuseAt: now + rand(min, max) * 60000, shares: 0 };
      }
    }
  }

  // 2) 群聊兜底扫描（QQ 群 + TG 群，仅认主人 @ 或引用回复机器人自己）
  if (s.countGroupInteraction !== false && typeof store.listChats === 'function') {
    let chats = [];
    try {
      const listed = await store.listChats();
      if (Array.isArray(listed)) chats = listed;
    } catch { chats = []; }
    const activeGroups = chats
      .filter((c) => isGroupChat(c?.chatKey) && Number(c?.lastActive || 0) > Number(state.friend.lastSeenUserAt || 0))
      .sort((a, b) => (Number(b?.lastActive) || 0) - (Number(a?.lastActive) || 0))
      .slice(0, 20);
    for (const chat of activeGroups) {
      const chatKey = String(chat.chatKey || '').trim();
      const msgs = await recentMessages(chatKey, 40);
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        const m = msgs[i];
        if (!m) continue;
        const ts = Number(m.ts) || 0;
        if (ts > 0 && ts <= Number(state.friend.lastSeenUserAt || 0)) break;
        if (!ts) continue;
        if (m.self === true || m.senderId === 'self' || m.recalled === true || m.isPoke === true) continue;
        const sid = String(m.senderId ?? '').replace(/[^0-9]/g, '');
        if (!sid || !ids.includes(sid)) continue;
        if (!(await isGroupDirectToBot(m, msgs, store, chatKey))) continue;
        state.friend.lastSeenUserAt = ts;
        if (ts > Number(state.friend.lastGroupInteractAt || 0)) {
          state.friend.lastGroupInteractAt = ts;
          state.friend.lastGroupChatKey = chatKey;
          state.friend.lastGroupText = cap(String(m.text || ''), 120);
          state.friend.lastInteractSource = 'group';
        }
        if (m.senderName && !state.friend.name) state.friend.name = String(m.senderName).trim();
        if (state.departure && ts > Number(state.departure.at || 0)) endDeparture(state, ts);
        if (state.sent?.awaiting && ts > Number(state.sent?.lastProactiveAt || 0)) state.sent.awaiting = false;
        break;
      }
    }
  }
}

/* ═══════════════════════════ 睡眠 ════════════════════════════ */
//
// 设计取舍（与 0.4 相同）：
//   · 入睡点跟着"互道晚安"走，不是定时到点就睡 —— 这样她跟你的作息是同步的。
//   · 醒来时间随机但有上限（默认早上 9 点）。
//   · 半夜偶尔醒一下是刻意的；但默认不主动发消息，次数有硬上限。
//   · 只有主人能把她叫醒。

/** 现在算不算"道晚安的时间"（默认 20:00 ~ 次日 06:00）。 */
function inNightWindow(now, s) {
  const start = num(s.sleepNightStartHour, 20, 0, 23);
  const end = num(s.sleepNightEndHour, 6, 0, 12);
  const h = new Date(now).getHours();
  return start <= end ? (h >= start && h < end) : (h >= start || h < end);
}

/**
 * 这句话是不是在跟她道晚安。刻意收紧：必须命中明确词、排除疑问句、必须在夜间窗口内。
 */
function matchGoodnight(text, now, s) {
  const t = String(text ?? '').replace(/\s+/g, '').trim();
  if (!t || t.length > 40) return false;
  if (!inNightWindow(now, s)) return false;
  if (/[?？]$/.test(t) || /(吗|嘛|么)$/.test(t)) return false;
  if (/(你|您|他|她|它)睡/.test(t) && !/晚安/.test(t)) return false;
  if (/午睡|午觉|小睡|补觉/.test(t)) return false;
  return /(晚安|我睡了|我先睡|先睡了|去睡了|睡啦|睡觉去了|我去睡)/.test(t);
}

/** 当晚标识（凌晨 4 点前算前一天晚上，好让跨零点的睡眠算同一晚）。 */
function nightKeyOf(now) {
  const d = new Date(now);
  if (d.getHours() < 4) d.setDate(d.getDate() - 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 明天（或今天）睡到 sleepLatestHour 点的时间戳。 */
function latestWakeTs(now, latestHour) {
  const h = Math.max(0, Math.min(12, Number(latestHour)));
  const d = new Date(now);
  const target = new Date(d);
  target.setHours(Math.floor(h), Math.round((h % 1) * 60), 0, 0);
  if (target.getTime() <= now) target.setDate(target.getDate() + 1);
  return target.getTime();
}

/** 这一晚的睡眠视图（纯计算，不写盘）。 */
function sleepView(state, s, now = Date.now()) {
  const z = state.sleep || {};
  const asleep = z.asleep === true;
  const awakeUntil = Number(z.awakeUntil) || 0;
  const wakeAt = Number(z.wakeAt) || 0;
  return {
    enabled: s.sleepEnabled !== false,
    asleep,
    awake: asleep && awakeUntil > now,
    since: Number(z.since) || 0,
    wakeAt,
    wakeRemainMin: asleep && wakeAt > now ? Math.ceil((wakeAt - now) / 60000) : 0,
    awakeUntil,
    awakeRemainMin: awakeUntil > now ? Math.ceil((awakeUntil - now) / 60000) : 0,
    wokeCount: Number(z.wokeCount) || 0,
    goodnightAt: Number(z.goodnightAt) || 0,
    nightKey: String(z.nightKey || '')
  };
}

/** 这一刻她是不是"在睡"（睡着的整段时间都算，包括半夜醒着的那几分钟）。 */
function isSleeping(state, s, now = Date.now()) {
  if (s.sleepEnabled === false) return false;
  return sleepView(state, s, now).asleep;
}

/** 睡着期间要不要保持安静（半夜醒着且允许分享时不算安静）。 */
function isQuietAsleep(state, s, now = Date.now()) {
  const v = sleepView(state, s, now);
  if (!v.asleep) return false;
  if (v.awake && s.midWakeAllowShare === true) return false;
  return true;
}

/**
 * 推进睡眠状态机（每个周期调一次）。返回这次发生了什么，便于记日志：
 * 'fall-asleep' 刚睡着｜'wake' 早上醒了｜'mid-wake' 半夜醒了一下
 * 'back-asleep' 半夜那次睡回去了｜'owner-wake' 被主人叫醒
 * 'goodnight-expired' 晚安过期作废｜'stale-sleep-corrected' 纠正一次迟到的补睡｜'' 无事
 */
function tickSleep(state, s, now = Date.now()) {
  if (s.sleepEnabled === false) {
    if (state.sleep?.asleep) state.sleep = { ...state.sleep, asleep: false, awakeUntil: 0 };
    return '';
  }
  const z = state.sleep || (state.sleep = {});
  const night = nightKeyOf(now);

  // 跨夜：醒来次数归零（新的一晚）
  if (z.nightKey !== night && !z.asleep) {
    z.nightKey = night;
    z.wokeCount = 0;
  }

  // ① 迟到的晚安不补睡：宿主关机/重启后，别把几小时前的「晚安」在白天兑现。
  //    已经因这条迟到晚安睡下的，也在这里纠正醒来（否则会一路睡到晚上）。
  const gn = Number(z.goodnightAt) || 0;
  if (gn > 0) {
    const maxAgeH = num(s.goodnightMaxAgeHours, 3, 0.5, 24);
    const maxAgeMs = maxAgeH * 3600000;
    const since = Number(z.since) || 0;
    if (z.asleep) {
      // 只看「入睡时刻距晚安多久」，不看「现在距晚安多久」——正常睡 7 小时不该被误判
      if (since > gn && since - gn > maxAgeMs) {
        z.asleep = false;
        z.awakeUntil = 0;
        z.since = 0;
        z.wakeAt = 0;
        z.goodnightAt = 0;
        z.wokeCount = 0;
        z.willMidWake = false;
        z.midWakeAt = 0;
        z.lastWakeAt = now;
        log('发现这次是几小时前那句晚安触发的「补睡」，已纠正醒来，不占白天。');
        return 'stale-sleep-corrected';
      }
    } else if (now - gn > maxAgeMs) {
      z.goodnightAt = 0;
      log(`「晚安」已过去 ${((now - gn) / 3600000).toFixed(1)} 小时（上限 ${maxAgeH} 小时），过期作废，这次不补睡。`);
      return 'goodnight-expired';
    }
  }

  // ② 该入睡了？互道晚安 + 延迟
  if (!z.asleep && gn > 0) {
    const delayMs = num(s.goodnightDelayMin, 10, 0, 240) * 60000;
    if (now >= gn + delayMs) {
      const minH = num(s.sleepMinHours, 6, 0.5, 16);
      const maxH = Math.max(minH, num(s.sleepMaxHours, 8.5, 0.5, 16));
      let wakeAt = now + (minH + Math.random() * (maxH - minH)) * 3600000;
      const latest = latestWakeTs(now, num(s.sleepLatestHour, 9, 0, 12));
      const capped = wakeAt > latest;
      if (capped) wakeAt = latest;
      z.asleep = true;
      z.since = now;
      z.wakeAt = wakeAt;
      z.awakeUntil = 0;
      z.wokeCount = 0;
      z.nightKey = night;
      // 今晚会不会半夜醒：入睡时掷**一次**决定（概率就是整晚醒来的概率）
      const midChance = Math.max(0, Math.min(1, num(s.midWakeChance, 0.3, 0, 1)));
      const maxWokeN = Math.max(0, Math.round(num(s.midWakeMaxPerNight, 1, 0, 10)));
      z.willMidWake = maxWokeN > 0 && midChance > 0 && Math.random() < midChance;
      if (z.willMidWake) {
        const span = Math.max(0, wakeAt - now);
        z.midWakeAt = now + span * (0.33 + Math.random() * 0.34);
      } else {
        z.midWakeAt = 0;
      }
      log(`她睡了（${hhmm(now)}），预计 ${hhmm(wakeAt)} 醒`
        + `${capped ? '（按最晚起床时间封顶）' : ''}${z.willMidWake ? '｜今晚大概会醒一下' : ''}。`);
      return 'fall-asleep';
    }
  }

  if (!z.asleep) return '';

  const wakeAt = Number(z.wakeAt) || 0;
  const awakeUntil = Number(z.awakeUntil) || 0;

  // ③ 早上该醒了
  if (wakeAt > 0 && now >= wakeAt) {
    const sleepSince = Number(z.since) || now;
    if (state.departure && Number(state.departure.at || 0) <= sleepSince) {
      state.departure = null;
    }
    const sleptH = ((now - sleepSince) / 3600000).toFixed(1);
    z.asleep = false;
    z.awakeUntil = 0;
    z.since = 0;
    z.wakeAt = 0;
    z.goodnightAt = 0;
    z.wokeCount = 0;
    z.willMidWake = false;
    z.midWakeAt = 0;
    z.lastWakeAt = now;
    log(`她醒了（睡了 ${sleptH} 小时）${s.resetIdleOnWake !== false ? '，冷场时长从现在重新算起' : ''}。`);
    return 'wake';
  }

  // ④ 半夜醒着的窗口到点了 → 睡回去
  if (awakeUntil > 0 && now >= awakeUntil) {
    z.awakeUntil = 0;
    log('她翻个身又睡回去了。');
    return 'back-asleep';
  }

  // ⑤ 今晚该醒的那一次到点了 → 醒一下
  const maxWoke = Math.max(0, Math.round(num(s.midWakeMaxPerNight, 1, 0, 10)));
  const midAt = Number(z.midWakeAt) || 0;
  if (z.willMidWake === true && awakeUntil === 0 && midAt > 0 && now >= midAt
      && Number(z.wokeCount) < maxWoke) {
    z.awakeUntil = now + num(s.midWakeMinutes, 5, 1, 120) * 60000;
    z.wokeCount = Number(z.wokeCount) + 1;
    z.lastWokeAt = now;
    z.midWakeAt = 0;                                 // 今晚那一次用掉了
    log(`她半夜醒了一下（今晚第 ${z.wokeCount}/${maxWoke} 次），${num(s.midWakeMinutes, 5, 1, 120)} 分钟后接着睡。`);
    return 'mid-wake';
  }
  return '';
}

/** 主人把她叫醒（只有主人能叫）。 */
function ownerWake(state, s, now = Date.now()) {
  const z = state.sleep || (state.sleep = {});
  if (z.asleep !== true) return false;
  z.awakeUntil = now + num(s.ownerWakeMinutes, 15, 1, 600) * 60000;
  log(`主人说话了，把她叫醒（清醒 ${num(s.ownerWakeMinutes, 15, 1, 600)} 分钟）。`);
  return true;
}

/** 跨天翻页：昨天写成一行留档，今天的计数清零。 */
function rolloverDay(state, s, now) {
  const today = dayKeyOf(now);
  if (!state.dayKey) {
    state.dayKey = today;
  } else if (state.dayKey !== today) {
    if (state.plan) {
      state.lifeLog = [...(state.lifeLog || []), { dayKey: state.dayKey, summary: planSummary(state.plan) }]
        .slice(-num(s.keepLifeDays, 7, 1, 30));
    }
    state.dayKey = today;
    state.plan = null;
    state.planRetry = { dayKey: today, attempts: 0, lastAttemptAt: 0, nextRetryAt: 0, lastError: '', stopped: false, stopReason: '' };
  }
  if (state.sent.dayKey !== today) {
    state.sent.dayKey = today;
    state.sent.dayCount = 0;
  }
  pruneCausalState(state, now, s);
}

/**
 * 出门由头结束：如果这次出门带回了东西，记下来 —— 之后几天的生活要接得上
 *（买菜 → 第二天晚饭真的用上，而不是每天早上重新抽一次菜）。
 */
function endDeparture(state, now = Date.now()) {
  const dep = state.departure;
  state.departure = null;
  if (!dep) return null;
  try {
    const item = rememberCarryOver(state, dep, now, settings());
    if (item) log(`她${dep.intent || '出门'}回来带了「${item.text}」，之后的生活会接上。`);
    return item;
  } catch (e) {
    warn(`记录带回来的东西失败（不影响本轮）：${e?.message ?? e}`);
    return null;
  }
}

/* ═══════════════════════════ 开口的由头 ═══════════════════════════ */

/** 她那句话是不是"我要走了/我去忙了/我睡了"？ */
function matchDeparture(text) {
  const t = String(text ?? '').replace(/\s+/g, '').trim();
  if (!t || t.length > 40) return null;
  if (/[吗嘛？?]$/.test(t)) return null;                       // 在问她，不是她要走
  const VERB = '(上班|工作|加班|开会|上课|上学|吃饭|吃个饭|吃午饭|吃晚饭|洗澡|洗个澡|洗漱|睡觉|睡了|睡啦|午睡|休息|出门|出去|下楼|遛弯|买菜|取快递|忙|下线|断网)';
  const m1 = new RegExp(`(我|俺)?(先|得|要|去|准备|马上|这就|待会|一会)${VERB}`).exec(t);
  const m2 = new RegExp(`${VERB}(了|啦|咯|喽|哟|哈|哦)([，,。!！~～]|$)`).exec(t);
  const m3 = /^(晚安|我睡了|睡啦|先睡了|不聊了|拜拜|下了|我走了)/.exec(t);
  const hit = m1 || m2 || m3;
  if (!hit) return null;
  const raw = (m1?.[3] || m2?.[1] || m3?.[0] || '').replace(/^(我|俺)/, '').replace(/(了|啦|咯|喽|哟|哈|哦)$/g, '');
  const map = { 吃饭: '吃饭', 吃个饭: '吃饭', 吃午饭: '吃饭', 吃晚饭: '吃饭', 睡觉: '睡觉', 睡: '睡觉', 睡了: '睡觉', 睡啦: '睡觉', 午睡: '午睡', 洗澡: '洗澡', 洗个澡: '洗澡', 洗漱: '洗漱', 上班: '上班', 工作: '上班', 加班: '加班', 开会: '开会', 上课: '上课', 上学: '上学', 出门: '出门', 出去: '出门', 下楼: '出门', 遛弯: '出门', 买菜: '买菜', 取快递: '取快递', 忙: '忙', 下线: '下线', 断网: '断网', 休息: '休息', 晚安: '睡觉', 拜拜: '下线', 下了: '下线' };
  return { intent: map[raw] || raw || '出门', phrase: cap(t, 40) };
}

/** 稳定伪随机：同一分钟 + 同一基准永远得到同一结果。
 *  不用 Math.random —— 一是自检没法复现，二是同一分钟内重复 tick 会得到相反结论。 */
export function chanceAt(now, salt, p) {
  const seed = Math.floor(Number(now || 0) / 60000) * 31 + (Number(salt || 0) % 100000);
  const x = Math.sin(seed) * 10000;
  const r = x - Math.floor(x);
  return r < Math.max(0, Math.min(1, Number(p) || 0));
}

/** 这次醒来有没有值得开口的由头（纯本地判断）。 */
export function pickTrigger(state, s, now) {
  const dep = state.departure;
  if (s.departureEnabled !== false && dep && now >= Number(dep.nextMuseAt || 0)) {
    const ageH = (now - Number(dep.at || 0)) / 3600000;
    if (ageH <= num(s.departureActiveHours, 12, 1, 72)) {
      return {
        kind: 'departure',
        line: `她${agoLabel(dep.at, now)}说「${dep.phrase}」（${dep.intent}）之后就没再找你，这段时间你一直在过自己的日子。`,
        since: Number(dep.at) || 0
      };
    }
    endDeparture(state, now);
  }
  const lastSeen = Number(state.friend.lastSeenUserAt) || 0;
  if (!lastSeen) return null;                                   // 还没有任何聊天记录，先不打扰
  const wakeAnchor = s.resetIdleOnWake !== false ? (Number(state.sleep?.lastWakeAt) || 0) : 0;
  const idleSince = Math.max(lastSeen, wakeAnchor);
  const resetByWake = wakeAnchor > lastSeen;
  const needMs = num(s.idleTriggerMinutes, 180, 5, 10080) * 60000;
  if (now - idleSince >= needMs) {
    // 过了门槛 ≠ 必说。刚过门槛时只有三成概率开口，等得越久越倾向于说。
    // 否则就是「每 33 分钟一条、连发一整天」——2026-11-10 实测 08:23~11:05 连发 6 条，
    // 其中红薯蒸蛋说了 3 遍、晒被子说了 2 遍，接着 3.7 小时一条没有。
    const overMin = (now - idleSince - needMs) / 60000;
    // base 必须夹在 0.9 以内：填 100 时公式会因为 (0.9-base) 变负而反向（等越久越不愿说）
    const base = Math.min(0.9, num(s.idleChanceBase, 32, 0, 100) / 100);
    const span = Math.max(30, num(s.idleChanceSpanMin, 240, 30, 1440));
    let p = Math.min(0.9, base + (overMin / span) * (0.9 - base));
    // 预算保护：别上午就把一天的份额说完（否则 10 条全在 08~11 点，晚上一句没有）。
    // 已用超过六成、而这一天还没过六成 → 概率砍到四分之一，把额度往后摊。
    const capDay = num(s.maxPerDay, 10, 0, 200);
    if (capDay > 0) {
      const used = Number(state.sent?.dayCount || 0);
      const nowMin = hourOf(now) * 60 + minuteOf(now);
      const dayFrac = Math.min(1, Math.max(0, (nowMin - 7 * 60) / (23 * 60 - 7 * 60)));
      if (used / capDay > 0.6 && used / capDay > dayFrac + 0.15) p *= 0.25;
    }
    if (!chanceAt(now, idleSince, p)) return null;
    const line = resetByWake
      ? `你今天醒来已经过了 ${durationLabel(now - idleSince)}，她还没找你（上次交流是 ${agoLabel(lastSeen, now)}）。`
      : `她已经 ${durationLabel(now - lastSeen)}没找你了。`;
    return { kind: 'idle', line, since: idleSince };
  }
  return null;
}

/* ═══════════════════════════ 记忆（0.5 范围：她最后说的话）═══════════════════════════ */

/** 组装给她看的"真实记忆"清单（私聊最后一句 + 近期群里找她的话）。 */
function buildMemoryDigest(state, now) {
  const lines = [];
  const lastInAt = Number(state.friend.lastIncomingAt) || 0;
  if (lastInAt > 0) {
    lines.push(`- 她私聊最后说的话（${agoLabel(lastInAt, now)}，${hhmm(lastInAt)}）：「${cap(String(state.friend.lastIncomingText || '（非文字消息）').replace(/\s+/g, ' '), 60)}」`);
  }
  const lastGrpAt = Number(state.friend.lastGroupInteractAt) || 0;
  if (lastGrpAt > 0 && (now - lastGrpAt <= 48 * 3600 * 1000 || lastGrpAt > lastInAt)) {
    lines.push(`- 她上次在群里找你说话（${agoLabel(lastGrpAt, now)}，${hhmm(lastGrpAt)}）：「${cap(String(state.friend.lastGroupText || '（非文字消息）').replace(/\s+/g, ' '), 60)}」`);
  }
  return lines.join('\n');
}

/* ═══════════════════════════ 模型调用（0.5：llm.client 公开能力）═══════════════════════════ */

async function callLLM({ system, user }) {
  if (typeof internals.llmOverride === 'function') return internals.llmOverride({ system, user });
  if (!ctxRef?.hasCapability?.('llm.client')) throw new Error('宿主模型能力不可用（llm.client）');
  const llm = ctxRef.capability('llm.client');
  const res = await llm.complete({
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    signal: ctxRef.lifecycle.signal,
  });
  const raw = res?.message?.content;
  return Array.isArray(raw) ? raw.map((x) => x?.text ?? '').join('') : String(raw ?? '');
}

function isFallbackPlan(plan) {
  return Boolean(plan && (plan.isFallback === true || !plan.generatedAt));
}

function isPermanentLlmError(err) {
  const msg = String(err?.message ?? err ?? '');
  if (!msg) return false;
  if (/\b40303\b/.test(msg)) return false; // 上游临时风控可自动恢复
  return /\b(400|401|403)\b|invalid[_\s-]?api[_\s-]?key|unauthorized|forbidden|bad request|能力不可用|未配置/i.test(msg);
}

function planRetryDelayMs(attempts) {
  const idx = Math.min(Math.max(0, (Number(attempts) || 1) - 1), PLAN_RETRY_DELAYS_MIN.length - 1);
  return PLAN_RETRY_DELAYS_MIN[idx] * 60000;
}

/** 从模型输出里抠 JSON（容错：代码块、前后废话、缺字段）。 */
function parseJsonLoose(text) {
  const t = String(text ?? '').trim().replace(/```json/gi, '').replace(/```/g, '').trim();
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try { return JSON.parse(t.slice(a, b + 1)); } catch { /* 落到 null */ }
  }
  return null;
}

/** 人设段（0.5：来自本插件设置，不再读宿主 personaForChat）。 */
function personaTextOf(s) {
  return String(s.personaHint ?? '').trim();
}

function herNameOf(s) {
  return String(s.herName ?? '').trim() || '她';
}

/* ═══════════════════════════ 一天的生活 ═══════════════════════════ */

/** 本地兜底模板：不花 token 也能有一套像样的生活（模型失败/关掉生成时用）。 */
function fallbackPlan(now) {
  const h = hourOf(now);
  const pick = (arr) => arr[Math.floor(rand(0, arr.length))];
  const breakfast = pick(['豆浆配油条，烫得直哈气', '吐司煎了个溏心蛋，蛋黄流到手指上', '燕麦牛奶泡了半碗，甜得有点上头', '楼下买的肉包子，皮薄馅多，吃得满手油']);
  const lunch = pick(['番茄鸡蛋面，汤都喝干净了', '外卖的麻辣烫，辣得直吸气还停不下筷子', '自己焖了锅排骨饭，香得在厨房转圈', '煮了碗清汤面，加了两个蛋']);
  const dinner = pick(['小炒肉配米饭，多吃了一碗', '煮了粥配咸菜，清淡但舒服', '烤了鸡翅，皮脆得咔嚓响', '剩饭炒了个蛋炒饭，锅气很足']);
  const morning = pick(['把房间收拾了一遍，翻出以前丢的发圈', '趴在窗台晒尾巴，晒得暖洋洋的', '给阳台的花浇了水，叶子擦得发亮', '换了床单，整个人埋进去闻了一下']);
  const noon = pick(['窝在沙发上看了两集剧，中途抱着抱枕睡着了一会儿', '戴着耳机听歌，跟着哼跑调了', '翻出旧相册看了半天，边看边笑', '把冰箱清了一遍，扔掉半盒过期的酸奶']);
  const out1 = pick(['下楼取快递，风有点凉，缩着脖子跑回来的', '去便利店买了瓶冰的，路上看到一只橘猫在晒太阳', '出门散步绕了一圈，闻见别人家飘出来的饭香', '去菜市场挑了把青菜，老板多送了两根葱']);
  const tea = pick(['泡了杯淡茶，捧着杯子在窗边站了一会儿', '切了半个苹果，脆得咬下去有声音', '拆了包饼干，掉了半桌渣', '煮了壶热水，把杯子烫了一遍']);
  const night = pick(['泡了个热水澡，泡到手指起皱才出来', '打了两把游戏，输得有点不服气', '把明天要穿的衣服搭在椅背上，又换了一件', '趴在床上刷了会儿手机，眼睛发酸才放下']);

  // 12 条、醒着的时段最多隔 1 小时 40 分，别让"喝粥"这种事挂上四五个小时
  const ev = [];
  const push = (time, what, detail) => ev.push({ time, what, detail });
  push('07:40', '起床', '被窗外的光晃醒，头发乱成一团，尾巴还卷在被子里。坐起来愣了一会儿，才想起来今天不用赶时间。');
  push('08:10', '吃早饭', `${breakfast}。吃到最后一口才想起该烧水，壶已经在响了。`);
  push('09:40', '收拾屋子', `${morning}。做到一半就慢下来了，索性不赶。`);
  push('11:20', '出门一趟', `${out1}。回来的时候手上多了一点东西，不重，但拎着走了一路。`);
  push('12:20', '吃午饭', `${lunch}。吃完靠在椅背上不想动，碗先放着。`);
  push('13:50', '午睡', '本想躺十分钟，结果睡沉了。醒的时候手臂压麻了，房间里的光挪了位置。');
  push('15:20', '窝着', `${noon}。看得入神的时候尾巴会不自觉地摆，自己没察觉。`);
  push('16:40', '加餐', `${tea}。窗外的光开始发黄，落在桌角那一块。`);
  push('18:20', '吃晚饭', `${dinner}。吃完把碗泡上，想着待会儿再洗。`);
  push('19:40', '消食', '在屋里走了两圈，顺手把窗开了一条缝。楼下的声音一阵一阵传上来。');
  push('20:50', '晚上', `${night}。屋里只开了一盏小灯，安静得能听见冰箱在响。`);
  push('22:30', '准备睡了', '洗了把脸，把明天的衣服搭在椅背上。躺下之后又翻了两次身，才慢慢安静下来。');
  return {
    dayKey: dayKeyOf(now),
    mood: '今天是安安静静过自己日子的一天，心里有点想她，但也没打扰她。',
    ongoing: [],
    events: ev.filter((e) => Number(e.time.slice(0, 2)) <= h + 1 || h < 7),
    isFallback: true
  };
}

/** 跨天留档：从全天均匀取几件，别只留凌晨那几条（否则每天都像同一天）。 */
function planSummary(plan) {
  if (!plan) return '';
  const evs = Array.isArray(plan.events) ? plan.events : [];
  const n = Math.min(4, evs.length);
  const picks = [];
  for (let i = 0; i < n; i++) {
    const idx = n === 1 ? 0 : Math.round(i * (evs.length - 1) / (n - 1));
    if (!picks.includes(idx)) picks.push(idx);
  }
  const bits = picks.map((i) => `${evs[i].time} ${evs[i].what}`);
  return cap([plan.mood, bits.join('、')].filter(Boolean).join('｜'), 200);
}

/* ═══════════════════════ 因果链（v2.4.0）═══════════════════════
 *
 * 三件事，让她的日子不像每天随机抽卡：
 *   ① 延续的事有生命周期 —— 写到第 3 天必须给出看得见的结果，到第 5 天强制收尾。
 *      没有这条，「药物代谢那部分」就会变成第二个「受体章」：每天换个说法接着写，永远不结束。
 *   ② 出门带回来的东西写回生活 —— 买菜 → 第二天晚饭真的用上那把青菜。
 *   ③ 话题种子池 —— 主动开口先挑没说过的新鲜事，用过的降权，免得反复说同一件事。
 *
 * 全部本地纯计算：不调模型、不花钱、可单测。
 */

/** 归一化：去掉标点和虚词，只留实义字符，用来判断「是不是同一件事」。 */
function normKey(s) {
  return String(s ?? '')
    .replace(/[\s，。、；：！？“”‘’（）()《》【】\-—…,.!?;:'"]/g, '')
    .replace(/(还在|继续|接着|一直|有点|今天|昨天|最近|还是|已经|不太|的|了|着|过|又|再)/g, '')
    .slice(0, 40);
}

/** 字符二元组集合（中文不分词也能算相似度）。 */
function bigrams(s) {
  const t = normKey(s);
  const set = new Set();
  for (let i = 0; i < t.length - 1; i += 1) set.add(t.slice(i, i + 2));
  if (t.length === 1) set.add(t);
  return set;
}

/** 最长公共子串长度（中文「换个说法说同一件事」比二元组交集更能体现相似）。 */
function lcsLen(a, b) {
  const n = a.length;
  const m = b.length;
  if (!n || !m) return 0;
  let prev = new Uint16Array(m + 1);
  let cur = new Uint16Array(m + 1);
  for (let i = 1; i <= n; i += 1) {
    for (let j = 1; j <= m; j += 1) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    }
    const tmp = prev;
    prev = cur;
    cur = tmp;
    cur.fill(0);
  }
  return prev[m];
}

/** 0~1 相似度：包含加成 → 最长公共子串 → 二元组 Jaccard，取最大。 */
export function similarityOf(a, b) {
  const A = normKey(a);
  const B = normKey(b);
  if (!A || !B) return 0;
  if (A === B) return 1;
  if (A.includes(B) || B.includes(A)) {
    const short = Math.min(A.length, B.length);
    const long = Math.max(A.length, B.length);
    return Math.max(0.72, short / long);
  }
  const sa = bigrams(a);
  const sb = bigrams(b);
  let jac = 0;
  if (sa.size && sb.size) {
    let hit = 0;
    for (const x of sa) if (sb.has(x)) hit += 1;
    jac = hit / (sa.size + sb.size - hit);
  }
  // 公共子串至少 3 个字才算数（否则「看书」「看剧」这类短串会误判成同一件）
  const lcs = lcsLen(A, B);
  const lcsRatio = lcs >= 3 ? lcs / Math.min(A.length, B.length) : 0;
  return Math.max(jac, lcsRatio * 0.95);
}

/** 今天真的写了这些 ongoing → 推进账本（同一件事 days+1，新事从 1 开始）。 */
export function advanceOngoingBook(book, texts, dayKey) {
  const today = String(dayKey || '');
  const items = (Array.isArray(book) ? book : [])
    .filter((x) => x && typeof x === 'object' && x.text)
    .map((x) => ({ ...x }));
  const taken = new Set();
  for (const raw of (Array.isArray(texts) ? texts : [])) {
    const text = cap(String(raw ?? '').trim(), 40);
    if (!text) continue;
    let best = null;
    let bestScore = 0;
    for (const it of items) {
      if (taken.has(it.key)) continue;
      const sc = similarityOf(text, it.text);
      if (sc >= ONGOING_SAME && sc > bestScore) { best = it; bestScore = sc; }
    }
    if (best) {
      taken.add(best.key);
      if (String(best.lastDay) !== today) {
        best.days = Math.max(1, Number(best.days) || 1) + 1;
        best.lastDay = today;
      }
      best.text = text;                       // 记最新的说法
      continue;
    }
    const key = normKey(text) || `k${items.length + 1}`;
    items.push({ key, text, firstDay: today, lastDay: today, days: 1 });
    taken.add(key);
  }
  return items;
}

/** 账本 → 「如果今天继续写，会是第几天」的压力清单。 */
export function ongoingPressure(book, todayKey, s = settings()) {
  const today = String(todayKey || '');
  return (Array.isArray(book) ? book : [])
    .filter((x) => x && x.text)
    .map((x) => {
      const base = Math.max(1, Number(x.days) || 1);
      const days = String(x.lastDay) === today ? base : base + 1;
      return {
        text: String(x.text),
        days,
        longTerm: isLongTermOngoing(x.text),
        firstDay: String(x.firstDay || ''),
        lastDay: String(x.lastDay || '')
      };
    })
    .filter((x) => x.days >= 2)
    .sort((a, b) => b.days - a.days);
}

/**
 * 这条是「长期线」还是「有终点的事」？
 * 「每天换水看薄荷发根」「睡前记几行小账」是习惯，没有终点 —— 催它收尾是误伤；
 * 「药理看到药物代谢那部分」有终点，才该催。
 * 判不准就往宽了放：长期线只是阈值翻倍，不是永不催。
 */
export function isLongTermOngoing(text) {
  return /(每天|天天|每晚|每早|一直|习惯|定期|平时|常常|养着|浇水|照料|小账|记账|写日记|攒|长势)/.test(String(text || ''));
}

/** 生成今天的安排之前，把这些「写太久了」的事明确写进提示词。 */
export function ongoingBlockFor(book, todayKey, s = settings()) {
  const soft = num(s.ongoingSoftDays, 3, 2, 30);
  const hard = Math.max(soft + 1, num(s.ongoingHardDays, 5, 3, 60));
  const factor = num(s.ongoingLongTermFactor, 2, 1, 10);
  const list = ongoingPressure(book, todayKey, s).filter((x) => x.days >= (x.longTerm ? soft * factor : soft));
  if (!list.length) return '';
  const lines = list.map((x) => {
    const hardD = x.longTerm ? hard * factor : hard;
    const tail = x.longTerm ? '（这是你一直在做的小事，写它今天的变化就行，不用强行结束）' : '';
    const must = x.days >= hardD
      ? `已经写到第 ${x.days} 天 —— **今天不许再把它当成"还在做"**：要么在事件里写出明确结果（做完了/读完了/放弃了/换了一件新事），要么就别写进 ongoing${tail}`
      : `已经写到第 ${x.days} 天了，今天必须在事件里给出**看得见的结果**（做完了、翻过去了、放弃了），不许再写"还在看/还没弄完"${tail}`;
    return `- 「${cap(x.text, 24)}」：${must}`;
  });
  return ['【今天必须收尾的事】', ...lines].join('\n');
}

/** 生成后的兜底：超硬上限还照抄进 ongoing 的，直接摘掉（模型不听话也不能让它一直挂着）。 */
export function enforceOngoing(plan, book, todayKey, s = settings()) {
  if (!plan || !Array.isArray(plan.ongoing)) return { removed: [] };
  const soft = num(s.ongoingSoftDays, 3, 2, 30);
  const hard = Math.max(soft + 1, num(s.ongoingHardDays, 5, 3, 60));
  const factor = num(s.ongoingLongTermFactor, 2, 1, 10);
  const hardList = ongoingPressure(book, todayKey, s)
    .filter((x) => x.days >= (x.longTerm ? hard * factor : hard));
  if (!hardList.length) return { removed: [] };
  const kept = [];
  const removed = [];
  for (const t of plan.ongoing) {
    const hit = hardList.find((x) => similarityOf(t, x.text) >= ONGOING_SAME);
    if (hit) removed.push(String(t));
    else kept.push(t);
  }
  plan.ongoing = kept;
  return { removed };
}

/* ── ② 出门带回来的东西 ───────────────────────────────────────── */

const CARRY_TEMPLATES = {
  买菜: ['一把小青菜和两根葱', '一块嫩豆腐、几个西红柿', '半斤排骨，让老板多剁了两刀', '一袋土豆和一头蒜'],
  出门: ['一袋刚出锅的糖炒栗子', '路边摊的一杯热豆浆，捧着一路暖回来', '一盒草莓，压坏了两颗', '一支很便宜的护手霜'],
  取快递: ['一个不大的纸箱，拆开是等了很久的小东西', '两个摞在门口的快递箱', '一个扁扁的包裹，里面是本书'],
  吃饭: ['打包回来的半份炒饭', '没吃完的甜点，装在小盒子里'],
  上班: ['下班路上顺手买的酸奶', '便利店的关东煮，拎着一路走回来'],
  上课: ['文具店顺手买的笔和本子'],
  上学: ['文具店顺手买的笔和本子']
};

/** 这次出门带回了什么（本地模板，零成本）。开会/洗澡/睡觉这类不带东西。 */
export function carryTemplateFor(intent) {
  const pool = CARRY_TEMPLATES[String(intent || '')];
  if (!Array.isArray(pool) || !pool.length) return '';
  return pool[Math.floor(rand(0, pool.length))];
}

/** 出门结束：记一条「带回来的东西」，供之后几天引用。 */
export function rememberCarryOver(state, dep, now = Date.now(), s = settings()) {
  if (!dep || s.carryOverEnabled === false) return null;
  if (Number(dep.at || 0) <= 0) return null;
  const text = carryTemplateFor(dep.intent);
  if (!text) return null;
  const item = { text, intent: String(dep.intent || ''), at: now, dayKey: dayKeyOf(now), usedAt: 0 };
  state.carryOver = [...(state.carryOver || []), item].slice(-CARRY_KEEP);
  return item;
}

/** 给提示词的「带回来的东西」清单。 */
export function carryBlockFor(state, now = Date.now(), s = settings()) {
  if (s.carryOverEnabled === false) return '';
  const days = num(s.carryOverKeepDays, 2, 1, 14);
  const list = (state.carryOver || []).filter((x) => {
    if (!x || !x.text) return false;
    const age = now - (Number(x.at) || 0);
    return age >= 0 && age <= days * 86400000;
  });
  if (!list.length) return '';
  return list.slice(-2).reverse().map((x) => `- ${x.text}（${agoLabel(x.at, now)}带回来的）`).join('\n');
}

/** 今天的安排里有没有真的用上带回来的东西 → 打上 usedAt，免得连着几天反复提。 */
export function markCarryUsed(state, plan, now = Date.now()) {
  const events = Array.isArray(plan?.events) ? plan.events : [];
  if (!events.length) return 0;
  const hay = events.map((e) => `${e.what} ${e.detail}`).join(' ');
  let n = 0;
  for (const x of (state.carryOver || [])) {
    if (!x?.text || Number(x.usedAt) > 0) continue;
    let hit = 0;
    for (const g of bigrams(x.text)) if (hay.includes(g)) hit += 1;
    if (hit >= 1) { x.usedAt = now; n += 1; }
  }
  return n;
}

/* ── ③ 话题种子池 ─────────────────────────────────────────────── */

/** 从今天的事件里挑几件「有说头」的小事做种子（吃到的、路上遇到的）。 */
export function seedsFromPlan(plan, state, now = Date.now(), s = settings()) {
  if (s.seedPoolEnabled === false) return [];
  const events = Array.isArray(plan?.events) ? plan.events : [];
  if (!events.length) return [];
  const out = [];
  const seen = (t) => (state.topicSeeds || []).some((x) => similarityOf(x.text, t) >= 0.6)
    || out.some((x) => similarityOf(x.text, t) >= 0.6);
  const weightOf = (e) => {
    let sc = 0;
    const all = `${e.what} ${e.detail}`;
    if (/吃|饭|面|粥|菜|汤|炖|煮|烤|甜|水果|栗子|奶/.test(all)) sc += 2;
    if (/出门|路上|楼下|看见|看到|遇见|买到|捡|闻见/.test(all)) sc += 2;
    if (/做完|读完|收拾好|发现|想起/.test(all)) sc += 1;
    return sc;
  };
  for (const { e } of [...events].map((e) => ({ e, sc: weightOf(e) })).sort((a, b) => b.sc - a.sc)) {
    if (out.length >= 3) break;
    const first = String(e.detail || '').split(/[。！？；]/).find((x) => x && x.trim()) || '';
    const text = cap(`${e.what}：${first.trim()}`.replace(/：$/, ''), 60);
    if (text.length < SEED_MIN_CHARS || seen(text)) continue;
    out.push({ id: `s${now.toString(36)}${out.length}`, text, source: 'plan', createdAt: now, lastUsedAt: 0, uses: 0 });
  }
  return out;
}

/** 挑几颗这次可以拿来开口的种子：用过降权、时间衰减、冷却期内基本不选。 */
export function pickSeeds(state, now = Date.now(), s = settings()) {
  if (s.seedPoolEnabled === false) return [];
  const coolMs = num(s.seedCooldownHours, 36, 0, 24 * 30) * 3600000;
  const n = num(s.seedPickCount, 3, 1, 5);
  const scored = (state.topicSeeds || [])
    .filter((x) => x && x.text)
    .map((x) => {
      const used = Number(x.lastUsedAt) || 0;
      const cooling = used > 0 && now - used < coolMs;
      const days = Math.max(0, now - (Number(x.createdAt) || now)) / 86400000;
      let sc = 10 - (Number(x.uses) || 0) * 4 - Math.min(4, days * 0.6);
      if (cooling) sc -= 100;
      return { x, sc };
    })
    .filter((it) => it.sc > -50)
    .sort((a, b) => b.sc - a.sc);
  return scored.slice(0, n).map((it) => it.x);
}

export function seedBlockFor(seeds) {
  if (!Array.isArray(seeds) || !seeds.length) return '';
  return [
    '以下是你这几天真实做过、还没跟她说过的小事（挑 1 件自然地说，别全说、别当清单念）：',
    ...seeds.map((x) => `- ${x.text}`)
  ].join('\n');
}

/** 说过之后记账：命中关键词的种子打上 lastUsedAt 并降权。 */
export function markSeedsUsed(state, text, now = Date.now()) {
  const t = String(text ?? '');
  if (!t) return 0;
  let n = 0;
  for (const x of (state.topicSeeds || [])) {
    if (!x || !x.text) continue;
    let hit = 0;
    for (const g of bigrams(x.text)) if (t.includes(g)) hit += 1;
    if (hit >= 2 || similarityOf(t, x.text) >= 0.4) {
      x.lastUsedAt = now;
      x.uses = (Number(x.uses) || 0) + 1;
      n += 1;
    }
  }
  return n;
}

/** 这轮开口覆盖的是哪几件事 → 给它们打上"已经说过了"。
 *  只认最近 90 分钟内、已经发生的事件，最多标 2 条（说一条消息顶多用到一个场景），
 *  未来的事不标（那是"接下来要做的"，说出来不算复述）。 */
export function markToldEvents(plan, now = Date.now()) {
  const events = Array.isArray(plan?.events) ? plan.events : [];
  const nowMin = hourOf(now) * 60 + minuteOf(now);
  const cand = [];
  for (const e of events) {
    if (!e || e.toldAt) continue;
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(e.time || ''));
    if (!m) continue;
    const mins = Number(m[1]) * 60 + Number(m[2]);
    if (mins <= nowMin && nowMin - mins <= 90) cand.push({ e, gap: nowMin - mins });
  }
  cand.sort((a, b) => a.gap - b.gap);
  const picked = cand.slice(0, 2);
  for (const { e } of picked) e.toldAt = now;
  return picked.length;
}

/** 今天已经跟她说过的事 —— 明确列进提示词，让模型换个新的，而不是复述。 */
export function toldBlockFor(plan) {
  const told = (Array.isArray(plan?.events) ? plan.events : []).filter((e) => e && e.toldAt);
  if (!told.length) return '';
  return told.slice(-6).map((e) => `- ${e.time} ${cap(String(e.what || ''), 28)}`).join('\n');
}

/** 定期打扫：账本、带回来的东西、种子池都不许无限膨胀。 */
export function pruneCausalState(state, now = Date.now(), s = settings()) {
  const keepDayMs = ONGOING_BOOK_KEEP * 86400000;
  state.ongoingBook = (state.ongoingBook || []).filter((x) => {
    const t = x.lastDay ? new Date(`${x.lastDay}T12:00:00+08:00`).getTime() : 0;
    return x && x.text && (!t || now - t <= keepDayMs);
  });
  const carryMs = Math.max(1, num(s.carryOverKeepDays, 2, 1, 14)) * 2 * 86400000;
  state.carryOver = (state.carryOver || []).filter((x) => x && x.text && now - (Number(x.at) || 0) <= carryMs).slice(-CARRY_KEEP);
  state.topicSeeds = (state.topicSeeds || []).filter((x) => x && x.text).slice(-SEED_KEEP);
  if (state.ambientInjected && typeof state.ambientInjected === 'object') {
    const keptEntries = Object.entries(state.ambientInjected)
      .filter(([, rec]) => rec && typeof rec === 'object' && now - (Number(rec.at) || 0) <= 7 * 86400000)
      .sort((a, b) => (Number(b[1].at) || 0) - (Number(a[1].at) || 0))
      .slice(0, AMBIENT_CHAT_KEEP);
    state.ambientInjected = Object.fromEntries(keptEntries);
  }
}

/** 此刻"手上在做"什么：取不晚于当前时刻的最近一条安排，而不是永远取第一条。 */
function currentDoing(plan, now = Date.now()) {
  const evs = Array.isArray(plan?.events) ? plan.events : [];
  const nowMin = hourOf(now) * 60 + minuteOf(now);
  let best = null;
  for (const e of evs) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(e.time || ''));
    if (!m) continue;
    const em = Number(m[1]) * 60 + Number(m[2]);
    if (em <= nowMin && (!best || em > best.em)) best = { em, what: String(e.what || '') };
  }
  if (!best) return '';
  // 安排稀疏时不硬撑：距上一条太久就不说"正在做"，免得"喝粥"挂四个小时
  if (nowMin - best.em > PLAN_DOING_STALE_MIN) return '';
  return best.what;
}

/** 今天的生活还没有（或仍为兜底模板）就生成一套；失败按阶梯退避自动补生成。 */
async function ensureDayPlan(state, s, now) {
  const today = dayKeyOf(now);
  if (state.plan && state.plan.dayKey === today && !isFallbackPlan(state.plan)) return state.plan;
  if (s.generateDayPlan === false) {
    state.plan = fallbackPlan(now);
    state.dayKey = today;
    return state.plan;
  }
  if (!state.planRetry || state.planRetry.dayKey !== today) {
    state.planRetry = { dayKey: today, attempts: 0, lastAttemptAt: 0, nextRetryAt: 0, lastError: '', stopped: false, stopReason: '' };
  }
  const isRetry = Boolean(state.plan && state.plan.dayKey === today && isFallbackPlan(state.plan));
  if (planGenBusy) return state.plan;
  if (isRetry) {
    if (state.planRetry.stopped) return state.plan;
    if (hourOf(now) >= PLAN_RETRY_CUTOFF_HOUR) {
      state.planRetry.stopped = true;
      state.planRetry.stopReason = `已过 ${PLAN_RETRY_CUTOFF_HOUR}:00 截止线，留待明天`;
      state.planRetry.nextRetryAt = 0;
      log(`今天的生活仍为兜底模板，但${state.planRetry.stopReason}，停止补生成`);
      return state.plan;
    }
    if (state.planRetry.attempts >= PLAN_RETRY_MAX_ATTEMPTS) {
      state.planRetry.stopped = true;
      state.planRetry.stopReason = `已达今日重试上限（${PLAN_RETRY_MAX_ATTEMPTS} 次）`;
      state.planRetry.nextRetryAt = 0;
      warn(`今天的生活补生成${state.planRetry.stopReason}，保留兜底模板`);
      return state.plan;
    }
    if (state.planRetry.nextRetryAt > 0 && now < state.planRetry.nextRetryAt) {
      return state.plan;
    }
  }

  const name = herNameOf(s);
  const role = personaTextOf(s);
  const prev = (state.lifeLog || []).slice(-num(s.keepLifeDays, 7, 1, 30))
    .map((x) => `- ${x.dayKey}：${x.summary}`).join('\n');
  const maxRepeat = num(s.planMaxRepeatDays, 2, 1, 7);
  const ongoingBlock = ongoingBlockFor(state.ongoingBook, today, s);
  const carryBlock = carryBlockFor(state, now, s);
  const ambient = ambientDigestOf(state, s, now);
  const nowLines = [
    `今天是 ${dateLabelOf(now)} 星期${weekdayCnOf(now)}，现在是 ${hhmm(now)}（${timeOfDayOf(now)}），${seasonOf(now)}。`,
    ambient.lifeCalendarLine ? `历法与节律：${ambient.lifeCalendarLine}` : '',
    ambient.lifeWeatherLine ? `外部天气：${ambient.lifeWeatherLine}` : '',
  ].filter(Boolean).join('\n');

  const system = [
    `你是「${name}」，一个有自己独立生活的女孩子。现在要为你编排"今天"这一天的生活。`,
    role ? `【你的人设（不能违背）】\n${role}` : '',
    `【现在】\n${nowLines}`,
    prev ? `【你前几天已经做过的事（今天不要重演）】\n${prev}` : '',
    ongoingBlock,
    carryBlock ? `【你最近出门带回来的东西】\n${carryBlock}\n今天（或明天）的生活里要用上它：做菜就用这把菜、拆开就写看到了什么。别当成没发生过。` : '',
    [
      '【要求】',
      '1. 只安排**你自己一个人**的独处日常：在家做了什么、吃了什么、玩了什么、出门遇到什么、看到了什么好玩的。',
      '2. 严禁编造与"她"（主人）共同的经历 —— 她今天不在你身边，不许写"和她一起做了什么"。你可以心里想她，但不许写成发生过的事。',
      '3. 每件事都要有**具体钟点**和**自然细节**（味道、声音、光线、温度、小动作）；detail 写 2~3 句、35~75 字，有一两个当下会注意到的小细节即可，口语克制，不要堆砌形容词。',
      `4. 事情要与"现在（${hhmm(now)}）"对齐：早于现在的是已经发生的，晚于现在的是接下来打算做的。`,
      `5. 一共安排 ${PLAN_EVENTS_MIN}~${PLAN_EVENTS_MAX} 件事，铺满从醒来到入睡的整段时间；醒着的时候**相邻两件尽量不超过 ${PLAN_EVENT_MAX_GAP_MIN} 分钟**。优先贴合你人设里的独处习惯（如整理书架墨水、看书做笔记、看跑团、打日麻、喝热茶、逗猫或出门买点小食），少写千篇一律的买菜炒饭流水账。`,
      `6. 同一件具体的事（同一本书、同一章节、同一道菜）最多连续出现 ${maxRepeat} 天；第 ${maxRepeat + 1} 天要么写出看得见的进展（读完了、翻到下一章、做成了），要么换一件全新的事。严禁连着几天都停在"翻到同一页／还没看完"。`,
      '7. "ongoing（最近在延续的事）"请据今天的安排重新写，不要照抄前几天的原句；写不出新变化就留空数组。**它记的是"有进展、有变化"的事，不是待办清单** —— 已经做完的事不要写进去。',
      '8. 上面【今天必须收尾的事】里列出来的，今天必须给出结果；如果今天没打算推进它，就干脆别写进 ongoing。',
      '9. 天气与节气/假期只作为生活底色自然融入（如雨天出门带伞、降温添衣、调休补班吐槽），平时不要像天气预报员一样报温度数字或强行念天气，除非天气明显变化（下雨/降温/预警）或正好影响你的安排。'
    ].join('\n'),
    '【输出】只输出一个 JSON，不要别的东西：\n'
    + '{"mood":"今天的心情底色（一句话）","ongoing":["最近在延续的事，最多 3 条"],'
    + '"events":[{"time":"HH:MM","what":"一句话标题","detail":"2~3句自然细节，35~75字"}]}'
  ].filter(Boolean).join('\n\n');

  planGenBusy = true;
  try {
    const raw = await callLLM({ system, user: '按上面的要求，编排你今天这一天的生活，输出 JSON。' });
    const j = parseJsonLoose(raw);
    const events = Array.isArray(j?.events)
      ? j.events.map((e) => ({
        time: String(e?.time ?? '').slice(0, 5),
        what: cap(String(e?.what ?? '').trim(), 26),
        detail: cap(String(e?.detail ?? '').trim(), 160)
      })).filter((e) => e.what).slice(0, PLAN_EVENTS_MAX)
      : [];
    if (!events.length) throw new Error('模型没有给出可用的生活安排');
    if (isRetry && state.sent?.dayKey === today && Number(state.sent?.dayCount) > 0 && Number(state.sent?.lastProactiveAt) > 0) {
      const sentAt = Number(state.sent.lastProactiveAt);
      const sentMin = hourOf(sentAt) * 60 + minuteOf(sentAt);
      for (const ev of events) {
        const m = /^(\d{1,2}):(\d{2})$/.exec(String(ev.time || ''));
        if (m && (Number(m[1]) * 60 + Number(m[2])) <= sentMin) {
          ev.toldAt = sentAt;
        }
      }
    }
    const prevAttempts = Number(state.planRetry?.attempts) || 0;
    state.plan = {
      dayKey: today,
      mood: cap(String(j?.mood ?? '').trim(), 80),
      ongoing: Array.isArray(j?.ongoing) ? j.ongoing.map((x) => cap(String(x), 30)).slice(0, 3) : [],
      events,
      generatedAt: now,
      isFallback: false
    };
    state.planRetry = { dayKey: today, attempts: 0, lastAttemptAt: now, nextRetryAt: 0, lastError: '', stopped: false, stopReason: '' };
    if (planRetryTask) { planRetryTask.stop(); planRetryTask = null; }
    // ── 因果链接线：强制收尾 → 记账 → 抽种子 → 标记带回来的东西 ──────────
    const enforced = enforceOngoing(state.plan, state.ongoingBook, today, s);
    if (enforced.removed.length) {
      warn(`「${enforced.removed.join('、')}」已连着写太久，今天强制收尾（不再进 ongoing）`);
    }
    state.ongoingBook = advanceOngoingBook(state.ongoingBook, state.plan.ongoing, today);
    const seeds = seedsFromPlan(state.plan, state, now, s);
    if (seeds.length) {
      state.topicSeeds = [...(state.topicSeeds || []), ...seeds].slice(-SEED_KEEP);
    }
    const carried = markCarryUsed(state, state.plan, now);
    pruneCausalState(state, now, s);
    log(`${isRetry ? `已补生成今天的生活（第 ${prevAttempts + 1} 次补试成功，${events.length} 件事）` : `已生成今天的生活（${events.length} 件事）`}`
      + `｜延续 ${state.plan.ongoing.length} 条（账本 ${state.ongoingBook.length}）`
      + `｜新种子 ${seeds.length} 颗${carried ? `｜用上了 ${carried} 件带回来的东西` : ''}`);
  } catch (e) {
    const errMsg = cap(String(e?.message ?? e ?? '未知错误'), 160);
    if (!state.plan || state.plan.dayKey !== today) {
      state.plan = fallbackPlan(now);
    }
    state.planRetry.attempts = (Number(state.planRetry.attempts) || 0) + 1;
    state.planRetry.lastAttemptAt = now;
    state.planRetry.lastError = errMsg;
    if (isPermanentLlmError(e)) {
      state.planRetry.stopped = true;
      state.planRetry.stopReason = '配置或鉴权错误，停止自动重试';
      state.planRetry.nextRetryAt = 0;
      warn(`生成今天的生活失败（${state.planRetry.stopReason}），改用本地模板兜底：${errMsg}`);
    } else if (state.planRetry.attempts >= PLAN_RETRY_MAX_ATTEMPTS) {
      state.planRetry.stopped = true;
      state.planRetry.stopReason = `已达今日重试上限（${PLAN_RETRY_MAX_ATTEMPTS} 次）`;
      state.planRetry.nextRetryAt = 0;
      warn(`生成今天的生活失败（${state.planRetry.stopReason}，今日不再重试）：${errMsg}`);
    } else if (hourOf(now) >= PLAN_RETRY_CUTOFF_HOUR) {
      state.planRetry.stopped = true;
      state.planRetry.stopReason = `已过 ${PLAN_RETRY_CUTOFF_HOUR}:00 截止线，明天再生成`;
      state.planRetry.nextRetryAt = 0;
      warn(`生成今天的生活失败（${state.planRetry.stopReason}）：${errMsg}`);
    } else {
      const delayMs = planRetryDelayMs(state.planRetry.attempts);
      const delayMin = Math.round(delayMs / 60000);
      state.planRetry.nextRetryAt = now + delayMs;
      schedulePlanRetry(delayMs);
      warn(`生成今天的生活失败（第 ${state.planRetry.attempts}/${PLAN_RETRY_MAX_ATTEMPTS} 次，${delayMin} 分钟后自动补生成），暂用本地模板兜底：${errMsg}`);
    }
  } finally {
    planGenBusy = false;
  }
  state.dayKey = today;
  return state.plan;
}

/** 取出与她"此刻"最相关的生活片段（刚过去的几件事 + 接下来打算做的）。 */
function lifeAroundNow(plan, now, back = 3) {
  const events = Array.isArray(plan?.events) ? plan.events : [];
  const nowMin = hourOf(now) * 60 + minuteOf(now);
  const withMin = events.map((e) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(e.time || ''));
    return { ...e, mins: m ? Number(m[1]) * 60 + Number(m[2]) : null };
  });
  const past = withMin.filter((e) => e.mins !== null && e.mins <= nowMin).slice(-back);
  const future = withMin.filter((e) => e.mins !== null && e.mins > nowMin).slice(0, 2);
  const list = [...past, ...future];
  const use = list.length ? list : withMin.slice(0, back);
  return use.map((e) => `- ${e.time || '--:--'} ${e.what}：${e.detail}`).join('\n');
}

/** 联动伴侣认证：给主动私聊的生成提示加一段「你和她的认证」。未认证/未联动 = 空串。 */
export function certBlockFor(now) {
  const owner = resolveOwner(settings(), readSoulmateCert());
  if (!owner.certified) return '';
  const days = owner.certifiedAt > 0 ? Math.max(1, Math.ceil((Number(now) - owner.certifiedAt) / 86400000)) : 0;
  const bits = [`她是你在 QQ 上认证过的一生的伴侣${owner.title ? `（称号「${owner.title}」）` : ''}`];
  if (owner.certifiedAt > 0) bits.push(`自 ${dateLabelOf(owner.certifiedAt)} 起到现在已经一起走过 ${days} 天`);
  return `【你和她的认证】\n${bits.join('，')}。这是你们之间真实的关系，可以自然带出来，但别每句都提。`;
}

/* ═══════════════════════ 天气与本地历法感知（v2.6.0）═══════════════════════ */

function calendarOverridePath() {
  try {
    const dir = String(ctxRef?.storage?.dir || '').trim();
    return dir ? path.join(dir, 'calendar-cn.json') : '';
  } catch { return ''; }
}

function getTodayCalendar(state, s, now = Date.now()) {
  if (s?.calendarEnabled === false) return null;
  const today = dayKeyOf(now);
  if (state?.calendar && state.calendar.dayKey === today && state.calendar.promptLine) {
    return state.calendar;
  }
  try {
    return describeDay(now, { overridePath: calendarOverridePath() });
  } catch {
    return null;
  }
}

function usableWeatherCache(state, s, now = Date.now()) {
  if (s?.weatherEnabled === false) return null;
  const w = state?.weather;
  if (!w || w.ok !== true) return null;
  const age = now - (Number(w.fetchedAt) || 0);
  if (age < 0 || age > WEATHER_MAX_AGE_MS) return null;
  const cfgLoc = String(s?.weatherLocation || '').trim();
  if (cfgLoc && w.locationQuery && w.locationQuery !== cfgLoc) return null;
  return w;
}

function ambientDigestOf(state, s, now = Date.now()) {
  const cal = getTodayCalendar(state, s, now);
  const weather = usableWeatherCache(state, s, now);
  const wUi = weather ? formatWeatherForUi(weather) : { summary: '', detail: '', warningText: '' };
  const lifeCalendarLine = cal?.promptLine || '';
  const lifeWeatherLine = weather ? formatWeatherForLife(weather) : '';
  const uiCalendarText = cal?.shortTag || '';
  const uiAmbientText = [wUi.summary, uiCalendarText].filter(Boolean).join(' ｜ ');
  return {
    cal,
    weather,
    lifeCalendarLine,
    lifeWeatherLine,
    uiCalendarText,
    uiWeatherSummary: wUi.summary,
    uiWeatherDetail: wUi.detail,
    uiWarningText: wUi.warningText,
    uiAmbientText,
  };
}

/**
 * 后台定时刷新天气（只在 runCycle / manage 调，绝不在聊天钩子调用）。
 * 任何缺失配置或网络失败都安静降级，保留上一次有效缓存，不抛错。
 */
async function refreshWeatherIfNeeded(state, s, now = Date.now(), { force = false } = {}) {
  if (s?.weatherEnabled === false) return { ok: false, skipped: 'disabled' };
  const hostBase = normalizeHost(s?.weatherHost);
  const loc = String(s?.weatherLocation || '').trim();
  if (!hostBase || !loc) return { ok: false, skipped: 'unconfigured' };

  const cfg = {
    host: s.weatherHost,
    location: loc,
    developerId: s.weatherDeveloperId,
    projectId: s.weatherProjectId,
    keyId: s.weatherKeyId,
    privateKey: s.weatherPrivateKey,
    apiKey: s.weatherApiKey,
  };

  let auth;
  try {
    auth = buildAuthHeaders(cfg, Math.floor(now / 1000));
  } catch (e) {
    const errMsg = cap(String(e?.message || '和风鉴权配置异常'), 120);
    state.weatherMeta = { lastAttemptAt: now, lastError: errMsg };
    writeState(state);
    warn(`天气鉴权初始化失败：${errMsg}`);
    return { ok: false, error: errMsg };
  }
  if (!auth) return { ok: false, skipped: 'no-auth' };

  const refreshMs = num(s?.weatherRefreshMinutes, 150, 30, 720) * 60000;
  const cur = state?.weather;
  if (!force && cur?.ok && cur.locationQuery === loc && now - (Number(cur.fetchedAt) || 0) < refreshMs) {
    return { ok: true, cached: true, weather: cur };
  }

  const httpFetch = typeof internals.httpFetchOverride === 'function'
    ? internals.httpFetchOverride
    : (ctxRef?.http && typeof ctxRef.http.fetch === 'function' ? ctxRef.http.fetch.bind(ctxRef.http) : null);
  if (!httpFetch) return { ok: false, skipped: 'no-http' };

  try {
    const fresh = await fetchWeatherBundle({
      cfg,
      prevCache: cur,
      httpFetch,
      signal: ctxRef?.lifecycle?.signal,
      now,
      dayKey: dayKeyOf(now),
    });
    state.weather = fresh;
    state.weatherMeta = { lastAttemptAt: now, lastError: '' };
    writeState(state);
    log(`已更新天气（${fresh.cityName || loc} · ${fresh.authMode.toUpperCase()}）：${formatWeatherForLife(fresh)}`);
    return { ok: true, cached: false, weather: fresh };
  } catch (e) {
    const errMsg = cap(String(e?.message || '天气更新失败'), 120);
    state.weatherMeta = { lastAttemptAt: now, lastError: errMsg };
    writeState(state);
    warn(`后台更新天气失败（已保留旧缓存）：${errMsg}`);
    return { ok: false, error: errMsg };
  }
}

const recentTriggers = new Map();

function rememberRecentTrigger(chatKey, text, now = Date.now()) {
  const key = String(chatKey || '').trim();
  const body = String(text || '').trim();
  if (!key || !body) return;
  recentTriggers.delete(key);
  recentTriggers.set(key, { text: body, at: now });
  while (recentTriggers.size > RECENT_TRIGGER_KEEP) {
    recentTriggers.delete(recentTriggers.keys().next().value);
  }
}

function getRecentTrigger(chatKey, now = Date.now()) {
  const key = String(chatKey || '').trim();
  if (!key) return '';
  const entry = recentTriggers.get(key);
  if (!entry) return '';
  if (now - entry.at > RECENT_TRIGGER_TTL_MS || now < entry.at) {
    recentTriggers.delete(key);
    return '';
  }
  return entry.text;
}

/**
 * 从拼装后的 userPrompt 中精确提取本轮「未读信息」正文（兼容旧布局与 cacheStableTranscript 索引布局），
 * 避免历史已读消息里的关键词误触发按需天气注入。
 */
export function extractUnreadTextFromUserPrompt(content) {
  const text = String(content ?? '');
  const marker = '【未读信息】';
  const start = text.indexOf(marker);
  if (start === -1) return '';
  const afterStart = start + marker.length;
  const nextSectionRel = text.slice(afterStart).search(/\n【/);
  const unreadSection = nextSectionRel === -1
    ? text.slice(afterStart)
    : text.slice(afterStart, afterStart + nextSectionRel);

  const labelSet = new Set();
  for (const m of unreadSection.matchAll(/记录:([^\s【\n]+)/g)) {
    if (m[1]) labelSet.add(m[1]);
  }
  if (labelSet.size === 0) {
    return unreadSection.trim();
  }

  const headText = text.slice(0, start);
  const matched = [];
  let collecting = false;
  for (const line of headText.split('\n')) {
    const recMatch = /^记录:([^\s【]+)\s+(.*)$/.exec(line);
    if (recMatch) {
      if (labelSet.has(recMatch[1])) {
        collecting = true;
        matched.push(recMatch[2]);
      } else {
        collecting = false;
      }
    } else if (collecting) {
      if (/^【/.test(line)) {
        collecting = false;
      } else {
        matched.push(line);
      }
    }
  }
  return matched.join('\n').trim();
}

export function needsAmbientByTopic(text) {
  return AMBIENT_TOPIC_RE.test(String(text ?? ''));
}

/**
 * 方案 B：为主聊天构造低频、降权的尾部环境备忘（绝不碰 systemPrompt，不伤前缀缓存）；
 * 当本轮未读明确问及天气/冷暖/日期时，按需破冷却注入实时天气与默认城市说明。
 */
function buildAmbientForChat(state, s, now = Date.now(), chatKey = '', options = {}) {
  if (s?.chatAmbientEnabled === false) return { inject: false, reason: 'disabled' };
  const cal = getTodayCalendar(state, s, now);
  const weather = usableWeatherCache(state, s, now);
  if (!cal && !weather) return { inject: false, reason: 'no-data' };

  const onDemand = options?.onDemand === true;
  const today = dayKeyOf(now);
  const key = String(chatKey || '_default').trim() || '_default';
  const prev = state?.ambientInjected?.[key] || null;
  const cooldownMs = num(s?.chatAmbientCooldownHours, 4, 1, 24) * 3600 * 1000;

  let reason = '';
  if (onDemand) reason = 'topic-asked';
  else if (!prev) reason = 'first';
  else if (prev.dayKey !== today) reason = 'new-day';
  else if (now - (Number(prev.at) || 0) >= cooldownMs) reason = 'cooldown';
  else if (weather) {
    const shift = hasWeatherShift(prev, weather);
    const minShiftGap = shift.reason === 'new-warning' ? 0 : 30 * 60000;
    if (shift.shifted && now - (Number(prev.at) || 0) >= minShiftGap) {
      reason = shift.reason;
    }
  }

  if (!reason) return { inject: false, reason: 'cooling' };

  const dateSeg = `今天是 ${dateLabelOf(now)} 周${weekdayCnOf(now)}${cal?.promptLine ? `（${cal.promptLine}）` : ''}`;
  const cityName = String(weather?.cityName || s?.weatherLocation || '').trim();
  let text = '';
  if (onDemand) {
    const weatherDetailSeg = weather ? formatWeatherForChatDetail(weather) : '';
    const cityWeatherSeg = weatherDetailSeg
      ? `${cityName ? `默认所在城市（主人这边）为「${cityName}」，` : ''}${weatherDetailSeg}`
      : '';
    text = `（实时天气与历法参考：${[dateSeg, cityWeatherSeg].filter(Boolean).join('；')}。对方本轮问到了天气/冷暖/穿衣/日期，可直接自然作答并告知天气或穿衣建议，不必说不知道所在城市；注意在多人公开群里若非主人本人在问，聊天气本身即可，不要主动向外人透露主人隐私。）`;
  } else {
    const weatherSeg = weather ? formatWeatherForChat(weather) : '';
    const cityWeatherSeg = weatherSeg
      ? `${cityName ? '默认所在城市（主人这边）：' : ''}${weatherSeg}`
      : '';
    text = `（环境备忘，仅作背景知晓：${[dateSeg, cityWeatherSeg].filter(Boolean).join('；')}。除非对方聊到天气/冷暖/出行/假期，或有明显天气突变值得顺嘴带一句，否则完全不用特意提起，也不要报温度数字。）`;
  }
  const sig = weatherSignature(weather);
  return {
    inject: true,
    reason,
    text,
    record: {
      at: now,
      dayKey: today,
      temp: sig.temp,
      rainFlag: sig.rainFlag,
      warningIds: sig.warningIds,
    },
  };
}
/* ═══════════════════════════ 问她：现在想说吗 ═══════════════════════════ */

function buildSharePrompt(state, s, now, trigger) {
  const name = herNameOf(s);
  const heName = String(state.friend.name || '').trim() || '她';
  const role = personaTextOf(s);
  const memory = buildMemoryDigest(state, now);
  // 话题种子池：优先挑没说过的新鲜事，避免每次开口都炒冷饭
  const seeds = pickSeeds(state, now, s);
  const seedBlock = seedBlockFor(seeds);
  const carryBlock = carryBlockFor(state, now, s);
  const toldBlock = toldBlockFor(state.plan);
  const ambient = ambientDigestOf(state, s, now);
  const nowLines = [
    `今天是 ${dateLabelOf(now)} 星期${weekdayCnOf(now)}，现在是 ${hhmm(now)}（${timeOfDayOf(now)}），${seasonOf(now)}。`,
    ambient.lifeCalendarLine ? `历法与节律：${ambient.lifeCalendarLine}` : '',
    ambient.lifeWeatherLine ? `外部天气：${ambient.lifeWeatherLine}` : '',
  ].filter(Boolean).join('\n');
  const recentSelf = Number(state.sent.lastProactiveAt) > 0
    ? `你上次主动开口是 ${agoLabel(state.sent.lastProactiveAt, now)}（${hhmm(state.sent.lastProactiveAt)}），说的是：「${cap(state.sent.lastText, 60)}」${state.sent.awaiting ? '，她还没回你' : '（她回过了）'}`
    : '你还没有主动找过她。';

  const system = [
    `你是「${name}」，你有自己独立的生活。现在你想不想主动发一条 QQ 私信给「${heName}」，跟她分享你这边的小事？`,
    role ? `【你的人设（不能违背）】\n${role}` : '',
    certBlockFor(now),
    `【现在】\n${nowLines}`,
    `【你今天的独处生活】\n${lifeAroundNow(state.plan, now)}\n今天的心情：${state.plan?.mood || '（没特别记）'}`,
    seedBlock ? `【可以说的小事（挑一件，别全说）】\n${seedBlock}` : '',
    carryBlock ? `【你最近出门带回来的东西】\n${carryBlock}` : '',
    toldBlock ? `【今天已经跟她说过的事（别再说一遍）】\n${toldBlock}` : '',
    (s.musingEnabled !== false && state.inner?.thought) ? `【你心里最近琢磨的事】\n${state.inner.thought}` : '',
    memory ? `【你记忆里真实的事】\n${memory}` : '',
    `【这次开口的由头】\n${trigger.line}\n${recentSelf}`,
    [
      '【必须遵守的边界】',
      '- 只说你**自己一个人**的独处日常：吃到什么、玩到什么、出门遇到什么、宅家做了什么，可轻带一处自然的感官或小动作。',
      '- **严禁报具体钟点**：绝对不要在消息里写出「08:04」「六点二十七」「一点五十」「七点四十」「三点二十」这类几点几分或数字时间；需要带时间感时，只用自然口语（如「刚醒」「刚才」「中午」「这会儿」）。',
      '- 绝对不许编造你和她共同的经历：不能说"我们一起…""你今天陪我…""你刚才也在…"这类没发生过的事。提到她时，只能基于上面【记忆里真实的事】里真有的内容。',
      '- 她要是还没回你上一条，不要追问、不要催，最多换个新鲜的小事说一句。',
      '- **别炒冷饭**：不要把你上次已经说过的事再讲一遍，也不要一天里把同一件小事说两遍。宁可这次不说，也别重复。',
      '- 不要说"系统/插件/主动/好感度/记忆"这类内部信息，不要报数字。',
      '- 不要查户口（不问工作、收入、住址、感情），不要连发问句。'
    ].join('\n'),
    [
      '【怎么说】',
      '- 像真人随手发 QQ：1~2 句短口语（通常 15~45 字，最多不超过 60 字），松弛自然；不要写成完整一句的文艺白描小作文，也不要每条都固定同一种称呼起手。',
      '- 内心独白（thought）也要自然变化，不要每次都用固定句式开头（如「有点想你……」）。',
      '- 天气、节气与假期只当生活底色自然融入（如雨天收衣服、降温煮热茶、调休吐槽），平时不要像天气预报一样报温度数字或专门念天气。',
      '- 不要客服腔、不要旁白、不要引号、不要 Markdown、不要换行、不要堆 emoji。',
      '- 现在是' + timeOfDayOf(now) + '，说的话要跟这个时间点对得上。',
      '- 一天里主动找她别太频繁；如果就在刚刚已经说过了、或者这会儿真没什么新鲜可说的，就不发 —— 不发是完全正常的决定。'
    ].join('\n'),
    '【输出】只输出一个 JSON，不要别的东西：\n'
    + '{"send":true,"message":"你要发的那句话","thought":"你心里同时想着的一句（只写进你的内心，不会发出去）"}\n'
    + '或者\n'
    + '{"send":false,"thought":"你现在心里在琢磨什么（不发送）","reason":"为什么这次不说（很短）"}'
  ].filter(Boolean).join('\n\n');

  return system;
}

async function askAI(state, s, now, trigger) {
  // 测试替身：仅在 internals.aiOverride 被设置时生效（生产环境恒为 null）
  if (typeof internals.aiOverride === 'function') return internals.aiOverride(state, s, now, trigger);
  const system = buildSharePrompt(state, s, now, trigger);
  const raw = await callLLM({ system, user: '按约定的 JSON 输出：现在要不要开口、说什么。' });
  const j = parseJsonLoose(raw);
  if (j && typeof j === 'object') {
    const message = String(j.message ?? j.text ?? j.content ?? '').trim();
    const send = (j.send === true || String(j.send).toLowerCase() === 'true' || j.decision === 'send') && Boolean(message);
    return { send, message, thought: String(j.thought ?? j.inner ?? '').trim(), reason: String(j.reason ?? '') };
  }
  // 非 JSON：明确说不发就认，其余按"她直接写了一句话"处理
  const t = String(raw ?? '').trim();
  if (/^(不发|不说|不主动|不用发|no|false|-)$/i.test(t)) return { send: false, message: '', thought: '', reason: '模型决定不说' };
  const one = t.split(/\n+/)[0].replace(/^["“'']+|["”'']+$/g, '').trim();
  if (one) return { send: true, message: one, thought: '', reason: '（非 JSON 输出，按正文发送）' };
  return { send: false, message: '', thought: '', reason: '模型没有给出可用内容' };
}

/* ── 不越线：编造共同经历 → 重问一次，再犯就放弃这一轮 ── */

const SHARED_FABRICATION = [
  /(?:我们|我俩|咱俩|咱们|我和你|你和我)\s*(?:一起|一块儿?|俩一起)/,
  /(?:和你|跟你|陪你|带你|拉着你|跟着你)\s*(?:一起|一块儿?)?\s*(?:去|吃|看|玩|逛|买|聊|睡|出门|散步|吃饭|玩)/,
  // "你刚才也在厨房陪我" / "你今天陪我" —— 把"她当时在场"的假经历揪出来
  /(?:你|她)\s*(?:刚才|刚刚|今天|昨天|这两天|现在)?\s*(?:也)?\s*(?:在|陪|带|抱|牵|和|跟)\s*[^。！？\n]{0,6}(?:我|一起|一块)/,
  /记得上次你(?:带|陪|和|跟)我/,
  /今天(?:见到|碰到)你了/
];

function fabricationHit(text) {
  const t = String(text ?? '');
  return SHARED_FABRICATION.some((re) => re.test(t));
}

/** 发出去之前的清洗：去掉代码块、只留第一句、去引号、按上限截断。 */
function cleanOutgoing(text, s) {
  let t = String(text ?? '');
  t = t.replace(/```[\s\S]*?```/g, ' ');
  t = t.split(/\n+/).filter((x) => x.trim()).slice(0, 2).join(' ');
  t = t.replace(/^["“'']+|["”'']+$/g, '').trim();
  t = t.replace(/^(回复|消息|私信)[:：]\s*/, '').trim();
  const max = num(s.shareMaxChars, 120, 10, 500);
  if (t.length > max) t = `${t.slice(0, max)}…`;
  return t;
}

/* ═══════════════════════════ 发出去（0.5：ctx.send，只私聊）═══════════════════════════ */

/**
 * 把一句话作为私信发出去。**只允许私聊**（第二道闸门，防上游传错）。
 * 走宿主发送队列：限频/去重/留档自动完成，她下一轮看得见自己说过什么。
 */
async function sendPrivate(chatKey, text) {
  if (!/^private:\d+$/.test(String(chatKey || ''))) return { ok: false, reason: `拒绝发送：目标不是私聊（${chatKey}）` };
  try {
    const receipt = await ctxRef.send(chatKey, [{ type: 'text', text: String(text ?? '') }],
      { signal: ctxRef.lifecycle.signal });
    if (receipt?.ok) return { ok: true, via: 'queue' };
    // ok:false 可能已部分发送；单条文本不整批重试，如实报告
    return { ok: false, reason: `发送回执异常：${receipt?.failed?.[0]?.error ?? '未成功'}` };
  } catch (e) {
    return { ok: false, reason: String(e?.message ?? e) };
  }
}

/* ═══════════════════════════ 这一刻允不允许"问她" ═══════════════════════════ */

/** 这一刻允不允许"问她"（全部本地判断，不花 token）。 */
function canAsk(state, s, now) {
  if (s.enabled === false) return { ok: false, reason: '总开关已关闭' };
  // 睡着的时候不主动发消息；半夜醒着那几分钟默认也不打扰（midWakeAllowShare 可开）
  if (isQuietAsleep(state, s, now)) {
    const v = sleepView(state, s, now);
    return { ok: false, reason: v.awake ? '半夜醒着，但不想吵到她' : `她在睡觉（预计 ${v.wakeRemainMin} 分钟后醒）` };
  }
  if (!ownerIds().length) {
    if (!warnedNoTarget) {
      warnedNoTarget = true;
      warn('没有确定的主人 QQ（设置没填、伴侣认证联动也没有生效记录），不会主动发消息。');
    }
    return { ok: false, reason: '没确定主人 QQ（只发私聊给主人）' };
  }
  const quiet = inQuietNow(s, now);
  if (quiet.active) return { ok: false, reason: `静默时段（${quiet.reason}，不打扰）` };
  const capDay = num(s.maxPerDay, 0, 0, 200);
  if (capDay > 0 && Number(state.sent.dayCount) >= capDay) {
    return { ok: false, reason: `今天已经主动说了 ${state.sent.dayCount} 条（每日上限 ${capDay}）` };
  }
  const coolMs = Math.round(num(s.cooldownMinutes, 30, 0, 24 * 60) * 60000);
  if (coolMs > 0 && Number(state.sent.lastSentAt) > 0 && now - Number(state.sent.lastSentAt) < coolMs) {
    return { ok: false, reason: `刚开口过（${agoLabel(state.sent.lastSentAt, now)}），冷却中` };
  }
  if (s.noRepeatWhenUnreplied !== false && state.sent.awaiting && Number(state.sent.lastProactiveAt) > 0) {
    return { ok: false, reason: '上次主动她还没回，先等她说句话' };
  }
  const lastInteractAt = Math.max(Number(state.friend.lastIncomingAt) || 0, Number(state.friend.lastSeenUserAt) || 0);
  const guardMs = num(s.replyGuardMinutes, 15, 0, 24 * 60) * 60000;
  if (guardMs > 0 && lastInteractAt > 0 && now - lastInteractAt < guardMs) {
    return { ok: false, reason: `她刚说过话（${agoLabel(lastInteractAt, now)}），这会儿不用她惦记` };
  }
  const backoffMs = num(s.askBackoffMinutes, 40, 0, 24 * 60) * 60000;
  if (backoffMs > 0 && state.lastAskResult === 'no-send' && Number(state.lastAskAt) > 0 && now - Number(state.lastAskAt) < backoffMs) {
    return { ok: false, reason: `上一轮她决定不说，${Math.round((backoffMs - (now - state.lastAskAt)) / 60000)} 分钟后再想` };
  }
  return { ok: true, reason: '' };
}

/* ═══════════════════════════ 一整个循环 ═══════════════════════════ */

async function runCycle() {
  const s = settings();
  const now = Date.now();
  lastCycle = { at: now, result: '' };
  if (s.enabled === false) return { skipped: 'disabled' };

  const state = readState();
  state.lastCheckAt = now;
  rolloverDay(state, s, now);
  state.calendar = getTodayCalendar(state, s, now);
  // 睡眠状态机：入睡 / 早上醒 / 半夜醒一下 / 睡回去 —— 全在这里推进
  const sleepEvent = tickSleep(state, s, now);
  if (sleepEvent) writeState(state);
  await refreshFriend(state, s, now);
  // 还没有任何聊天记录（插件刚装上、你们还没说过话）→ 说清原因，别让它看起来像没在跑
  if (!Number(state.friend.lastSeenUserAt) && !state.departure && !warnedNoChat) {
    warnedNoChat = true;
    log('还没读到与主人的聊天记录（也不在"出门/冷场"状态），先不主动；等你们说过一句话之后就会完全生效。');
  }

  // 后台低频更新天气（带缓存和 5 秒超时，失败静默降级不阻塞后续）
  await refreshWeatherIfNeeded(state, s, now);

  // 新的一天先把生活排出来 —— 必须在「要不要开口」之前。
  // 以前放在 gate 之后：跨零点那轮 tick 只要被一句「刚聊过没多久，夜里就不吵她了」拦下就 return，
  // 当天的计划会一直空到下一个通过 gate 的 tick（可能到早上）。这期间她被人叫醒时是"没有今天"的，
  // 而日志里一条 error 都不会有 —— 正是要治的那种静默失败。
  // 幂等：当天已有 plan 会立刻返回，不会多花一次模型调用。
  await ensureDayPlan(state, s, now);

  const gate = canAsk(state, s, now);
  if (!gate.ok) {
    writeState(state);
    lastCycle.result = gate.reason;
    noteSkip(gate.reason);
    return { skipped: gate.reason };
  }

  const trigger = pickTrigger(state, s, now);
  if (!trigger) {
    writeState(state);
    lastCycle.result = '还没有开口的由头';
    noteSkip(`还没到开口的由头（要么没到「很久没理我」的门槛，要么这轮按概率选择不说）`);
    return { skipped: '还没有开口的由头' };
  }

  state.lastAskAt = now;
  let decision;
  try {
    decision = await askAI(state, s, now, trigger);
  } catch (e) {
    state.lastAskResult = 'error';
    writeState(state);
    lastCycle.result = `问模型失败：${e?.message ?? e}`;
    warn(`问模型失败（这一轮跳过）：${e?.message ?? e}`);
    return { skipped: 'ask-failed', error: String(e?.message ?? e) };
  }

  // 她心里的那句话：只存档，不发送（"自己琢磨事情"的落点）
  if (s.musingEnabled !== false && decision.thought) {
    state.inner = {
      thought: cap(decision.thought, 200),
      at: now,
      history: [...(state.inner?.history || []), { at: now, thought: cap(decision.thought, 200) }].slice(-INNER_KEEP)
    };
  }

  if (!decision.send) {
    state.lastAskResult = 'no-send';
    writeState(state);
    lastCycle.result = `她决定这次不说${decision.reason ? `（${decision.reason}）` : ''}`;
    log(`${trigger.kind === 'departure' ? '她出门后' : '冷场中'}，她这次没开口${decision.reason ? ` — ${decision.reason}` : ''}`);
    return { decided: 'no-send', reason: decision.reason || '', thought: state.inner?.thought || '' };
  }

  let text = cleanOutgoing(decision.message, s);
  if (!text) {
    state.lastAskResult = 'no-send';
    writeState(state);
    return { skipped: '内容是空的' };
  }
  // 不越线：编造共同经历 → 带着纠正重问一次，再犯就放弃
  if (fabricationHit(text)) {
    warn(`这次的话里编造了共同经历，已重问一次：「${cap(text, 60)}」`);
    try {
      const retry = await askAI(state, s, now, {
        kind: trigger.kind,
        line: `${trigger.line}\n（注意：你上一句写了和她共同的经历，那是没发生过的事 —— 只能说你自己的独处日常。）`
      });
      const again = retry?.send ? cleanOutgoing(retry.message, s) : '';
      if (again && !fabricationHit(again)) text = again;
      else {
        state.lastAskResult = 'no-send';
        writeState(state);
        log('重问后仍然越线，这一轮就不说了。');
        return { skipped: '越线（编造共同经历）已放弃这一轮' };
      }
      if (retry?.thought && s.musingEnabled !== false) {
        state.inner = { thought: cap(retry.thought, 200), at: now, history: [...(state.inner?.history || []), { at: now, thought: cap(retry.thought, 200) }].slice(-INNER_KEEP) };
      }
    } catch { /* 重问失败就用原句判断结果：放弃 */ }
  }

  const chatKey = ownerChatKey();
  const sent = await sendPrivate(chatKey, text);
  if (!sent.ok) {
    state.lastAskResult = 'send-failed';
    writeState(state);
    lastCycle.result = `发送失败：${sent.reason}`;
    warn(`发送失败（${chatKey}）：${sent.reason}`);
    return { skipped: 'send-failed', error: sent.reason };
  }

  // 记账：她说过什么、什么时间、她回没回；顺便安排下一次"琢磨"的时间
  state.sent = {
    dayKey: dayKeyOf(now),
    dayCount: Number(state.sent.dayCount || 0) + 1,
    lastSentAt: now,
    lastText: cap(text, 200),
    lastProactiveAt: now,
    awaiting: true
  };
  state.lastAskResult = 'sent';
  // 说过的话里命中哪颗种子 → 打上"用过了"，之后几天降权
  try { markSeedsUsed(state, text, now); } catch { /* 记账失败不影响发送结果 */ }
  // 这轮说到的是哪几件当天的事 → 标记，下一轮别再复述（2026-11-10 实测红薯蒸蛋被说了 3 遍）
  try { markToldEvents(state.plan, now); } catch { /* 记账失败不影响发送结果 */ }
  if (state.departure) {
    state.departure.shares = Number(state.departure.shares || 0) + 1;
    const { min, max } = parseRange(s.departureDelayRange, 8, 30, 1, 24 * 60);
    state.departure.nextMuseAt = now + rand(min, max) * 60000;
  }
  writeState(state);
  lastCycle.result = `已发出：${text}`;
  log(`她主动开口了 → ${chatKey}：「${text}」｜今天第 ${state.sent.dayCount} 条`);
  return { decided: 'sent', chatKey, text, via: sent.via, thought: state.inner?.thought || '', trigger: trigger.kind };
}

/* ═══════════════════════════ 定时器（0.5：ctx.scheduler）═══════════════════════════ */

let cycleTask = null;
let warmupTask = null;
let planRetryTask = null;
let weatherBusy = false;
let planGenBusy = false;

function schedulePlanRetry(delayMs) {
  if (planRetryTask) { planRetryTask.stop(); planRetryTask = null; }
  const s = settings();
  if (s.enabled === false || s.generateDayPlan === false || !ctxRef?.scheduler?.at) return;
  planRetryTask = ctxRef.scheduler.at(new Date(Date.now() + Math.max(1000, delayMs)), async () => {
    planRetryTask = null;
    if (ctxRef?.lifecycle?.signal?.aborted || planGenBusy) return;
    try {
      const curSettings = settings();
      if (curSettings.enabled === false || curSettings.generateDayPlan === false) return;
      const state = readState();
      const now = Date.now();
      rolloverDay(state, curSettings, now);
      await ensureDayPlan(state, curSettings, now);
      writeState(state);
    } catch (e) {
      warn(`生活补生成定时器出错（不影响运行）：${e?.message ?? e}`);
    }
  }, { name: 'her-life-plan-retry' });
}

function scheduleAmbientWarmup(delayMs = 2000) {
  if (warmupTask) { warmupTask.stop(); warmupTask = null; }
  const s = settings();
  if (s.enabled === false || !ctxRef?.scheduler?.at) return;
  warmupTask = ctxRef.scheduler.at(new Date(Date.now() + Math.max(200, delayMs)), async () => {
    warmupTask = null;
    if (ctxRef?.lifecycle?.signal?.aborted || weatherBusy) return;
    weatherBusy = true;
    try {
      const curSettings = settings();
      if (curSettings.enabled === false) return;
      const state = readState();
      const now = Date.now();
      rolloverDay(state, curSettings, now);
      state.calendar = getTodayCalendar(state, curSettings, now);
      writeState(state);
      if (curSettings.weatherEnabled !== false) {
        await refreshWeatherIfNeeded(state, curSettings, now);
      }
      if (curSettings.generateDayPlan !== false && (!state.plan || state.plan.dayKey !== dayKeyOf(now) || isFallbackPlan(state.plan))) {
        await ensureDayPlan(state, curSettings, now);
        writeState(state);
      }
    } catch (e) {
      warn(`环境信息预热失败（不影响运行）：${e?.message ?? e}`);
    } finally {
      weatherBusy = false;
    }
  }, { name: 'her-life-ambient-warmup' });
}

function cycleIntervalMs(s) {
  const { min, max } = parseRange(s.wakeRange, 20, 45, 1, 24 * 60);
  return Math.max(60_000, Math.round(((min + max) / 2) * 60000));
}

async function cycleTick() {
  if (cycleBusy) return;                       // scheduler.every 不等待上一次异步
  cycleBusy = true;
  try { await runCycle(); } catch (e) { warn(`这一轮出错（不影响下一轮）：${e?.message ?? e}`); }
  finally { cycleBusy = false; }
}

/** 幂等重建：setup 与配置变更两处都会调。 */
function rescheduleCycle() {
  if (cycleTask) { cycleTask.stop(); cycleTask = null; }
  if (warmupTask) { warmupTask.stop(); warmupTask = null; }
  if (planRetryTask) { planRetryTask.stop(); planRetryTask = null; }
  const s = settings();
  if (s.enabled === false) return;
  cycleTask = ctxRef.scheduler.every(cycleIntervalMs(s), cycleTick, { name: 'her-life-cycle' });
  scheduleAmbientWarmup(2000);
  const wake = parseRange(s.wakeRange, 20, 45, 1, 24 * 60);
  const quiet = parseQuietRange(s.quietRange);
  const ids = ownerIds();
  log(`循环已启动（${BUILD_TAG}）：每 ${wake.min}~${wake.max} 分钟醒一次（按中值 ${Math.round(cycleIntervalMs(s) / 60000)} 分钟调度）；`
    + (ids.length ? `主动对象 private:${ids[0]}（只发私聊）` : '⚠️ 还没确定主人 QQ，暂不主动')
    + `；静默时段 ${quiet ? quiet.label : '不限制（她想发就发）'}`
    + `；每日上限 ${num(s.maxPerDay, 0, 0, 200) > 0 ? `${num(s.maxPerDay, 0, 0, 200)} 条` : '无上限'}`
    + `；出门由头 ${s.departureEnabled !== false ? `开（${s.departureDelayRange} 分钟后开始琢磨）` : '关'}`
    + `；每天生成生活 ${s.generateDayPlan !== false ? '开' : '关（本地模板）'}`);
}

/* ═══════════════════════════ 钩子本体（0.5：setup 里显式注册）═══════════════════════════ */

/**
 * 醒着且有真实生活计划时，给私聊最后一条 user 消息轻带 2~3 行此刻独处状态。
 */
function buildPrivateLifeNote(state, s, now = Date.now()) {
  if (s?.privateLifeInjectEnabled === false) return '';
  if (s?.sleepEnabled !== false && isSleeping(state, s, now)) return '';
  const plan = state?.plan;
  if (!plan || plan.dayKey !== dayKeyOf(now) || isFallbackPlan(plan)) return '';
  const mood = cap(String(plan.mood || '').trim(), 60);
  const doing = cap(String(currentDoing(plan, now) || '').trim(), 40);
  const thought = (Number(state?.inner?.at) > 0 && now - Number(state.inner.at) <= 6 * 3600000)
    ? cap(String(state.inner.thought || '').trim(), 60)
    : '';
  const lines = ['【你此刻的独处状态】（仅作背景知晓，聊到日常或自然顺嘴时才提，别硬报备）'];
  if (mood) lines.push(`· 心情：${mood}`);
  if (doing) lines.push(`· 手上在做：${doing}`);
  if (thought) lines.push(`· 刚在琢磨：${thought}`);
  return lines.length > 1 ? lines.join('\n') : '';
}

/** 睡着时给模型一句"你在睡觉"；清醒时给私聊轻带此刻独处状态，并按方案 B 低频轻带环境备忘。 */
function beforeLlmMessages(context = {}) {
  try {
    const s = settings();
    const messages = context?.messages;
    if (!Array.isArray(messages) || !messages.length) return;
    const state = readState();
    const now = Date.now();
    const chatKey = String(context?.chatKey || '');

    if (s.sleepEnabled !== false && isSleeping(state, s, now)) {
      const v = sleepView(state, s, now);
      const owners = ownerIds();
      const linkedTg = owners.length ? readLinkedTgIds(owners) : [];
      const fromOwner = owners.some((id) => chatKey === `private:${id}`)
        || linkedTg.some((id) => chatKey === `tg:private:${id}`)
        || owners.length === 0;

      const lines = ['【你在睡觉】'];
      if (v.awake) {
        lines.push('- 你刚迷迷糊糊醒了一下（半夜），脑子还没转过来，眼睛都睁不太开。');
        lines.push('- 如果非要回，就回得又短又困（一两个字、或者一句"嗯…几点了"）。');
      } else {
        lines.push(`- 现在是半夜，你已经在睡了（预计 ${hhmm(v.wakeAt)} 左右醒）。`);
      }
      if (fromOwner) {
        lines.push('- 是她（主人）在说话 —— 你会被弄醒。可以迷迷瞪瞪回一两句，但别像白天那样聊开；'
          + '如果她只是顺口说一句、没要你答，就嘟囔一声接着睡。');
      } else {
        lines.push('- **群里/别人那边现在不要参与**：你睡着了，看不到也不该接话。'
          + '除非有人明确点你的名，否则安静待着 —— 不回是最正常的。');
      }
      lines.push('- 绝对不要提"系统/睡眠状态/设定"这类词，也不要说自己"被设置了睡眠"。');
      const text = lines.join('\n');

      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const m = messages[i];
        if (!m || m.role !== 'user') continue;
        if (typeof m.content !== 'string') return;
        if (m.content.includes('【你在睡觉】')) return;
        m.content = `${m.content}\n\n${text}`;
        return;
      }
      return;
    }

    let lastUserMsg = null;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (m && m.role === 'user') {
        lastUserMsg = typeof m.content === 'string' ? m : null;
        break;
      }
    }
    if (!lastUserMsg) return;

    const isPrivateChat = /^(?:[a-z][a-z0-9_-]*:)?private:/i.test(chatKey);
    if (isPrivateChat) {
      const lifeNote = buildPrivateLifeNote(state, s, now);
      if (lifeNote && !lastUserMsg.content.includes('【你此刻的独处状态】')) {
        lastUserMsg.content = `${lastUserMsg.content}\n\n${lifeNote}`;
      }
    }

    // 方案 B：清醒期在最后一条 user 消息尾按会话冷却轻带 1 次当日历法与天气（绝不碰 systemPrompt）；
    // 本轮未读明确问到天气/冷暖/日期时，按需破冷却注入实时天气与默认城市说明
    if (s.chatAmbientEnabled !== false) {
      const unreadText = getRecentTrigger(chatKey, now) || extractUnreadTextFromUserPrompt(lastUserMsg.content);
      const onDemand = needsAmbientByTopic(unreadText);
      const res = buildAmbientForChat(state, s, now, chatKey, { onDemand, isPrivate: isPrivateChat });
      if (!res.inject || !res.text) return;
      if (lastUserMsg.content.includes('（环境备忘，仅作背景知晓：') || lastUserMsg.content.includes('（实时天气与历法参考：')) return;
      lastUserMsg.content = `${lastUserMsg.content}\n\n${res.text}`;
      const key = String(chatKey || '_default').trim() || '_default';
      const nextMap = { ...(state.ambientInjected || {}), [key]: res.record };
      const entries = Object.entries(nextMap)
        .sort((a, b) => (Number(b[1]?.at) || 0) - (Number(a[1]?.at) || 0))
        .slice(0, AMBIENT_CHAT_KEEP);
      state.ambientInjected = Object.fromEntries(entries);
      writeState(state);
    }
  } catch (e) {
    warn(`钩子提示注入失败（不影响本轮）：${e?.message ?? e}`);
  }
}

/**
 * 每轮会话被唤醒时（提示词组装之前）的记账：主人说话了 / 她说的是不是要出门 /
 * 互道晚安了 / 她回没回我。钩子里一律不发消息、不请求网络、不调模型。
 */
function beforeContext(context = {}) {
  try {
    const chatKey = String(context?.chatKey || '').trim();
    const entries = Array.isArray(context?.triggerEntries) ? context.triggerEntries : [];
    if (chatKey && entries.length) {
      const triggerText = entries.map((e) => String(e?.text ?? '').trim()).filter(Boolean).join('\n');
      if (triggerText) rememberRecentTrigger(chatKey, triggerText, Date.now());
    }
    const ids = allOwnerIds();
    if (!ids.length) return;
    if (!entries.length) return;

    const s = settings();
    const state = readState();
    const isPrivate = isOwnerPrivateChat(chatKey);
    const isGroup = isGroupChat(chatKey);
    let touched = false;
    for (const e of entries) {
      if (!e || e.self === true || e.senderId === 'self' || e.recalled === true || e.isPoke === true) continue;
      const sid = String(e?.senderId ?? '').replace(/[^0-9]/g, '');
      if (!sid || !ids.includes(sid)) continue;
      const text = String(e?.text ?? '');
      const ts = Number(e?.ts ?? 0) || Date.now();

      if (isGroup) {
        if (s.countGroupInteraction === false) continue;
        if (!isGroupDirectToBotSync(e)) continue;
        if (ts > Number(state.friend.lastGroupInteractAt || 0)) {
          state.friend.lastGroupInteractAt = ts;
          state.friend.lastGroupChatKey = chatKey;
          state.friend.lastGroupText = cap(text, 120);
          state.friend.lastInteractSource = 'group';
        }
      } else {
        if (ts > Number(state.friend.lastIncomingAt || 0)) {
          state.friend.lastIncomingAt = ts;
          state.friend.lastIncomingText = cap(text, 200);
          state.friend.lastInteractSource = 'private';
        }
      }

      if (ts > Number(state.friend.lastSeenUserAt || 0)) state.friend.lastSeenUserAt = ts;
      if (e?.senderName && !state.friend.name) state.friend.name = String(e.senderName).trim();
      // 她出现了 → 严格晚于出门/上次主动时刻才结束出门由头与等待回复
      if (state.departure && ts > Number(state.departure.at || 0)) endDeparture(state, ts);
      if (state.sent?.awaiting && ts > Number(state.sent?.lastProactiveAt || 0)) state.sent.awaiting = false;

      // ── 睡眠 ──────────────────────────────────────────────────────
      // 她说「晚安 / 睡了」→ 记下时刻，过 goodnightDelayMin 分钟她就去睡。
      // 另外：只要主人说话（含群里 @ / 回复她），就把她叫醒（只有主人能叫）。
      let matchedGoodnight = false;
      if (s.sleepEnabled !== false) {
        if (matchGoodnight(text, ts, s)) {
          state.sleep = state.sleep || {};
          matchedGoodnight = true;
          if (state.sleep.asleep !== true) {
            state.sleep.goodnightAt = ts;
            log(`主人说「${cap(text, 20)}」—— ${num(s.goodnightDelayMin, 10, 0, 240)} 分钟后她就去睡了。`);
          }
          touched = true;
        }
        if (state.sleep?.asleep === true) {
          ownerWake(state, s, Date.now());
          touched = true;
        }
      }

      // "我去上班/吃饭/洗澡/睡了" → 仅在私聊且未命中晚安时记出门由头，避免晚安双重触发
      if (s.departureEnabled !== false && isPrivate && !matchedGoodnight) {
        const dep = matchDeparture(text);
        if (dep) {
          const { min, max } = parseRange(s.departureDelayRange, 8, 30, 1, 24 * 60);
          state.departure = { at: ts, intent: dep.intent, phrase: dep.phrase, nextMuseAt: ts + rand(min, max) * 60000, shares: 0 };
          log(`她说「${dep.phrase}」（${dep.intent}）—— ${min}~${max} 分钟后她会自己琢磨要不要跟你说点什么。`);
        }
      }
      touched = true;
    }
    if (touched) writeState(state);
  } catch (e) {
    warn(`记账失败（不影响本轮发言）：${e?.message ?? e}`);
  }
}

/** 给群聊人格（v1.1.1+）的状态快照：她的当下，供"生活感/睡着时安静"消费。 */
/** 面板展示用分行快照（同步、无 IO）；由 life.state 的 panel 字段带给邻居面板。 */
function isPastTime(hmm, now) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hmm ?? ''));
  if (!m) return false;
  const d = new Date(now);
  return Number(m[1]) * 60 + Number(m[2]) <= d.getHours() * 60 + d.getMinutes();
}

function buildPanelLines(s, state, now) {
  const sv = sleepView(state, s, now);
  const plan = state.plan && state.plan.dayKey === dayKeyOf(now) ? state.plan : null;
  const owner = resolveOwner(s, readSoulmateCert());
  const quiet = parseQuietRange(s.quietRange);
  const trigger = pickTrigger(state, s, now);
  const capDay = num(s.maxPerDay, 0, 0, 200);
  return {
    owner: owner.qq ? `private:${owner.qq}${state.friend.name ? `（${state.friend.name}）` : ''}${owner.via === 'soulmate' ? '（经伴侣认证联动）' : ''}` : '',
    sleep: s.sleepEnabled === false ? '未启用'
      : !sv.asleep ? (sv.goodnightAt ? '醒着（已互道晚安，稍后去睡）' : '醒着')
      : sv.awake ? `半夜醒着（${sv.awakeRemainMin} 分钟后接着睡）｜今晚第 ${sv.wokeCount} 次`
      : `💤 睡着中（${hhmm(sv.since)} 入睡 → 预计 ${hhmm(sv.wakeAt)} 醒）｜今晚醒过 ${sv.wokeCount} 次`,
    today: plan ? `${plan.mood || '（没记心情）'}${plan.ongoing?.length ? `｜在延续：${plan.ongoing.join('、')}` : ''}` : '还没生成（下一次醒来时生成）',
    events: (plan?.events || []).map((e) => `${e.time} ${e.what}${isPastTime(e.time, now) ? ' ✓' : ''}`),
    thought: state.inner?.thought ? cap(state.inner.thought, 80) : '',
    trigger: trigger ? `${trigger.kind === 'departure' ? '她出门后' : '冷场'}：${cap(trigger.line, 40)}` : '',
    lastProactive: state.sent.lastProactiveAt ? `${hhmm(state.sent.lastProactiveAt)}：「${cap(state.sent.lastText, 40)}」${state.sent.awaiting ? '· 她还没回' : ''}` : '',
    dayCount: `${Number(state.sent.dayCount) || 0}${capDay > 0 ? ` / ${capDay}` : ''} 条`,
    quiet: quiet ? `${quiet.label} 不发${inQuietNow(s, now).active ? '（正在静默）' : ''}` : '不限制',
  };
}
function lifeStateSnapshot() {
  try {
    const s = settings();
    if (s.enabled === false) return null;
    const state = readState();
    const now = Date.now();
    const plan = state.plan && state.plan.dayKey === dayKeyOf(now) ? state.plan : null;
    const ambient = ambientDigestOf(state, s, now);
    return {
      dayKey: dayKeyOf(now),
      mood: cap(plan?.mood || '', 40),
      doing: cap(currentDoing(plan, now), 40),
      thought: cap(state.inner?.thought || '', 200),
      asleep: isQuietAsleep(state, s, now),
      awakeMidnight: sleepView(state, s, now).awake === true,
      planSummary: planSummary(plan),
      ambient: {
        ambientText: ambient.uiAmbientText,
        weatherSummary: ambient.uiWeatherSummary,
        warningText: ambient.uiWarningText,
        calendarTag: ambient.uiCalendarText,
      },
      panel: buildPanelLines(s, state, now),
    };
  } catch { return null; }
}

function resolveDataDir() {
  try {
    const own = String(ctxRef?.storage?.dir || '').trim();
    return own ? path.resolve(own, '..', '..') : '';
  } catch { return ''; }
}

function readJsonFileSafe(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const clean = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    return JSON.parse(clean);
  } catch { return null; }
}

const BACKUP_LABELS = {
  config: '主配置（config.json）',
  plugins_her_life_kv: '她的生活存档',
  'plugins_her-life_kv': '她的生活存档',
  'plugins_memory-book_kv': '记忆簿与日记存档',
  plugins_soulmate_kv: '身份认证存档',
  'plugins_sticker-collector_kv': '表情收藏家存档',
  'plugins_voice-note_kv': '语音条存档',
};

function readCertOverview() {
  const live = readSoulmateCert();
  if (!live || typeof live !== 'object') {
    return { pluginActive: false, configured: false, certified: false, hidden: false, privacy: 'no-vow' };
  }
  const privacy = String(live.privacy ?? 'no-vow');
  const hidden = live.hidden === true || privacy === 'hidden';
  return {
    pluginActive: true,
    configured: live.configured !== undefined ? Boolean(live.configured) : Boolean(live.certified),
    certified: Boolean(live.certified),
    privacy,
    hidden,
    partnerQq: hidden ? '' : String(live.partnerQq || ''),
    title: hidden ? '' : String(live.title || ''),
    since: hidden ? 0 : Number(live.since || live.certifiedAt || 0),
    vow: hidden || privacy !== 'full' ? '' : String(live.vow || ''),
    historyCount: hidden ? 0 : Number(live.historyCount) || 0,
    certDateOk: live.certDateOk !== false,
    isOwner: hidden ? false : Boolean(live.isOwner),
  };
}

function readDiaryOverview(dataDir) {
  if (!dataDir) return { available: false, total: 0, latestDate: '', earliestDate: '', items: [] };
  const mbFile = path.join(dataDir, 'plugins', 'memory-book', 'kv.json');
  const data = readJsonFileSafe(mbFile);
  if (!data || typeof data !== 'object') {
    return { available: false, total: 0, latestDate: '', earliestDate: '', items: [] };
  }
  const members = data.db?.people?.chats?.['*self*']?.members;
  const rawList = [];
  if (members && typeof members === 'object') {
    for (const member of Object.values(members)) {
      const events = Array.isArray(member?.events) ? member.events : [];
      for (const e of events) {
        if (e && e.kind === '日记' && typeof e.text === 'string' && e.text.trim()) {
          rawList.push(e);
        }
      }
    }
  }
  rawList.sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0));
  const items = rawList.map((e, idx) => {
    const ts = Number(e.ts) || 0;
    const text = String(e.text).trim();
    const dateKey = ts > 0 ? dayKeyOf(ts) : '未知日期';
    const weekday = ts > 0 ? `星期${weekdayCnOf(ts)}` : '';
    const fullDate = ts > 0 ? `${dateKey} ${hhmm(ts)}` : '未知时间';
    const firstLine = text.split(/\r?\n/)[0] || text;
    return {
      id: `d_${ts}_${idx}`,
      ts,
      dateKey,
      dateLabel: ts > 0 ? `${dateKey.slice(5)} ${weekday}` : '未知日期',
      weekday,
      fullDate,
      text,
      preview: firstLine.slice(0, 60),
      chars: text.length,
      star: Boolean(e.star),
    };
  });
  return {
    available: true,
    total: items.length,
    latestDate: items[0]?.dateKey || '',
    earliestDate: items[items.length - 1]?.dateKey || '',
    items,
  };
}

function readKeeperOverview(dataDir) {
  if (!dataDir) {
    return { available: false, lastCheckAt: 0, lastCheckResult: '', lastAlertAt: 0, lastBackupAt: 0, backupStats: {}, pending: [], backupGroups: [], totalBackupFiles: 0, totalBackupBytes: 0 };
  }
  const keeperDir = path.join(dataDir, 'plugins', 'keeper');
  const kv = readJsonFileSafe(path.join(keeperDir, 'kv.json'));
  const st = kv?.state && typeof kv.state === 'object' ? kv.state : null;

  const pending = [];
  if (st?.pending && typeof st.pending === 'object') {
    for (const [sig, entry] of Object.entries(st.pending)) {
      if (!entry || typeof entry !== 'object') continue;
      pending.push({
        level: String(entry.level || 'warn'),
        src: String(entry.src || 'app'),
        count: Number(entry.count) || 1,
        firstAt: Number(entry.firstAt) || 0,
        lastAt: Number(entry.lastAt) || 0,
        sample: String(entry.sample || sig || '').slice(0, 260),
      });
    }
    pending.sort((a, b) => (b.lastAt - a.lastAt) || (b.count - a.count));
  }

  const backupGroups = [];
  let totalBackupFiles = 0;
  let totalBackupBytes = 0;
  const backupsRoot = path.join(keeperDir, 'backups');
  try {
    if (fs.existsSync(backupsRoot) && fs.statSync(backupsRoot).isDirectory()) {
      for (const name of fs.readdirSync(backupsRoot)) {
        const subPath = path.join(backupsRoot, name);
        let subStat;
        try { subStat = fs.lstatSync(subPath); } catch { continue; }
        if (!subStat.isDirectory() || subStat.isSymbolicLink()) continue;
        const files = [];
        let groupBytes = 0;
        for (const fn of fs.readdirSync(subPath)) {
          if (fn.startsWith('.')) continue;
          const fp = path.join(subPath, fn);
          let fst;
          try { fst = fs.lstatSync(fp); } catch { continue; }
          if (!fst.isFile() || fst.isSymbolicLink()) continue;
          groupBytes += fst.size;
          files.push({ name: fn, size: fst.size, mtime: fst.mtimeMs });
        }
        files.sort((a, b) => b.mtime - a.mtime);
        totalBackupFiles += files.length;
        totalBackupBytes += groupBytes;
        backupGroups.push({
          dir: name,
          label: BACKUP_LABELS[name] || name,
          count: files.length,
          totalBytes: groupBytes,
          latestName: files[0]?.name || '',
          latestAt: files[0]?.mtime || 0,
          recentFiles: files.slice(0, 8),
        });
      }
      backupGroups.sort((a, b) => (b.latestAt - a.latestAt) || a.dir.localeCompare(b.dir));
    }
  } catch { /* ignore backup dir scan error */ }

  return {
    available: Boolean(st || backupGroups.length > 0),
    lastCheckAt: Number(st?.lastCheckAt) || 0,
    lastCheckResult: String(st?.lastCheckResult || ''),
    lastAlertAt: Number(st?.lastAlertAt) || 0,
    lastBackupAt: Number(st?.lastBackupAt) || 0,
    backupStats: st?.backupStats && typeof st.backupStats === 'object' ? st.backupStats : {},
    pending: pending.slice(0, 20),
    backupGroups,
    totalBackupFiles,
    totalBackupBytes,
  };
}

function buildDashboardPayload(s, state, now) {
  const dataDir = resolveDataDir();
  const sv = sleepView(state, s, now);
  const ownerInfo = resolveOwner(s, readSoulmateCert());
  const quiet = parseQuietRange(s.quietRange);
  const quietNow = inQuietNow(s, now);
  const trigger = pickTrigger(state, s, now);
  const capDay = num(s.maxPerDay, 0, 0, 200);
  const plan = state.plan && state.plan.dayKey === dayKeyOf(now) ? state.plan : null;
  const ambient = ambientDigestOf(state, s, now);

  const sleepText = s.sleepEnabled === false ? '未启用'
    : !sv.asleep ? (sv.goodnightAt ? `醒着（已互道晚安，${Math.max(0, Math.ceil((sv.goodnightAt + num(s.goodnightDelayMin, 10, 0, 240) * 60000 - now) / 60000))} 分钟后去睡）` : '醒着')
    : sv.awake ? `半夜醒着（${sv.awakeRemainMin} 分钟后接着睡）｜今晚第 ${sv.wokeCount} 次`
    : `睡着中（${hhmm(sv.since)} 入睡 → 预计 ${hhmm(sv.wakeAt)} 醒，还有 ${sv.wakeRemainMin} 分钟）｜今晚醒过 ${sv.wokeCount} 次`;

  const recentLifeLog = (Array.isArray(state.lifeLog) ? state.lifeLog : [])
    .slice(-5)
    .reverse()
    .map((item) => {
      if (typeof item === 'string') return item;
      const t = item?.at ? `${dayKeyOf(item.at).slice(5)} ${hhmm(item.at)} ` : (item?.dayKey ? `${item.dayKey.slice(5)} ` : '');
      return `${t}${item?.summary || item?.text || item?.what || ''}`.trim();
    })
    .filter(Boolean);

  return {
    ok: true,
    generatedAt: now,
    life: {
      enabled: s.enabled !== false,
      dayKey: dayKeyOf(now),
      nowLabel: `${dateLabelOf(now)} 星期${weekdayCnOf(now)} ${hhmm(now)}（${timeOfDayOf(now)}）`,
      owner: ownerInfo.qq ? `private:${ownerInfo.qq}${state.friend.name ? `（${state.friend.name}）` : ''}${ownerInfo.via === 'soulmate' ? '（经认证联动）' : ''}` : '',
      sleep: sleepText,
      asleep: sv.asleep,
      awake: sv.awake,
      todaySummary: plan
        ? `${plan.mood || '（没记心情）'}${plan.ongoing?.length ? `｜在延续：${plan.ongoing.join('、')}` : ''}${isFallbackPlan(plan) ? (state.planRetry?.stopped ? '（当前为兜底模板，今日已停试）' : '（当前为兜底模板，后台待补生成）') : ''}`
        : '还没生成（下一次醒来时生成）',
      events: (plan?.events || []).map((e) => ({ time: String(e.time || ''), what: String(e.what || ''), done: isPastTime(e.time, now) })),
      thought: state.inner?.thought ? cap(state.inner.thought, 240) : '',
      thoughtAgo: state.inner?.at ? agoLabel(state.inner.at, now) : '',
      trigger: trigger ? `${trigger.kind === 'departure' ? '她出门后' : '冷场'}：${trigger.line}` : '',
      departure: state.departure ? `${hhmm(state.departure.at)}「${cap(state.departure.phrase, 24)}」（${state.departure.intent}）· 已主动 ${Number(state.departure.shares) || 0} 次` : (s.departureEnabled !== false ? '无' : '已关闭'),
      lastCheck: state.lastCheckAt ? `${hhmm(state.lastCheckAt)}（${agoLabel(state.lastCheckAt, now)}）· ${lastCycle.result || '已检查'}` : '还没醒过',
      lastProactive: state.sent.lastProactiveAt ? `${hhmm(state.sent.lastProactiveAt)}（${agoLabel(state.sent.lastProactiveAt, now)}）：「${cap(state.sent.lastText, 60)}」${state.sent.awaiting ? ' · 等待回复' : ''}` : '',
      dayCountText: capDay > 0 ? `${Number(state.sent.dayCount) || 0} / ${capDay} 条` : `${Number(state.sent.dayCount) || 0} 条`,
      quiet: quiet ? `${quiet.label} 不发${quietNow.active ? '（正在静默）' : ''}` : '不限制',
      inQuiet: quietNow.active === true,
      recentLifeLog,
      ambientText: ambient.uiAmbientText,
      warningText: ambient.uiWarningText,
      weatherDetail: ambient.uiWeatherDetail,
      calendarTag: ambient.uiCalendarText,
    },
    cert: readCertOverview(),
    diary: readDiaryOverview(dataDir),
    keeper: readKeeperOverview(dataDir),
  };
}

/* ═══════════════════════════ 插件生命周期（0.5）═══════════════════════════ */

export default {
  async setup(ctx) {
    ctxRef = ctx;
    log = (...a) => { try { ctx.log?.info?.(LOG_TAG, ...a); } catch { /* ignore */ } };
    warn = (...a) => { try { ctx.log?.warn?.(LOG_TAG, ...a); } catch { /* ignore */ } };

    ctx.hooks.on('before-context', beforeContext);
    ctx.hooks.on('before-llm-messages', beforeLlmMessages);

    // 给群聊人格等邻居的状态能力（自定义能力：双方约定的窄接口）。
    ctx.registerCapability('life.state', () => lifeStateSnapshot());

    // 只读状态查看（替代 0.4 的 status.* 状态栏；view=panel 时供「认证 · 生活」统一总览面板消费）。
    ctx.registerTool({
      id: 'status',
      name: '查看她的生活状态',
      description: '查看「她的生活」插件当前状态（只读）：默认所在城市（主人这边）、实时天气与今明预报/预警、日历节气、睡眠、今天安排、她的心事与检查结果。聊天里被问到天气、气温、在哪座城市、日期或她的近况时可直接调用。',
      category: 'query',
      scopes: [],
      params: {
        type: 'object',
        properties: {
          view: { type: 'string', enum: ['summary', 'panel'], description: '默认 summary；panel 仅用于控制台总览面板' },
        },
        additionalProperties: false,
      },
      handler(args, execution) {
        execution?.signal?.throwIfAborted?.();
        const s = settings();
        const state = readState();
        const now = Date.now();
        if (args?.view === 'panel') {
          return buildDashboardPayload(s, state, now);
        }
        const sv = sleepView(state, s, now);
        const ownerInfo = resolveOwner(s, readSoulmateCert());
        const quiet = parseQuietRange(s.quietRange);
        const trigger = pickTrigger(state, s, now);
        const capDay = num(s.maxPerDay, 0, 0, 200);
        const plan = state.plan && state.plan.dayKey === dayKeyOf(now) ? state.plan : null;
        const ambient = ambientDigestOf(state, s, now);
        const weatherDetail = ambient.weather ? formatWeatherForChatDetail(ambient.weather) : '';
        const cityLabel = String(ambient.weather?.cityName || s?.weatherLocation || '').trim();
        const lines = [
          `状态：${s.enabled === false ? '已关闭' : '运行中（只发私聊给主人）'}`,
          `对象：${ownerInfo.qq ? `private:${ownerInfo.qq}${state.friend.name ? `（${state.friend.name}）` : ''}${ownerInfo.via === 'soulmate' ? '（经伴侣认证联动）' : ''}` : '⚠️ 没有主人 QQ（设置没填，伴侣认证也没有生效记录），不会主动发'}`,
          `现在：${dateLabelOf(now)} 星期${weekdayCnOf(now)} ${hhmm(now)}（${timeOfDayOf(now)}）`,
          weatherDetail
            ? `当前城市与天气：${cityLabel ? `默认城市「${cityLabel}」（主人这边），` : ''}${weatherDetail}`
            : (cityLabel ? `当前默认城市：${cityLabel}（暂无有效天气缓存）` : ''),
          ambient.uiAmbientText ? `今日环境：${ambient.uiAmbientText}` : '',
          ambient.uiWarningText ? `气象预警：${ambient.uiWarningText}` : '',
          `睡眠：${s.sleepEnabled === false ? '未启用'
            : !sv.asleep ? (sv.goodnightAt ? `醒着（已互道晚安，${Math.max(0, Math.ceil((sv.goodnightAt + num(s.goodnightDelayMin, 10, 0, 240) * 60000 - now) / 60000))} 分钟后去睡）` : '醒着')
            : sv.awake ? `半夜醒着（${sv.awakeRemainMin} 分钟后接着睡）｜今晚第 ${sv.wokeCount} 次`
            : `💤 睡着中（${hhmm(sv.since)} 入睡 → 预计 ${hhmm(sv.wakeAt)} 醒，还有 ${sv.wakeRemainMin} 分钟）｜今晚醒过 ${sv.wokeCount} 次`}`,
          `今天的日子：${plan ? `${plan.mood || '（没记心情）'}${plan.ongoing?.length ? `｜在延续：${plan.ongoing.join('、')}` : ''}` : '还没生成（下一次醒来时生成）'}`,
          `今天的安排：${plan ? (plan.events || []).map((e) => `${e.time} ${e.what}${isPastTime(e.time, now) ? ' ✓' : ''}`).join('、') || '（空）' : '—'}`,
          `她心里在想：${state.inner?.thought ? `${cap(state.inner.thought, 80)}（${agoLabel(state.inner.at, now)}）` : '（还没有记下她的心事）'}`,
          `开口由头：${trigger ? `${trigger.kind === 'departure' ? '她出门后' : '冷场'}：${trigger.line}` : '暂时没有'}`,
          `上次检查：${state.lastCheckAt ? `${hhmm(state.lastCheckAt)}（${agoLabel(state.lastCheckAt, now)}）· ${lastCycle.result || '（本轮还没判断出结果）'}` : '还没醒过'}`,
          `上次主动：${state.sent.lastProactiveAt ? `${hhmm(state.sent.lastProactiveAt)}（${agoLabel(state.sent.lastProactiveAt, now)}）：「${cap(state.sent.lastText, 40)}」${state.sent.awaiting ? '· 她还没回' : ''}` : '还没主动过'}`,
          `今天已主动：${capDay > 0 ? `${Number(state.sent.dayCount) || 0} / ${capDay} 条` : `${Number(state.sent.dayCount) || 0} 条（无上限）`}`,
          `静默时段：${quiet ? `${quiet.label} 不发${inQuietNow(s, now).active ? ' ← 现在正处于其中' : ''}` : '不限制'}`,
          `出门由头：${state.departure ? `${hhmm(state.departure.at)}「${cap(state.departure.phrase, 20)}」（${state.departure.intent}）· 已主动 ${Number(state.departure.shares) || 0} 次` : (s.departureEnabled !== false ? '无（等她说"我去上班/吃饭/洗澡/睡了"）' : '功能已关闭')}`,
          `边界：只聊她自己的独处日常；编造"共同经历"会被本地闸门拦下重问，再犯就不发`
        ];
        const linesOut = lines.filter(Boolean);
        return {
          content: linesOut.join('\n'),
          configured: Boolean(ownerInfo.qq),
          asleep: sv.asleep,
          awake: sv.awake,
          planReady: Boolean(plan),
          lastCycle: lastCycle.result || '',
          ambient: {
            ambientText: ambient.uiAmbientText,
            warningText: ambient.uiWarningText,
            calendarTag: ambient.uiCalendarText,
          },
        };
      },
    });

    // 本机管理接口（面板/自检专用；聊天里拒绝）。
    ctx.registerTool({
      id: 'manage',
      name: '她的生活本地管理',
      description: '「她的生活」插件的本地管理接口（仅限本机面板/自检）。禁止在聊天会话中调用。',
      category: 'utility',
      scopes: [],
      params: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['state', 'probe', 'force-cycle', 'refresh-weather', 'ambient-probe'], description: 'state=完整存档；probe=纯函数探测；force-cycle=立即跑一轮循环；refresh-weather=强制刷新一次天气；ambient-probe=探测当前历法与方案B备忘' },
          text: { type: 'string', maxLength: 100, description: 'probe：要识别的文本' },
          chatKey: { type: 'string', maxLength: 80, description: 'ambient-probe：要探测的会话键' },
          now: { type: 'number', description: 'probe/ambient-probe：模拟的时间戳（毫秒）；省略 = 现在' },
        },
        required: ['op'],
        additionalProperties: false,
      },
      async handler(args, execution) {
        execution?.signal?.throwIfAborted?.();
        if (execution?.chatKey) {
          return { content: '这是本机管理接口，不能在聊天里调用。', isError: true };
        }
        const op = args.op;
        if (op === 'state') return { content: '完整存档见 state 字段', state: readState() };
        if (op === 'probe') {
          const s = settings();
          const now = Number(args.now) > 0 ? Number(args.now) : Date.now();
          return {
            content: '纯函数探测结果见字段',
            goodnight: matchGoodnight(String(args.text ?? ''), now, s),
            departure: matchDeparture(String(args.text ?? '')),
            inNightWindow: inNightWindow(now, s),
            quiet: inQuietNow(s, now).active === true,
          };
        }
        if (op === 'refresh-weather') {
          const s = settings();
          const state = readState();
          const now = Number(args.now) > 0 ? Number(args.now) : Date.now();
          const res = await refreshWeatherIfNeeded(state, s, now, { force: true });
          return { content: res.ok ? '天气刷新成功' : `天气未刷新：${res.skipped || res.error || ''}`, ...res };
        }
        if (op === 'ambient-probe') {
          const s = settings();
          const state = readState();
          const now = Number(args.now) > 0 ? Number(args.now) : Date.now();
          const digest = ambientDigestOf(state, s, now);
          const chat = buildAmbientForChat(state, s, now, String(args.chatKey || ''));
          return { content: '环境感知探测结果见字段', digest, chat };
        }
        // force-cycle
        if (cycleBusy) return { content: '上一轮还在跑，稍后再试。', isError: true };
        return runCycle();
      },
    });

    ctx.config.onChange(() => rescheduleCycle());
    rescheduleCycle();
    ctx.lifecycle.onStop(() => {
      cycleTask?.stop();
      warmupTask?.stop();
      planRetryTask?.stop();
    });

    // 统一总览面板「认证 · 生活」（整合今日生活、身份认证、日记只读与守夜巡检/备份）
    try {
      await ctx.ui.panel.register({ id: 'cert_life_panel', title: '认证 · 生活', entry: 'index.html' });
      log('统一总览面板已注册（认证 · 生活）');
    } catch (err) {
      log(`面板未注册（${err?.message ?? err}），生活调度不受影响`);
    }

    log(`已加载（${BUILD_TAG}）｜主动分享她的独处日常｜只发私聊给主人｜存档 ctx.storage（her-life/state）`);
  },
};

/* 排障/测试出口（不进提示词、不占 token）。 */
export const internals = {
  BUILD_TAG,
  runCycle,
  settings,
  ownerIds,
  ownerChatKey,
  ownerPrivateChatKeys,
  isGroupChat,
  isOwnerPrivateChat,
  isGroupDirectToBotSync,
  isGroupDirectToBot,
  durationLabel,
  matchDeparture,
  matchGoodnight,
  pickTrigger,
  canAsk,
  refreshFriend,
  rolloverDay,
  buildMemoryDigest,
  buildSharePrompt,
  parseJsonLoose,
  cleanOutgoing,
  fabricationHit,
  fallbackPlan,
  isFallbackPlan,
  isPermanentLlmError,
  planRetryDelayMs,
  PLAN_RETRY_MAX_ATTEMPTS,
  PLAN_RETRY_CUTOFF_HOUR,
  PLAN_EVENTS_MIN,
  PLAN_EVENTS_MAX,
  lifeAroundNow,
  sendPrivate,
  readState,
  writeState,
  parseRange,
  parseQuietRange,
  inQuietNow,
  beforeContext,
  beforeLlmMessages,
  lifeStateSnapshot,
  planSummary,
  currentDoing,
  ensureDayPlan,
  tickSleep,
  sleepView,
  isQuietAsleep,
  // ── 因果链（v2.4.0）纯函数出口，供单测与排障 ──
  similarityOf,
  isLongTermOngoing,
  advanceOngoingBook,
  ongoingPressure,
  ongoingBlockFor,
  enforceOngoing,
  carryTemplateFor,
  rememberCarryOver,
  carryBlockFor,
  markCarryUsed,
  seedsFromPlan,
  pickSeeds,
  seedBlockFor,
  markSeedsUsed,
  pruneCausalState,
  endDeparture,
  // ── 天气与本地历法（v2.6.0）纯函数出口，供单测与排障 ──
  describeDay,
  refreshWeatherIfNeeded,
  buildAmbientForChat,
  ambientDigestOf,
  buildPrivateLifeNote,
  extractUnreadTextFromUserPrompt,
  needsAmbientByTopic,
  formatWeatherForChatDetail,
  __sleepInternals: { sleepView, isSleeping: (state, s, now) => isQuietAsleep(state, s, now), tickSleep, ownerWake, nightKeyOf, latestWakeTs, inNightWindow, matchGoodnight },
  aiOverride: null,             // 测试替身：设成函数即绕过真实模型（生产不使用）
  llmOverride: null,            // 测试替身：设成函数即绕过 callLLM（生产不使用）
  httpFetchOverride: null,      // 测试替身：设成函数即绕过真实 HTTP（生产不使用）
  linkedTgIdsOverride: null     // 测试替身：设成函数即绕过磁盘 ownerLinks 读取（生产不使用）
};
