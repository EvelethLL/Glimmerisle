/**
 * 群聊人格（group-persona）—— Glimmerisle 原生插件（由 0.4 版迁移修复，v1.1.0）
 *
 * ── 要解决什么 ────────────────────────────────────────────────────────────
 * "她在群聊里的性格和私聊完全不一样，群聊里没有活人感。"
 * 把抽象要求换成**具体示范**（few-shot），并把她的当下状态带进群聊。
 * 分工：本插件管**怎么说话**（人格/语气/生活感）；参与频率是内核的事，别混。
 *
 * ── 0.5 迁移说明（本次修复，注入文字一字未改） ─────────────────────────────
 * 0.4 的三个机制在 0.5 下的去向（均已核对宿主源码）：
 *   ① 模块级 export const hooks  → 0.5 原生分支不收集并列导出，
 *      改为 setup 里 ctx.hooks.on('before-llm-messages', …) 显式注册。
 *      0.5 该钩子载荷含 chatKey 与 messages（agent-runner.js:110-113），
 *      对受控副本的修改由装载器提交回本轮请求，行为与 0.4 等价。
 *   ② api.config() 函数式读取 → 0.5 是 ctx.config.get/all() 对象；原来读不到
 *      配置（永远用默认值），现在设置页改动真实生效。
 *   ③ import '../../src/logger.js' → 0.5 插件沙盒里没有宿主源码（这正是旧版
 *      reply-pacing 等报 ERR_MODULE_NOT_FOUND 的原因），改用 ctx.log。
 *   另：0.4 的 status.* 状态栏在 0.5 无消费者，改为只读 preview 工具，
 *   供控制台/面板查看当前实际注入内容，也让离线自检可断言。
 * 「她的生活」存档（data/her-life.json）来自 0.4 的 her-life 插件，0.5 下
 * 大概率不存在 → 生活感一段自动跳过（读到了就照常注入）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LOG_TAG = '群聊人格';
const BUILD_TAG = 'v1.4.4'; // 必须与 plugin.json 的 version 同步（曾经漂到 v1.4.0 而 manifest 已经 1.4.2，日志误导）

const DEFAULTS = {
  enabled: true,
  injectVoice: true,
  injectLife: true,
  injectPersonality: true,
  injectSendRule: true,
  injectSpeakerImpression: true,
  speakerImpressionChars: 90,
  lifeChars: 60,
  quietWhenAsleep: true,
  targets: ''
};

let ctxRef = null;
let log = () => {};
let warn = () => {};

const DATA_DIR = (() => {
  const fromEnv = String(process.env?.GLIMMERISLE_DATA_DIR ?? '').trim();
  if (fromEnv) return path.resolve(fromEnv);
  const suffix = /^\d+$/.test(String(process.env?.GLIMMERISLE_PROFILE ?? '')) ? `-${process.env.GLIMMERISLE_PROFILE}` : '';
  try {
    const guess = path.resolve(HERE, '..', '..', '..', 'data' + suffix);
    if (fs.existsSync(path.join(guess, 'config.json'))) return guess;
  } catch { /* 往下走 */ }
  return path.resolve(HERE, '..', '..', 'data' + suffix);
})();

const num = (v, d, min = 0, max = 1e9) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : d;
};

function settings() {
  let raw = {};
  try {
    raw = (ctxRef?.config && typeof ctxRef.config.all === 'function' ? ctxRef.config.all() : null) || {};
  } catch { raw = {}; }
  return {
    enabled: raw.enabled !== false,
    injectVoice: raw.injectVoice !== false,
    injectLife: raw.injectLife !== false,
    injectPersonality: raw.injectPersonality !== false,
    injectSendRule: raw.injectSendRule !== false,
    injectEmotion: raw.injectEmotion !== false,
    injectSpeakerImpression: raw.injectSpeakerImpression !== false,
    speakerImpressionChars: Math.round(num(raw.speakerImpressionChars, DEFAULTS.speakerImpressionChars, 30, 200)),
    lifeChars: Math.round(num(raw.lifeChars, DEFAULTS.lifeChars, 20, 300)),
    quietWhenAsleep: raw.quietWhenAsleep !== false,
    targets: String(raw.targets ?? '')
  };
}

const parseIds = (s) => [...new Set(String(s ?? '').split(/[,，;；\s]+/)
  .map((x) => x.replace(/[^0-9]/g, '')).filter(Boolean))];

const cap = (t, n) => {
  const s = String(t ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n)}…` : s;
};

/* ── 从「她的生活」读她此刻的状态 ──
 * 0.5：优先读 her-life v2.0.0 注册的 life.state 能力（扩展间通信正路，实时）；
 * her-life 未启用/未注册时回落读 0.4 的 data/her-life.json（读到就用，读不到=生活感跳过）。 */
export function readLife(now = Date.now()) {
  try {
    if (ctxRef?.hasCapability?.('life.state')) {
      const provider = ctxRef.capability('life.state');
      const v = typeof provider === 'function' ? provider() : provider;
      if (v && typeof v === 'object') {
        return {
          mood: cap(v.mood || '', 40),
          doing: cap(v.doing || '', 40),
          thought: cap(v.thought || '', 200),
          asleep: v.asleep === true,
          dayKey: String(v.dayKey || '')
        };
      }
    }
  } catch { /* 能力不可用就落到文件读 */ }
  try {
    const j = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'her-life.json'), 'utf8'));
    const plan = j?.plan || null;
    const inner = j?.inner || null;
    const sleep = j?.sleep || null;
    // 找当前时间所在的那条安排（events 形如 {time:'14:00', what:'…'}）
    let doing = '';
    if (plan && Array.isArray(plan.events) && plan.events.length) {
      const cur = new Date(now);
      const mins = cur.getHours() * 60 + cur.getMinutes();
      let best = null;
      for (const e of plan.events) {
        const m = /(\d{1,2})\s*[:：]\s*(\d{2})/.exec(String(e?.time ?? ''));
        if (!m) continue;
        const em = Number(m[1]) * 60 + Number(m[2]);
        if (em <= mins && (!best || em > best.em)) best = { em, what: String(e.what ?? '') };
      }
      doing = best?.what || (plan.events[0]?.what ? '' : '');
    }
    const asleep = sleep?.asleep === true;
    const awakeUntil = Number(sleep?.awakeUntil) || 0;
    return {
      mood: cap(plan?.mood || '', 40),
      doing: cap(doing || plan?.ongoing?.[0] || '', 40),
      thought: cap(inner?.thought || '', 200),
      asleep: asleep && awakeUntil <= now,
      dayKey: String(j?.dayKey || '')
    };
  } catch {
    return null;
  }
}

/* ── 说话方式：这是治"没活人感"最关键的一段 ── */
//
// ⚠️ 第一版写的是"要求"（长度要参差、有情绪直接冒出来…）+ 一串语感参考词，
//    实测**基本无效**：加注入后她的发言字数反而更整齐（13-18），情绪字一个没出现。
//    模型对抽象要求的执行力非常弱 —— 尤其当系统提示里还写着"回复保持简短"时。
//
//    改成 few-shot：直接给「群里的情况 → 她会怎么回」的成对示范。
//    模型照猫画虎的能力远强于理解要求的能力。
export function voiceBlock() {
  return [
    '【群里怎么说话 —— 形式短碎、语气自然温软】',
    '· 常规单条短一点（多在 2~20 字），想说的多就分 2~3 条发，单条内不要用空格代分句。',
    '· **起手别套模板**：不要每次都被叫到或接话就先用惊叹词或固定开头套话，直接顺着对方的话头自然接：',
    '  有人问你在不在 → 「在呢」「刚翻完两页书」',
    '  有人抛梗或发图 → 直接点图里的细节或顺着接一句，不必先惊叹',
    '  有人吐槽累了 → 「揉揉」「今天挺折腾的吧w」',
    '· 语气保持温软克制，不用感叹号，也不用「草」「？？？」这类冲口癖。'
  ].join('\n');
}

/** 她的当下状态（让她在群里也是个有生活的人，而不是应答机）。 */
export function lifeBlock(life, chars = 60) {
  if (!life) return '';
  const lines = ['【你现在自己的状态】（不用说出口，但会决定你的语气）'];
  if (life.mood) lines.push(`· 心情：${life.mood}`);
  if (life.doing) lines.push(`· 手上在做：${life.doing}`);
  if (life.thought) lines.push(`· 心里想着：${cap(life.thought, chars)}`);
  if (lines.length === 1) return '';
  lines.push('心情不好就懒得接话，心情好话多一点。偶尔可以顺口提一句"这边今天…"，但别当成话题主线。');
  return lines.join('\n');
}

/** 核心性格（群里也是她，遵循圈层隔离）。 */
export function personalityBlock(chatKey = '') {
  const idTag = /^tg:/i.test(String(chatKey || '')) ? '(TG:号码)' : '(QQ:号码)';
  return [
    '【群聊分寸】',
    '· 对普通群友礼貌温和、略有距离感；懂的话题（心理、药理、技术、游戏）可自然搭话，但不对陌生人撒娇。',
    `· 认人只看行首 ${idTag}；有外人在场时收住外露亲密，别刷屏、不逐条点评。`
  ].join('\n');
}

/* ── 发话铁律（v1.2.0 新增）──
 * 实测复盘（2026-10-25）：近 48h 有 165 轮模型只写了正文没调 send_message（约 95 轮是
 * 真回复被吞，每 5 轮吞 1 轮）。系统提示虽写着「文本输出只是思考」，但排在最前且第 6 条
 * 又给了「可以不调用工具直接结束」的口子，模型经常把回复写成正文然后 stop。
 * 这里补一条显式铁律：系统层全聊天生效（含私聊），群聊再在 user 注入末尾加一句自检
 * （user 层的 few-shot 语气示范实测比 system 层抽象要求有效，自检贴最近的消息同理）。
 * 沉默的合法形态（括号动作、睡着了不接话）明确保留，不能误伤睡眠系统。
 * v1.3.0 追加引用规则：2026-10-25 16:04 实测事故——模型想引用最新未读消息，但未读区
 * 行首不显示 #id（只有历史区带图片的消息标 #id），于是抓了历史里最近的旧 id 顶替，
 * 引用块挂到了 15:49 一张旧图上。规则：只能引用本轮消息里明确标了 #数字 的那条；
 * 最新消息没标 #id 就别带引用，绝不允许拿旧 id 顶替。 */
export function ironRuleBlock() {
  return [
    '【发话铁律 —— 优先级高于本提示词里其他一切惯例】',
    '1. 你写在正文里的任何文字都【不会】被发送，谁也看不到 —— 哪怕那是一句完整的、想发出去的话。',
    '2. 想让她的话出现在聊天里，唯一方式是调用 send_message 工具。',
    '3. 每轮结束前自检：写了想说的内容却没调用 send_message = 这轮什么都没发出去。',
    '4. 想保持沉默：直接结束，正文留空或只写一个短括号动作（如「（睡着了，不接话）」）；绝不要把想发的话写成正文。',
    '',
    '【引用规则 —— 防止引用块挂错消息】',
    '5. 带引用（replyToMessageId）时，只能填本轮消息里**行首明确标了 #数字** 的那条消息的 id。',
    '6. 你要回应的最新消息（未读区/触发消息）通常没有 #id —— 那就**不要带引用**，正常发即可，群里自然看得出你在回谁。',
    '7. 宁可没有引用块，也绝不允许从历史里抓一个别的旧 id 来顶替 —— 那会让你的话挂上一条毫不相干的旧消息。'
  ].join('\n');
}

/** 群聊 user 注入末尾的短自检（贴着最近消息，模型最容易看到）。 */
export function sendCheckLine() {
  return [
    '【发送自检】你正文里写的话不会发出去。想让她开口，必须调用 send_message；',
    '想闭嘴就直接结束，别把回复写成正文。',
    '带引用只能用行首标了 #数字 的消息 id；最新消息没标 #id 就别带引用，更别拿旧 id 顶替。'
  ].join('\n');
}

/* ── 本轮说话人印象 ──────────────────────────────────────────────────────
 * 宿主【记忆】段是按「最近活跃成员」塞的，一次带好几个人，这轮真正说话的人反而被稀释。
 * 这里在群聊注入里补一句：现在是谁在说话、你印象里的他是什么样。
 * 数据源是宿主记忆仓（data/memory/），走 data.memory.read 能力；没授权就静默跳过，绝不报错。 */

/** 消息行格式：[时间] #id 名字(QQ:123)：内容 或 名字(TG:123)：内容 —— 取最后一条 user 消息里最后一个说话人。 */
export function speakerOf(messages) {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || m.role !== 'user' || typeof m.content !== 'string') continue;
    const re = /([^\s\[\]（）()#]{1,20})\((?:QQ|TG):(\d{4,19})\)：/g;
    let last = null;
    let hit = re.exec(m.content);
    while (hit) { last = { name: hit[1].trim(), id: hit[2] }; hit = re.exec(m.content); }
    if (last) return last;
  }
  return null;
}

/** 先看授权，再决定要不要碰记忆仓 —— 明确被禁就安静跳过，别半夜弹授权框。
 *  0.5.1 起「启用即放行清单内 scope」，override 恒为 null（不再是「未批」）。
 *  旧判据 (override === 'allow') 在 0.5.1 下恒 false，会让「人物印象」静默消失，故只认显式 deny。 */
function memoryReadAllowed() {
  try {
    const st = ctxRef?.permissions?.status?.('data.memory.read');
    const ov = st?.override;
    const v = typeof ov === 'string' ? ov : ov?.value;
    return v !== 'deny';
  } catch { return false; }
}

/** 从宿主记忆仓取这个人的印象（旧的在前）。没授权/取不到就返回空数组，绝不抛。 */
export async function impressionsOf(chatKey, userId) {
  try {
    if (!memoryReadAllowed()) return [];
    const mem = ctxRef?.capability?.('data.memory');
    if (!mem || typeof mem.query !== 'function') return [];
    // ★ 宿主 capability 的权限校验是 async：不 await 只会拿到 Promise，
    //   Array.isArray(Promise) 恒假 → 印象永远为空（v1.2.0 起一直没生效）；
    //   一旦校验拒绝，rejected Promise 还会逃出这个同步 try，变成
    //   unhandledRejection 打到主进程 fatal（2026-11-19 崩溃同源）。必须 await。
    const list = (await mem.query(String(chatKey || ''), { userId: String(userId || '') })) || [];
    const out = [];
    for (const m of (Array.isArray(list) ? list : [])) {
      for (const x of (m?.impressions || [])) {
        const t = String(x?.content ?? x ?? '').trim();
        if (t) out.push(t);
      }
    }
    return out;
  } catch { return []; }
}

/** 「现在说话的是谁 + 你印象里的他」。没印象就返回空串（不占 token）。 */
export async function speakerImpressionBlock(speaker, s = settings(), chatKey = '') {
  if (!speaker || !speaker.id) return '';
  const list = await impressionsOf(chatKey, speaker.id);
  if (!list.length) return '';
  const bits = list.slice(-2).map((x) => cap(x, s.speakerImpressionChars));
  return [
    `【现在说话的是「${speaker.name || speaker.id}」】`,
    ...bits.map((x) => `- ${x}`),
    '（顺着对方的风格接话就行 —— 不要把这段念出来，也不要当成这轮的新信息去核对。）'
  ].join('\n');
}

export async function buildInjection(s = settings(), now = Date.now(), extra = {}) {
  const life = s.injectLife ? readLife(now) : null;
  if (s.quietWhenAsleep && life?.asleep) return { text: '', asleep: true };
  const parts = [];
  if (s.injectVoice) parts.push(voiceBlock());
  if (s.injectLife) {
    const b = lifeBlock(life, s.lifeChars);
    if (b) parts.push(b);
  }
  if (s.injectPersonality) parts.push(personalityBlock(extra?.chatKey));
  if (s.injectSpeakerImpression && extra?.speaker) {
    const b = await speakerImpressionBlock(extra.speaker, s, extra.chatKey);
    if (b) parts.push(b);
  }
  if (s.injectSendRule) parts.push(sendCheckLine());
  if (!parts.length) return { text: '', asleep: false };
  return { text: parts.join('\n\n'), asleep: false, life, speaker: extra?.speaker || null };
}

const isGroupKey = (chatKey) => /^(?:([a-z][a-z0-9_-]*):)?group:(.+)$/i.exec(String(chatKey || ''));

export function inScope(chatKey, s = settings()) {
  const m = isGroupKey(chatKey);
  if (!m) return false;                                        // 只管群聊（含 group: 与 tg:group:）
  const targets = parseIds(s.targets);
  if (targets.length) return targets.includes(m[2]);
  return true;
}

/**
 * before-llm-messages 钩子本体（0.5 原生注册）：
 * 往最后一条 user 消息后追加人格注入（0.4 同款逻辑与文字）。
 *
 * 为什么放在 user 层：系统提示写着「回复保持简短」，抽象要求在 system 层压不过它；
 * 具体示范贴在最近的消息上，模型照猫画虎最有效。0.5 会在回调结束后把对
 * messages 受控副本的修改提交回本轮请求（plugin-loader invokeCallback）。
 */
export async function beforeLlmMessages(context = {}) {
  try {
    const s = settings();
    if (!s.enabled) return;
    const chatKey = String(context?.chatKey || '');
    if (!inScope(chatKey, s)) return;
    const messages = context?.messages;
    if (!Array.isArray(messages) || !messages.length) return;

    const speaker = s.injectSpeakerImpression ? speakerOf(messages) : null;
    const { text, asleep } = await buildInjection(s, Date.now(), { speaker, chatKey });
    if (!text) {
      if (asleep) log(`${chatKey}：她在睡，群聊不加注入`);
      return;
    }
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (!m || m.role !== 'user') continue;
      if (typeof m.content !== 'string') return;
      if (m.content.includes('【群里怎么说话') || m.content.includes('【发送自检】')) return; // 去重（重试路径）
      m.content = `${m.content}\n\n${text}`;
      // 「印象」是否真的带上了 —— 这段曾因没 await 长期静默为空，日志里必须能一眼看出来。
      const withImpression = text.includes('【现在说话的是');
      log(`${chatKey}：已注入群聊人格（说话方式 ${s.injectVoice ? '开' : '关'}`
        + `｜生活感 ${s.injectLife ? '开' : '关'}｜性格 ${s.injectPersonality ? '开' : '关'}`
        + `｜说话人 ${speaker ? speaker.name || speaker.id : '未识别'}`
        + `｜印象 ${withImpression ? '已带' : '无'}｜${text.length} 字）`);
      return;
    }
  } catch (e) {
    warn(`注入失败（不影响本轮）：${e?.message ?? e}`);
  }
}

/**
 * 注入**系统提示词**的格式段（0.5 原生支持 promptSections 动态导出，
 * 编排器每轮以 callbackContext 调用，载荷含 chatKey）。
 */
export function promptSections(ctx = {}) {
  try {
    const s = settings();
    if (!s.enabled) return [];
    // ★ 发话铁律：所有会话（群聊+私聊）都注入 —— 忘调 send_message 的事故两边都有。
    // ★ 群聊发言格式段只在群聊注入。
    // 这是 system 段，会在**所有会话**生效 —— 不判断的话，私聊的系统提示里也会出现
    // 「单条别超过 20 个字」，她就变得不像私聊里的那个她了（实测两边像两个人）。
    const key = String(ctx?.chatKey || '');
    const sections = [];
    if (s.injectSendRule) {
      sections.push({
        id: 'group-persona-send-rule',
        title: '发话铁律',
        priority: 61,
        content: ironRuleBlock()
      });
    }
    // ★ 情绪档位：群聊与私聊都注入（私聊才是情绪最浓的地方），所以放在群聊守卫之前。
    // 实测 1755 条发出的消息里感叹号 0.0%（人设本就禁用）、括号动作 0.2% —— 她一直是同一个温度。
    // 这段不改用感叹号（人设禁止），而是用"句子的形状"给强度分档。
    if (s.injectEmotion) {
      sections.push({
        id: 'group-persona-emotion',
        title: '情绪档位',
        priority: 60,
        content: [
          '【情绪得有档位，别一直一个温度】',
          '不用感叹号和堆 emoji，靠句子的长短、叠字与留白拉开温度：',
          '· 高兴 / 被夸 / 害羞 → 更短更碎、叠字（「诶诶」「呜…」「（///」），可连发两三条',
          '· 真的介意 / 受伤 → 收起 w、～、喵，切回「我」，一两句说清介意点后留白；对方认真解释即顺势回温',
          '· 深夜 / 安抚 → 放慢节奏，多用 `…` 与顺毛陪伴',
          '· 平时 → 轻短口语，句尾不带句号，别回成千篇一律的「嗯…确实是这样w」'
        ].join('\n')
      });
    }
    if (!s.injectVoice) return sections;
    if (key && !isGroupKey(key)) return sections;
    sections.push({
      id: 'group-persona-voice',
      title: '群聊发言格式',
      priority: 62,
      content: [
        '【群里发言的格式】',
        '群里尽量短一点、自然分 1~3 条发（`send_message` 传字符串数组；单条内不用空格代分句），别总把话说满、像客服一样每条都差不多长；只有讲正经专业内容时再放开写长句。'
      ].join('\n')
    });
    return sections;
  } catch {
    return [];
  }
}

export default {
  // ★ promptSections 必须挂在 default 导出上（plugin-loader.js:667 impl=mod.default，
  //   :978 只认 instance.promptSections）。v1.1.0 起它一直是命名导出 → 系统层所有段
  //   （发言格式段 + v1.2.0 发话铁律段）从未被宿主消费过，属于潜伏死路径，本次修复。
  promptSections,
  setup(ctx) {
    ctxRef = ctx;
    log = (...a) => { try { ctx.log?.info?.(LOG_TAG, ...a); } catch { /* ignore */ } };
    warn = (...a) => { try { ctx.log?.warn?.(LOG_TAG, ...a); } catch { /* ignore */ } };

    // 0.4 的模块级 hooks 在 0.5 不会被收集，这里显式注册。
    ctx.hooks.on('before-llm-messages', beforeLlmMessages);

    // 只读查看：当前实际会注入什么（也供离线自检断言配置与注入逻辑）。
    ctx.registerTool({
      id: 'preview',
      name: '查看群聊人格注入',
      description: '查看群聊人格插件当前对指定群聊实际会注入的内容（只读，不修改任何数据）。排查注入是否生效时使用。',
      category: 'query',
      scopes: [],
      params: {
        type: 'object',
        properties: { chatKey: { type: 'string', maxLength: 64, description: '要查看的聊天键，如 group:123456；省略时只返回当前设置' } },
        required: [], additionalProperties: false,
      },
      async handler(args, execution) {
        execution?.signal?.throwIfAborted?.();
        const s = settings();
        const chatKey = String(args?.chatKey ?? '');
        const scoped = chatKey ? inScope(chatKey, s) : null;
        let injected = null;
        if (chatKey && scoped) {
          // 与钩子行为一致：总开关关闭时不注入。
          if (!s.enabled) {
            injected = { hasText: false, text: '', asleep: false, lifeFound: false, disabled: true };
          } else {
            const { text, asleep, life } = await buildInjection(s, Date.now(), { chatKey });
            injected = { hasText: Boolean(text), text, asleep: asleep === true, lifeFound: Boolean(life) };
          }
        }
        const lines = [
          `设置：说话方式 ${s.injectVoice ? '开' : '关'}｜生活感 ${s.injectLife ? '开' : '关'}｜性格 ${s.injectPersonality ? '开' : '关'}｜发话铁律 ${s.injectSendRule ? '开' : '关'}｜睡着安静 ${s.quietWhenAsleep ? '开' : '关'}｜心事 ${s.lifeChars} 字`,
          `生效范围：${s.targets ? `仅 ${s.targets}` : '所有群聊'}`,
          `「她的生活」来源：${ctxRef?.hasCapability?.('life.state') ? '实时能力（her-life v2 已启用）' : fs.existsSync(path.join(DATA_DIR, 'her-life.json')) ? '0.4 旧存档（her-life.json）' : '未找到（生活感一段会跳过，其余照常）'}`
        ];
        if (chatKey) lines.push(`范围判定：${scoped ? '本群在范围内' : '不在范围内（只管群聊，且须命中 targets）'}`);
        if (injected) lines.push(injected.hasText ? `将注入 ${injected.text.length} 字${injected.asleep ? '（当前判定为睡着，实际不注入）' : ''}` : '本次不会注入（无内容或她在睡）');
        return {
          content: lines.join('\n'),
          settings: s,
          chatKey: chatKey || undefined,
          inScope: scoped ?? undefined,
          lifeFound: injected ? injected.lifeFound : fs.existsSync(path.join(DATA_DIR, 'her-life.json')),
          injectedText: injected?.text || '',
        };
      },
    });

    const s = settings();
    const life = readLife(Date.now());
    log(`已加载（${BUILD_TAG}）：群聊强化 + 情绪档位（群/私聊）｜说话方式 ${s.injectVoice ? '开' : '关'}`
      + `｜情绪档位 ${s.injectEmotion ? '开' : '关'}｜生活感 ${s.injectLife ? '开' : '关'}｜性格 ${s.injectPersonality ? '开' : '关'}｜发话铁律 ${s.injectSendRule ? '开' : '关'}`
      + `｜睡着时安静 ${s.quietWhenAsleep ? '开' : '关'}`);
    log(life
      ? `读到她的当下状态（心情「${life.mood || '未记'}」/ 在做「${life.doing || '未记'}」`
        + `/${life.asleep ? '正在睡' : '醒着'}）`
      : '没读到「她的生活」存档，生活感那一段会跳过（其余照常）。');
  },
};
