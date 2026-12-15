// voice-note：语音条——把一句话交给 Breeze TTS 合成 mp3，再作为 QQ 语音条单独发出去。
// 发送：execution.send.sendSegments（qq.send），按 file-url → 本地路径 → base64 三级回退。
// 合成：优先走可配置的本机代理（undici ProxyAgent），没配代理或代理不可用时退回宿主 ctx.http。
// 背景：这台机器直连 api.breeze.blue 会落到 Cloudflare LAX 边缘，实测 338~715ms 只有走代理（SIN 边缘）才稳，
// 直连时高频挂到超时；所以合成再做一层「快路径 + 后台续跑」：12 秒没完成就交给后台，好了再单独发。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const TTS_BASE = 'https://api.breeze.blue';
const AUDIO_DIR = 'audio';
const KEEP_AUDIO = 30;
const MAX_BYTES = 8 * 1024 * 1024;
const MIN_AUDIO_BYTES = 512;
const STATE_KEY = 'limits';
const MODE_KEY = 'recordMode';
const MAX_TRACKED_CHATS = 200;
const FAST_PATH_MS = 12000;
const REQUEST_TIMEOUTS = [20000, 15000, 15000];
const TIMEOUT = Symbol('timeout');

// 「--」暗号：对方句尾加两个短横线＝这轮要听声音。记下会话与时间，工具里据此放开冷却。
const ASK_TTL_MS = 3 * 60 * 1000;
const ASK_MARK = /(?:--|－－|——)\s*$/;
const ASK_NOTE = '\n\n【这轮用语音回】对方最后那句以 -- 结尾，是「想听你的声音」的暗号：这一轮不要输出正文，'
  + '直接调用 voice-note__send 发一条语音（十到三十字，可以带 [笑][叹气] 这类声音标签），一条就够；'
  + '发完不要再用文字重复这句话，也不要解释你发了语音。';

// 代理模块按需加载；离线自检环境没有 undici 时静默退回宿主出站。
let undiciModule;
const agentCache = new Map();
let proxyLogged = false;

async function loadUndici() {
  if (undiciModule !== undefined) return undiciModule;
  try { undiciModule = await import('undici'); } catch { undiciModule = null; }
  return undiciModule;
}

async function fetchViaProxy(url, init, proxyUrl) {
  const undici = await loadUndici();
  if (!undici?.ProxyAgent || typeof undici.fetch !== 'function') return null;
  let agent = agentCache.get(proxyUrl);
  if (!agent) {
    agent = new undici.ProxyAgent(proxyUrl);
    agentCache.set(proxyUrl, agent);
  }
  return undici.fetch(url, { ...init, dispatcher: agent });
}

function closeProxyAgents() {
  for (const agent of agentCache.values()) { try { agent.close?.(); } catch { /* 关不掉就算了 */ } }
  agentCache.clear();
}

function dayKey(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function isGroupChatKey(chatKey) {
  return /^(?:[a-z][a-z0-9_-]*:)?group:/i.test(String(chatKey || ''));
}

export function outputSpecForChat(chatKey) {
  if (/^tg:/i.test(String(chatKey || ''))) {
    return { format: 'opus', ext: '.ogg', accept: 'audio/ogg' };
  }
  return { format: 'mp3', ext: '.mp3', accept: 'audio/mpeg' };
}

// ── 声音标签（Breeze 的 audio tags）──────────────────────────────────────
// 中文用方括号里的固定写法，必须一字不差（见 docs.breezeblue.ai/guides/audio-tags）。
// 这些标签是「给合成器的指令」，不能当成括号内容洗掉，也不能算进字数上限。
export const ZH_TAGS = [
  '笑', '轻笑', '咯咯笑',
  '哭声', '抽泣', '呜咽', '呻吟', '哀号',
  '叹气', '惊呼', '吸气', '呼气', '喘息',
  '耳语', '喊叫', '惨叫', '唱歌', '哼歌', '结巴', '停顿',
  '清嗓', '咳嗽', '吸鼻子',
  '咂嘴', '啧嘴',
  '打哈欠', '打喷嚏', '打嗝', '打饱嗝', '吞咽', '干呕',
  '闷哼', '冷笑', '哼鼻子',
];
const TAG_SET = new Set(ZH_TAGS);
const TAG_TOKEN = '\u0000';

/** 把合法标签换成占位符，避免被后面的括号清洗吃掉。 */
function protectTags(text) {
  return String(text ?? '').replace(/\[([^\[\]]{1,8})\]/g, (whole, inner) => {
    const tag = String(inner).trim();
    return TAG_SET.has(tag) ? `${TAG_TOKEN}${tag}${TAG_TOKEN}` : whole;
  });
}

function restoreTags(text) {
  return String(text ?? '').replace(/\u0000([^\u0000]{1,8})\u0000/g, (_, tag) => `[${tag}]`);
}

/** 只数「要说出来的字」，标签不算。 */
export function spokenLength(text) {
  let n = 0;
  const s = String(text ?? '');
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] !== '[') { n += 1; continue; }
    const close = s.indexOf(']', i + 1);
    if (close > i && TAG_SET.has(s.slice(i + 1, close).trim())) { i = close; continue; }
    n += 1;
  }
  return n;
}

// 念出来之前先清一遍：代码块、markdown 记号、动作括号、表情，以及句末孤立的 w/x 口癖。
// 声音标签（[叹气] 这类）先保护起来，洗完再放回去。
export function cleanText(raw, stripActions = true) {
  let s = String(raw ?? '');
  s = s.replace(/```[\s\S]*?```/g, ' ');
  s = s.replace(/`([^`]*)`/g, '$1');
  s = protectTags(s);
  if (stripActions) {
    s = s.replace(/[（(][^）)]{0,60}[）)]/g, ' ');
    s = s.replace(/【[^】]{0,40}】/g, ' ');
    s = s.replace(/\[[^\]]{0,40}\]/g, ' ');
  }
  s = s.replace(/[*_~#>]+/g, ' ');
  s = s.replace(/\p{Extended_Pictographic}/gu, ' ');
  s = s.replace(/\s*([，。！？、；：,.!?;:])\s*/gu, '$1');
  s = s.replace(/([\u4e00-\u9fff）)）])\s*[wx]\s*$/u, '$1');
  s = s.replace(/[ \t\u3000]+/g, ' ').replace(/\n+/g, ' ');
  return restoreTags(s).trim();
}

// 超长时切到最近的标点，没标点就硬切；标签不占字数，也不会被切成两半。
export function cutText(text, maxChars) {
  const s = String(text ?? '');
  const max = Math.max(1, Number(maxChars) || 40);
  if (spokenLength(s) <= max) return { text: s, truncated: false };
  const chars = Array.from(s);
  let counted = 0;
  let head = '';
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    if (ch === '[') {
      const close = chars.indexOf(']', i + 1);
      const inner = close > i ? chars.slice(i + 1, close).join('').trim() : '';
      if (close > i && TAG_SET.has(inner)) { head += chars.slice(i, close + 1).join(''); i = close; continue; }
    }
    if (counted >= max) break;
    head += ch;
    counted += 1;
  }
  const hit = head.search(/[。！？!?…~，,、；;：:][^。！？!?…~，,、；;：:]*$/u);
  const cut = hit > Math.floor(max * 0.6) ? head.slice(0, hit + 1) : head;
  return { text: restoreTags(cut).replace(/[，,、；;：:]+$/u, '').trim(), truncated: true };
}

function readConfig(ctx) {
  const num = (key, fallback, min, max) => {
    const value = Number(ctx.config.get(key));
    const base = Number.isFinite(value) ? value : fallback;
    return Math.min(max, Math.max(min, base));
  };
  return {
    apiKey: String(ctx.config.get('apiKey') ?? '').trim(),
    voiceId: String(ctx.config.get('voiceId') ?? '').trim(),
    model: String(ctx.config.get('model') ?? 'breeze-tts-2').trim(),
    maxChars: num('maxChars', 40, 8, 200),
    dailyMax: num('dailyMax', 20, 0, 200),
    cooldownSec: num('cooldownSec', 90, 0, 3600),
    groupEnabled: ctx.config.get('groupEnabled') !== false,
    groupDailyMax: num('groupDailyMax', 6, 0, 200),
    groupCooldownSec: num('groupCooldownSec', 600, 0, 7200),
    instructions: String(ctx.config.get('instructions') ?? '').trim(),
    speed: num('speed', 1, 0.5, 2),
    stripActions: ctx.config.get('stripActions') !== false,
    proxyUrl: String(ctx.config.get('proxyUrl') ?? '').trim(),
  };
}

function pruneState(state) {
  const entries = Object.entries(state.byChat ?? {});
  if (entries.length <= MAX_TRACKED_CHATS) return state;
  entries.sort((a, b) => (b[1]?.lastAt ?? 0) - (a[1]?.lastAt ?? 0));
  return { ...state, byChat: Object.fromEntries(entries.slice(0, MAX_TRACKED_CHATS)) };
}

// 冷却和日上限都记在自身 KV 里：按会话记 lastAt，按天记 dayCount。
export function checkQuota({ state, chatKey, now, isGroup, cfg }) {
  const today = dayKey(new Date(now));
  const slot = state.byChat?.[chatKey] ?? {};
  const dayCount = slot.dayKey === today ? Number(slot.dayCount ?? 0) : 0;
  const cooldownMs = (isGroup ? cfg.groupCooldownSec : cfg.cooldownSec) * 1000;
  const dailyMax = isGroup ? cfg.groupDailyMax : cfg.dailyMax;
  if (cooldownMs > 0 && slot.lastAt && now - slot.lastAt < cooldownMs) {
    const wait = Math.ceil((cooldownMs - (now - slot.lastAt)) / 1000);
    return { allowed: false, reason: `刚刚发过语音条，还要等 ${wait} 秒` };
  }
  if (dailyMax > 0 && dayCount >= dailyMax) {
    return { allowed: false, reason: isGroup ? '今天群里的语音条已经发够了' : '今天语音条已经发够了，先用文字说' };
  }
  return { allowed: true, dayCount };
}

/** 被 -- 点名要语音时，冷却和日上限都让路；其余情况照常判。 */
export function quotaGate({ state, chatKey, now, isGroup, cfg, forced = false }) {
  const today = dayKey(new Date(now));
  const slot = state.byChat?.[chatKey] ?? {};
  const dayCount = slot.dayKey === today ? Number(slot.dayCount ?? 0) : 0;
  if (forced) return { allowed: true, dayCount, forced: true };
  return checkQuota({ state, chatKey, now, isGroup, cfg });
}

function markSent(state, chatKey, now, dayCount) {
  const byChat = { ...(state.byChat ?? {}) };
  byChat[chatKey] = { dayKey: dayKey(new Date(now)), lastAt: now, dayCount: Number(dayCount ?? 0) + 1 };
  return { version: 1, byChat };
}

function recordSegments(chunk, mode) {
  if (mode === 'path') return { type: 'record', file: chunk.filePath };
  if (mode === 'base64') return { type: 'record', file: `base64://${chunk.buffer.toString('base64')}` };
  return { type: 'record', file: pathToFileURL(chunk.filePath).href };
}

/**
 * 造一个「解析 -- 暗号」的钩子。抽成工厂是为了能离线测：
 * 传入 voiceAsk（chatKey → 时间）和 log，返回 before-llm-messages 的处理函数。
 * 命中时：摘掉句尾 --、在末尾压指令、记下这轮要语音。
 */
export function makeVoiceAskDetector({ voiceAsk, log = () => {} } = {}) {
  return function detectVoiceAsk(context = {}) {
    try {
      const chatKey = String(context.chatKey || '');
      const messages = context.messages;
      if (!chatKey || !Array.isArray(messages) || !messages.length) return;
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const msg = messages[i];
        if (!msg || msg.role !== 'user' || typeof msg.content !== 'string') continue;
        const body = msg.content;
        const hit = /\n([^\n]*?)\s*(?:--|－－|——)\s*$/.exec(body);
        if (!hit) return;
        const cut = body.slice(0, hit.index + 1) + hit[1].replace(/\s+$/, '');
        if (cut.includes('【这轮用语音回】')) return;   // 重试路径别叠两遍
        msg.content = `${cut}${ASK_NOTE}`;
        voiceAsk?.set(chatKey, Date.now());
        if (voiceAsk && voiceAsk.size > MAX_TRACKED_CHATS) {
          const oldest = [...voiceAsk.entries()].sort((a, b) => a[1] - b[1])[0];
          if (oldest) voiceAsk.delete(oldest[0]);
        }
        log(`语音条：收到 -- 暗号，这轮强制用语音（${chatKey}）`);
        return;
      }
    } catch (error) {
      log(`语音条：解析 -- 暗号失败（不影响本轮）：${error?.message ?? error}`);
    }
  };
}

export default {
  setup(ctx) {
    const audioDir = path.join(ctx.storage.dir, AUDIO_DIR);
    ctx.lifecycle.onStop(() => closeProxyAgents());

    // 暗号状态：chatKey → 最近一次「要语音」的时间。只在内存里，重启即忘。
    const voiceAsk = new Map();
    const askedRecently = (chatKey, now = Date.now()) => {
      const at = voiceAsk.get(chatKey) ?? 0;
      if (!at) return false;
      if (now - at > ASK_TTL_MS) { voiceAsk.delete(chatKey); return false; }
      return true;
    };

    ctx.hooks.on('before-llm-messages', makeVoiceAskDetector({
      voiceAsk,
      log: (message) => ctx.log.info(message),
    }));

    function persistAudio(buffer, ext = '.mp3') {
      fs.mkdirSync(audioDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
      const rand = Math.random().toString(36).slice(2, 8);
      const safeExt = ext === '.ogg' ? '.ogg' : '.mp3';
      const filePath = path.join(audioDir, `vn-${stamp}-${rand}${safeExt}`);
      fs.writeFileSync(filePath, buffer);
      return filePath;
    }

    function pruneAudio() {
      try {
        const files = fs.readdirSync(audioDir).filter((name) => name.endsWith('.mp3') || name.endsWith('.ogg')).sort();
        for (const name of files.slice(0, Math.max(0, files.length - KEEP_AUDIO))) {
          fs.rmSync(path.join(audioDir, name), { force: true });
        }
      } catch (error) {
        ctx.log.warn(`语音条清理旧文件失败：${error?.message ?? error}`);
      }
    }

    function bumpQuota(chatKey, now, dayCount) {
      const previous = ctx.storage.get(STATE_KEY) ?? { version: 1, byChat: {} };
      ctx.storage.set(STATE_KEY, pruneState(markSent(previous, chatKey, now, dayCount)));
    }

    // 只把 lastAt 记下来（挡住连发），成功后再加 dayCount。
    function touchChat(chatKey, now) {
      const state = ctx.storage.get(STATE_KEY) ?? { version: 1, byChat: {} };
      const slot = state.byChat?.[chatKey] ?? {};
      const today = dayKey(new Date(now));
      const byChat = { ...(state.byChat ?? {}) };
      byChat[chatKey] = { ...slot, dayKey: today, dayCount: slot.dayKey === today ? Number(slot.dayCount ?? 0) : 0, lastAt: now };
      ctx.storage.set(STATE_KEY, pruneState({ version: 1, byChat }));
    }

    async function synthesize({ text, tone, cfg, signal, outputFormat = 'mp3', accept = 'audio/mpeg' }) {
      const url = new URL(`${TTS_BASE}/v1/text-to-speech/${encodeURIComponent(cfg.voiceId)}`);
      url.searchParams.set('output_format', outputFormat);
      url.searchParams.set('delivery', 'sync');
      const body = { text, model_id: cfg.model, language_code: 'zh' };
      const instruction = String(tone ?? '').trim() || cfg.instructions;
      if (instruction) body.instructions = instruction.slice(0, 500);
      if (Math.abs(cfg.speed - 1) > 0.01) body.voice_settings = { speed: cfg.speed };
      const payload = JSON.stringify(body);
      const requestHeaders = { 'xi-api-key': cfg.apiKey, 'content-type': 'application/json', accept };
      let lastError = '';
      // 有代理就先走代理（直连会落到 LAX 边缘，实测经常挂死）；代理失败再退回宿主出站。
      // 直连排在第一档（实测直连能成，本机代理反而常挂）；代理留作第二档兜底，
      // 最后一档再回直连——两种链路各给两次机会。
      const routes = cfg.proxyUrl ? ['direct', 'proxy', 'direct'] : ['direct', 'direct', 'direct'];
      for (let attempt = 0; attempt < REQUEST_TIMEOUTS.length; attempt += 1) {
        const isLast = attempt === REQUEST_TIMEOUTS.length - 1;
        const route = routes[attempt] ?? 'direct';
        if (signal?.aborted || ctx.lifecycle.signal.aborted) return { ok: false, status: 0, reason: '已取消' };
        try {
          let status, buffer, truncated = false;
          if (route === 'proxy') {
            const response = await fetchViaProxy(url.href, {
              method: 'POST',
              headers: requestHeaders,
              body: payload,
              signal: AbortSignal.timeout(REQUEST_TIMEOUTS[attempt]),
            }, cfg.proxyUrl);
            if (!response) throw new Error('代理模块不可用');
            status = response.status;
            if (status >= 200 && status < 300) {
              buffer = Buffer.from(await response.arrayBuffer());
              if (!proxyLogged) {
                proxyLogged = true;
                ctx.log.info(`语音合成走本机代理 ${cfg.proxyUrl}`);
              }
            }
          } else {
            const response = await ctx.http.fetch(url.href, {
              method: 'POST',
              headers: requestHeaders,
              body: payload,
              signal: ctx.lifecycle.signal,
              timeoutMs: REQUEST_TIMEOUTS[attempt],
              maxBytes: MAX_BYTES,
            });
            status = response.status;
            truncated = Boolean(response.truncated);
            if (response.ok) buffer = Buffer.from(await response.arrayBuffer());
          }
          const okStatus = status >= 200 && status < 300;
          if (!okStatus) {
            if (status >= 500 && !isLast) { lastError = `HTTP ${status}`; continue; }
            return { ok: false, status };
          }
          if (truncated) return { ok: false, status: 0, reason: '音频响应被截断' };
          if (!buffer || buffer.length < MIN_AUDIO_BYTES) return { ok: false, status: 0, reason: '合成结果太小' };
          if (buffer.length > MAX_BYTES) return { ok: false, status: 0, reason: '合成结果过大' };
          if (attempt > 0) ctx.log.info(`语音合成第 ${attempt + 1} 次尝试才成功（${route}）`);
          return { ok: true, buffer, ext: outputFormat === 'opus' ? '.ogg' : '.mp3' };
        } catch (error) {
          if (ctx.lifecycle.signal.aborted) return { ok: false, status: 0, reason: '已取消' };
          lastError = String(error?.message ?? error);
          ctx.log.warn(`语音合成请求失败（第 ${attempt + 1} 次，${route}）：${lastError}`);
        }
      }
      return { ok: false, status: 0, reason: `连接多次超时（${lastError || '请求超时'}）` };
    }

    async function dispatch(chatKey, chunk, signal, execution) {
      const sender = execution?.send ?? await ctx.capability('core.send');
      if (!sender || typeof sender.sendSegments !== 'function') {
        return { ok: false, reason: '发送服务未就绪' };
      }
      // 协议端对「语音条走文件路径还是 base64」不完全一致：按上次成功的形态先试，失败再换。
      const saved = ctx.storage.get(MODE_KEY);
      const order = [saved, 'file-url', 'path', 'base64'].filter((mode, index, list) => mode && list.indexOf(mode) === index);
      let lastError = '';
      for (const mode of order) {
        try {
          const receipt = await sender.sendSegments(chatKey, [recordSegments(chunk, mode)], { signal });
          if (receipt?.ok) {
            if (saved !== mode) ctx.storage.set(MODE_KEY, mode);
            return { ok: true, receipt };
          }
          lastError = '发送回执不完整';
        } catch (error) {
          if (ctx.lifecycle.signal.aborted) throw error;
          lastError = String(error?.message ?? error);
        }
      }
      return { ok: false, reason: lastError || '语音条发送失败' };
    }

    function errorTextFor(audio) {
      if (audio.status === 401 || audio.status === 403) return 'Breeze 认证失败：检查 API Key 是否有效、积分是否够';
      if (audio.status === 429) return '语音合成排队中（并发上限），这次先不用语音';
      if (audio.status === 402) return 'Breeze 积分不足';
      if (audio.reason) return `语音合成失败：${audio.reason}`;
      return `语音合成失败（HTTP ${audio.status}）`;
    }

    // 拿到音频之后：落盘 → 发语音条 → 记额度。前后台共用。
    async function deliver(chatKey, audio, execution) {
      let filePath = '';
      try {
        filePath = persistAudio(audio.buffer, audio.ext || outputSpecForChat(chatKey).ext);
      } catch (error) {
        return { ok: false, error: `语音文件保存失败：${error?.message ?? error}` };
      }
      const sent = await dispatch(chatKey, { buffer: audio.buffer, filePath }, ctx.lifecycle.signal, execution);
      if (!sent.ok) {
        ctx.log.warn(`语音条发送失败：${sent.reason}`);
        return { ok: false, error: '语音条没能发出去（协议端拒收），先用文字说' };
      }
      pruneAudio();
      return { ok: true };
    }

    ctx.registerTool({
      id: 'send',
      name: '发语音条',
      category: 'messaging',
      description: '用声音说一句短话，合成后作为 QQ 语音条单独发出去。想撒娇、道晚安、刚醒、情绪很浓，或觉得用声音更贴近时使用。'
        + '只放一句话（十几个字最好，最多 30 字上下），一条消息一条语音；不要连着发，不要每句都发；严肃话题、争吵中、对方正崩溃时用文字；发完不要再用文字重复这句话。'
        + '可以在话里夹声音标签（方括号中文，如 [笑] [叹气] [耳语] [打哈欠]），合成时会变成真实的笑声、叹气、气声；一条一两处就够，别堆。'
        + '如果对方最后那句以 -- 结尾，说明这轮他要的是声音：必须用这个工具回，不要用文字。',
      scopes: ['net.outbound', 'qq.send'],
      params: {
        type: 'object',
        properties: {
          text: { type: 'string', minLength: 1, maxLength: 300, description: '要念出来的那句话，只写要说的内容，不要写动作说明；可以夹 [笑] [叹气] 这类声音标签' },
          tone: { type: 'string', maxLength: 120, description: '想要的语气，如「轻轻的、有点困」；可省略' },
        },
        required: ['text'],
        additionalProperties: false,
      },
      handler: async (args, execution) => {
        const chatKey = execution.chatKey;
        if (!chatKey) return { ok: false, error: '当前调用不在聊天里，语音条要发到某个会话才行' };
        const cfg = readConfig(ctx);
        if (!cfg.apiKey) return { ok: false, error: '还没填 Breeze API Key：在「语音条」技能设置里填一次', isError: true };
        if (!cfg.voiceId) return { ok: false, error: '还没填音色 ID：在「语音条」技能设置里填一次', isError: true };

        const isGroup = isGroupChatKey(chatKey);
        if (isGroup && !cfg.groupEnabled) return { ok: false, error: '群聊里这会儿不发语音条，用文字说' };

        const cleaned = cleanText(args.text, cfg.stripActions);
        if (!cleaned) return { ok: false, error: '这段话里没有可以念出来的内容' };
        const { text, truncated } = cutText(cleaned, cfg.maxChars);

        const now = Date.now();
        // 「--」暗号触发的这一轮：用户就是要听声音，冷却和日上限都让路（群聊开关、没配 key 仍然拦）。
        const forced = askedRecently(chatKey, now);
        const state = ctx.storage.get(STATE_KEY) ?? { version: 1, byChat: {} };
        const quota = quotaGate({ state, chatKey, now, isGroup, cfg, forced });
        if (!quota.allowed) return { ok: false, error: quota.reason, isError: true };

        touchChat(chatKey, now);
        const chars = spokenLength(text);
        const outSpec = outputSpecForChat(chatKey);
        const job = synthesize({ text, tone: args.tone, cfg, outputFormat: outSpec.format, accept: outSpec.accept });
        let fastTimer;
        const fast = await Promise.race([
          job,
          new Promise((resolve) => { fastTimer = setTimeout(() => resolve(TIMEOUT), FAST_PATH_MS); }),
        ]).finally(() => clearTimeout(fastTimer));

        if (fast === TIMEOUT) {
          // 12 秒没合成完：交给后台，好了再单独发；工具立刻返回，不占模型的等待时间。
          job.then(async (audio) => {
            if (!audio.ok) {
              ctx.log.warn(`后台语音合成失败：${errorTextFor(audio)}`);
              return;
            }
            const done = await deliver(chatKey, audio, null);
            if (done.ok) {
              bumpQuota(chatKey, now, quota.dayCount);
              voiceAsk.delete(chatKey);
              ctx.log.info(`后台语音条已发送：${chatKey}（${chars} 字${forced ? '，-- 触发' : ''}）`);
            }
          }).catch((error) => ctx.log.warn(`后台语音条异常：${error?.message ?? error}`));
          return {
            ok: true,
            pending: true,
            content: `语音还在合成，好了会单独发一条（${chars} 字${truncated ? '，原文过长已截断' : ''}）`,
            truncated,
            chars,
          };
        }

        if (!fast.ok) {
          if (fast.status === 401 || fast.status === 403 || fast.status === 429 || fast.status === 402) {
            return { ok: false, error: errorTextFor(fast), isError: true };
          }
          return { ok: false, error: errorTextFor(fast), isError: true };
        }

        const done = await deliver(chatKey, fast, execution);
        if (!done.ok) return { ok: false, error: done.error, isError: true };
        bumpQuota(chatKey, now, quota.dayCount);
        voiceAsk.delete(chatKey);
        ctx.log.info(`语音条已发送：${chatKey}（${chars} 字${forced ? '，-- 触发' : ''}）`);
        return {
          ok: true,
          content: `语音条已发出（${chars} 字${truncated ? '，原文过长已截断' : ''}）`,
          truncated,
          chars,
        };
      },
    });

    ctx.log.info('语音条技能已注册（工具：发语音条）');
  },
};
