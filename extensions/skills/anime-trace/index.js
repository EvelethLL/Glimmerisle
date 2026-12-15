// anime-trace：调用 AnimeTrace 免费公开接口识别聊天图片或贴纸中的二次元角色与作品名。
// 支持 QQ 与 Telegram 图片/贴纸（均通过宿主 mediaReader.image 拉取字节），无需 API Key。

export const MODEL_LIST_URL = 'https://api.animetrace.com/v1/model/list';
export const SEARCH_URL = 'https://api.animetrace.com/v1/search';
export const FALLBACK_MODEL = 'animetrace-yuri-4.2';

const MODEL_CACHE_OK_MS = 6 * 60 * 60 * 1000;
const MODEL_CACHE_FALLBACK_MS = 10 * 60 * 1000;
const MAX_BOXES = 5;

const MIME_TO_EXT = {
  'image/webp': 'webp',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
};

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function truncateText(value, cap = 120) {
  const chars = Array.from(String(value ?? ''));
  return chars.length > cap ? chars.slice(0, cap).join('') + '…' : chars.join('');
}

export function parseMessageId(raw) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim().replace(/^(?:记录\s*[:：]\s*|#)/, '').trim();
  if (!/^-?\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : null;
}

export function extForMime(mime) {
  const clean = String(mime ?? '').split(';')[0].trim().toLowerCase();
  return MIME_TO_EXT[clean] || 'png';
}

function mimeFromDataUrl(dataUrl) {
  const m = /^data:([^;,\s]+);base64,/i.exec(String(dataUrl ?? '').trim());
  return m ? m[1].toLowerCase() : null;
}

function bufferFromMediaResult(media) {
  if (!media || typeof media !== 'object') return null;
  if (Buffer.isBuffer(media.buffer) && media.buffer.length > 0) return media.buffer;
  if (media.buffer && (media.buffer instanceof Uint8Array || ArrayBuffer.isView(media.buffer) || media.buffer instanceof ArrayBuffer)) {
    const buf = Buffer.from(media.buffer);
    if (buf.length > 0) return buf;
  }
  if (typeof media.dataUrl === 'string') {
    const idx = media.dataUrl.indexOf(',');
    if (idx !== -1 && /^data:[^;]+;base64,/i.test(media.dataUrl)) {
      const buf = Buffer.from(media.dataUrl.slice(idx + 1), 'base64');
      if (buf.length > 0) return buf;
    }
  }
  return null;
}

export function buildMultipartBody({ buffer, mime, model, isMulti = true, aiDetect = true, boundary } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('图片内容为空');
  }
  const cleanMime = String(mime ?? '').split(';')[0].trim().toLowerCase() || 'image/png';
  const ext = extForMime(cleanMime);
  const b = boundary || `----GlimmerisleAnimeTrace${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const field = (name, val) => Buffer.from(
    `--${b}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${String(val)}\r\n`,
    'utf8',
  );
  const fileHead = Buffer.from(
    `--${b}\r\nContent-Disposition: form-data; name="file"; filename="image.${ext}"\r\nContent-Type: ${cleanMime}\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`--${b}--\r\n`, 'utf8');
  const body = Buffer.concat([
    fileHead,
    buffer,
    Buffer.from('\r\n', 'utf8'),
    field('model', String(model || FALLBACK_MODEL)),
    field('is_multi', isMulti ? '1' : '0'),
    field('ai_detect', aiDetect ? '1' : '2'),
    tail,
  ]);
  return {
    body,
    contentType: `multipart/form-data; boundary=${b}`,
    contentLength: body.length,
  };
}

export function describeApiError(status, json) {
  const code = Number(json?.code);
  if (status === 429 || code === 17737 || code === 17728) {
    return 'AnimeTrace 当前请求频率受限，稍等一会儿再试，请勿连续重复调用。';
  }
  if (status === 503 || code === 17702) {
    return 'AnimeTrace 服务器当前繁忙，稍后再试。';
  }
  if (code === 17701) {
    return '图片体积超过 AnimeTrace 允许的上限。';
  }
  const detail = json?.zh_message || json?.msg || json?.message || json?.detail || `HTTP ${status || '未知'}`;
  return `AnimeTrace 识别失败（${truncateText(detail, 80)}）。`;
}

export function formatAnimeTraceResult(json, { model = FALLBACK_MODEL, maxCandidates = 3, aiDetect = true } = {}) {
  const boxes = Array.isArray(json?.data) ? json.data : [];
  const cap = clampInt(maxCandidates, 3, 1, 8);
  const aiLine = aiDetect && typeof json?.ai === 'boolean'
    ? `AI 绘图检测：${json.ai ? '疑似 AI 生成' : '未判定为 AI 生成'}`
    : null;

  if (boxes.length === 0) {
    const parts = ['AnimeTrace 没有在图里检测到可识别的二次元角色（可能非二次元画风、太冷门或画质/构图较难识别）。'];
    if (aiLine) parts.push(aiLine);
    return {
      content: parts.join('\n'),
      found: false,
      model,
      ai: typeof json?.ai === 'boolean' ? json.ai : null,
      boxes: [],
    };
  }

  const shownBoxes = boxes.slice(0, MAX_BOXES);
  const lines = [`AnimeTrace 识别结果（模型 ${model}${boxes.length > shownBoxes.length ? `，共 ${boxes.length} 个人物仅列前 ${shownBoxes.length} 个` : ''}）：`];
  const normalizedBoxes = [];

  shownBoxes.forEach((box, idx) => {
    const rawChars = Array.isArray(box?.character) ? box.character : [];
    const topChars = rawChars.slice(0, cap).map((c) => ({
      work: String(c?.work ?? '').trim(),
      character: String(c?.character ?? '').trim(),
    })).filter((c) => c.work || c.character);
    const notConfident = Boolean(box?.not_confident);
    const header = shownBoxes.length > 1 ? `人物 ${idx + 1}` : '识别主体';
    const note = notConfident ? '（模型不太确定，请结合画面谨慎参考）' : '';

    if (topChars.length === 0) {
      lines.push(`- ${header}${note}：未匹配到具体角色名`);
    } else if (topChars.length === 1) {
      const c = topChars[0];
      const label = c.work && c.character ? `《${c.work}》— ${c.character}` : (c.character || `《${c.work}》`);
      lines.push(`- ${header}${note}：${label}`);
    } else {
      lines.push(`- ${header}${note}：`);
      topChars.forEach((c, ci) => {
        const label = c.work && c.character ? `《${c.work}》— ${c.character}` : (c.character || `《${c.work}》`);
        lines.push(`  ${ci + 1}. ${label}`);
      });
    }
    normalizedBoxes.push({ notConfident, candidates: topChars });
  });

  if (aiLine) lines.push(aiLine);

  return {
    content: lines.join('\n'),
    found: normalizedBoxes.some((b) => b.candidates.length > 0),
    model,
    ai: typeof json?.ai === 'boolean' ? json.ai : null,
    boxes: normalizedBoxes,
  };
}

function getImages(msg) {
  return Array.isArray(msg?.media) ? msg.media.filter((x) => x && x.kind === 'image') : [];
}

function messageRefLabel(msg) {
  if (msg?.mid != null) return `#${msg.mid}`;
  if (msg?.id != null) return `记录:${msg.id}`;
  return '?';
}

async function lookupMessage(store, chatKey, num, sessionId) {
  if (typeof store?.findByMid === 'function') {
    const direct = await store.findByMid(chatKey, num, { forContext: true, contextSessionId: sessionId });
    if (direct) return direct;
  }
  if (typeof store?.recent === 'function') {
    const list = await store.recent(chatKey, 200, { forContext: true });
    if (Array.isArray(list)) {
      const byMid = list.find((m) => m && m.mid != null && String(m.mid) === String(num));
      if (byMid) return byMid;
      const byId = list.find((m) => m && m.id === num);
      if (byId) return byId;
    }
  }
  return null;
}

export async function resolveMessageWithImage({ store, chatKey, sessionId, messageId } = {}) {
  if (!store) return { error: '消息存储服务未就绪。' };

  if (messageId !== undefined && messageId !== null && String(messageId).trim() !== '') {
    const num = parseMessageId(messageId);
    if (num === null) {
      return { error: `消息 id「${truncateText(messageId, 30)}」格式不对，应为纯数字（或 #数字 / 记录:数字）。` };
    }
    const msg = await lookupMessage(store, chatKey, num, sessionId);
    if (!msg) {
      const recentList = typeof store.recent === 'function' ? await store.recent(chatKey, 20, { forContext: true }) : [];
      const imgRefs = (Array.isArray(recentList) ? recentList : []).filter((m) => getImages(m).length > 0).slice(-5).map(messageRefLabel);
      const hint = imgRefs.length ? `（最近带图消息：${imgRefs.join('、')}）` : '';
      return { error: `当前对话里找不到消息 ${messageId}。${hint}` };
    }
    if (getImages(msg).length > 0) {
      return { message: msg, images: getImages(msg), followedReply: false };
    }
    const replyTarget = msg.reply?.mid ?? msg.reply?.id;
    if (replyTarget != null) {
      const quoted = await lookupMessage(store, chatKey, replyTarget, sessionId);
      if (quoted && getImages(quoted).length > 0) {
        return { message: quoted, images: getImages(quoted), followedReply: true };
      }
    }
    return { error: `消息 ${messageRefLabel(msg)} 里没有图片或贴纸。` };
  }

  const recentList = typeof store.recent === 'function' ? await store.recent(chatKey, 20, { forContext: true }) : [];
  const list = Array.isArray(recentList) ? recentList : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const images = getImages(list[i]);
    if (images.length > 0) {
      return { message: list[i], images, followedReply: false };
    }
  }
  return { error: '当前对话最近 20 条消息里没有找到图片或贴纸。' };
}

export function createAnimeTraceSkill(ctx) {
  let cachedModel = null;
  let cachedAt = 0;
  let cachedTtlMs = 0;

  function cfgOf() {
    return {
      model: String(ctx.config.get('model') ?? '').trim(),
      multiCandidate: ctx.config.get('multiCandidate') !== false,
      aiDetect: ctx.config.get('aiDetect') !== false,
      maxCandidates: clampInt(ctx.config.get('maxCandidates'), 3, 1, 8),
      timeoutMs: clampInt(ctx.config.get('timeoutSeconds'), 25, 5, 60) * 1000,
    };
  }

  async function resolveModel(configuredModel, signal) {
    if (configuredModel) return configuredModel;
    const now = Date.now();
    if (cachedModel && now - cachedAt < cachedTtlMs) return cachedModel;

    try {
      const res = await ctx.http.fetch(MODEL_LIST_URL, {
        method: 'GET',
        headers: { accept: 'application/json' },
        timeoutMs: 8000,
        signal,
      });
      if (res.ok) {
        const json = await res.json();
        const list = Array.isArray(json?.data) ? json.data : [];
        const picked = list.find((m) => m?.enabled === true && m?.default === true && typeof m?.id === 'string')
          || list.find((m) => m?.enabled === true && typeof m?.id === 'string');
        if (picked?.id) {
          cachedModel = picked.id.trim();
          cachedAt = now;
          cachedTtlMs = MODEL_CACHE_OK_MS;
          return cachedModel;
        }
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      ctx.log.warn('获取 AnimeTrace 模型列表失败，回退默认模型：', err?.message ?? err);
    }

    cachedModel = FALLBACK_MODEL;
    cachedAt = now;
    cachedTtlMs = MODEL_CACHE_FALLBACK_MS;
    return cachedModel;
  }

  async function identify(args = {}, execution = {}) {
    execution?.signal?.throwIfAborted?.();
    const fail = (message) => ({ content: message, isError: true });

    try {
      const cfg = cfgOf();
      const resolved = await resolveMessageWithImage({
        store: execution.store,
        chatKey: execution.chatKey,
        sessionId: execution.session?.id,
        messageId: args?.messageId,
      });
      if (resolved.error) return fail(resolved.error);

      const imageIndex = clampInt(args?.imageIndex, 1, 1, 10);
      if (imageIndex > resolved.images.length) {
        return fail(`这条消息只有 ${resolved.images.length} 张图，找不到第 ${imageIndex} 张。`);
      }

      if (!execution.mediaReader || typeof execution.mediaReader.image !== 'function') {
        return fail('图片读取服务未就绪，暂时没法拿到图片内容。');
      }

      const targetImg = resolved.images[imageIndex - 1];
      const media = await execution.mediaReader.image(targetImg, { signal: execution.signal });
      const buffer = bufferFromMediaResult(media);
      if (!buffer) return fail('图片读取为空，无法提交识图。');
      const mime = String(media?.mime || mimeFromDataUrl(media?.dataUrl) || 'image/png');

      const model = await resolveModel(cfg.model, execution.signal);
      const { body, contentType, contentLength } = buildMultipartBody({
        buffer,
        mime,
        model,
        isMulti: cfg.multiCandidate,
        aiDetect: cfg.aiDetect,
      });

      const res = await ctx.http.fetch(SEARCH_URL, {
        method: 'POST',
        headers: {
          'content-type': contentType,
          'content-length': String(contentLength),
          accept: 'application/json',
        },
        body,
        timeoutMs: cfg.timeoutMs,
        signal: execution.signal,
      });

      let json = null;
      try { json = await res.json(); } catch { /* 非 JSON 响应 */ }

      if (!res.ok || !json || (json.code !== 0 && json.code !== 200 && json.code !== 17720)) {
        return fail(describeApiError(res.status, json));
      }

      const formatted = formatAnimeTraceResult(json, {
        model,
        maxCandidates: cfg.maxCandidates,
        aiDetect: cfg.aiDetect,
      });
      return {
        ...formatted,
        messageId: resolved.message?.mid ?? resolved.message?.id ?? null,
        imageIndex,
        followedReply: resolved.followedReply,
      };
    } catch (err) {
      if (execution?.signal?.aborted) throw err;
      const msg = truncateText(String(err?.message ?? err), 100);
      ctx.log.warn('AnimeTrace 识图异常：', msg);
      return fail(`AnimeTrace 识图这会儿用不了：${msg}`);
    }
  }

  return { identify };
}

export default {
  setup(ctx) {
    const skill = createAnimeTraceSkill(ctx);

    ctx.registerTool({
      id: 'identify',
      name: '二次元识图',
      description: '调用 AnimeTrace 识别聊天图片或贴纸里的动漫、Galgame、视觉小说角色与作品出处。只要从上下文语义理解对方想找二次元图片/贴纸的来源、出处、角色或作品名（不限具体问法），或你自己想核实角色来历时即可按需调用；返回候选作品、角色名及是否 AI 绘图。不适用于现实照片。',
      category: 'query',
      scopes: ['data.sessions.read', 'net.outbound'],
      params: {
        type: 'object',
        properties: {
          messageId: {
            type: 'string',
            maxLength: 40,
            description: '含图片或贴纸的消息 id（如 #130506、130506 或 记录:19）；留空则自动识别当前对话最近一条带图消息',
          },
          imageIndex: {
            type: 'integer',
            minimum: 1,
            maximum: 10,
            description: '当该消息有多张图时指定第几张（从 1 开始，默认 1）',
          },
        },
        additionalProperties: false,
      },
      handler: (args, execution) => skill.identify(args, execution),
    });

    ctx.log.info('二次元识图技能已注册（AnimeTrace）');
  },
};
