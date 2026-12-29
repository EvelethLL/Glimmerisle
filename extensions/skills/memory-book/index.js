// 记忆簿 v2（memory-book）—— 0.5 原生技能（0.4 记忆簿 + deep-memory 合并重写）
//
// ── 一个库、两种记忆 ─────────────────────────────────────────────────────
//   ① 长效记忆：按群 → 按人 → 事件流水（谁做过什么/答应过什么/后来怎样）。
//      性格类稳定印象走宿主自带 memory_append（分工见提示词段），这里只管事件。
//      她自己的生活用 kind=日记 记在自己的档案里（chatKey=*self*），重要的打★。
//   ② 思考模式：没把握的事用 research 查网页/B站，结论连着问题存进 knowledge，
//      下次谁再提一句 recall 就拿出来 —— 这是两个模式的联动点。
//   ★ 精华：important=true 的事件/结论每轮必注入（长期大事），有数量上限。
//
// ── 0.5 接线（与 0.4 原版的差异）────────────────────────────────────────
//   · import src/config.js、src/web-search.js → 沙盒里必死；改 ctx.storage 单键存档、
//     搜索走宿主 web.search 能力（web-tools 提供）、B站走 ctx.http.fetch（需 net.outbound）。
//   · 模块级 export const hooks → 0.5 不收集，setup 里 ctx.hooks.on 显式注册。
//   · 0.4 式注册工具/双参回调 → ctx.registerTool / 0.5 原生双参（先 args 后 execution）。
//   · 注入位置修正：0.4 原版追加在系统提示尾部并称「前缀缓存还能命中」——在本机这种
//     system 在最前 + 2 万字 user 在后的请求结构里，system 尾部一变，后面全部缓存失效。
//     改为追加在**最后一条 user 消息末尾**（group-persona 同款通道，实测有效），
//     缓存只失效最后一小段。
//
// ── 存档 ─────────────────────────────────────────────────────────────────
//   ctx.storage 单键 'db'：{ people, knowledge, questions, state }（kv.json 人类可读）。
//   每人事件上限裁剪时：「答应」类与 ★精华 永远保留；结论库按「最久没用」淘汰。
//
// ── v2.1.0 新增：每天自动一条内心日记 ────────────────────────────────────
//   靠模型自己想起「该写日记了」实测靠不住（三天 0 条），改为每天固定时间用
//   llm.client 生成一条直写她的档案；错过的那天第二天开机补一条（最多一天）。

const SKILL_ID = 'memory-book';
const BUILD_TAG = 'v2.5.0'; // 必须与 skill.json 的 version 同步（宿主 ctx 不暴露自身版本，只能手写）
const LOG_TAG = '记忆簿';
const SELF_CHAT = '*self*';   // 她自己的日记档（不分群：她的生活是同一条命）
const SELF_ID = 'self';

const KINDS = ['做的事', '答应', '偏好', '近况', '日记', '梗', '结论'];

const DEFAULTS = {
  digestEnabled: true,
  maxInjectChars: 1500,
  essenceMaxItems: 8,
  maxEventsPerPerson: 60,
  maxKnowledge: 300,
  researchScope: 'both',
  researchDailyLimit: 12,
  fetchTopPage: true,
  // 每日内心日记（v2.1.0）：每天固定一条，写她自己的心里事，不依赖模型主动调工具
  diaryEnabled: true,
  diaryHour: 23,
  diaryMinute: 30,
  diaryCatchUp: true,
  diaryMaxChars: 160,
  diaryPersonaHint: '',
  diaryChatDigestEnabled: true,
  diaryChatMaxPairs: 10,
  questionExpireDays: 7,
  starDecayEnabled: true,
  starDecayRecentDays: 10,
  starDecayOtherDays: 30,
  starTidyEnabled: true,
  starTidyIntervalDays: 3,
  starTidyMinCount: 6
};

let ctxRef = null;
let log = () => {};
let warn = () => {};

function settings() {
  let raw = {};
  try {
    raw = (ctxRef?.config && typeof ctxRef.config.all === 'function' ? ctxRef.config.all() : null) || {};
  } catch { raw = {}; }
  return { ...DEFAULTS, ...raw };
}

// ── 存档（ctx.storage 单键）──────────────────────────────────────────────

const emptyDb = () => ({
  people: { version: 1, chats: {} },
  knowledge: { version: 1, items: [] },
  questions: { version: 1, items: [] },
  state: { version: 1, day: '', research: 0 }
});

let dbCache = null;

function loadDb() {
  if (dbCache) return dbCache;
  const fresh = emptyDb();
  try {
    const j = ctxRef?.storage?.get?.('db');
    if (j && typeof j === 'object' && !Array.isArray(j)) {
      for (const key of Object.keys(fresh)) {
        if (j[key] && typeof j[key] === 'object' && !Array.isArray(j[key])) {
          fresh[key] = { ...fresh[key], ...j[key] };
        }
      }
    }
  } catch (e) {
    warn(`存档读取失败（将重建空库）：${e?.message ?? e}`);
  }
  dbCache = fresh;
  return fresh;
}

/** 从宿主存储重新加载最新存档，避免与小屋面板直接编辑/删除发生缓存覆盖。 */
function reloadDb() {
  dbCache = null;
  return loadDb();
}

function saveDb(part) {
  const d = loadDb();
  try {
    ctxRef?.storage?.set?.('db', d);
    return true;
  } catch (e) {
    warn(`存档写入失败（${part}）：${e?.message ?? e}`);
    return false;
  }
}

// ── 小工具 ───────────────────────────────────────────────────────────────

const pad2 = (n) => String(n).padStart(2, '0');
const dayKeyOf = (ts = Date.now()) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};
const startOfDay = (ts) => { const d = new Date(ts); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };
const fmtDay = (ts) => { const d = new Date(ts); return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };
/** 「今天/昨天/3天前/09-12」—— 相对时间模型更敏感。 */
function label(ts) {
  const diff = Math.round((startOfDay(Date.now()) - startOfDay(ts)) / 86400000);
  if (diff <= 0) return '今天';
  if (diff === 1) return '昨天';
  if (diff < 7) return `${diff}天前`;
  return fmtDay(ts);
}

function clip(s, n) {
  const t = String(s ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

const BRIDGE_RESOLVER_KEY = Symbol.for('glimmerisle.telegramBridge.resolveMemoryTarget');

function resolveCanonicalTarget(chatKey, { userId = '' } = {}) {
  const rawChat = String(chatKey || '');
  const rawUid = String(userId ?? '').trim();
  const resolver = typeof internals?.identityResolverOverride === 'function'
    ? internals.identityResolverOverride
    : globalThis[BRIDGE_RESOLVER_KEY];
  if (typeof resolver === 'function' && rawChat) {
    try {
      const res = resolver(rawChat, rawUid ? { userId: rawUid } : {});
      if (res && typeof res === 'object' && res.chatKey) {
        return {
          chatKey: String(res.chatKey),
          userId: res.userId !== undefined ? String(res.userId ?? '').trim() : rawUid,
          mapped: Boolean(res.mapped),
        };
      }
    } catch { /* fallback to raw */ }
  }
  return { chatKey: rawChat, userId: rawUid, mapped: false };
}

/** 名字清洗：行首「备注(QQ:123)」或「备注(TG:123)」抄进来会让人分裂成两份档案。 */
function cleanName(s) {
  return String(s ?? '')
    .replace(/[（(]\s*(?:QQ|TG)\s*[:：]?\s*\d+\s*[)）]/gi, '')
    .replace(/^[\s@]+/, '')
    .trim()
    .slice(0, 40);
}
const normName = (s) => cleanName(s).replace(/\s+/g, '').replace(/[·・.,，。]/g, '').toLowerCase();

const ok = (text) => ({ content: String(text) });
const fail = (text) => ({ content: `错误：${text}`, isError: true });

// ── 人员库 ───────────────────────────────────────────────────────────────

function chatOf(chatKey, create = false) {
  const d = loadDb();
  const key = String(chatKey || 'unknown');
  if (create) {
    if (!d.people.chats[key] || typeof d.people.chats[key] !== 'object') d.people.chats[key] = { members: {} };
    if (!d.people.chats[key].members) d.people.chats[key].members = {};
    return d.people.chats[key];
  }
  const c = d.people.chats[key];
  return c && c.members ? c : null;
}

/** 找人：QQ 号优先，其次正名/别名，最后包含匹配。只在本群范围找（跨群带私事是原则问题）。 */
function findMember(chat, { userId = '', name = '' } = {}) {
  if (!chat) return null;
  const members = chat.members || {};
  const uid = String(userId ?? '').trim();
  if (uid && members[uid]) return members[uid];
  const n = normName(name);
  if (!n) return null;
  let loose = null;
  for (const m of Object.values(members)) {
    if (normName(m.name) === n) return m;
    if ((m.aliases || []).some((a) => normName(a) === n)) return m;
    const mn = normName(m.name);
    if (!loose && mn && (mn.includes(n) || n.includes(mn))) loose = m;
  }
  return loose;
}

/** 裁剪：★精华与「答应」永远保留，其余保最近 N 条；硬上限 3 倍防单人撑爆。 */
function trimEvents(member, max) {
  const list = Array.isArray(member.events) ? member.events : [];
  if (list.length <= max) return;
  const keep = list.filter((e) => e.star === true || e.kind === '答应').length;
  const budget = Math.max(10, max - Math.min(keep, Math.floor(max / 2)));
  const recent = new Set(list.slice(-budget));
  let next = list.filter((e) => recent.has(e) || e.star === true || e.kind === '答应');
  const hard = Math.max(max, 30) * 3;
  if (next.length > hard) next = next.slice(-hard);
  member.events = next.sort((a, b) => a.ts - b.ts);
}

function upsertMember(chatKey, { userId, name }) {
  const chat = chatOf(chatKey, true);
  const now = Date.now();
  const uid = String(userId ?? '').trim();
  const display = cleanName(name) || uid;
  let member = findMember(chat, { userId: uid, name: display });

  // 以前只报了名字（伪 id n:xxx），现在知道数字号了 → 并档
  if (uid && /^\d{4,19}$/.test(uid)) {
    const pseudo = chat.members[`n:${display}`];
    if (pseudo && pseudo.id !== uid) {
      if (!member || member.id !== uid) {
        const target = chat.members[uid] || { id: uid, name: display, aliases: [], firstTs: pseudo.firstTs || now, lastTs: now, events: [] };
        target.events = [...(target.events || []), ...(pseudo.events || [])].sort((a, b) => a.ts - b.ts);
        if (!target.aliases.includes(pseudo.name) && pseudo.name !== target.name) target.aliases.push(pseudo.name);
        chat.members[uid] = target;
        member = target;
      }
      delete chat.members[`n:${display}`];
    }
  }

  if (!member) {
    const id = /^\d{4,19}$/.test(uid) ? uid : `n:${display || '某人'}`;
    member = chat.members[id] || { id, name: display || id, aliases: [], firstTs: now, lastTs: now, events: [] };
    chat.members[id] = member;
  }
  if (display && member.name !== display) {
    const prev = member.name;
    member.name = display;
    if (prev && prev !== member.id && !member.aliases.includes(prev)) member.aliases.push(prev);
    member.aliases = (member.aliases || []).slice(-5);
  }
  member.lastTs = now;
  if (!member.firstTs) member.firstTs = now;
  return { chat, member };
}

function newEventId() {
  return `ev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

function addEvent(chatKey, { userId, name, kind, text, star, ts }) {
  const s = settings();
  const now = Date.now();
  const at = Number(ts) > 0 ? Number(ts) : now;   // 补写前一天时用那天的时间，不落在今天
  const { member } = upsertMember(chatKey, { userId, name });
  member.events = Array.isArray(member.events) ? member.events : [];
  member.events.push({
    id: newEventId(),
    ts: at,
    kind,
    text: clip(text, 300),
    ...(star ? { star: true, lastActiveTs: at } : {})
  });
  trimEvents(member, Math.max(10, Number(s.maxEventsPerPerson) || 60));
  saveDb('people');
  return member;
}

// ── ★ 长期精华生命周期（方案 A：永不自动删除 + 遗忘曲线退星 + 低频模型整理）────

const STAR_EDITABLE_KINDS = ['做的事', '答应', '偏好', '近况', '梗'];
const clampNum = (v, fb, lo, hi) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : fb;
};

function eventStableKey(chatKey, memberId, e, idx) {
  if (e?.id) return String(e.id);
  return `${chatKey}|${memberId}|${Number(e?.ts) || 0}|${idx}`;
}

function findStarTarget(d, { key = '', id = '', chatKey = '', memberId = '', ts = 0 } = {}) {
  const chats = d?.people?.chats && typeof d.people.chats === 'object' ? d.people.chats : {};
  const wantId = String(id || '').trim();
  const wantKey = String(key || '').trim();
  const wantChat = String(chatKey || '').trim();
  const wantMember = String(memberId || '').trim();
  const wantTs = Number(ts) || 0;

  for (const [ck, chat] of Object.entries(chats)) {
    if (ck === SELF_CHAT) continue;
    for (const [mid, member] of Object.entries(chat?.members || {})) {
      const events = Array.isArray(member?.events) ? member.events : [];
      for (let i = 0; i < events.length; i += 1) {
        const e = events[i];
        if (!e || e.kind === DIARY_KIND) continue;
        if (wantId && String(e.id || '') === wantId) {
          return { chatKey: ck, memberId: mid, member, events, index: i, event: e };
        }
        if (wantKey && eventStableKey(ck, mid, e, i) === wantKey) {
          return { chatKey: ck, memberId: mid, member, events, index: i, event: e };
        }
        if (wantChat && wantMember && wantTs > 0 && ck === wantChat && String(member?.id || mid) === wantMember && Number(e.ts) === wantTs) {
          return { chatKey: ck, memberId: mid, member, events, index: i, event: e };
        }
      }
    }
  }
  return null;
}

function starDaysLeft(e, s = settings(), now = Date.now()) {
  if (!e || e.star !== true || e.kind === DIARY_KIND) return null;
  if (e.starLocked === true || e.kind === '答应') return null;
  if (s.starDecayEnabled === false) return null;
  const limitDays = e.kind === '近况'
    ? clampNum(s.starDecayRecentDays, 10, 1, 365)
    : clampNum(s.starDecayOtherDays, 30, 1, 365);
  const activeTs = Math.max(Number(e.lastActiveTs) || 0, Number(e.ts) || 0) || now;
  return Math.max(0, Math.ceil((activeTs + limitDays * 86400000 - now) / 86400000));
}

/** 本地遗忘曲线：只做退星归档（star=false, wasStar=true），绝不自动删除。 */
function applyStarDecay(d, s = settings(), now = Date.now()) {
  if (!d?.people?.chats || s.starDecayEnabled === false) return { changed: false, demoted: 0 };
  const recentDays = clampNum(s.starDecayRecentDays, 10, 1, 365);
  const otherDays = clampNum(s.starDecayOtherDays, 30, 1, 365);
  let demoted = 0;
  for (const [ck, chat] of Object.entries(d.people.chats)) {
    if (ck === SELF_CHAT) continue;
    for (const member of Object.values(chat?.members || {})) {
      for (const e of (member?.events || [])) {
        if (!e || e.star !== true || e.kind === DIARY_KIND) continue;
        if (e.starLocked === true || e.kind === '答应') continue;
        const limitDays = e.kind === '近况' ? recentDays : otherDays;
        const activeTs = Math.max(Number(e.lastActiveTs) || 0, Number(e.ts) || 0);
        if (activeTs > 0 && now - activeTs >= limitDays * 86400000) {
          e.star = false;
          e.wasStar = true;
          e.demotedAt = now;
          e.demoteReason = `超过 ${limitDays} 天未提及，自动退星归档`;
          demoted += 1;
        }
      }
    }
  }
  return { changed: demoted > 0, demoted };
}

/** 聊天里提到某条 ★ 精华的关键词（命中 ≥2 个词）→ 刷新它的活跃时间，延迟淡忘。 */
function refreshStarsFromText(d, text, now = Date.now()) {
  const q = String(text ?? '').trim();
  if (!d?.people?.chats || q.length < 3) return false;
  const qTokens = extractTopicTokens(q).tokens;
  if (qTokens.size < 2) return false;
  let refreshed = false;
  for (const [ck, chat] of Object.entries(d.people.chats)) {
    if (ck === SELF_CHAT) continue;
    for (const member of Object.values(chat?.members || {})) {
      for (const e of (member?.events || [])) {
        if (!e || e.star !== true || e.kind === DIARY_KIND) continue;
        const evTokens = extractTopicTokens(e.text).tokens;
        let hits = 0;
        for (const t of evTokens) {
          if (qTokens.has(t)) {
            hits += 1;
            if (hits >= 2) break;
          }
        }
        if (hits >= 2) {
          e.lastActiveTs = now;
          refreshed = true;
        }
      }
    }
  }
  return refreshed;
}

// ── 主题查重、合并与废条拦截（v2.3.0）────────────────────────────────────

const TOPIC_FILLER_RE = /(是什么梗|什么梗|是什么意思|是什么|怎么回事|怎么来的|为什么会|为什么叫|为什么|有没有|能不能|能否|是不是|最近|出处|来源|原曲|哪首歌|原意|意思|如何评价|原理|网络梗|怎么|什么|这个|那个|里的|关于|请问|一下|的是|是否有|更新内容|的|了|吗|呢|啊|吧|和|与|及|跟|或|在|是|有|被|把|给)/g;

/** 提取主题核心串与词袋（英文/数字词 + 中文 2 字 bigram/片段），用于笔记去重与疑问闭环。 */
export function extractTopicTokens(text) {
  const cleaned = String(text ?? '')
    .toLowerCase()
    .replace(/[（()）【】[\]「」『』《》""''"':：,，.。!?！？、;；/\\|~·・\-—_+]+/g, ' ')
    .replace(TOPIC_FILLER_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const tokens = new Set();
  const asciiMatches = cleaned.match(/[a-z0-9]{2,}/g) || [];
  for (const w of asciiMatches) {
    tokens.add(w);
    const alphaPrefix = /^([a-z]{2,})\d+$/.exec(w);
    if (alphaPrefix) tokens.add(alphaPrefix[1]);
  }

  const zhOnly = cleaned.replace(/[a-z0-9]+/g, ' ');
  const zhChunks = zhOnly.match(/[\u4e00-\u9fa5]{2,}/g) || [];
  for (const chunk of zhChunks) {
    tokens.add(chunk);
    if (chunk.length >= 3) {
      for (let i = 0; i <= chunk.length - 2; i += 1) {
        tokens.add(chunk.slice(i, i + 2));
      }
    }
  }

  const core = cleaned.replace(/\s+/g, '');
  return { core, tokens };
}

/** 计算两段文本的主题相似度 [0, 1]。 */
export function topicSimilarity(aText, bText) {
  const a = extractTopicTokens(aText);
  const b = extractTopicTokens(bText);

  if (a.core.length >= 2 && b.core.length >= 2) {
    if (a.core === b.core) return 1;
    const shorter = a.core.length <= b.core.length ? a.core : b.core;
    const longer = a.core.length <= b.core.length ? b.core : a.core;
    if (shorter.length >= 3 && longer.includes(shorter)) return 0.85;
  }

  if (!a.tokens.size || !b.tokens.size) return 0;
  let inter = 0;
  let soleToken = '';
  for (const t of a.tokens) {
    if (b.tokens.has(t)) {
      inter += 1;
      soleToken = t;
    }
  }
  if (inter === 0) return 0;

  const dice = (2 * inter) / (a.tokens.size + b.tokens.size);
  const overlap = inter / Math.min(a.tokens.size, b.tokens.size);

  if (inter >= 2) {
    return Math.max(dice, overlap >= 0.6 ? 0.72 : 0);
  }
  if (soleToken.length === 2 && (a.core === soleToken.repeat(2) || b.core === soleToken.repeat(2))) {
    return 0.65;
  }
  if (soleToken.length >= 3 && (1 / a.tokens.size >= 0.5 || 1 / b.tokens.size >= 0.5)) {
    return 0.45;
  }
  return dice * 0.6;
}

/** 在已有结论中寻找与当前问题/结论最相似的词条。 */
export function findSimilarKnowledge(items, question, answer = '', { threshold = 0.52 } = {}) {
  if (!Array.isArray(items) || !items.length) return null;
  const qNorm = String(question ?? '').trim();
  const aNorm = String(answer ?? '').trim();
  if (!qNorm) return null;

  const qTokens = extractTopicTokens(qNorm).tokens;
  const qaTokens1 = (aNorm || items.some((it) => it?.answer)) ? extractTopicTokens(`${qNorm} ${aNorm}`).tokens : null;
  let best = null;

  for (const it of items) {
    if (!it || typeof it.question !== 'string') continue;
    const qSim = topicSimilarity(qNorm, it.question);
    let score = qSim;

    if (qSim < threshold && (aNorm || it.answer)) {
      const itTokens = extractTopicTokens(it.question).tokens;
      let qInter = 0;
      let sharedLongAscii = false;
      let sharedZhCount = 0;
      for (const t of qTokens) {
        if (!itTokens.has(t)) continue;
        qInter += 1;
        if (/^[a-z0-9]{3,}$/.test(t)) sharedLongAscii = true;
        else if (/^[\u4e00-\u9fa5]{2,}$/.test(t)) sharedZhCount += 1;
      }
      if (qInter >= 1 && qaTokens1) {
        const qaTokens2 = extractTopicTokens(`${it.question} ${it.answer || ''}`).tokens;
        let qaInter = 0;
        for (const t of qaTokens1) {
          if (qaTokens2.has(t)) qaInter += 1;
        }
        const minSize = Math.min(qaTokens1.size, qaTokens2.size) || 1;
        const qaOverlap = qaInter / minSize;
        if (qaOverlap >= 0.26 || qaInter >= 14) {
          score = Math.max(score, Math.min(0.82, 0.45 + qaOverlap));
        } else if (sharedLongAscii && sharedZhCount >= 2 && qaInter >= 6) {
          score = Math.max(score, 0.58);
        }
      }
    }

    if (score >= threshold) {
      if (!best || score > best.score || (score === best.score && (Number(it.ts) || 0) > (Number(best.item.ts) || 0))) {
        best = { item: it, score };
      }
    }
  }

  return best;
}

/** 拦截「搜不到 / 接口风控报错」的无效结论，避免污染正式笔记词条库。 */
export function isFailedResearchConclusion(answer, sources = []) {
  const text = String(answer ?? '').trim();
  if (!text) return true;
  const hasSources = Array.isArray(sources) && sources.length > 0;

  const strongFailRe = /两轮查证.{0,12}失败|查证.{0,12}失败|搜不到可靠资料|搜索.{0,12}失败|接口\s*412|B站.{0,10}风控|web_search.{0,20}失败|research.{0,20}失败|打不开.{0,12}(暂无|失败|等群友)|未查到任何|没查到任何|什么都没查到|啥也没查到/i;
  if (strongFailRe.test(text) && (!hasSources || /失败|风控|412|打不开/.test(text))) {
    return true;
  }

  if (!hasSources && text.length < 95) {
    const weakPart1 = /(搜不到|查不到|未找到|暂无可靠|未查证到|找不到).{0,30}(更新日志|出处|资料|信息|结果|证据|来源)/;
    const weakPart2 = /(推测|待群友|等群友|不编造|别再反复查|只返回|字典条目|词典解释)/;
    if (weakPart1.test(text) && weakPart2.test(text)) {
      return true;
    }
  }

  return false;
}

/** 结论条目：优先合并更新相似旧词条，避免重复入库；超额按「最久没用到」淘汰。 */
function addKnowledge(chatKey, { question, answer, sources, member, star }) {
  const s = settings();
  const d = loadDb();
  const now = Date.now();
  const cleanQ = clip(question, 200);
  const cleanA = clip(answer, 400);
  const cleanSources = (sources || []).slice(0, 5);

  const hit = findSimilarKnowledge(d.knowledge.items, cleanQ, cleanA);
  let item;
  let merged = false;

  if (hit) {
    item = hit.item;
    merged = true;
    item.ts = now;
    item.answer = cleanA;
    if (cleanQ.length <= Math.max(String(item.question || '').length + 10, 48)) {
      item.question = cleanQ;
    }
    item.sources = [...new Set([...(item.sources || []), ...cleanSources])].slice(0, 5);
    if (member) {
      item.userIds = [...new Set([...(item.userIds || []), member.id])];
      item.names = [...new Set([...(item.names || []), member.name])];
    }
    if (star) item.star = true;
  } else {
    item = {
      id: `k${now.toString(36)}${Math.random().toString(36).slice(2, 5)}`,
      ts: now,
      question: cleanQ,
      answer: cleanA,
      sources: cleanSources,
      chatKey: String(chatKey || ''),
      userIds: member ? [member.id] : [],
      names: member ? [member.name] : [],
      usedAt: 0,
      ...(star ? { star: true } : {})
    };
    d.knowledge.items.push(item);
    const cap = Math.max(50, Number(s.maxKnowledge) || 300);
    if (d.knowledge.items.length > cap) {
      // ★结论不淘汰；其余先丢最久没被 recall 用到的
      const keep = d.knowledge.items.filter((it) => it.star === true);
      let pool = d.knowledge.items.filter((it) => it.star !== true)
        .sort((a, b) => (a.usedAt || a.ts) - (b.usedAt || b.ts)).slice(-(cap - keep.length));
      d.knowledge.items = [...keep, ...pool].sort((a, b) => a.ts - b.ts);
    }
  }
  saveDb('knowledge');

  // 疑问闭环：同一个或高度相似的问题查明白了，从「还没弄明白」里划掉
  const qn = normName(cleanQ);
  let closed = false;
  for (const q of d.questions.items) {
    if (q.status !== 'open' || !q.question) continue;
    const qqn = normName(q.question);
    const literalMatch = Boolean(qqn && (qqn === qn || qn.includes(qqn) || qqn.includes(qn)));
    const simMatch = topicSimilarity(cleanQ, q.question) >= 0.42 || topicSimilarity(`${cleanQ} ${cleanA}`, q.question) >= 0.42;
    if (literalMatch || simMatch) {
      q.status = 'closed';
      q.closedTs = now;
      closed = true;
    }
  }
  if (closed) saveDb('questions');
  return { item, merged };
}

const whoLabel = (m, chatKey = '') => {
  if (m && m.id && /^\d+$/.test(m.id)) {
    const prefix = /^tg:/i.test(String(chatKey || '')) ? 'TG' : 'QQ';
    return `${m.name}（${prefix}:${m.id}）`;
  }
  return m?.name ?? '某人';
};

// ── 工具：remember ───────────────────────────────────────────────────────

const TOOL_REMEMBER = {
  id: 'remember',
  name: '记住一件事',
  category: 'memory',
  icon: '📔',
  description: '把「谁做过什么 / 答应了什么 / 后来怎样了」或「你自己的日记」写进本机长期记忆库，会一直留着。'
    + '典型场景：有人说换了工作、要去旅行、考试、养的猫生病、游戏打到哪了；有人答应了什么；老事有了后续；你自己想补记的心事（kind=日记，每天夜里会自动写一条，一般不用手动）。'
    + '也用来存查证结论：kind 传「结论」，about 填你查的问题，what 写你自己总结的一句话，sources 填关键链接；同主题会自动更新合并旧词条，未查出结果的报错不要存。'
    + '不要用它记寒暄、一次性情绪、谁刚发了张图；性格类的稳定印象请用 memory_append。',
  params: {
    type: 'object',
    properties: {
      what: { type: 'string', description: '一句话写清发生了什么，带具体细节和时间。例：「周三说下个月带爸妈去成都玩，怕辣」' },
      who: { type: 'string', description: '是谁：名字或群名片。kind=日记 时不填；kind=结论 且结论与某人相关时才填。' },
      userId: { type: 'string', description: '可选：这个人的 QQ 号（消息行首括号里的数字）。填了最准，名字会改、会撞。' },
      kind: {
        type: 'string',
        enum: KINDS,
        description: '「做的事」发生过的事；「答应」承诺过要做（永远保留）；「偏好」明确说的喜好/雷点；「近况」当前状态；「日记」你自己的心事（每天夜里自动写一条，平时不用手动，只有想补记时才用，不用填 who）；「梗」他自己的梗/口头禅；「结论」你查证后得到的知识。'
      },
      about: { type: 'string', description: 'kind=结论 时必填：这条结论回答的是哪个问题（下次有人问同样的事就能对上）。' },
      sources: { type: 'string', description: 'kind=结论 时可选：关键来源链接，多个用空格或逗号分隔。' },
      important: { type: 'boolean', description: '真正的长期大事（重要承诺、生日、大变化）传 true 打★——★条目每轮都会被读到，要省着用。' }
    },
    required: ['what'],
    additionalProperties: false
  },
  scopes: [],
  execute: async (args, execution) => {
    execution?.signal?.throwIfAborted?.();
    reloadDb();
    const what = clip(args?.what, 300);
    if (!what) return fail('what 是空的：用一句话写清发生了什么。');
    const kind = KINDS.includes(String(args?.kind ?? '').trim()) ? String(args?.kind).trim() : '做的事';
    const chatKey = String(execution?.chatKey || 'unknown');
    const userId = String(args?.userId ?? '').trim();
    const who = cleanName(args?.who);
    const star = args?.important === true;
    const canonical = resolveCanonicalTarget(chatKey, { userId });

    if (kind === '结论') {
      const question = clip(args?.about, 200);
      if (!question) return fail('kind=结论 时必须给 about：这条结论回答的是哪个问题。');
      let member = null;
      if (who || canonical.userId) {
        const found = findMember(chatOf(canonical.chatKey), { userId: canonical.userId, name: who });
        if (found) member = found;
      }
      const sources = String(args?.sources ?? '')
        .split(/[\s,，、]+/).map((x) => x.trim()).filter((x) => /^https?:\/\//i.test(x)).slice(0, 5);
      if (isFailedResearchConclusion(what, sources)) {
        return ok('这条看起来是「没查到 / 接口受限」的过程记录，没有存入正式笔记词条（避免污染词条库）。真没查清时直接说不确定或问群友就行，等拿到确切结论再存。');
      }
      const { item, merged } = addKnowledge(canonical.chatKey, { question, answer: what, sources, member, star });
      const tail = member ? `，挂在了 ${member.name} 名下` : '';
      const head = merged ? '已更新已有笔记词条（未重复新建）' : '已存进结论库';
      return ok(`${head}${tail}${star ? '（★）' : ''}：\n问：${item.question}\n答：${item.answer}${item.sources?.length ? `\n来源：${item.sources.length} 条` : ''}`);
    }

    // 日记 → 她自己的档案（不分群）；「我」也归档到自己
    const isSelf = kind === '日记' || who === '我' || who === '自己';
    const targetChat = isSelf ? SELF_CHAT : canonical.chatKey;
    const targetName = isSelf ? '我（自己）' : who;
    const member = addEvent(targetChat, { userId: isSelf ? SELF_ID : canonical.userId, name: targetName, kind, text: what, star });
    const total = (member.events || []).length;
    const tag = isSelf ? '你自己' : whoLabel(member, targetChat);
    return ok(`已记住${star ? '（★ 长期精华）' : ''} · ${tag} · ${kind} · ${label(Date.now())}：${what}\n（名下现在共 ${total} 条记录）`);
  }
};

// ── 检索：拆词 + 同义扩展 + 打分（v2.2.0）────────────────────────────────
//
// 老版本只有 `text.includes(keyword)` 一条硬匹配：问「腰疼」翻不到「腰不舒服」，
// 写两个词就一个都匹配不上，结果还只能按时间倒序取最后 N 条。
// 现在：拆词 → 同义扩展 → 命中一组 +6 → ★/「答应」加权 → 30 天内略微靠前 → 排序。

const SEARCH_SYNONYMS = [
  ['腰疼', '腰痛', '腰酸', '腰不舒服', '腰椎'],
  ['头疼', '头痛', '脑袋疼', '偏头痛'],
  ['感冒', '着凉', '发烧', '咳嗽', '流鼻涕'],
  ['猫', '喵', '猫咪', '小猫', '猫猫'],
  ['狗', '汪', '狗狗', '柯基', '柴犬'],
  ['考试', '考研', '考公', '笔试', '面试', '复试', '上岸'],
  ['工作', '上班', '加班', '公司', '打工', '实习', 'offer'],
  ['游戏', '开黑', '上分', '抽卡', '副本', '剧情'],
  ['旅游', '旅行', '出门玩', '放假', '机票', '酒店'],
  ['生日', '过生日', '生日礼物'],
  ['答应', '承诺', '说好', '保证'],
  ['失眠', '睡不着', '熬夜', '睡得晚'],
  ['搬家', '搬到', '新家', '租房'],
  ['分手', '在一起', '谈恋爱', '喜欢的人']
];

/** 查询串拆词：空格、逗号、顿号、斜杠都算分隔。 */
export function tokenizeQuery(q) {
  return String(q ?? '')
    .split(/[\s,，、;；/|]+/)
    .map((x) => x.trim())
    .filter(Boolean)
    .slice(0, 8);
}

/** 一个词 → 一组同义说法（含原词）。同义词表按「组」命中，避免重复加分。 */
export function expandTerm(term) {
  const t = String(term ?? '').trim();
  if (!t) return [];
  const out = new Set([t]);
  for (const group of SEARCH_SYNONYMS) {
    if (group.some((w) => t.includes(w) || w.includes(t))) for (const w of group) out.add(w);
  }
  return [...out];
}

/** 相关度：命中一组 +6；★ +3；「答应」类 +2；30 天内的事略微靠前。 */
export function scoreText(text, groups, ts = 0, now = Date.now(), { star = false, kind = '' } = {}) {
  const t = String(text ?? '');
  if (!t || !Array.isArray(groups) || !groups.length) return 0;
  let score = 0;
  let hit = 0;
  for (const group of groups) {
    if (group.some((w) => w && t.includes(w))) { score += 6; hit += 1; }
  }
  if (!hit) return 0;
  if (star) score += 3;
  if (kind === '答应') score += 2;
  const days = Math.max(0, (now - (Number(ts) || 0)) / 86400000);
  score += Math.max(0, 3 - days / 30);
  return score;
}

/** 「最近/这周/这个月/全部」→ 起始时间戳（0 = 不限）。 */
export function rangeStart(range, now = Date.now()) {
  const r = String(range || 'all').toLowerCase();
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  if (r === 'today') return d.getTime();
  if (r === 'week') return d.getTime() - 6 * 86400000;
  if (r === 'month') return d.getTime() - 29 * 86400000;
  return 0;
}

/** 跨群结果里标一下是哪个群，免得把两个群的同名人搞混。 */
function shortChat(key) {
  const k = String(key || '');
  const tg = /^tg:(\w+):(.+)$/i.exec(k);
  if (tg) return tg[1].toLowerCase() === 'group' ? `TG群${tg[2]}` : `TG私聊${tg[2]}`;
  const m = /^(\w+):(.+)$/.exec(k);
  if (!m) return k;
  return m[1] === 'group' ? `群${m[2]}` : `${m[1]}:${m[2]}`;
}

// ── 工具：recall ─────────────────────────────────────────────────────────

const TOOL_RECALL = {
  id: 'recall',
  name: '翻自己的记忆簿',
  category: 'memory',
  icon: '🔖',
  description: '查本机长期记忆库：某个人做过什么、答应过什么、后来怎样了，你自己的生活（person=我），以及查证过的结论。'
    + '有人提起过去的事、问你「还记得吗」、翻旧账，或你正要接一个人的话却想不起他是谁时，先查再用。'
    + '查询会自动扩同义说法（问「腰疼」也能翻到「腰不舒服」），多个词用空格分开，按相关度排序；本群找不到就加 scope=all 跨群找。'
    + '查不到就是真没有 —— 老实说记不清，别编。',
  params: {
    type: 'object',
    properties: {
      person: { type: 'string', description: '查谁：名字、群名片或 QQ 号；查你自己的生活传「我」。不填就按关键词全群搜。' },
      keyword: { type: 'string', description: '可选：关键词。多个词用空格/逗号分开（如「成都 辣」「考研 复试」），命中任意一组就算相关，同义说法会自动扩展。' },
      range: { type: 'string', enum: ['all', 'today', 'week', 'month'], description: '只看多久以内的事：today=今天、week=最近 7 天、month=最近 30 天、all=全部（默认）。' },
      scope: { type: 'string', enum: ['chat', 'all'], description: '找的范围：chat=当前这个群（默认）、all=所有群（本群翻不到时用）。' },
      limit: { type: 'integer', description: '最多返回几条记录，默认 8，最多 20。' }
    },
    required: [],
    additionalProperties: false
  },
  scopes: [],
  execute: async (args, execution) => {
    execution?.signal?.throwIfAborted?.();
    const s = settings();
    const chatKey = String(execution?.chatKey || 'unknown');
    const personRaw = String(args?.person ?? '').trim();
    const keyword = clip(args?.keyword, 60);
    const limit = Math.min(20, Math.max(1, Number(args?.limit) || 8));
    const scope = String(args?.scope || 'chat').toLowerCase() === 'all' ? 'all' : 'chat';
    const now = Date.now();
    const since = rangeStart(args?.range, now);
    const terms = tokenizeQuery(keyword);
    const groups = terms.map(expandTerm).filter((g) => g.length);
    const d = reloadDb();
    const isSelfQuery = personRaw === '我' || personRaw === '自己';
    const rawPersonId = /^\d{4,19}$/.test(personRaw) ? personRaw : '';
    const canonical = isSelfQuery
      ? { chatKey: SELF_CHAT, userId: SELF_ID, mapped: false }
      : resolveCanonicalTarget(chatKey, { userId: rawPersonId });
    const chat = chatOf(canonical.chatKey);

    let member = null;
    let memberChatKey = canonical.chatKey;
    if (isSelfQuery) {
      member = findMember(chat, { userId: SELF_ID, name: '我（自己）' });
    } else if (personRaw) {
      member = findMember(chat, { userId: canonical.userId, name: personRaw });
      if (!member && canonical.mapped) {
        const legacy = findMember(chatOf(chatKey), { userId: rawPersonId, name: personRaw });
        if (legacy) { member = legacy; memberChatKey = chatKey; }
      }
      if (!member && scope === 'all') {
        for (const [key, c] of Object.entries(d.people.chats || {})) {
          if (key === canonical.chatKey || key === chatKey) continue;
          const found = findMember(c, { userId: rawPersonId, name: personRaw });
          if (found) { member = found; memberChatKey = key; break; }
        }
      }
      if (!member) {
        return ok(`本地库里没有「${cleanName(personRaw)}」的记录（记忆只记聊过天的群友；也可能他还没被记过）。`
          + (scope === 'all' ? '' : '\n如果是别的群认识的，加 scope=all 再找一次。'));
      }
    }

    const lines = [];
    // 一条记录与这次查询的相关度：没给关键词就只按时间；给了就按「命中几组词」打分
    const hitOf = (e) => {
      const ts = Number(e?.ts) || 0;
      if (since && ts < since) return 0;
      if (!groups.length) return 1;
      return scoreText(`${e.text} ${e.kind}`, groups, ts, now, { star: e.star, kind: e.kind });
    };
    const byScore = (arr) => arr.sort((a, b) => (b.score - a.score) || ((Number(b.e?.ts) || 0) - (Number(a.e?.ts) || 0)));

    // 1) 事件（做过的事 / 答应 / 偏好 / 近况 / 日记 / 梗）
    let touchedStarRecall = false;
    if (member) {
      const scored = byScore((member.events || []).map((e) => ({ e, score: hitOf(e) })).filter((x) => x.score > 0));
      const ev = scored.slice(0, limit);
      const where = (memberChatKey === chatKey || memberChatKey === canonical.chatKey) ? '' : `（在 ${shortChat(memberChatKey)}）`;
      lines.push(`【${isSelfQuery ? '你自己的日记' : whoLabel(member, memberChatKey)}${where} · 共 ${(member.events || []).length} 条${keyword ? `，匹配「${keyword}」${scored.length} 条` : ''}】`);
      if (!ev.length) lines.push(keyword ? '（这个说法下没有记录 —— 同义说法已经帮你扩过了，那就是真没有）' : '（还没有任何记录）');
      for (const { e } of ev) {
        if (e.star === true) { e.lastActiveTs = now; touchedStarRecall = true; }
        lines.push(`- ${label(e.ts)} ${e.kind}${e.star ? '★' : ''}：${clip(e.text, 160)}`);
      }
    } else {
      // 没指定人：本群按关键词找；scope=all 时把所有群都翻一遍
      if (keyword) {
        const chats = scope === 'all' ? Object.entries(d.people.chats || {}) : [[chatKey, chat]];
        const hits = [];
        for (const [key, c] of chats) {
          for (const m of Object.values(c?.members || {})) {
            for (const e of m.events || []) {
              const score = hitOf(e);
              if (score > 0) hits.push({ m, e, score, chatKey: key });
            }
          }
        }
        byScore(hits);
        lines.push(`【${scope === 'all' ? `跨 ${chats.length} 个群` : '本群'}搜「${keyword}」${terms.length > 1 ? `（${terms.length} 个词）` : ''} · ${hits.length} 条，按相关度】`);
        if (!hits.length) lines.push(`（没有匹配${scope === 'all' ? '' : '；换个说法，或加 scope=all 跨群再找'}）`);
        for (const h of hits.slice(0, limit)) {
          if (h.e.star === true) { h.e.lastActiveTs = now; touchedStarRecall = true; }
          const tag = scope === 'all' ? `[${shortChat(h.chatKey)}] ` : '';
          lines.push(`- ${tag}${h.m.name} ${label(h.e.ts)} ${h.e.kind}${h.e.star ? '★' : ''}：${clip(h.e.text, 140)}`);
        }
      } else {
        const members = Object.values(chat?.members || {}).sort((a, b) => (b.lastTs || 0) - (a.lastTs || 0));
        lines.push(`【这个群里我记着 ${members.length} 个人】`);
        for (const m of members.slice(0, 6)) {
          const last = (m.events || []).slice(-1)[0];
          lines.push(`- ${m.name}：${(m.events || []).length} 条${last ? `，最近 ${label(last.ts)} ${clip(last.text, 60)}` : ''}`);
        }
        if (!members.length) lines.push('（还是空的 —— 值得记的事可以用 remember 记下来）');
      }
    }
    if (touchedStarRecall) saveDb('people');

    // 2) 查证结论（全局共享：都是公开知识）—— 同样走多词 + 打分
    const kn = d.knowledge.items
      .filter((it) => !(member && !(it.userIds || []).includes(member.id) && !keyword))
      .map((it) => {
        const ts = Number(it.ts || it.createdAt || it.usedAt) || 0;
        const score = groups.length ? scoreText(`${it.question} ${it.answer}`, groups, ts, now) : 1;
        return { it, score, ts };
      })
      .filter((x) => x.score > 0 && (!since || x.ts >= since))
      .sort((a, b) => (b.score - a.score) || (b.ts - a.ts))
      .slice(0, Math.min(6, limit))
      .map((x) => x.it);
    if (kn.length) {
      lines.push('【查证过的结论】');
      for (const it of kn) {
        lines.push(`- 问：${clip(it.question, 60)}\n  答：${clip(it.answer, 140)}${(it.sources || []).length ? `（来源 ${it.sources.length} 条）` : ''}`);
        it.usedAt = Date.now();
      }
      saveDb('knowledge');
    }

    // 3) 宿主群档案印象（性格类，联动）：有就捎上，失败不影响查询
    if (member && !isSelfQuery && /^\d+$/.test(member.id)) {
      try {
        const memory = ctxRef?.capability?.('data.memory');
        // 宿主 check() 是 async：必须 await，否则拒绝的 Promise 逃出同步 try，
        // 一路变成 unhandledRejection → 主进程 fatal（2026-11-19 崩溃根因）。
        const list = (await memory?.query?.(memberChatKey || canonical.chatKey, { userId: member.id })) || [];
        const impressions = (Array.isArray(list) ? list : []).flatMap((m2) => (m2?.impressions ?? []).map((x) => String(x?.content ?? x)));
        if (impressions.length) {
          lines.push('【群档案里对他的印象】');
          for (const x of impressions.slice(-4)) lines.push(`- ${clip(x, 100)}`);
        }
      } catch { /* 印象接口不可用不影响记忆查询 */ }
    }

    // 4) 还没弄明白的疑问（过滤已过期或已被笔记回答的条目）
    const expireMs = Math.max(1, Number(s.questionExpireDays) || 7) * 86400000;
    const opens = d.questions.items
      .filter((q) => q.status === 'open'
        && (!q.chatKey || q.chatKey === chatKey || q.chatKey === canonical.chatKey)
        && (now - (Number(q.ts) || 0) <= expireMs)
        && !findSimilarKnowledge(d.knowledge.items, q.question, '', { threshold: 0.52 }))
      .slice(-2)
      .reverse();
    if (opens.length) {
      lines.push('【还没弄明白】');
      for (const q of opens) lines.push(`- ${clip(q.question, 70)}（${label(q.ts)}）`);
    }

    return ok(lines.join('\n') || '（记忆簿是空的）');
  }
};

// ── 工具：research ───────────────────────────────────────────────────────

const BILI_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

function stripTags(html) {
  return String(html ?? '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, ' ')
    .trim();
}

function tidyTitle(s) {
  return String(s ?? '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([【】《》「」（）()[\]])\s*/g, '$1')
    .replace(/([\u4e00-\u9fa5])\s+(?=[\u4e00-\u9fa5])/g, '$1')
    .replace(/([\u4e00-\u9fa5])\s+(?=[，。！？、：；])/g, '$1')
    .trim();
}

const fmtCount = (n) => {
  const v = Number(n) || 0;
  if (v >= 100000000) return `${(v / 100000000).toFixed(1)}亿`;
  if (v >= 10000) return `${(v / 10000).toFixed(1)}万`;
  return String(v);
};

/** B站视频搜索（匿名接口；412=风控，由调用方兜底走搜索引擎站内限定）。 */
async function biliSearch(question, limit) {
  const url = 'https://api.bilibili.com/x/web-interface/search/type'
    + `?search_type=video&keyword=${encodeURIComponent(question)}&page=1&page_size=20`;
  const res = await ctxRef.http.fetch(url, {
    headers: { 'user-agent': BILI_UA, referer: 'https://www.bilibili.com/' },
    signal: ctxRef.lifecycle?.signal
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  if (data?.code !== 0) throw new Error(`B站接口返回 ${data?.code} ${data?.message || ''}`.trim());
  const list = Array.isArray(data?.data?.result) ? data.data.result : [];
  return list.filter((r) => r && r.title).slice(0, limit).map((r) => ({
    title: tidyTitle(stripTags(r.title)) || '（无标题）',
    author: stripTags(r.author || ''),
    url: String(r.arcurl || '').replace(/^http:/, 'https:'),
    play: Number(r.play) || 0,
    duration: String(r.duration || ''),
    desc: clip(stripTags(r.description || ''), 100)
  }));
}

const TOOL_RESEARCH = {
  id: 'research',
  name: '查一下（网页 + B站）',
  category: 'web',
  icon: '🔎',
  description: '对一件你没把握的事去查：会先自动翻本地记忆库已有笔记，没有再去搜网页和 B站，把标题/摘要/播放量拿回来给你看。'
    + '适用：群友聊的新技术、新游戏、新梗、赛事、人物、公司、事件，或你自己起的好奇心。'
    + '查完请自己总结，再用 remember（kind=结论，about=这个问题）把结论存进库，同主题会自动更新合并。'
    + '不需要留档、只是当下看一眼的情况，用现成的 web_search 更快。',
  params: {
    type: 'object',
    properties: {
      question: { type: 'string', description: '要查什么：写成一句具体的话或几个关键词（「绝区零 2.0 值得回坑吗」比「游戏」好得多）。' },
      scope: {
        type: 'string',
        enum: ['both', 'web', 'bilibili'],
        description: '查哪儿。默认按设置；日常事实用 web，游戏/番剧/数码/教程这类有视频的加上 bilibili。'
      },
      force: {
        type: 'boolean',
        description: '本地笔记已有相关结论时默认直接返回已有笔记，不重复上网；仅当你确信事情可能有新进展或需要重新核实时传 true。'
      }
    },
    required: ['question'],
    additionalProperties: false
  },
  scopes: ['net.outbound'],
  execute: async (args, execution) => {
    execution?.signal?.throwIfAborted?.();
    const s = settings();
    const question = clip(args?.question, 200);
    if (!question) return fail('question 是空的：写清你要查什么。');

    const d0 = reloadDb();
    const localHit = findSimilarKnowledge(d0.knowledge.items, question, '', { threshold: 0.52 });
    if (localHit && args?.force !== true) {
      const it = localHit.item;
      it.usedAt = Date.now();
      saveDb('knowledge');
      const srcLine = (it.sources || []).length ? `\n来源：\n${it.sources.map((u) => `- ${u}`).join('\n')}` : '';
      return ok(`【小本本里已有记录 · ${label(it.ts)}】（未重复联网，也不消耗今日查证额度）\n问：${it.question}\n答：${it.answer}${srcLine}\n\n可直接按已有结论自然回复，无需再调用 remember 重复存笔记；仅当你确信有新进展或要核实时，传 force=true 重查。`);
    }

    const search = ctxRef?.hasCapability?.('web.search') ? ctxRef.capability('web.search') : null;
    if (!search || typeof search.search !== 'function') {
      return ok('搜索能力不可用（宿主 web-tools 未启用或搜索服务没配置）。先用现成的 web_search 查，查完记得用 remember（kind=结论）把结论存下来；或者老实说「这个我不太确定」。');
    }

    // 每日额度
    const limit = Number(s.researchDailyLimit) || 0;
    const d = reloadDb();
    const st = d.state;
    if (st.day !== dayKeyOf()) { st.day = dayKeyOf(); st.research = 0; }
    if (limit > 0 && st.research >= limit) {
      return ok(`今天已经查了 ${st.research} 次（上限 ${limit} 次），这次先不查了 —— 用手上已知的东西回答，或者直接说「这个我不太确定」。`);
    }
    st.research += 1;
    saveDb('state');

    const scope = ['both', 'web', 'bilibili'].includes(String(args?.scope)) ? String(args.scope) : String(s.researchScope || 'both');
    const wantWeb = scope === 'both' || scope === 'web';
    const wantBili = scope === 'both' || scope === 'bilibili';

    const lines = [];
    const errors = [];
    let web = [];

    if (wantWeb) {
      try {
        const r = await search.search(question, { signal: execution?.signal });
        web = (Array.isArray(r?.results) ? r.results : []).slice(0, 4);
      } catch (error) {
        errors.push(`网页搜索失败：${clip(error?.message ?? error, 120)}`);
      }
    }

    // 顺手读第一条正文：只看摘要容易停在标题层面
    let pageText = '';
    if (s.fetchTopPage !== false && web[0]?.url) {
      try {
        const r = await search.fetchPage(web[0].url, { signal: execution?.signal });
        pageText = clip(String(r?.body ?? r?.text ?? ''), 700);
      } catch (error) {
        errors.push(`打开第一条网页失败：${clip(error?.message ?? error, 90)}`);
      }
    }

    if (wantWeb && web.length) {
      lines.push('【网页】');
      web.forEach((x, i) => {
        lines.push(`${i + 1}. ${clip(x?.title, 80)}${x?.snippet ? ` — ${clip(x.snippet, 120)}` : ''}\n   ${x?.url}`);
      });
      if (pageText) lines.push(`\n【第一条正文摘录】\n${pageText}`);
    }

    let bili = [];
    let biliNote = '';
    if (wantBili) {
      try {
        bili = await biliSearch(question, 4);
      } catch (error) {
        // 风控兜底：搜索引擎站内限定找同一批视频（没有播放量，但有标题和链接）
        try {
          const r = await search.search(`site:bilibili.com ${question}`, { signal: execution?.signal });
          const hits = (Array.isArray(r?.results) ? r.results : []).filter((x) => /bilibili\.com/i.test(String(x?.url || ''))).slice(0, 4);
          if (hits.length) {
            bili = hits.map((x) => ({ title: stripTags(x?.title) || '（无标题）', author: '', url: x?.url, play: 0, duration: '', desc: clip(stripTags(x?.snippet || ''), 100) }));
            biliNote = '（B站接口被风控拦了，这批是搜索引擎在站内找到的，没有播放量）';
          } else {
            errors.push(`B站没查到：${clip(error?.message ?? error, 90)}`);
          }
        } catch {
          errors.push(`B站没查到：${clip(error?.message ?? error, 90)}`);
        }
      }
      if (bili.length) {
        lines.push(`\n【B站视频】${biliNote}（视频标题/简介往往比文章更接近真实口碑，播放量能看出这事热不热）`);
        bili.forEach((v, i) => {
          const meta = [v.author && `UP主 ${v.author}`, v.play ? `播放 ${fmtCount(v.play)}` : '', v.duration && `时长 ${v.duration}`]
            .filter(Boolean).join(' · ');
          lines.push(`${i + 1}. ${v.title}${meta ? `（${meta}）` : ''}${v.desc ? `\n   ${v.desc}` : ''}\n   ${v.url}`);
        });
      }
    }

    // 疑问先入库：查不到也是「还没弄明白」，先 reloadDb 防联网期间覆盖小屋面板的编辑/删除
    const dPost = reloadDb();
    const qn = normName(question);
    const nowQ = Date.now();
    const existingOpen = dPost.questions.items.find((q) => q.status === 'open'
      && (nowQ - (Number(q.ts) || 0) < 7 * 86400000)
      && (normName(q.question) === qn || topicSimilarity(question, q.question) >= 0.45));
    if (existingOpen) {
      existingOpen.ts = nowQ;
      saveDb('questions');
    } else {
      dPost.questions.items.push({ id: `q${nowQ.toString(36)}`, ts: nowQ, question, chatKey: String(execution?.chatKey || ''), status: 'open' });
      if (dPost.questions.items.length > 300) dPost.questions.items = dPost.questions.items.slice(-300);
      saveDb('questions');
    }

    if (!lines.length) {
      return ok(`两边都没查到有用的东西${errors.length ? `（${errors.join('；')}）` : ''}。\n`
        + '老实说一句「这个我不太确定」就好，或者把疑问直接问群友 —— 别编，也不要把报错存成笔记词条。');
    }

    if (errors.length) lines.push(`\n（${errors.join('；')}）`);
    if (localHit) {
      lines.push(`\n（提示：本机已有相似笔记「${clip(localHit.item.question, 40)}」，如需更新直接用 remember 同主题保存会自动覆盖合并，不会重复建条。）`);
    }
    lines.push('\n以上是材料，不是结论 —— 你自己判断：矛盾就说矛盾，来源太旧就说明。查明白后记得用 remember（kind=结论，about=这个问题）存一句你自己总结的话，下次就不用重查。');
    return ok(lines.join('\n'));
  }
};

// ── 工具：digest（只读预览，排查/自检用）────────────────────────────────

const TOOL_DIGEST = {
  id: 'digest',
  name: '查看这轮会注入的记忆',
  category: 'query',
  icon: '📖',
  description: '查看记忆簿当前对指定聊天实际会注入的摘要内容（只读，不发消息不改数据）。排查注入是否生效时使用。',
  params: {
    type: 'object',
    properties: {
      chatKey: { type: 'string', maxLength: 64, description: '要查看的聊天键，如 group:123456；省略时用当前会话。' },
      people: {
        type: 'array',
        description: '模拟「这轮说话的人」（可选）：如 [{"id":"123","name":"阿伟"}]。',
        items: {
          type: 'object',
          properties: { id: { type: 'string' }, name: { type: 'string' } },
          required: [],
          additionalProperties: false
        }
      }
    },
    required: [],
    additionalProperties: false
  },
  scopes: [],
  execute: async (args, execution) => {
    execution?.signal?.throwIfAborted?.();
    const chatKey = String(args?.chatKey || execution?.chatKey || 'unknown');
    const people = Array.isArray(args?.people) ? args.people : [];
    const text = buildDigest({ chatKey, people });
    return ok(text ? `将注入 ${text.length} 字：\n${text}` : '（当前没有可注入的记忆：库里还是空的）');
  }
};

// ── 每轮自动注入（消息末尾，缓存友好）──────────────────────────────────

/** 本轮触发「谁在说话」：before-context 收集、before-llm-messages 用掉即删。 */
const triggerInfo = new Map();

function collectTrigger(context = {}) {
  try {
    const key = String(context.chatKey || '');
    if (!key) return;
    const entries = Array.isArray(context.triggerEntries) ? context.triggerEntries : [];
    const people = [];
    const seen = new Set();
    const texts = [];
    for (const e of entries) {
      const t = String(e?.text ?? '').trim();
      if (t) texts.push(t);
      const id = String(e?.senderId ?? '').trim();
      if (!id || id === 'self' || seen.has(id)) continue;
      seen.add(id);
      people.push({ id, name: cleanName(e?.senderName) || id });
    }
    triggerInfo.set(key, { people, recentText: texts.join(' ').slice(-400), ts: Date.now() });
    if (triggerInfo.size > 40) triggerInfo.delete(triggerInfo.keys().next().value);
  } catch { /* 收集失败只是少点上下文 */ }
}

function buildDigest({ chatKey, people, recentText = '' } = {}) {
  const s = settings();
  const maxChars = Math.max(0, Number(s.maxInjectChars) || 0);
  if (!maxChars || s.digestEnabled === false) return '';
  const d = reloadDb();
  const nowDigest = Date.now();
  const decay = applyStarDecay(d, s, nowDigest);
  const refreshed = recentText ? refreshStarsFromText(d, recentText, nowDigest) : false;
  if (decay.changed) log(`★ 长期精华遗忘曲线已自动退星 ${decay.demoted} 条（仅归档，未删除）`);
  if (decay.changed || refreshed) saveDb('people');

  const canonicalChat = resolveCanonicalTarget(String(chatKey || ''));
  const chat = chatOf(canonicalChat.chatKey);
  const lines = [];

  // 1) ★长期精华（跨群全局，先看活跃时间、锁定优先）
  const essenceMax = Math.max(0, Number(s.essenceMaxItems) || 0);
  if (essenceMax > 0) {
    const stars = [];
    for (const c of Object.values(d.people.chats)) {
      for (const m of Object.values(c.members || {})) {
        for (const e of m.events || []) {
          if (e.star === true && e.kind !== DIARY_KIND) {
            stars.push({
              ts: e.ts,
              activeTs: Math.max(Number(e.lastActiveTs) || 0, Number(e.ts) || 0),
              locked: e.starLocked === true,
              text: `${e.kind}：${e.text}`,
              own: m.id === SELF_ID
            });
          }
        }
      }
    }
    for (const it of d.knowledge.items) {
      if (it.star === true) stars.push({ ts: it.ts, activeTs: Number(it.ts) || 0, locked: false, text: `结论【${it.question}】→ ${it.answer}`, own: false });
    }
    stars.sort((a, b) => (Number(b.locked) - Number(a.locked)) || (b.activeTs - a.activeTs) || (b.ts - a.ts));
    if (stars.length) {
      lines.push('【长期精华（★重要的事）】');
      for (const x of stars.slice(0, essenceMax)) lines.push(`- ${label(x.ts)} ${clip(x.text, 70)}`);
    }
  }

  // 2) 她自己最近的日记
  const self = findMember(chatOf(SELF_CHAT), { userId: SELF_ID, name: '我（自己）' });
  if (self) {
    const ev = (self.events || []).filter((e) => e.star !== true).slice(-2).reverse();
    if (ev.length) {
      lines.push('【你自己最近的日记】');
      for (const e of ev) lines.push(`- ${label(e.ts)} ${e.kind}：${clip(e.text, 60)}`);
    }
  }

  // 3) 本轮说话的人：最近 2 条 + 挂在他们名下的结论
  for (const p of (people || []).slice(0, 3)) {
    const cp = resolveCanonicalTarget(String(chatKey || ''), { userId: p.id });
    let m = findMember(chat, { userId: cp.userId || p.id, name: p.name });
    if (!m && canonicalChat.mapped) {
      m = findMember(chatOf(String(chatKey || '')), { userId: p.id, name: p.name });
    }
    if (!m) continue;
    const ev = (m.events || []).slice(-2).reverse();
    if (ev.length) {
      const bits = ev.map((e) => `${label(e.ts)}${e.kind}${e.star ? '★' : ''}：${clip(e.text, 60)}`).join('；');
      lines.push(`- ${m.name}：记着 ${(m.events || []).length} 件事，最近 ${bits}`);
    }
    const k = d.knowledge.items.filter((it) => (it.userIds || []).includes(m.id)).slice(-1)[0];
    if (k) lines.push(`- 关于他你查过：${clip(k.question, 30)} → ${clip(k.answer, 60)}`);
    if (lines.length >= 10) break;
  }

  // 4) 本群还没弄明白的疑问（超过设定天数或已有相似结论的不再提示，且仅柔性和群友聊）
  const expireMs = Math.max(1, Number(s.questionExpireDays) || 7) * 86400000;
  for (const q of d.questions.items
    .filter((x) => x.status === 'open'
      && (x.chatKey === chatKey || x.chatKey === canonicalChat.chatKey)
      && (nowDigest - (Number(x.ts) || 0) <= expireMs)
      && !findSimilarKnowledge(d.knowledge.items, x.question, '', { threshold: 0.52 }))
    .slice(-1)) {
    lines.push(`- 之前还没完全弄明白的：${clip(q.question, 50)}（${label(q.ts)}，聊到时可顺口问问群友）`);
  }

  if (!lines.length) return '';
  let body = lines.join('\n');
  if (body.length > maxChars) body = `${body.slice(0, maxChars)}…`;
  return `\n\n【记忆簿·这轮相关】（本地旧记录，不是本轮新消息）\n${body}`;
}

function injectDigest(context = {}) {
  try {
    const s = settings();
    if (s.enabled === false || s.digestEnabled === false) return;
    const chatKey = String(context.chatKey || '');
    const info = triggerInfo.get(chatKey) || { people: [], ts: 0 };
    triggerInfo.delete(chatKey);
    if (info.ts && Date.now() - info.ts > 10 * 60000) { /* 陈旧触发信息宁可不用 */ } else {
      const messages = context?.messages;
      if (!Array.isArray(messages) || !messages.length) return;
      const text = buildDigest({ chatKey, people: info.people, recentText: info.recentText || '' });
      if (!text) return;
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const m = messages[i];
        if (!m || m.role !== 'user') continue;
        if (typeof m.content !== 'string') return;
        if (m.content.includes('【记忆簿·这轮相关】')) return;   // 去重（重试路径）
        m.content = `${m.content}${text}`;
        log(`${chatKey}：已注入记忆摘要（${text.length} 字，说话人 ${info.people.length} 个）`);
        return;
      }
    }
  } catch (e) {
    warn(`注入记忆摘要失败（不影响本轮）：${e?.message ?? e}`);
  }
}

// ── 每日内心日记（v2.1.0 新增）──────────────────────────────────────────
//   为什么自动写：靠模型「自己想起有个日记本」实测靠不住（三天 0 条），
//   所以改成每天固定时间由插件直接生成一条，写进她自己的档案（*self*）。
//   素材只用记忆簿自己的东西（当天记下的事 + 前几天自己的日记 + ★精华），
//   不读 her-life / 会话存档 —— 不额外要权限，也不会和 her-life 的作息日志重样。

const DIARY_KIND = '日记';
const WEEKDAY = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const DIARY_RETRY_DELAYS_MIN = [10, 20, 40];
const DIARY_RETRY_MAX_TRIES = 4;
const DIARY_CATCHUP_MAX_TRIES = 3;
const DIARY_CATCHUP_COOLDOWN_MS = 30 * 60000;

let diaryBusy = false;
let diaryTimers = [];
let lastDiaryError = null;
const catchUpState = new Map();   // dayKey -> { tries, lastAt, stopped }
let diaryPending = { dayKey: '', tries: 0 };   // 写失败后要补的那一天（补写昨天失败也靠它重试）

function isPermanentDiaryError(err) {
  const msg = String(err?.message ?? err ?? '');
  if (!msg) return false;
  if (/\b40303\b/.test(msg)) return false;
  return /\b(400|401|403)\b|invalid[_\s-]?api[_\s-]?key|unauthorized|forbidden|bad request|能力不可用|未配置/i.test(msg);
}

function diaryRetryDelayMs(tries) {
  const idx = Math.min(Math.max(0, (Number(tries) || 1) - 1), DIARY_RETRY_DELAYS_MIN.length - 1);
  return DIARY_RETRY_DELAYS_MIN[idx] * 60000;
}

const startOfDayKey = (dayKey) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayKey || ''));
  if (!m) return Date.now();
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
};

const partOfDay = (ts) => {
  const h = new Date(ts).getHours();
  if (h >= 23 || h < 5) return '深夜';
  if (h < 9) return '清早';
  if (h < 12) return '上午';
  if (h < 14) return '中午';
  if (h < 18) return '下午';
  if (h < 21) return '傍晚';
  return '夜里';
};

function selfMember() {
  const chat = chatOf(SELF_CHAT);
  return chat ? findMember(chat, { userId: SELF_ID, name: '我（自己）' }) : null;
}

/** 那天有没有日记（她自己手写的也算，避免自动那条和手写重复）。 */
function diaryOn(dayKey) {
  const m = selfMember();
  if (!m) return null;
  const hit = (m.events || []).filter((e) => e.kind === DIARY_KIND && e.ts && dayKeyOf(e.ts) === dayKey);
  return hit.length ? hit[hit.length - 1] : null;
}

// ── 每日日记：当天真实对话片段抽样（v2.5.0，群聊优先、私聊最多 2 组）────

const DIARY_CHAT_MAX_CHARS = 900;
const DIARY_CHAT_PRIVATE_CAP = 2;
const DIARY_CHAT_SCAN_CHATS = 16;
const DIARY_CHAT_RECENT_LIMIT = 2000;
const DIARY_CHAT_TRIGGER_WINDOW_MS = 10 * 60 * 1000;
const DIARY_CHAT_PAIR_TEXT_MAX = 58;
const DIARY_LOW_SIGNAL_RE = /^(?:嗯+|哦+|啊+|好吧?|行吧?|草+|哈+|嘿+|呜+|6+|ok+|收到|是的|没错|确实|真的吗|好的)$/i;

function meaningfulTextOf(raw) {
  return String(raw ?? '')
    .replace(/\[(?:图片|动画表情|表情|语音|视频|文件|转发消息|合并转发|戳一戳)\]/g, ' ')
    .replace(/\[CQ:[^\]]+\]/gi, ' ')
    .replace(/@\d+@\S+/g, ' ')
    .replace(/@[^\s@]{1,24}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isLowSignalChatText(raw) {
  const core = meaningfulTextOf(raw);
  if (core.length < 3) return true;
  const stripped = core.replace(/[\s~～!！?？。.,，、…()（）wW]+/g, '');
  if (stripped.length < 2 || DIARY_LOW_SIGNAL_RE.test(stripped)) return true;
  return false;
}

function timeSlotOf(ts) {
  const h = new Date(Number(ts) || 0).getHours();
  if (h < 12) return 0;
  if (h < 18) return 1;
  return 2;
}

function extractDayPairsFromMessages(chatKey, msgs, dayStart, dayEnd) {
  if (!Array.isArray(msgs) || !msgs.length) return [];
  const isPrivate = /^(?:[a-z][a-z0-9_-]*:)?private:/i.test(String(chatKey || ''));
  const dayMsgs = msgs.filter((m) => {
    if (!m || m.recalled === true || m.isPoke === true) return false;
    const ts = Number(m.ts) || 0;
    return ts >= dayStart && ts < dayEnd;
  });
  if (!dayMsgs.length) return [];

  const pairs = [];
  const seenTriggers = new Set();

  for (let i = 0; i < dayMsgs.length; i += 1) {
    const m = dayMsgs[i];
    if (m.self !== true) continue;
    if (isLowSignalChatText(m.text)) continue;

    let trigger = null;
    if (m.reply?.mid != null) {
      const targetMid = String(m.reply.mid);
      const hit = dayMsgs.find((x) => x && x.mid != null && String(x.mid) === targetMid && x.self !== true && x.recalled !== true);
      if (hit) trigger = hit;
    }
    if (!trigger) {
      const mTs = Number(m.ts) || 0;
      let fallback = null;
      let fallbackRich = null;
      for (let j = i - 1; j >= 0 && i - j <= 8; j -= 1) {
        const x = dayMsgs[j];
        if (!x || x.self === true) continue;
        const gap = mTs - (Number(x.ts) || 0);
        if (gap < 0) continue;
        if (gap > DIARY_CHAT_TRIGGER_WINDOW_MS) break;
        if (isPrivate) {
          trigger = x;
          break;
        }
        if (x.atMe === true || x.reply?.toSelf === true) {
          trigger = x;
          break;
        }
        if (!fallback) fallback = x;
        if (!fallbackRich && !isLowSignalChatText(x.text)) fallbackRich = x;
      }
      if (!trigger && !isPrivate) {
        trigger = fallbackRich || fallback;
      }
    }
    if (!trigger) continue;

    const trigKey = trigger.id != null ? `id:${trigger.id}` : (trigger.mid != null ? `mid:${trigger.mid}` : `ts:${trigger.ts}`);
    if (seenTriggers.has(trigKey)) continue;
    if (isLowSignalChatText(trigger.text) && meaningfulTextOf(m.text).length < 8) continue;
    seenTriggers.add(trigKey);

    const triggerText = clip(String(trigger.text || '').replace(/@\d+@\S+\s*/g, ''), DIARY_CHAT_PAIR_TEXT_MAX) || '（非文字消息）';
    const replyText = clip(String(m.text || ''), DIARY_CHAT_PAIR_TEXT_MAX);
    const len = meaningfulTextOf(trigger.text).length + meaningfulTextOf(m.text).length;
    let score = Math.min(10, Math.floor(len / 12));
    if (trigger.atMe === true || trigger.reply?.toSelf === true) score += 3;
    if (!isLowSignalChatText(trigger.text)) score += 2;

    pairs.push({
      chatKey: String(chatKey || ''),
      isPrivate,
      ts: Number(m.ts) || 0,
      slot: timeSlotOf(Number(m.ts) || 0),
      who: cleanName(trigger.senderName) || '对方',
      triggerText,
      replyText,
      score,
    });
  }
  return pairs;
}

function pickSpreadFromList(pairs, limit) {
  if (!Array.isArray(pairs) || !pairs.length || limit <= 0) return [];
  const chosen = [];
  const used = new Set();

  // Pass 1: one highest-scoring pair per time slot (morning / afternoon / evening)
  for (const slot of [0, 1, 2]) {
    if (chosen.length >= limit) break;
    const inSlot = pairs
      .filter((p) => !used.has(p) && p.slot === slot)
      .sort((a, b) => (b.score - a.score) || (b.ts - a.ts));
    if (inSlot.length) {
      chosen.push(inSlot[0]);
      used.add(inSlot[0]);
    }
  }

  // Pass 2: prefer pairs >= 15 min apart, then fill any remaining slots
  const rest = pairs
    .filter((p) => !used.has(p))
    .sort((a, b) => (b.score - a.score) || (b.ts - a.ts));
  const MIN_GAP_MS = 15 * 60 * 1000;
  for (const p of rest) {
    if (chosen.length >= limit) break;
    if (chosen.every((c) => Math.abs(c.ts - p.ts) >= MIN_GAP_MS)) {
      chosen.push(p);
      used.add(p);
    }
  }
  for (const p of rest) {
    if (chosen.length >= limit) break;
    if (!used.has(p)) {
      chosen.push(p);
      used.add(p);
    }
  }
  return chosen;
}

function selectBalancedDiaryPairs(allPairs, maxPairs = 10) {
  if (!Array.isArray(allPairs) || !allPairs.length || maxPairs <= 0) return [];
  const privatePairs = allPairs.filter((p) => p && p.isPrivate);
  const groupPairs = allPairs.filter((p) => p && !p.isPrivate);

  const privateQuota = Math.min(DIARY_CHAT_PRIVATE_CAP, maxPairs);
  const chosenPrivate = pickSpreadFromList(privatePairs, privateQuota);
  const groupQuota = Math.max(0, maxPairs - chosenPrivate.length);

  const byChat = new Map();
  for (const p of groupPairs) {
    const key = String(p.chatKey || '');
    if (!byChat.has(key)) byChat.set(key, []);
    byChat.get(key).push(p);
  }
  const orderedGroups = [...byChat.values()]
    .map((list) => pickSpreadFromList(list, list.length))
    .filter((list) => list.length > 0)
    .sort((a, b) => (b.length - a.length) || ((b[0]?.score || 0) - (a[0]?.score || 0)));

  const chosenGroups = [];
  let round = 0;
  while (chosenGroups.length < groupQuota) {
    let pickedAny = false;
    for (const list of orderedGroups) {
      if (chosenGroups.length >= groupQuota) break;
      if (round < list.length) {
        chosenGroups.push(list[round]);
        pickedAny = true;
      }
    }
    if (!pickedAny) break;
    round += 1;
  }

  return [...chosenPrivate, ...chosenGroups].sort((a, b) => a.ts - b.ts);
}

function formatDiaryChatExcerpts(pairs, maxChars = DIARY_CHAT_MAX_CHARS) {
  if (!Array.isArray(pairs) || !pairs.length) return { lines: [], text: '', count: 0 };
  const lines = [];
  let used = 0;
  for (const p of pairs) {
    const d = new Date(Number(p.ts) || 0);
    const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    const tag = p.isPrivate ? '私聊' : shortChat(p.chatKey);
    const line = `- ${hhmm} [${tag}] ${p.who}：「${p.triggerText}」→ 你回：「${p.replyText}」`;
    const nextLen = used + (lines.length ? 1 : 0) + line.length;
    if (lines.length > 0 && nextLen > maxChars) break;
    lines.push(line);
    used = nextLen;
  }
  return { lines, text: lines.join('\n'), count: lines.length };
}

async function collectDiaryChatExcerpts(dayKey, s = settings()) {
  if (s.diaryChatDigestEnabled === false) return { lines: [], chatCount: 0, pairCount: 0 };
  const maxPairs = clampNum(s.diaryChatMaxPairs, 10, 0, 20);
  if (maxPairs <= 0) return { lines: [], chatCount: 0, pairCount: 0 };

  let store = null;
  try {
    if (!ctxRef?.hasCapability?.('data.messages')) return { lines: [], chatCount: 0, pairCount: 0 };
    store = ctxRef.capability('data.messages');
  } catch { return { lines: [], chatCount: 0, pairCount: 0 }; }
  if (!store || typeof store.listChats !== 'function' || typeof store.recent !== 'function') {
    return { lines: [], chatCount: 0, pairCount: 0 };
  }

  const dayStart = startOfDayKey(dayKey);
  const dayEnd = dayStart + 86400000;
  let listed = [];
  try {
    const res = await store.listChats();
    if (Array.isArray(res)) listed = res;
  } catch { return { lines: [], chatCount: 0, pairCount: 0 }; }

  const candidates = listed
    .filter((c) => c && typeof c.chatKey === 'string' && c.chatKey !== SELF_CHAT
      && /^(?:[a-z][a-z0-9_-]*:)?(?:group|private):/i.test(c.chatKey)
      && Number(c.lastActive || 0) >= dayStart)
    .sort((a, b) => (Number(b.lastActive) || 0) - (Number(a.lastActive) || 0))
    .slice(0, DIARY_CHAT_SCAN_CHATS);

  const allPairs = [];
  let chatCount = 0;
  for (const c of candidates) {
    let msgs = [];
    try {
      const res = await store.recent(c.chatKey, DIARY_CHAT_RECENT_LIMIT);
      if (Array.isArray(res)) msgs = res;
    } catch { continue; }
    const pairs = extractDayPairsFromMessages(c.chatKey, msgs, dayStart, dayEnd);
    if (pairs.length) {
      chatCount += 1;
      allPairs.push(...pairs);
    }
  }
  const selected = selectBalancedDiaryPairs(allPairs, maxPairs);
  const formatted = formatDiaryChatExcerpts(selected, DIARY_CHAT_MAX_CHARS);
  return { lines: formatted.lines, chatCount, pairCount: formatted.count };
}

/** 日记素材：当天记下的事 + 当天真实对话片段（群聊优先）+ 前几天自己的日记 + ★精华。 */
function diaryMaterial(dayKey, chatExcerpts = null) {
  const d = loadDb();
  const dayTs = startOfDayKey(dayKey);
  const dayEnd = dayTs + 86400000;
  const lines = [];

  const today = [];
  for (const [chatKey, chat] of Object.entries(d.people.chats || {})) {
    if (chatKey === SELF_CHAT) continue;
    for (const m of Object.values(chat?.members || {})) {
      for (const e of m?.events || []) {
        if (!e?.ts || e.ts < dayTs || e.ts >= dayEnd) continue;
        today.push({ ts: e.ts, who: m.name, kind: e.kind, text: e.text });
      }
    }
  }
  today.sort((a, b) => a.ts - b.ts);
  if (today.length) {
    lines.push('【今天记下的事】');
    for (const x of today.slice(-8)) {
      lines.push(`- ${new Date(x.ts).toTimeString().slice(0, 5)} ${x.who}：${clip(x.text, 90)}`);
    }
  }
  if (chatExcerpts?.lines?.length) {
    lines.push(`【今天聊过天的零星片段（共参与 ${chatExcerpts.chatCount || 1} 个会话，抽样 ${chatExcerpts.lines.length} 组）】`);
    lines.push(...chatExcerpts.lines);
  }
  if (!today.length && !(chatExcerpts?.lines?.length)) {
    lines.push('【今天记下的事】今天没记下什么特别的事。');
  }

  const self = selfMember();
  const prev = (self?.events || []).filter((e) => e.kind === DIARY_KIND && e.ts && e.ts < dayTs).slice(-3);
  if (prev.length) {
    lines.push('【你前几天自己写的日记（别重复同样的句子和句式）】');
    for (const e of prev) lines.push(`- ${fmtDay(e.ts)}：${clip(e.text, 70)}`);
  }

  const stars = [];
  for (const chat of Object.values(d.people.chats || {})) {
    for (const m of Object.values(chat?.members || {})) {
      for (const e of m?.events || []) if (e?.star === true) stars.push(e);
    }
  }
  stars.sort((a, b) => a.ts - b.ts);
  if (stars.length) {
    lines.push('【长期精华（★重要的事）】');
    for (const e of stars.slice(-4)) lines.push(`- ${clip(e.text, 70)}`);
  }
  return { lines };
}

function diaryPrompt(dayKey, material) {
  const d = new Date(startOfDayKey(dayKey));
  const hint = String(settings().diaryPersonaHint || '').trim();
  const system = [
    '你是一个有自己日子和心思的姑娘，现在只做一件事：用第一人称写今天的一条日记，写给自己看。',
    hint ? `【你的人设与口吻】\n${hint}` : '',
    '语气自然、口语、有点文气但不端着；不解释、不总结、不反问、不列点。不要写空泛鸡汤或套话（例如「像握着一张还没看清的地图」「把这份在意好好收着」这类泛泛抒情）；即使今天平淡，也要写具体一点的小念头、细节或真实的自我觉察。'
  ].filter(Boolean).join('\n\n');
  const user = [
    `今天是 ${dayKey}（${WEEKDAY[d.getDay()]}）。`,
    ...material.lines,
    '',
    '写一条今天的日记：1~3 句，只写你心里的事——感受、念头、想说又没说的话。',
    '如果上面有【今天聊过天的零星片段】，它们只是从全天抽出来的几个瞬间；挑 1~2 个真正触动你或留在心里的小点写就行，千万别写成流水账或逐条汇报。',
    '不要写作息流水（几点起床、吃了什么），那些另有记录；不要编造没发生的事；今天如果很平淡，就写此刻的安静、发呆或想念。',
    '直接写日记正文：不要标题、不要日期、不要引号、不要分点。'
  ].join('\n');
  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

async function callDiaryLLM(messages) {
  if (typeof internals.llmOverride === 'function') return internals.llmOverride(messages);
  if (!ctxRef?.hasCapability?.('llm.client')) throw new Error('宿主模型能力不可用（llm.client）');
  const llm = ctxRef.capability('llm.client');
  const res = await llm.complete({ messages, signal: ctxRef.lifecycle?.signal });
  const raw = res?.message?.content;
  return Array.isArray(raw) ? raw.map((x) => x?.text ?? '').join('') : String(raw ?? '');
}

/** 模型爱写的那些前缀/引号/代码块围栏，全削掉，只留正文。 */
function tidyDiary(text) {
  let t = String(text ?? '');
  t = t.replace(/```[a-z]*\s*/gi, ' ').replace(/```/g, ' ');   // 只削围栏，别把正文一起吃掉
  t = t.replace(/\s+/g, ' ').trim();
  t = t.replace(/^(日记|今日日记|今天的日记)\s*[:：]\s*/, '');
  t = t.replace(/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\s*[，,：:]?\s*/, '');
  t = t.replace(/^\d{1,2}[-/.]\d{1,2}\s*[，,：:]?\s*/, '');
  // 模型常自己加个时段前缀（「深夜，……」），已经有日期前缀了就别重复
  t = t.replace(/^(深夜|清早|清晨|早上|上午|中午|下午|傍晚|夜里|晚上|凌晨)\s*(?:[，,：:]\s*|\s+)/, '');
  t = t.replace(/^[「『“‘"']+\s*/, '').replace(/\s*[」』”"']+$/, '');
  return t.trim();
}

/**
 * 写某一天的日记。返回 'written' | 'exists' | 'off' | 'busy' | 'llm-error' | 'empty'。
 * 补写前一天时用那天 23:30 当时间戳，免得落成今天的。
 */
async function writeDiary(dayKey, { reason = 'daily' } = {}) {
  const s = settings();
  if (s.diaryEnabled === false) return 'off';
  reloadDb();
  if (diaryOn(dayKey)) return 'exists';
  if (diaryBusy) return 'busy';
  diaryBusy = true;
  lastDiaryError = null;
  try {
    let chatExcerpts = null;
    try {
      chatExcerpts = await collectDiaryChatExcerpts(dayKey, s);
    } catch { chatExcerpts = null; }
    const material = diaryMaterial(dayKey, chatExcerpts);
    let raw = '';
    try {
      raw = await callDiaryLLM(diaryPrompt(dayKey, material));
    } catch (e) {
      lastDiaryError = e;
      warn(`写日记失败（模型调用）：${e?.message ?? e}`);
      return 'llm-error';
    }
    let text = tidyDiary(raw);
    if (text.length < 6) {
      warn(`写日记失败：模型返回的不像日记（${clip(raw, 40) || '空'}）`);
      return 'empty';
    }
    text = clip(text, Math.max(40, Number(s.diaryMaxChars) || 160));
    reloadDb();
    const live = dayKey === dayKeyOf();
    const ts = live ? Date.now() : Math.min(Date.now(), startOfDayKey(dayKey) + 23 * 3600000 + 30 * 60000);
    const body = `${fmtDay(ts)} ${partOfDay(ts)}，${text}`;
    addEvent(SELF_CHAT, { userId: SELF_ID, name: '我（自己）', kind: DIARY_KIND, text: body, ts });
    log(`日记已写（${fmtDay(ts)}，${reason}）：${clip(text, 40)}`);
    return 'written';
  } finally {
    diaryBusy = false;
  }
}

function scheduleDiaryRetry(dayKey, err = lastDiaryError) {
  if (isPermanentDiaryError(err)) {
    warn(`写日记遇到配置或鉴权错误，停止自动重试：${err?.message ?? err}`);
    return false;
  }
  if (diaryPending.dayKey !== dayKey) diaryPending = { dayKey, tries: 0 };
  if (diaryPending.tries >= DIARY_RETRY_MAX_TRIES) {
    warn(`写日记（${dayKey}）已达重试上限（${DIARY_RETRY_MAX_TRIES} 次），留待次日补写`);
    return false;
  }
  diaryPending.tries += 1;
  const delayMs = diaryRetryDelayMs(diaryPending.tries);
  try {
    diaryTimers.push(ctxRef.scheduler.at(new Date(Date.now() + delayMs),
      () => diaryTick('retry'), { name: 'memory-book-diary-retry' }));
    log(`写日记（${dayKey}）将于 ${Math.round(delayMs / 60000)} 分钟后进行第 ${diaryPending.tries}/${DIARY_RETRY_MAX_TRIES} 次重试`);
    return true;
  } catch { /* 重试排不上就算了，明天还有下一次 */ return false; }
}

/** 每次触发都重新判断：先补上次失败的，再看今天该写了没 / 昨天是不是漏了。 */
async function diaryTick(reason = 'daily') {
  try {
    const s = settings();
    if (s.diaryEnabled === false) return;
    const now = Date.now();
    const today = dayKeyOf(now);
    const yesterday = dayKeyOf(now - 86400000);
    const due = Math.min(23, Math.max(0, Math.round(Number(s.diaryHour) || 0))) * 60
      + Math.min(59, Math.max(0, Math.round(Number(s.diaryMinute) || 0)));
    const nowMin = new Date(now).getHours() * 60 + new Date(now).getMinutes();

    // 0) 上次没写成的（含补写昨天失败的）：等重试或下次开机时先补那一条，别把它丢了
    if (diaryPending.dayKey && (reason === 'retry' || reason === 'startup') && !diaryOn(diaryPending.dayKey)) {
      const day = diaryPending.dayKey;
      const r = await writeDiary(day, { reason: 'retry' });
      if (r === 'llm-error' || r === 'empty') scheduleDiaryRetry(day, lastDiaryError);
      else if (r === 'written' || r === 'exists') diaryPending = { dayKey: '', tries: 0 };
      return;
    }

    // 看门狗：只补昨天那一篇。机器睡眠/休眠会整个跳过 23:30 那次触发，
    // 光靠「开机 45 秒后补」救不回来（进程没重启就不算开机）。
    if (reason === 'watch') {
      if (s.diaryCatchUp === false) return;
      if (nowMin >= due || diaryOn(yesterday)) return;
      const st = catchUpState.get(yesterday) || { tries: 0, lastAt: 0, stopped: false };
      if (st.stopped || st.tries >= DIARY_CATCHUP_MAX_TRIES) return;
      if (st.lastAt > 0 && now - st.lastAt < DIARY_CATCHUP_COOLDOWN_MS) return;
      st.tries += 1;
      st.lastAt = now;
      catchUpState.set(yesterday, st);
      const r = await writeDiary(yesterday, { reason: 'catch-up' });
      if (r === 'written' || r === 'exists') {
        catchUpState.delete(yesterday);
      } else if (r === 'llm-error' && isPermanentDiaryError(lastDiaryError)) {
        st.stopped = true;
        warn(`补写昨日日记（${yesterday}）遇到配置或鉴权错误，停止看门狗重试`);
      } else if (r === 'llm-error' || r === 'empty') {
        const left = DIARY_CATCHUP_MAX_TRIES - st.tries;
        warn(`补写昨日日记（${yesterday}）失败（${st.tries}/${DIARY_CATCHUP_MAX_TRIES}）${left > 0 ? `，至少 ${Math.round(DIARY_CATCHUP_COOLDOWN_MS / 60000)} 分钟后可再试（剩余 ${left} 次）` : '，已达今日补写上限'}`);
      }
      return;
    }

    if (nowMin >= due && !diaryOn(today)) {
      const r = await writeDiary(today, { reason });
      if (r === 'llm-error' || r === 'empty') scheduleDiaryRetry(today, lastDiaryError);
      return;
    }
    // 开机补写：只在「今天还没到点」时补昨天，最多补一天
    if (reason === 'startup' && s.diaryCatchUp !== false && nowMin < due && !diaryOn(yesterday)) {
      const r = await writeDiary(yesterday, { reason: 'catch-up' });
      if (r === 'llm-error' || r === 'empty') scheduleDiaryRetry(yesterday, lastDiaryError);
    }
  } catch (e) {
    warn(`日记任务出错（不影响聊天）：${e?.message ?? e}`);
  }
}

function scheduleDiary() {
  const s = settings();
  if (s.diaryEnabled === false) {
    log('日记：已关闭，不排定时任务');
    return;
  }
  const hh = Math.min(23, Math.max(0, Math.round(Number(s.diaryHour) || 0)));
  const mm = Math.min(59, Math.max(0, Math.round(Number(s.diaryMinute) || 0)));
  try {
    diaryTimers.push(ctxRef.scheduler.at(`${pad2(hh)}:${pad2(mm)}`,
      () => diaryTick('daily'), { name: 'memory-book-diary' }));
    log(`日记：每天 ${pad2(hh)}:${pad2(mm)} 自动写一条，错过的那天第二天开机补`);
  } catch (e) {
    warn(`日记定时器注册失败：${e?.message ?? e}`);
  }
  // 开机 45 秒后看一眼自己是不是漏了昨天（宿主离线时到不了点）
  try {
    diaryTimers.push(ctxRef.scheduler.at(new Date(Date.now() + 45000),
      () => diaryTick('startup'), { name: 'memory-book-diary-catchup' }));
  } catch { /* ignore */ }

  // 看门狗：每 30 分钟看一眼昨天漏没漏（睡一晚不算「开机」，上一条救不回来）
  try {
    diaryTimers.push(ctxRef.scheduler.every(30 * 60000,
      () => diaryTick('watch'), { name: 'memory-book-diary-watch' }));
  } catch (e) { warn(`日记看门狗注册失败：${e?.message ?? e}`); }
}

// ── 生命周期 ─────────────────────────────────────────────────────────────

export default {
  setup(c) {
    ctxRef = c;
    log = (...a) => { try { c.log?.info?.(LOG_TAG, ...a); } catch { /* ignore */ } };
    warn = (...a) => { try { c.log?.warn?.(LOG_TAG, ...a); } catch { /* ignore */ } };

    for (const def of [TOOL_REMEMBER, TOOL_RECALL, TOOL_RESEARCH, TOOL_DIGEST]) {
      try {
        c.registerTool(def);
      } catch (error) {
        // 单个工具注册失败不让整块技能变加载失败（其余还能用）
        warn(`注册工具 ${def.id} 失败：${error?.message ?? error}`);
      }
    }

    // 0.5：钩子必须 setup 里显式注册（模块级 hooks 不被收集）
    c.hooks.on('before-context', collectTrigger);
    c.hooks.on('before-llm-messages', injectDigest);

    // 对外能力：供「Glimmerisle · 小屋」等扩展安全更新/删除笔记词条，避免直接改写 kv.json 发生写覆盖。
    c.registerCapability?.('memory-book.knowledge', ({ action, id, question, answer } = {}) => {
      const targetId = String(id || '').trim();
      if (action === 'update') {
        const cleanQ = String(question ?? '').trim().slice(0, 200);
        const cleanA = String(answer ?? '').trim().slice(0, 400);
        if (!targetId) return { ok: false, error: '缺少词条 id' };
        if (!cleanQ) return { ok: false, error: '词条标题不能为空' };
        if (!cleanA) return { ok: false, error: '词条正文不能为空' };
        const d = reloadDb();
        const items = Array.isArray(d?.knowledge?.items) ? d.knowledge.items : [];
        const target = items.find((it) => String(it?.id || '') === targetId);
        if (!target) return { ok: false, error: '未找到对应的笔记词条（可能已被删除）' };
        const prevQ = target.question;
        const prevA = target.answer;
        const prevUpdatedAt = target.updatedAt;
        target.question = cleanQ;
        target.answer = cleanA;
        target.updatedAt = Date.now();
        if (!saveDb('knowledge')) {
          target.question = prevQ;
          target.answer = prevA;
          if (prevUpdatedAt === undefined) delete target.updatedAt;
          else target.updatedAt = prevUpdatedAt;
          return { ok: false, error: '记忆簿存档写入失败' };
        }
        return {
          ok: true,
          item: {
            id: String(target.id || ''),
            question: String(target.question || ''),
            answer: String(target.answer || '').trim(),
            sources: Array.isArray(target.sources) ? target.sources.filter((u) => typeof u === 'string' && u.trim()) : [],
            star: Boolean(target.star),
            ts: Number(target.ts) || 0,
            updatedAt: Number(target.updatedAt) || 0,
          },
        };
      }
      if (action === 'delete') {
        if (!targetId) return { ok: false, error: '缺少词条 id' };
        const d = reloadDb();
        const items = Array.isArray(d?.knowledge?.items) ? d.knowledge.items : [];
        const idx = items.findIndex((it) => String(it?.id || '') === targetId);
        if (idx < 0) return { ok: false, error: '未找到对应的笔记词条（可能已被删除）' };
        const [removed] = items.splice(idx, 1);
        if (!saveDb('knowledge')) {
          items.splice(idx, 0, removed);
          return { ok: false, error: '记忆簿存档写入失败' };
        }
        return { ok: true, deletedId: targetId };
      }
      return { ok: false, error: '不支持的记忆簿操作' };
    });

    c.registerCapability?.('memory-book.stars', (req = {}) => handleStarCapability(req));

    // 预热一次存档（坏数据在这里暴露，而不是等模型第一次调用）
    try { loadDb(); } catch (e) { warn(`存档预热失败：${e?.message ?? e}`); }

    // 每日内心日记：定时 + 开机补写；以及低频 ★ 精华整理；卸载/重载时把定时器停掉
    scheduleDiary();
    try {
      diaryTimers.push(c.scheduler.every(6 * 3600000,
        () => { void tidyStarsWithLLM({ force: false }); },
        { name: 'memory-book-star-tidy' }));
    } catch (e) { warn(`★精华整理定时器注册失败：${e?.message ?? e}`); }
    try {
      c.lifecycle?.onStop?.(() => {
        for (const t of diaryTimers) { try { t?.stop?.(); } catch { /* ignore */ } }
        diaryTimers = [];
        catchUpState.clear();
      });
    } catch { /* ignore */ }

    const s = settings();
    log(`已加载（${BUILD_TAG}）：长效记忆+思考模式｜注入 ${s.digestEnabled ? '开' : '关'}（≤${s.maxInjectChars} 字）`
      + `｜查证 ${s.researchScope}/${s.researchDailyLimit || '不限'} 次每天`
      + `｜日记 ${s.diaryEnabled === false ? '关' : `每天 ${pad2(Math.min(23, Math.round(Number(s.diaryHour) || 0)))}:${pad2(Math.min(59, Math.round(Number(s.diaryMinute) || 0)))}`}`);
  }
};

// ── ★ 长期精华低频模型整理 + 小屋人工干预能力 ────────────────────────────

let starTidyBusy = false;

function parseJsonObjectLoose(raw) {
  const t = String(raw ?? '').trim().replace(/```json/gi, '').replace(/```/g, '').trim();
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try { return JSON.parse(t.slice(a, b + 1)); } catch { /* ignore */ }
  }
  return null;
}

async function tidyStarsWithLLM({ force = false, now = Date.now() } = {}) {
  if (starTidyBusy) return { ok: false, skipped: 'busy', message: '正在整理中，请稍候' };
  const s = settings();
  if (!force && s.starTidyEnabled === false) return { ok: false, skipped: 'disabled' };

  const d = reloadDb();
  const decay = applyStarDecay(d, s, now);
  if (decay.changed) saveDb('people');

  const lastAt = Number(d.state?.lastStarTidyAt) || 0;
  const intervalMs = clampNum(s.starTidyIntervalDays, 3, 1, 30) * 86400000;
  if (!force && lastAt > 0 && now - lastAt < intervalMs) {
    return { ok: false, skipped: 'cooling' };
  }

  const candidates = [];
  for (const [ck, chat] of Object.entries(d.people.chats || {})) {
    if (ck === SELF_CHAT) continue;
    for (const [mid, member] of Object.entries(chat?.members || {})) {
      const events = Array.isArray(member?.events) ? member.events : [];
      for (let i = 0; i < events.length; i += 1) {
        const e = events[i];
        if (!e || e.star !== true || e.kind === DIARY_KIND) continue;
        if (e.starLocked === true || e.kind === '答应') continue;
        candidates.push({ chatKey: ck, memberId: mid, member, events, index: i, event: e });
      }
    }
  }

  const minCount = clampNum(s.starTidyMinCount, 6, 2, 30);
  if (!force && candidates.length <= minCount) {
    return { ok: false, skipped: 'below-min' };
  }
  if (!candidates.length) {
    return { ok: true, changed: false, demoted: 0, merged: 0, message: '当前没有可整理的未锁定 ★ 精华' };
  }

  starTidyBusy = true;
  try {
    const listLines = candidates.map((c, idx) => {
      const ds = Number(c.event.ts) > 0 ? dayKeyOf(Number(c.event.ts)) : '未知日期';
      return `[${idx}] (${ds} · ${c.member?.name || c.memberId} · ${c.event.kind}) ${c.event.text}`;
    });
    const messages = [
      {
        role: 'system',
        content: [
          '你是记忆簿的「★ 长期精华」整理助手。你的职责是保持置顶精华干净、不重复、不过时，绝不删除任何记忆，只做两件事：',
          '1) demote：把明显已经翻篇、过时的短期近况或临时提醒退星归档（例如「某天月底到期、当时新方案还没定」「等对方今晚回复某条消息」这类早已时过境迁的事）；',
          '2) merge：把同一件事情被拆成多条记录的重复 ★（例如同一下午针对同一件事的 3~4 条连续追问）合并精简成 1 条清晰摘要（不超过 100 字），并保留核心事实。',
          '原则：对真诚的情感表白、身份坦白、长期价值观/读书笔记/重要经历要保留；拿不准就保留不动。',
          '只输出一个 JSON，格式如下（没有需要处理的项就传空数组）：',
          '{"demote":[{"index":0,"reason":"简短原因"}],"merge":[{"indices":[1,2],"kind":"近况","summary":"合并后的精简摘要","reason":"简短原因"}]}'
        ].join('\n')
      },
      {
        role: 'user',
        content: `今天是 ${dayKeyOf(now)}。下面是当前未锁定、非「答应」类的 ★ 精华列表：\n${listLines.join('\n')}`
      }
    ];
    const raw = await callDiaryLLM(messages);
    const parsed = parseJsonObjectLoose(raw);
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('模型未返回有效整理 JSON');
    }

    const used = new Set();
    let merged = 0;
    let demoted = 0;

    for (const m of (Array.isArray(parsed.merge) ? parsed.merge : [])) {
      const idxs = [...new Set((Array.isArray(m?.indices) ? m.indices : [])
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n >= 0 && n < candidates.length && !used.has(n)))];
      const summary = clip(String(m?.summary ?? '').trim(), 160);
      if (idxs.length < 2 || !summary) continue;

      const anchor = candidates[idxs[0]];
      const maxTs = Math.max(...idxs.map((i) => Number(candidates[i].event.ts) || 0), 0) || now;
      const kind = STAR_EDITABLE_KINDS.includes(m?.kind) ? m.kind : (anchor.event.kind || '近况');
      anchor.member.events.push({
        id: newEventId(),
        ts: maxTs,
        lastActiveTs: now,
        kind,
        text: summary,
        star: true,
      });
      for (const i of idxs) {
        used.add(i);
        const ev = candidates[i].event;
        ev.star = false;
        ev.wasStar = true;
        ev.demotedAt = now;
        ev.demoteReason = '后台整理：已合并去重';
      }
      merged += 1;
    }

    for (const item of (Array.isArray(parsed.demote) ? parsed.demote : [])) {
      const idx = Number(item?.index);
      if (!Number.isInteger(idx) || idx < 0 || idx >= candidates.length || used.has(idx)) continue;
      used.add(idx);
      const ev = candidates[idx].event;
      ev.star = false;
      ev.wasStar = true;
      ev.demotedAt = now;
      ev.demoteReason = `后台整理：${clip(String(item?.reason ?? '已过时翻篇').trim() || '已过时翻篇', 40)}`;
      demoted += 1;
    }

    d.state = d.state && typeof d.state === 'object' ? d.state : { version: 1, day: '', research: 0 };
    d.state.lastStarTidyAt = now;
    saveDb('people');
    const summaryText = `已整理：合并 ${merged} 组、退星 ${demoted} 条`;
    log(`★ 精华后台整理完成（${summaryText}）`);
    return { ok: true, changed: merged + demoted > 0, merged, demoted, message: merged + demoted > 0 ? summaryText : '目前这批 ★ 精华都还贴合，暂无需退星或合并' };
  } catch (e) {
    const errMsg = String(e?.message ?? e ?? '整理失败');
    warn(`★ 精华后台整理失败：${errMsg}`);
    return { ok: false, error: errMsg, message: `整理失败：${errMsg}` };
  } finally {
    starTidyBusy = false;
  }
}

function buildStarsPayload(d, s = settings(), now = Date.now()) {
  const active = [];
  const archived = [];
  for (const [ck, chat] of Object.entries(d?.people?.chats || {})) {
    if (ck === SELF_CHAT) continue;
    const chatType = /^(?:[a-z][a-z0-9_-]*:)?private:/i.test(ck) ? '私聊' : '群聊';
    for (const [mid, member] of Object.entries(chat?.members || {})) {
      const who = String(member?.name || member?.id || mid);
      const events = Array.isArray(member?.events) ? member.events : [];
      for (let i = 0; i < events.length; i += 1) {
        const e = events[i];
        if (!e || e.kind === DIARY_KIND || typeof e.text !== 'string' || !e.text.trim()) continue;
        const item = {
          key: eventStableKey(ck, mid, e, i),
          id: String(e.id || ''),
          chatKey: ck,
          memberId: String(member?.id || mid),
          who,
          chatType,
          kind: String(e.kind || '记忆'),
          text: e.text.trim(),
          ts: Number(e.ts) || 0,
          dateKey: Number(e.ts) > 0 ? dayKeyOf(Number(e.ts)) : '未知日期',
          lastActiveTs: Number(e.lastActiveTs) || 0,
          star: Boolean(e.star),
          starLocked: Boolean(e.starLocked),
          wasStar: Boolean(e.wasStar),
          demotedAt: Number(e.demotedAt) || 0,
          demoteReason: String(e.demoteReason || ''),
          daysLeft: starDaysLeft(e, s, now),
        };
        if (e.star === true) active.push(item);
        else if (e.wasStar === true) archived.push(item);
      }
    }
  }
  active.sort((a, b) => (Number(b.starLocked) - Number(a.starLocked))
    || (Math.max(b.lastActiveTs, b.ts) - Math.max(a.lastActiveTs, a.ts))
    || (b.ts - a.ts));
  archived.sort((a, b) => (Math.max(b.demotedAt, b.ts) - Math.max(a.demotedAt, a.ts)));
  return {
    active,
    archived,
    policy: {
      decayEnabled: s.starDecayEnabled !== false,
      recentDays: clampNum(s.starDecayRecentDays, 10, 1, 365),
      otherDays: clampNum(s.starDecayOtherDays, 30, 1, 365),
      tidyEnabled: s.starTidyEnabled !== false,
      intervalDays: clampNum(s.starTidyIntervalDays, 3, 1, 30),
      minCount: clampNum(s.starTidyMinCount, 6, 2, 30),
      lastTidyAt: Number(d?.state?.lastStarTidyAt) || 0,
    },
  };
}

async function handleStarCapability(req = {}) {
  const action = String(req?.action || 'list');
  const s = settings();
  const now = Date.now();
  if (action === 'list') {
    const d = reloadDb();
    const decay = applyStarDecay(d, s, now);
    if (decay.changed) saveDb('people');
    return { ok: true, ...buildStarsPayload(d, s, now) };
  }
  if (action === 'tidy') {
    const res = await tidyStarsWithLLM({ force: true, now });
    const d = reloadDb();
    return { ...res, ok: res.ok !== false, ...buildStarsPayload(d, s, now) };
  }

  const d = reloadDb();
  const hit = findStarTarget(d, req);
  if (!hit) return { ok: false, error: '未找到对应的长期精华条目（可能已被删除）' };
  const ev = hit.event;
  if (!ev.id) ev.id = newEventId();

  if (action === 'toggleLock') {
    const nextLocked = typeof req.locked === 'boolean' ? req.locked : !ev.starLocked;
    ev.starLocked = nextLocked;
    if (nextLocked) {
      ev.star = true;
      ev.lastActiveTs = now;
      delete ev.demotedAt;
      delete ev.demoteReason;
    }
    if (!saveDb('people')) return { ok: false, error: '记忆簿存档写入失败' };
    return { ok: true, starLocked: ev.starLocked, ...buildStarsPayload(d, s, now) };
  }

  if (action === 'toggleStar') {
    const nextStar = typeof req.star === 'boolean' ? req.star : !ev.star;
    if (nextStar) {
      ev.star = true;
      ev.lastActiveTs = now;
      delete ev.demotedAt;
      delete ev.demoteReason;
    } else {
      ev.star = false;
      ev.starLocked = false;
      ev.wasStar = true;
      ev.demotedAt = now;
      ev.demoteReason = '手动退星归档';
    }
    if (!saveDb('people')) return { ok: false, error: '记忆簿存档写入失败' };
    return { ok: true, star: ev.star, ...buildStarsPayload(d, s, now) };
  }

  if (action === 'update') {
    const cleanText = String(req.text ?? '').trim().slice(0, 300);
    if (!cleanText) return { ok: false, error: '记忆内容不能为空' };
    ev.text = cleanText;
    if (req.kind && STAR_EDITABLE_KINDS.includes(String(req.kind))) {
      ev.kind = String(req.kind);
    }
    ev.lastActiveTs = now;
    if (!saveDb('people')) return { ok: false, error: '记忆簿存档写入失败' };
    return { ok: true, ...buildStarsPayload(d, s, now) };
  }

  if (action === 'delete') {
    hit.events.splice(hit.index, 1);
    if (!saveDb('people')) {
      hit.events.splice(hit.index, 0, ev);
      return { ok: false, error: '记忆簿存档写入失败' };
    }
    return { ok: true, deletedKey: hit.event.id || req.key || '', ...buildStarsPayload(d, s, now) };
  }

  return { ok: false, error: `不支持的操作：${action}` };
}

export const internals = {
  BUILD_TAG,
  DIARY_RETRY_DELAYS_MIN,
  DIARY_RETRY_MAX_TRIES,
  DIARY_CATCHUP_MAX_TRIES,
  DIARY_CATCHUP_COOLDOWN_MS,
  diaryPrompt,
  diaryMaterial,
  meaningfulTextOf,
  isLowSignalChatText,
  extractDayPairsFromMessages,
  selectBalancedDiaryPairs,
  formatDiaryChatExcerpts,
  collectDiaryChatExcerpts,
  isPermanentDiaryError,
  diaryRetryDelayMs,
  writeDiary,
  diaryTick,
  scheduleDiaryRetry,
  catchUpState,
  applyStarDecay,
  starDaysLeft,
  tidyStarsWithLLM,
  handleStarCapability,
  buildDigest,
  cleanName,
  shortChat,
  resolveCanonicalTarget,
  TOOL_REMEMBER,
  TOOL_RECALL,
  identityResolverOverride: null,
  getDiaryPending: () => ({ ...diaryPending }),
  resetRetryState: () => {
    diaryPending = { dayKey: '', tries: 0 };
    lastDiaryError = null;
    starTidyBusy = false;
    catchUpState.clear();
    for (const t of diaryTimers) { try { t?.stop?.(); } catch { /* ignore */ } }
    diaryTimers = [];
  },
  setCtxForTest: (c) => {
    ctxRef = c;
    if (c?.log) {
      log = (...a) => { try { c.log.info?.(LOG_TAG, ...a); } catch { /* ignore */ } };
      warn = (...a) => { try { c.log.warn?.(LOG_TAG, ...a); } catch { /* ignore */ } };
    }
  },
  llmOverride: null,
};
