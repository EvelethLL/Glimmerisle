import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseChatKey } from '../../src/kernel/transport.js';
import { prepareTelegramStickerWebp, MAX_STICKER_CACHE_FILES } from './sticker-converter.mjs';

const DEFAULT_API_BASE = 'https://api.telegram.org';
const MAX_MEDIA_CACHE_FILES = 300;
const MAX_AVATAR_CACHE_FILES = 200;
const MAX_STICKER_FILE_IDS = 500;
const AVATAR_POS_TTL_MS = 6 * 3600_000;
const AVATAR_NEG_TTL_MS = 30 * 60_000;
const AVATAR_ERR_TTL_MS = 60_000;
const CHAT_NAME_TTL_MS = 10 * 60_000;
const CHAT_NAME_ERR_BACKOFF_MS = 30_000;
const AVATAR_WARM_CONCURRENCY = 2;
const AVATAR_WARM_QUEUE_MAX = 32;
const MAX_USER_PROFILES = 500;
const RECONNECT_BASE_MS = 2000;
const RECONNECT_MAX_MS = 30000;
const TRANSIENT_WARN_AFTER_MS = 60_000;
const TG_TEXT_MAX = 4096;

let undiciModule;
const proxyAgents = new Map();

async function loadUndici() {
  if (undiciModule !== undefined) return undiciModule;
  try {
    undiciModule = await import('undici');
  } catch {
    undiciModule = null;
  }
  return undiciModule;
}

export function redactToken(text, token = '') {
  let s = String(text ?? '');
  const t = String(token ?? '').trim();
  if (t) {
    for (const candidate of new Set([t, encodeURIComponent(t)])) {
      s = s.split(candidate).join('[REDACTED_TG_TOKEN]');
    }
  }
  return s.replace(/\/bot\d{5,15}:[A-Za-z0-9_-]{15,}/g, '/bot[REDACTED_TG_TOKEN]')
    .replace(/\/file\/bot\d{5,15}:[A-Za-z0-9_-]{15,}/g, '/file/bot[REDACTED_TG_TOKEN]');
}

export function formatFetchError(err, token = '') {
  const base = redactToken(String(err?.message || err || '').trim(), token) || '未知错误';
  const details = [];
  const seenObjs = new Set();
  const seenTexts = new Set([base]);
  let cur = err && typeof err === 'object' ? err.cause : null;
  for (let depth = 0; depth < 3 && cur && typeof cur === 'object' && !seenObjs.has(cur); depth++) {
    seenObjs.add(cur);
    const code = cur.code != null ? redactToken(String(cur.code).trim(), token) : '';
    const msg = cur.message != null ? redactToken(String(cur.message).trim(), token) : '';
    let piece = '';
    if (code && msg && !msg.includes(code)) piece = `${code}: ${msg}`;
    else piece = msg || code;
    if (piece && !seenTexts.has(piece) && !base.includes(piece)) {
      seenTexts.add(piece);
      details.push(piece);
    }
    cur = cur.cause;
  }
  return details.length > 0 ? redactToken(`${base} (${details.join(' / ')})`, token) : base;
}

export function isTransientPollError(err) {
  if (!err) return false;
  if (err.isTelegramConfigError === true) return false;
  if (err.isTelegramApiError === true) {
    const status = Number(err.httpStatus);
    return Number.isFinite(status) && status >= 500 && status < 600;
  }
  return true;
}

function detectExtFromBuffer(buf, fallback = '.bin') {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return fallback;
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf.toString('latin1', 0, 3) === 'GIF') return '.gif';
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return '.webp';
  if (buf.toString('latin1', 0, 4) === 'OggS') return '.ogg';
  if (buf.toString('latin1', 0, 3) === 'ID3' || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) return '.mp3';
  return fallback;
}

function splitTgText(text, limit = TG_TEXT_MAX) {
  const s = String(text ?? '');
  if (s.length <= limit) return [s];
  const chunks = [];
  let i = 0;
  while (i < s.length) {
    chunks.push(s.slice(i, i + limit));
    i += limit;
  }
  return chunks;
}

function senderDisplayName(from) {
  if (!from || typeof from !== 'object') return '未知';
  const full = [from.first_name, from.last_name].filter(Boolean).join(' ').trim();
  return full || from.username || (from.id != null ? String(from.id) : '未知');
}

function normalizeBaseUrl(raw) {
  const s = String(raw ?? '').trim() || DEFAULT_API_BASE;
  return s.replace(/\/+$/, '');
}

async function resolveUploadBlob(seg) {
  const source = String(seg.url ?? seg.file ?? '').trim();
  if (!source) throw new Error('Telegram 发送媒体缺少 file/url');

  if (/^https?:\/\//i.test(source)) {
    return {
      kind: 'url',
      url: source,
      isGif: /\.gif(?:$|\?)/i.test(source),
      isWebp: /\.webp(?:$|\?)/i.test(source),
      isOgg: /\.(?:ogg|oga)(?:$|\?)/i.test(source),
    };
  }

  let buffer;
  let filename = seg.name || 'image.png';
  if (/^data:([^;]+);base64,([\s\S]+)$/i.test(source)) {
    const m = /^data:([^;]+);base64,([\s\S]+)$/i.exec(source);
    const mime = m[1].toLowerCase();
    buffer = Buffer.from(m[2].replace(/\s/g, ''), 'base64');
    const ext = mime.includes('gif') ? '.gif'
      : mime.includes('jpeg') || mime.includes('jpg') ? '.jpg'
      : mime.includes('webp') ? '.webp'
      : mime.includes('ogg') || mime.includes('opus') ? '.ogg'
      : mime.includes('mpeg') || mime.includes('mp3') ? '.mp3'
      : '.png';
    filename = `upload${ext}`;
  } else if (/^base64:\/\//i.test(source)) {
    buffer = Buffer.from(source.slice('base64://'.length).replace(/\s/g, ''), 'base64');
    const ext = detectExtFromBuffer(buffer, '.png');
    filename = `upload${ext}`;
  } else {
    const filePath = /^file:\/\//i.test(source) ? fileURLToPath(source) : source;
    buffer = await fs.promises.readFile(filePath);
    const ext = path.extname(filePath) || detectExtFromBuffer(buffer, '.png');
    filename = path.basename(filePath) || `upload${ext}`;
  }

  const ext = path.extname(filename).toLowerCase() || detectExtFromBuffer(buffer, '.png');
  const bufExt = detectExtFromBuffer(buffer, '');
  const isGif = ext === '.gif';
  const isOgg = ext === '.ogg' || ext === '.oga' || bufExt === '.ogg';
  const isWebp = ext === '.webp' || bufExt === '.webp';
  if (isOgg && !/\.(?:ogg|oga)$/i.test(filename)) filename = 'upload.ogg';
  const mime = isGif ? 'image/gif'
    : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
    : isWebp ? 'image/webp'
    : isOgg ? 'audio/ogg'
    : ext === '.mp3' || bufExt === '.mp3' ? 'audio/mpeg'
    : 'image/png';
  return { kind: 'blob', buffer, blob: new Blob([buffer], { type: mime }), filename, isGif, isOgg, isWebp };
}

export function extractForwardOriginLabel(msg) {
  if (!msg || typeof msg !== 'object') return '';
  const fo = msg.forward_origin;
  if (fo && typeof fo === 'object') {
    const type = String(fo.type || '');
    if (type === 'user' && fo.sender_user) return senderDisplayName(fo.sender_user);
    if (type === 'hidden_user') return String(fo.sender_user_name || '').trim() || '匿名用户';
    if (type === 'chat') return String(fo.sender_chat?.title || fo.author_signature || '').trim() || '群聊';
    if (type === 'channel') return String(fo.chat?.title || fo.author_signature || '').trim() || '频道';
  }
  if (msg.forward_from) return senderDisplayName(msg.forward_from);
  if (msg.forward_sender_name) return String(msg.forward_sender_name).trim();
  if (msg.forward_from_chat) return String(msg.forward_from_chat.title || msg.forward_signature || '').trim() || '频道';
  return '';
}

function recordUserProfile(userProfiles, user) {
  if (!(userProfiles instanceof Map) || !user || user.id == null) return false;
  const uid = String(user.id);
  const name = senderDisplayName(user);
  const username = String(user.username || '').trim().replace(/^@+/, '');
  const prev = userProfiles.get(uid);
  if (prev && prev.name === name && prev.username === username) return false;
  if (prev) userProfiles.delete(uid);
  userProfiles.set(uid, { name, username });
  while (userProfiles.size > MAX_USER_PROFILES) {
    const oldest = userProfiles.keys().next().value;
    if (oldest === undefined) break;
    userProfiles.delete(oldest);
  }
  return true;
}

export function buildTelegramTextAndEntities(segments, userProfiles = null) {
  const mentionIds = [];
  const seenMention = new Set();
  const bodyParts = [];

  for (const seg of (Array.isArray(segments) ? segments : [])) {
    if (!seg || typeof seg !== 'object') continue;
    if (seg.type === 'text') {
      bodyParts.push(String(seg.text ?? ''));
    } else if (seg.type === 'at' && seg.id && seg.id !== 'all') {
      const uid = String(seg.id).trim();
      if (uid && !seenMention.has(uid)) {
        seenMention.add(uid);
        mentionIds.push(uid);
      }
    }
  }

  const rawBody = bodyParts.join('');
  if (mentionIds.length === 0) {
    return { text: rawBody.trim(), entities: [] };
  }

  let prefix = '';
  const entities = [];
  const profileOf = (uid) => {
    if (userProfiles instanceof Map) return userProfiles.get(uid) ?? null;
    if (userProfiles && typeof userProfiles === 'object') return userProfiles[uid] ?? null;
    return null;
  };

  for (const uid of mentionIds) {
    const profile = profileOf(uid);
    const username = String(profile?.username || '').trim().replace(/^@+/, '');
    const displayName = String(profile?.name || '').trim();
    const offset = prefix.length;

    if (username) {
      const token = `@${username}`;
      entities.push({ type: 'mention', offset, length: token.length });
      prefix += `${token} `;
    } else if (/^\d+$/.test(uid) && Number.isSafeInteger(Number(uid))) {
      const token = `@${displayName || uid}`;
      entities.push({
        type: 'text_mention',
        offset,
        length: token.length,
        user: { id: Number(uid), first_name: displayName || uid },
      });
      prefix += `${token} `;
    } else {
      prefix += `@${uid} `;
    }
  }

  const bodyTrimmedStart = rawBody.replace(/^\s+/, '');
  const full = `${prefix}${bodyTrimmedStart}`.trimEnd();
  return {
    text: full,
    entities: entities.filter((ent) => ent.offset >= 0 && ent.offset + ent.length <= full.length),
  };
}

function sliceEntitiesForRange(entities, start, end) {
  if (!Array.isArray(entities) || entities.length === 0) return [];
  const out = [];
  for (const ent of entities) {
    const eStart = Number(ent.offset) || 0;
    const eEnd = eStart + (Number(ent.length) || 0);
    if (eStart >= start && eEnd <= end) {
      out.push({ ...ent, offset: eStart - start });
    }
  }
  return out;
}

function normalizeBlockedUserIds(list) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const set = new Set();
  for (const item of list) {
    const s = String(item ?? '').trim();
    if (/^[1-9]\d{0,18}$/.test(s)) set.add(s);
  }
  return set.size > 0 ? set : null;
}

export function translateTelegramUpdate(update, { botId = '', botUsername = '', botFirstName = '', groupChatIds = null, chatNames = null, userProfiles = null, blockedUserIds = null } = {}) {
  const msg = update?.message;
  if (!msg || typeof msg !== 'object') return null;
  if (!msg.chat || msg.chat.id == null || !msg.from || msg.from.id == null) return null;
  if (msg.from.is_bot && botId && String(msg.from.id) === String(botId)) return null;
  const blockedSet = blockedUserIds instanceof Set
    ? blockedUserIds
    : normalizeBlockedUserIds(blockedUserIds);
  if (blockedSet && blockedSet.has(String(msg.from.id))) return null;

  const chatType = String(msg.chat.type || '');
  let kind = null;
  let unsignedId = '';
  if (chatType === 'private') {
    kind = 'private';
    unsignedId = String(msg.chat.id);
  } else if (chatType === 'group' || chatType === 'supergroup') {
    kind = 'group';
    const rawChatId = String(msg.chat.id);
    unsignedId = rawChatId.startsWith('-') ? rawChatId.slice(1) : rawChatId;
    if (groupChatIds instanceof Map) groupChatIds.set(unsignedId, rawChatId);
  } else {
    return null;
  }
  if (!/^[1-9]\d{0,18}$/.test(unsignedId)) return null;

  if (chatNames instanceof Map) {
    const title = kind === 'group'
      ? String(msg.chat.title || '').trim()
      : senderDisplayName(msg.from);
    if (title) chatNames.set(`tg:${kind}:${unsignedId}`, title);
    if (kind === 'group') {
      const fromName = senderDisplayName(msg.from);
      const privKey = `tg:private:${String(msg.from.id)}`;
      if (fromName && chatNames.has(privKey)) chatNames.set(privKey, fromName);
    }
  }
  recordUserProfile(userProfiles, msg.from);
  if (msg.reply_to_message?.from) recordUserProfile(userProfiles, msg.reply_to_message.from);

  const segments = [];
  if (msg.reply_to_message?.message_id != null) {
    segments.push({ type: 'reply', data: { id: String(msg.reply_to_message.message_id) } });
  }

  const forwardLabel = extractForwardOriginLabel(msg);
  const forwardPrefix = forwardLabel ? `[转发自 ${forwardLabel}] ` : '';

  const rawText = typeof msg.text === 'string' ? msg.text : (typeof msg.caption === 'string' ? msg.caption : '');
  const entities = Array.isArray(msg.entities) ? msg.entities : (Array.isArray(msg.caption_entities) ? msg.caption_entities : []);

  let explicitAtMe = false;
  if (rawText) {
    if (botUsername) {
      const targetMention = `@${botUsername.toLowerCase()}`;
      for (const ent of entities) {
        if (ent?.type === 'mention') {
          const slice = rawText.slice(ent.offset, ent.offset + ent.length).toLowerCase();
          if (slice === targetMention) explicitAtMe = true;
        } else if (ent?.type === 'text_mention' && ent.user?.id != null && botId && String(ent.user.id) === String(botId)) {
          explicitAtMe = true;
        }
      }
      if (!explicitAtMe && rawText.toLowerCase().includes(targetMention)) {
        explicitAtMe = true;
      }
    }
    if (explicitAtMe && botId) {
      segments.push({ type: 'at', id: String(botId) });
    }
    segments.push({ type: 'text', text: `${forwardPrefix}${rawText}` });
  } else if (forwardPrefix) {
    segments.push({ type: 'text', text: forwardPrefix.trimEnd() });
  }

  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    const largest = msg.photo[msg.photo.length - 1];
    if (largest?.file_id) {
      segments.push({ type: 'image', file: `tgfile:${largest.file_id}` });
    }
  }

  if (msg.sticker && typeof msg.sticker === 'object') {
    const st = msg.sticker;
    if (!st.is_animated && !st.is_video && st.file_id) {
      segments.push({ type: 'image', file: `tgfile:${st.file_id}`, summary: st.emoji || '' });
    } else if (st.thumbnail?.file_id || st.thumb?.file_id) {
      const thumbId = st.thumbnail?.file_id || st.thumb?.file_id;
      segments.push({ type: 'image', file: `tgfile:${thumbId}`, summary: st.emoji || '' });
    } else {
      segments.push({ type: 'text', text: st.emoji ? `[贴纸 ${st.emoji}]` : '[贴纸]' });
    }
  }

  if (msg.voice?.file_id) {
    segments.push({ type: 'record', file: `tgfile:${msg.voice.file_id}` });
  } else if (msg.audio?.file_id) {
    segments.push({ type: 'record', file: `tgfile:${msg.audio.file_id}` });
  }

  if (msg.video?.file_id) {
    segments.push({ type: 'video', file: `tgfile:${msg.video.file_id}` });
  }

  if (msg.video_note?.file_id) {
    const sec = Number(msg.video_note.duration);
    const dur = Number.isFinite(sec) && sec > 0 ? ` ${Math.round(sec)}秒` : '';
    segments.push({ type: 'text', text: `[圆视频${dur}]` });
  }

  if (msg.document?.file_id) {
    const mime = String(msg.document.mime_type || '').toLowerCase();
    if (mime.startsWith('image/')) {
      segments.push({ type: 'image', file: `tgfile:${msg.document.file_id}` });
    } else {
      segments.push({ type: 'file', name: msg.document.file_name || 'file', file: `tgfile:${msg.document.file_id}` });
    }
  }

  if (segments.length === 0) return null;

  const senderId = String(msg.from.id);
  const senderName = senderDisplayName(msg.from);

  return {
    platform: 'tg',
    kind,
    id: unsignedId,
    type: 'message',
    event: {
      platform: 'tg',
      message_id: String(msg.message_id),
      time: Number(msg.date) || Math.floor(Date.now() / 1000),
      user_id: senderId,
      sender: { user_id: senderId, nickname: senderName, card: '' },
      message: segments,
      raw_message: rawText,
      __platformSelfId: botId ? String(botId) : '',
      __platformSelfNickname: botUsername || botFirstName || '',
    },
  };
}

export function createTelegramClient({
  cfg,
  dataDir = '',
  log = console,
  fetchImpl = null,
  onEvent = null,
  stickerConverter = null,
  reconnectBaseMs = RECONNECT_BASE_MS,
  reconnectMaxMs = RECONNECT_MAX_MS,
  transientWarnAfterMs = TRANSIENT_WARN_AFTER_MS,
  nowImpl = Date.now,
} = {}) {
  const readCfg = () => (typeof cfg === 'function' ? cfg() : cfg) ?? {};
  const tgCfg = () => readCfg().telegram ?? {};
  const baseBackoffMs = Number.isFinite(Number(reconnectBaseMs)) && Number(reconnectBaseMs) >= 0 ? Number(reconnectBaseMs) : RECONNECT_BASE_MS;
  const maxBackoffMs = Math.max(baseBackoffMs, Number.isFinite(Number(reconnectMaxMs)) && Number(reconnectMaxMs) >= 0 ? Number(reconnectMaxMs) : RECONNECT_MAX_MS);
  const warnAfterMs = Number.isFinite(Number(transientWarnAfterMs)) && Number(transientWarnAfterMs) >= 0 ? Number(transientWarnAfterMs) : TRANSIENT_WARN_AFTER_MS;
  const nowMs = typeof nowImpl === 'function' ? nowImpl : Date.now;

  let started = false;
  let running = false;
  let connected = false;
  let botId = '';
  let botUsername = '';
  let botFirstName = '';
  let lastError = null;
  let offset = 0;
  let generation = 0;
  let pollController = null;
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let transientOutageStartedAt = 0;
  let lastStateSignature = '';

  const groupChatIds = new Map();
  const chatNames = new Map();
  const chatNameFetchedAt = new Map();
  const userProfiles = new Map();
  const stickerFileIds = new Map();
  const avatarMemCache = new Map();
  const avatarInFlight = new Map();
  const avatarWarmQueue = [];
  const avatarWarmQueued = new Set();
  let avatarWarmActive = 0;
  const mediaInFlight = new Map();
  let stateLoaded = false;

  const stateFilePath = () => (dataDir ? path.join(dataDir, 'telegram-state.json') : '');
  const mediaCacheDir = () => (dataDir ? path.join(dataDir, 'media', 'telegram') : '');
  const avatarCacheDir = () => (dataDir ? path.join(dataDir, 'telegram-media-cache', 'avatars') : '');
  const stickerCacheDir = () => (dataDir ? path.join(dataDir, 'telegram-media-cache', 'stickers') : '');

  function tokenScopeOf(token) {
    return crypto.createHash('sha256').update(String(token ?? '').trim()).digest('hex').slice(0, 12);
  }

  function rememberStickerFileId(key, fileId) {
    const cleanKey = String(key ?? '').trim();
    const cleanId = String(fileId ?? '').trim();
    if (!cleanKey || !cleanId) return;
    if (stickerFileIds.has(cleanKey)) stickerFileIds.delete(cleanKey);
    stickerFileIds.set(cleanKey, cleanId);
    while (stickerFileIds.size > MAX_STICKER_FILE_IDS) {
      const oldest = stickerFileIds.keys().next().value;
      if (oldest === undefined) break;
      stickerFileIds.delete(oldest);
    }
  }

  function loadPersistedState() {
    if (stateLoaded) return;
    stateLoaded = true;
    const file = stateFilePath();
    if (!file) return;
    try {
      if (!fs.existsSync(file)) return;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        if (parsed.groupChatIds && typeof parsed.groupChatIds === 'object') {
          for (const [k, v] of Object.entries(parsed.groupChatIds)) groupChatIds.set(k, String(v));
        }
        if (parsed.chatNames && typeof parsed.chatNames === 'object') {
          for (const [k, v] of Object.entries(parsed.chatNames)) chatNames.set(k, String(v));
        }
        if (parsed.userProfiles && typeof parsed.userProfiles === 'object') {
          for (const [k, v] of Object.entries(parsed.userProfiles)) {
            if (v && typeof v === 'object') {
              userProfiles.set(k, {
                name: String(v.name || ''),
                username: String(v.username || ''),
              });
            }
          }
        }
        if (parsed.stickerFileIds && typeof parsed.stickerFileIds === 'object') {
          for (const [k, v] of Object.entries(parsed.stickerFileIds)) {
            if (typeof k === 'string' && k && typeof v === 'string' && v.trim()) {
              rememberStickerFileId(k, v);
            }
          }
        }
      }
    } catch { /* ignore corrupt state */ }
  }

  function savePersistedState() {
    const file = stateFilePath();
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({
        groupChatIds: Object.fromEntries(groupChatIds),
        chatNames: Object.fromEntries(chatNames),
        userProfiles: Object.fromEntries(userProfiles),
        stickerFileIds: Object.fromEntries(stickerFileIds),
      }, null, 2), 'utf8');
      fs.renameSync(tmp, file);
    } catch { /* best-effort */ }
  }

  async function doFetch(url, init = {}, { proxyUrl = '', token = '' } = {}) {
    if (typeof fetchImpl === 'function') {
      return fetchImpl(url, init);
    }
    const cleanProxy = String(proxyUrl || '').trim();
    if (cleanProxy) {
      const undici = await loadUndici();
      if (undici?.ProxyAgent && typeof undici.fetch === 'function') {
        let agent = proxyAgents.get(cleanProxy);
        if (!agent) {
          agent = new undici.ProxyAgent(cleanProxy);
          proxyAgents.set(cleanProxy, agent);
        }
        try {
          return await undici.fetch(url, { ...init, dispatcher: agent });
        } catch (err) {
          const wrapped = new Error(formatFetchError(err, token));
          if (err?.cause) wrapped.cause = err.cause;
          throw wrapped;
        }
      }
    }
    try {
      return await fetch(url, init);
    } catch (err) {
      const wrapped = new Error(formatFetchError(err, token));
      if (err?.cause) wrapped.cause = err.cause;
      throw wrapped;
    }
  }

  async function callApi(method, params = null, { signal = null, tokenOverride = null, baseUrlOverride = null, proxyUrlOverride = null, timeoutMs = 45_000 } = {}) {
    const current = tgCfg();
    const token = String(tokenOverride ?? current.token ?? '').trim();
    if (!token) {
      const err = new Error('Telegram Bot Token 未配置');
      err.isTelegramConfigError = true;
      throw err;
    }
    const apiBase = normalizeBaseUrl(baseUrlOverride ?? current.apiBaseUrl);
    const proxyUrl = proxyUrlOverride ?? current.proxyUrl ?? '';
    const url = `${apiBase}/bot${token}/${method}`;

    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort(signal?.reason ?? new Error('Telegram 请求已取消'));
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => ctrl.abort(new Error(`Telegram ${method} 请求超时`)), timeoutMs);

    try {
      let init;
      if (params instanceof FormData) {
        init = { method: 'POST', body: params, signal: ctrl.signal };
      } else {
        init = {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(params ?? {}),
          signal: ctrl.signal,
        };
      }
      const res = await doFetch(url, init, { proxyUrl, token });
      const text = await res.text();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch {}
      if (!res.ok || !parsed || parsed.ok !== true) {
        const desc = redactToken(parsed?.description || `HTTP ${res.status}`, token);
        const err = new Error(`Telegram ${method} 失败：${desc}`);
        err.isTelegramApiError = true;
        err.httpStatus = res.status;
        throw err;
      }
      return parsed.result;
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) throw err;
      if (err?.isTelegramApiError === true || err?.isTelegramConfigError === true) throw err;
      const wrapped = new Error(formatFetchError(err, token));
      if (err?.cause) wrapped.cause = err.cause;
      throw wrapped;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  function resolveChatId(chatKey) {
    const parsed = parseChatKey(chatKey);
    if (!parsed || parsed.platform !== 'tg') throw new Error(`无效的 Telegram 会话标识：${chatKey}`);
    if (parsed.kind === 'private') return parsed.id;
    return groupChatIds.get(parsed.id) || `-${parsed.id}`;
  }

  async function pruneMediaCache(dir, limit = MAX_MEDIA_CACHE_FILES) {
    try {
      const files = await fs.promises.readdir(dir);
      if (files.length <= limit) return;
      const stats = await Promise.all(files.map(async (f) => {
        const full = path.join(dir, f);
        try {
          const st = await fs.promises.stat(full);
          return st.isFile() ? { full, mtimeMs: st.mtimeMs } : null;
        } catch { return null; }
      }));
      const sorted = stats.filter(Boolean).sort((a, b) => a.mtimeMs - b.mtimeMs);
      const removeCount = sorted.length - limit;
      for (let i = 0; i < removeCount; i++) {
        await fs.promises.unlink(sorted[i].full).catch(() => {});
      }
    } catch { /* best-effort */ }
  }

  const AVATAR_EXTS = ['.jpg', '.png', '.webp'];
  function mimeForAvatarExt(ext) {
    if (ext === '.png') return 'image/png';
    if (ext === '.webp') return 'image/webp';
    return 'image/jpeg';
  }

  function rememberAvatarMem(targetId, entry) {
    if (avatarMemCache.has(targetId)) avatarMemCache.delete(targetId);
    avatarMemCache.set(targetId, entry);
    while (avatarMemCache.size > 120) {
      const oldest = avatarMemCache.keys().next().value;
      if (oldest === undefined) break;
      avatarMemCache.delete(oldest);
    }
  }

  async function removeDiskAvatar(dir, targetId, keepExt = '') {
    if (!dir) return;
    for (const ext of AVATAR_EXTS) {
      if (ext === keepExt) continue;
      await fs.promises.unlink(path.join(dir, `${targetId}${ext}`)).catch(() => {});
    }
  }

  function isAvatarMemFresh(uid) {
    const mem = avatarMemCache.get(uid);
    return Boolean(mem && mem.expiresAt > nowMs());
  }

  function pumpAvatarWarm() {
    while (started && avatarWarmActive < AVATAR_WARM_CONCURRENCY && avatarWarmQueue.length > 0) {
      const uid = avatarWarmQueue.shift();
      avatarWarmQueued.delete(uid);
      const resolvedId = (uid === 'bot' || uid === 'self') ? botId : uid;
      if (resolvedId && (isAvatarMemFresh(resolvedId) || avatarInFlight.has(resolvedId))) continue;
      avatarWarmActive += 1;
      void getUserAvatar(uid).catch(() => {}).finally(() => {
        avatarWarmActive = Math.max(0, avatarWarmActive - 1);
        if (started && avatarWarmQueue.length > 0) pumpAvatarWarm();
      });
    }
  }

  function scheduleAvatarWarm(userId) {
    if (!started) return;
    const raw = String(userId ?? '').trim();
    if (!raw) return;
    const resolvedId = (raw === 'bot' || raw === 'self') ? (botId || raw) : raw;
    if (resolvedId !== 'bot' && (!/^\d{1,19}$/.test(resolvedId) || !Number.isSafeInteger(Number(resolvedId)))) return;
    if (avatarWarmQueued.has(resolvedId)) return;
    if (resolvedId !== 'bot' && (isAvatarMemFresh(resolvedId) || avatarInFlight.has(resolvedId))) return;
    if (avatarWarmQueue.length >= AVATAR_WARM_QUEUE_MAX) return;
    avatarWarmQueued.add(resolvedId);
    avatarWarmQueue.push(resolvedId);
    pumpAvatarWarm();
  }

  function clearAvatarWarmQueue() {
    avatarWarmQueue.length = 0;
    avatarWarmQueued.clear();
  }

  async function getUserAvatar(userId, { refresh = false, signal = null } = {}) {
    const raw = String(userId ?? '').trim();
    if (!raw) return { ok: true, found: false, dataUrl: '' };

    const current = tgCfg();
    const token = String(current.token ?? '').trim();
    if (current.enabled !== true || !token) {
      return { ok: true, found: false, dataUrl: '' };
    }

    let targetId = raw;
    if (raw === 'bot' || raw === 'self') {
      if (!botId) {
        try {
          const me = await callApi('getMe', {}, { signal, timeoutMs: 10_000 });
          if (me?.id != null) {
            botId = String(me.id);
            botUsername = String(me.username ?? '');
            botFirstName = String(me.first_name ?? '');
          }
        } catch {
          return { ok: true, found: false, dataUrl: '' };
        }
      }
      targetId = botId;
    }

    if (!/^\d{1,19}$/.test(targetId) || !Number.isSafeInteger(Number(targetId))) {
      return { ok: true, found: false, dataUrl: '' };
    }

    const dir = avatarCacheDir();
    const now = nowMs();

    const waitWithSignal = (promise) => {
      if (!signal) return promise;
      if (signal.aborted) return Promise.resolve({ ok: true, found: false, dataUrl: '' });
      let onAbort;
      return Promise.race([
        promise,
        new Promise((resolve) => {
          onAbort = () => resolve({ ok: true, found: false, dataUrl: '' });
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]).finally(() => {
        if (onAbort) signal.removeEventListener('abort', onAbort);
      });
    };

    let staleDiskDataUrl = '';
    if (!refresh) {
      const mem = avatarMemCache.get(targetId);
      if (mem && mem.expiresAt > now) {
        return {
          ok: true,
          found: mem.found,
          dataUrl: mem.dataUrl,
          ...(mem.transient ? { transient: true } : {}),
        };
      }
      if (dir) {
        for (const ext of AVATAR_EXTS) {
          const file = path.join(dir, `${targetId}${ext}`);
          try {
            const st = await fs.promises.stat(file);
            if (!st.isFile()) continue;
            const buf = await fs.promises.readFile(file);
            const dataUrl = `data:${mimeForAvatarExt(ext)};base64,${buf.toString('base64')}`;
            if (now - st.mtimeMs < AVATAR_POS_TTL_MS) {
              rememberAvatarMem(targetId, { found: true, dataUrl, expiresAt: st.mtimeMs + AVATAR_POS_TTL_MS });
              return { ok: true, found: true, dataUrl };
            }
            if (!staleDiskDataUrl) staleDiskDataUrl = dataUrl;
          } catch { /* try next ext */ }
        }
      }
      const existing = avatarInFlight.get(targetId);
      if (existing) return waitWithSignal(existing);
    } else if (dir) {
      for (const ext of AVATAR_EXTS) {
        const file = path.join(dir, `${targetId}${ext}`);
        try {
          const st = await fs.promises.stat(file);
          if (!st.isFile()) continue;
          const buf = await fs.promises.readFile(file);
          staleDiskDataUrl = `data:${mimeForAvatarExt(ext)};base64,${buf.toString('base64')}`;
          break;
        } catch { /* try next ext */ }
      }
    }

    const task = (async () => {
      try {
        const photosRes = await callApi('getUserProfilePhotos', { user_id: Number(targetId), limit: 1 }, { timeoutMs: 12_000 });
        const sizes = photosRes?.photos?.[0];
        if (!Array.isArray(sizes) || sizes.length === 0) {
          rememberAvatarMem(targetId, { found: false, dataUrl: '', expiresAt: nowMs() + AVATAR_NEG_TTL_MS });
          if (refresh && dir) await removeDiskAvatar(dir, targetId);
          return { ok: true, found: false, dataUrl: '' };
        }
        const picked = sizes.find((p) => Number(p?.width) >= 160) || sizes[0];
        const fileId = String(picked?.file_id ?? '').trim();
        if (!fileId) {
          rememberAvatarMem(targetId, { found: false, dataUrl: '', expiresAt: nowMs() + AVATAR_NEG_TTL_MS });
          return { ok: true, found: false, dataUrl: '' };
        }
        const info = await callApi('getFile', { file_id: fileId }, { timeoutMs: 15_000 });
        const filePath = String(info?.file_path ?? '').trim();
        if (!filePath) {
          if (staleDiskDataUrl) {
            rememberAvatarMem(targetId, { found: true, dataUrl: staleDiskDataUrl, expiresAt: nowMs() + AVATAR_ERR_TTL_MS });
            return { ok: true, found: true, dataUrl: staleDiskDataUrl, stale: true };
          }
          rememberAvatarMem(targetId, { found: false, dataUrl: '', transient: true, expiresAt: nowMs() + AVATAR_ERR_TTL_MS });
          return { ok: true, found: false, transient: true, dataUrl: '' };
        }
        const apiBase = normalizeBaseUrl(current.apiBaseUrl);
        const downloadUrl = `${apiBase}/file/bot${token}/${filePath.replace(/^\/+/, '')}`;
        const res = await doFetch(downloadUrl, { method: 'GET' }, { proxyUrl: current.proxyUrl, token });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buffer = Buffer.from(await res.arrayBuffer());
        let ext = detectExtFromBuffer(buffer, path.extname(filePath).toLowerCase() || '.jpg');
        if (!AVATAR_EXTS.includes(ext)) ext = '.jpg';
        const dataUrl = `data:${mimeForAvatarExt(ext)};base64,${buffer.toString('base64')}`;

        if (dir) {
          await fs.promises.mkdir(dir, { recursive: true });
          const outPath = path.join(dir, `${targetId}${ext}`);
          await fs.promises.writeFile(outPath, buffer);
          await removeDiskAvatar(dir, targetId, ext);
          void pruneMediaCache(dir, MAX_AVATAR_CACHE_FILES);
        }
        rememberAvatarMem(targetId, { found: true, dataUrl, expiresAt: nowMs() + AVATAR_POS_TTL_MS });
        return { ok: true, found: true, dataUrl };
      } catch (err) {
        if (err?.name === 'AbortError') {
          return staleDiskDataUrl
            ? { ok: true, found: true, dataUrl: staleDiskDataUrl, stale: true }
            : { ok: true, found: false, transient: true, dataUrl: '' };
        }
        if (staleDiskDataUrl) {
          rememberAvatarMem(targetId, { found: true, dataUrl: staleDiskDataUrl, expiresAt: nowMs() + AVATAR_ERR_TTL_MS });
          return { ok: true, found: true, dataUrl: staleDiskDataUrl, stale: true };
        }
        rememberAvatarMem(targetId, { found: false, dataUrl: '', transient: true, expiresAt: nowMs() + AVATAR_ERR_TTL_MS });
        return { ok: true, found: false, transient: true, dataUrl: '' };
      } finally {
        if (avatarInFlight.get(targetId) === task) avatarInFlight.delete(targetId);
      }
    })();

    if (!refresh) avatarInFlight.set(targetId, task);
    return waitWithSignal(task);
  }

  function mimeForMediaExt(ext) {
    const clean = String(ext ?? '').toLowerCase();
    if (clean === '.png') return 'image/png';
    if (clean === '.jpg' || clean === '.jpeg') return 'image/jpeg';
    if (clean === '.gif') return 'image/gif';
    if (clean === '.webp') return 'image/webp';
    if (clean === '.ogg' || clean === '.oga') return 'audio/ogg';
    if (clean === '.mp3') return 'audio/mpeg';
    if (clean === '.mp4') return 'video/mp4';
    return 'application/octet-stream';
  }

  async function downloadTgFile(fileId, { signal = null } = {}) {
    if (signal?.aborted) throw signal.reason ?? new Error('Telegram 请求已取消');
    const current = tgCfg();
    const token = String(current.token ?? '').trim();
    if (!token) throw new Error('Telegram Bot Token 未配置');

    const cacheDir = mediaCacheDir();
    const hash = crypto.createHash('sha256').update(fileId).digest('hex').slice(0, 24);
    if (cacheDir) {
      try {
        const entries = await fs.promises.readdir(cacheDir);
        const match = entries.find((name) => name.startsWith(`${hash}.`) && !name.endsWith('.tmp'));
        if (match) {
          const cachedPath = path.join(cacheDir, match);
          const st = await fs.promises.stat(cachedPath);
          if (st.isFile() && st.size > 0) return { file: cachedPath };
        }
      } catch { /* cache miss */ }
    }

    let task = mediaInFlight.get(fileId);
    if (!task) {
      task = (async () => {
        const info = await callApi('getFile', { file_id: fileId }, { timeoutMs: 20_000 });
        const filePath = String(info?.file_path ?? '').trim();
        if (!filePath) throw new Error('Telegram 未返回文件路径');

        const apiBase = normalizeBaseUrl(current.apiBaseUrl);
        const downloadUrl = `${apiBase}/file/bot${token}/${filePath.replace(/^\/+/, '')}`;
        const res = await doFetch(downloadUrl, { method: 'GET' }, { proxyUrl: current.proxyUrl, token });
        if (!res.ok) throw new Error(`Telegram 下载媒体失败：HTTP ${res.status}`);
        const buffer = Buffer.from(await res.arrayBuffer());
        const ext = path.extname(filePath) || detectExtFromBuffer(buffer, '.jpg');

        if (cacheDir) {
          await fs.promises.mkdir(cacheDir, { recursive: true });
          const outPath = path.join(cacheDir, `${hash}${ext}`);
          const tmpPath = `${outPath}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
          try {
            await fs.promises.writeFile(tmpPath, buffer);
            await fs.promises.rename(tmpPath, outPath);
          } catch (err) {
            await fs.promises.unlink(tmpPath).catch(() => {});
            throw err;
          }
          void pruneMediaCache(cacheDir);
          return { file: outPath };
        }
        return { url: `data:${mimeForMediaExt(ext)};base64,${buffer.toString('base64')}` };
      })().finally(() => {
        if (mediaInFlight.get(fileId) === task) mediaInFlight.delete(fileId);
      });
      mediaInFlight.set(fileId, task);
    }

    if (!signal) return task;
    let onAbort;
    try {
      return await Promise.race([
        task,
        new Promise((_, reject) => {
          onAbort = () => reject(signal.reason ?? new Error('Telegram 请求已取消'));
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  async function pollLoop(epoch) {
    while (started && epoch === generation) {
      try {
        if (!connected) {
          const me = await callApi('getMe', {}, { signal: pollController.signal, timeoutMs: 15_000 });
          if (!started || epoch !== generation) return;
          botId = String(me.id ?? '');
          botUsername = String(me.username ?? '');
          botFirstName = String(me.first_name ?? '');
          connected = true;
          lastError = null;
          reconnectAttempt = 0;
          transientOutageStartedAt = 0;
          log.info?.(`[telegram] 已连接 Bot @${botUsername || botFirstName || botId}`);
          scheduleAvatarWarm('bot');
        }
        const pollSec = Math.max(5, Math.min(50, Math.floor(Number(tgCfg().pollTimeoutSec) || 30)));
        const updates = await callApi('getUpdates', {
          offset,
          timeout: pollSec,
          allowed_updates: ['message'],
        }, { signal: pollController.signal, timeoutMs: (pollSec + 15) * 1000 });
        if (!started || epoch !== generation) return;
        reconnectAttempt = 0;
        transientOutageStartedAt = 0;
        lastError = null;
        if (Array.isArray(updates) && updates.length > 0) {
          const blockedUserIds = normalizeBlockedUserIds(tgCfg().blockedUsers);
          let stateChanged = false;
          for (const upd of updates) {
            if (Number.isSafeInteger(upd?.update_id) && upd.update_id >= offset) {
              offset = upd.update_id + 1;
            }
            const msg = upd?.message;
            const rawChatType = String(msg?.chat?.type || '');
            const rawChatId = msg?.chat?.id != null ? String(msg.chat.id) : '';
            const updKind = rawChatType === 'private' ? 'private' : (rawChatType === 'group' || rawChatType === 'supergroup' ? 'group' : '');
            const unsignedChatId = updKind === 'group' && rawChatId.startsWith('-') ? rawChatId.slice(1) : rawChatId;
            const updChatKey = updKind && unsignedChatId ? `tg:${updKind}:${unsignedChatId}` : '';
            const fromIdStr = msg?.from?.id != null ? String(msg.from.id) : '';
            const privChatKey = fromIdStr ? `tg:private:${fromIdStr}` : '';

            const prevGroupSize = groupChatIds.size;
            const prevNameSize = chatNames.size;
            const prevGroupRawId = updKind === 'group' && unsignedChatId ? groupChatIds.get(unsignedChatId) : undefined;
            const prevChatKeyName = updChatKey ? chatNames.get(updChatKey) : undefined;
            const prevPrivateName = privChatKey ? chatNames.get(privChatKey) : undefined;
            const prevProfileSig = fromIdStr ? JSON.stringify(userProfiles.get(fromIdStr) ?? null) : '';

            const translated = translateTelegramUpdate(upd, { botId, botUsername, botFirstName, groupChatIds, chatNames, userProfiles, blockedUserIds });

            const nextGroupRawId = updKind === 'group' && unsignedChatId ? groupChatIds.get(unsignedChatId) : undefined;
            const nextChatKeyName = updChatKey ? chatNames.get(updChatKey) : undefined;
            const nextPrivateName = privChatKey ? chatNames.get(privChatKey) : undefined;
            const nextProfileSig = fromIdStr ? JSON.stringify(userProfiles.get(fromIdStr) ?? null) : '';

            if (updChatKey && nextChatKeyName && nextChatKeyName !== prevChatKeyName) {
              chatNameFetchedAt.set(updChatKey, nowMs());
            }
            if (privChatKey && nextPrivateName && nextPrivateName !== prevPrivateName) {
              chatNameFetchedAt.set(privChatKey, nowMs());
            }
            if (
              groupChatIds.size !== prevGroupSize
              || chatNames.size !== prevNameSize
              || prevGroupRawId !== nextGroupRawId
              || prevChatKeyName !== nextChatKeyName
              || prevPrivateName !== nextPrivateName
              || prevProfileSig !== nextProfileSig
            ) {
              stateChanged = true;
            }
            if (translated && fromIdStr && !msg?.from?.is_bot) {
              scheduleAvatarWarm(fromIdStr);
            }
            if (translated && typeof onEvent === 'function') {
              try { await onEvent(translated); } catch (err) { log.warn?.(`[telegram] 事件处理失败：${err?.message ?? err}`); }
            }
          }
          if (stateChanged) savePersistedState();
        }
      } catch (err) {
        if (!started || epoch !== generation || pollController?.signal?.aborted) return;
        const wasConnected = connected;
        lastError = formatFetchError(err, tgCfg().token);
        reconnectAttempt += 1;
        const delay = Math.min(maxBackoffMs, baseBackoffMs * Math.pow(2, Math.min(4, reconnectAttempt - 1)));
        let suppressWarn = false;
        let elapsedMs = 0;
        if (wasConnected && isTransientPollError(err)) {
          if (!transientOutageStartedAt) transientOutageStartedAt = nowMs();
          elapsedMs = Math.max(0, nowMs() - transientOutageStartedAt);
          suppressWarn = elapsedMs < warnAfterMs;
        }
        if (suppressWarn) {
          log.debug?.(`[telegram] 长轮询瞬断（第 ${reconnectAttempt} 次，已持续 ${Math.round(elapsedMs / 1000)}s），${delay}ms 后重连：${lastError}`);
        } else {
          connected = false;
          transientOutageStartedAt = 0;
          log.warn?.(`[telegram] 轮询异常，${delay}ms 后重连：${lastError}`);
        }
        await new Promise((resolve) => {
          reconnectTimer = setTimeout(resolve, delay);
          reconnectTimer.unref?.();
        });
        reconnectTimer = null;
      }
    }
  }

  function signatureOf(c) {
    return JSON.stringify([Boolean(c.enabled), String(c.token ?? ''), String(c.apiBaseUrl ?? ''), String(c.proxyUrl ?? ''), Number(c.pollTimeoutSec ?? 30)]);
  }

  async function start() {
    const current = tgCfg();
    lastStateSignature = signatureOf(current);
    if (current.enabled !== true || !String(current.token ?? '').trim()) {
      connected = false;
      running = false;
      lastError = null;
      return;
    }
    if (started) return;
    loadPersistedState();
    started = true;
    running = true;
    const epoch = ++generation;
    pollController = new AbortController();
    void pollLoop(epoch);
  }

  async function stop() {
    started = false;
    running = false;
    connected = false;
    transientOutageStartedAt = 0;
    ++generation;
    clearAvatarWarmQueue();
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    try { pollController?.abort(new Error('Telegram 客户端已停止')); } catch {}
    pollController = null;
  }

  async function refreshConfig() {
    const next = tgCfg();
    const sig = signatureOf(next);
    if (sig === lastStateSignature && (started || next.enabled !== true || !String(next.token ?? '').trim())) {
      return;
    }
    await stop();
    await start();
  }

  async function send(chatKey, segments, { replyToMessageId = null, signal = null, mediaKind = null } = {}) {
    if (!Array.isArray(segments) || segments.length === 0) throw new Error('Telegram 发送失败：消息段为空');
    loadPersistedState();
    const chatId = resolveChatId(chatKey);
    const replyParams = replyToMessageId != null && String(replyToMessageId).trim() !== '' && /^\d+$/.test(String(replyToMessageId).trim())
      ? { message_id: Number(replyToMessageId), allow_sending_without_reply: true }
      : undefined;

    const mediaSegs = [];
    for (const seg of segments) {
      if (!seg || typeof seg !== 'object') continue;
      if (['image', 'record', 'video', 'file'].includes(seg.type)) mediaSegs.push(seg);
    }

    const { text: captionText, entities: textEntities } = buildTelegramTextAndEntities(segments, userProfiles);
    const hasRealText = segments.some((seg) => seg && seg.type === 'text' && String(seg.text ?? '').trim() !== '');
    const results = [];

    if (mediaSegs.length === 0) {
      if (!captionText) throw new Error('Telegram 发送失败：消息内容为空');
      const chunks = splitTgText(captionText);
      let cursor = 0;
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        const chunkStart = cursor;
        const chunkEnd = cursor + chunk.length;
        cursor = chunkEnd;
        const chunkEntities = sliceEntitiesForRange(textEntities, chunkStart, chunkEnd);
        const res = await callApi('sendMessage', {
          chat_id: chatId,
          text: chunk,
          ...(chunkEntities.length > 0 ? { entities: chunkEntities } : {}),
          ...(i === 0 && replyParams ? { reply_parameters: replyParams } : {}),
        }, { signal, timeoutMs: 30_000 });
        results.push({ msgId: String(res.message_id) });
      }
      return results;
    }

    for (let i = 0; i < mediaSegs.length; i++) {
      const seg = mediaSegs[i];
      const resolved = await resolveUploadBlob(seg);
      const caption = i === 0 && captionText ? captionText.slice(0, 1024) : '';
      const captionEntities = caption ? sliceEntitiesForRange(textEntities, 0, caption.length) : [];
      const defaultReplyParams = i === 0 ? replyParams : undefined;

      const postMedia = async (useMethod, useField, includeCaption = true, useReplyParams = null, overrideBlob = null) => {
        const target = overrideBlob ?? resolved;
        if (target.kind === 'url') {
          return callApi(useMethod, {
            chat_id: chatId,
            [useField]: target.url,
            ...(includeCaption && caption ? { caption } : {}),
            ...(includeCaption && captionEntities.length > 0 ? { caption_entities: captionEntities } : {}),
            ...(useReplyParams ? { reply_parameters: useReplyParams } : {}),
          }, { signal, timeoutMs: 60_000 });
        }
        const form = new FormData();
        form.append('chat_id', String(chatId));
        form.append(useField, target.blob, target.filename);
        if (includeCaption && caption) form.append('caption', caption);
        if (includeCaption && captionEntities.length > 0) form.append('caption_entities', JSON.stringify(captionEntities));
        if (useReplyParams) form.append('reply_parameters', JSON.stringify(useReplyParams));
        return callApi(useMethod, form, { signal, timeoutMs: 60_000 });
      };

      if (seg.type === 'image' && mediaKind === 'sticker' && !resolved.isGif) {
        let sentSeparateText = false;
        if (i === 0 && hasRealText && captionText) {
          const textChunks = splitTgText(captionText);
          let cursor = 0;
          for (let cIdx = 0; cIdx < textChunks.length; cIdx++) {
            const chunk = textChunks[cIdx];
            const chunkStart = cursor;
            const chunkEnd = cursor + chunk.length;
            cursor = chunkEnd;
            const chunkEntities = sliceEntitiesForRange(textEntities, chunkStart, chunkEnd);
            const textRes = await callApi('sendMessage', {
              chat_id: chatId,
              text: chunk,
              ...(chunkEntities.length > 0 ? { entities: chunkEntities } : {}),
              ...(cIdx === 0 && replyParams ? { reply_parameters: replyParams } : {}),
            }, { signal, timeoutMs: 30_000 });
            results.push({ msgId: String(textRes.message_id) });
          }
          sentSeparateText = true;
        }
        const stickerReplyParams = i === 0 && !sentSeparateText ? replyParams : undefined;

        if (resolved.kind === 'blob') {
          const imageHash = crypto.createHash('sha256').update(resolved.buffer).digest('hex').slice(0, 24);
          const fileIdKey = `${tokenScopeOf(tgCfg().token)}:${imageHash}`;
          const cachedFileId = stickerFileIds.get(fileIdKey);
          if (cachedFileId) {
            try {
              rememberStickerFileId(fileIdKey, cachedFileId);
              const res = await callApi('sendSticker', {
                chat_id: chatId,
                sticker: cachedFileId,
                ...(stickerReplyParams ? { reply_parameters: stickerReplyParams } : {}),
              }, { signal, timeoutMs: 30_000 });
              results.push({ msgId: String(res.message_id) });
              continue;
            } catch (err) {
              if (err?.name === 'AbortError' || signal?.aborted) throw err;
              stickerFileIds.delete(fileIdKey);
              savePersistedState();
            }
          }

          const prepared = await prepareTelegramStickerWebp(resolved.buffer, {
            isWebp: resolved.isWebp,
            cacheDir: stickerCacheDir(),
            hash: imageHash,
            signal,
            convertImpl: stickerConverter,
            pruneCache: (dir) => pruneMediaCache(dir, MAX_STICKER_CACHE_FILES),
          });
          let res = null;
          if (prepared?.buffer) {
            const stickerTarget = {
              kind: 'blob',
              blob: new Blob([prepared.buffer], { type: 'image/webp' }),
              filename: prepared.filename || 'sticker.webp',
            };
            try {
              res = await postMedia('sendSticker', 'sticker', false, stickerReplyParams, stickerTarget);
              const returnedFileId = String(res?.sticker?.file_id ?? '').trim();
              if (returnedFileId) {
                rememberStickerFileId(fileIdKey, returnedFileId);
                savePersistedState();
              }
            } catch (err) {
              if (err?.name === 'AbortError' || signal?.aborted) throw err;
              res = null;
            }
          }
          if (!res) {
            res = await postMedia('sendPhoto', 'photo', !sentSeparateText, stickerReplyParams);
          }
          results.push({ msgId: String(res.message_id) });
          continue;
        }

        let res;
        if (resolved.isWebp) {
          try {
            res = await postMedia('sendSticker', 'sticker', false, stickerReplyParams);
          } catch (err) {
            if (err?.name === 'AbortError' || signal?.aborted) throw err;
            res = await postMedia('sendPhoto', 'photo', !sentSeparateText, stickerReplyParams);
          }
        } else {
          res = await postMedia('sendPhoto', 'photo', !sentSeparateText, stickerReplyParams);
        }
        results.push({ msgId: String(res.message_id) });
        continue;
      }

      let method = 'sendPhoto';
      let field = 'photo';
      if (seg.type === 'record') {
        method = resolved.isOgg ? 'sendVoice' : 'sendAudio';
        field = resolved.isOgg ? 'voice' : 'audio';
      } else if (seg.type === 'video') {
        method = 'sendVideo';
        field = 'video';
      } else if (seg.type === 'file') {
        method = 'sendDocument';
        field = 'document';
      } else if (resolved.isGif) {
        method = 'sendAnimation';
        field = 'animation';
      }

      const res = await postMedia(method, field, true, defaultReplyParams);
      results.push({ msgId: String(res.message_id) });
    }
    return results;
  }

  const fetchTgMedia = (file, opts = {}) => {
    const raw = String(file ?? '');
    if (!raw.startsWith('tgfile:')) return Promise.resolve(null);
    return downloadTgFile(raw.slice('tgfile:'.length), opts);
  };

  return {
    id: 'telegram',
    get botId() { return botId; },
    get botUsername() { return botUsername; },
    get botFirstName() { return botFirstName; },
    get connected() { return connected; },
    status() {
      const c = tgCfg();
      return {
        enabled: c.enabled === true,
        hasToken: Boolean(String(c.token ?? '').trim()),
        running,
        connected,
        botId: botId || null,
        botUsername: botUsername || '',
        botFirstName: botFirstName || '',
        error: lastError,
        knownChatsCount: chatNames.size,
        ownerLinksCount: Array.isArray(c.ownerLinks) ? c.ownerLinks.length : 0,
      };
    },
    start,
    stop,
    refreshConfig,
    send,
    async testConnection({ token = '', apiBaseUrl = '', proxyUrl = '', signal = null } = {}) {
      const current = tgCfg();
      const useToken = String(token || current.token || '').trim();
      const useBase = apiBaseUrl || current.apiBaseUrl;
      const useProxy = proxyUrl !== undefined && proxyUrl !== '' ? proxyUrl : current.proxyUrl;
      const me = await callApi('getMe', {}, {
        tokenOverride: useToken,
        baseUrlOverride: useBase,
        proxyUrlOverride: useProxy,
        signal,
        timeoutMs: 15_000,
      });
      return {
        ok: true,
        botId: String(me.id ?? ''),
        botUsername: String(me.username ?? ''),
        botFirstName: String(me.first_name ?? ''),
      };
    },
    actions: {
      getImage: fetchTgMedia,
      getRecord: fetchTgMedia,
      getVideo: fetchTgMedia,
      getFile: fetchTgMedia,
      async getAvatar(userId, opts = {}) {
        return getUserAvatar(userId, opts);
      },
      async sendTyping(chatKey, { signal = null } = {}) {
        try {
          const chatId = resolveChatId(chatKey);
          await callApi('sendChatAction', { chat_id: chatId, action: 'typing' }, { signal, timeoutMs: 5000 });
          return true;
        } catch {
          return false;
        }
      },
      async getGroupName(chatKey, { refresh = false } = {}) {
        loadPersistedState();
        const key = String(chatKey);
        const cached = chatNames.get(key) || '';
        const fetchedAt = chatNameFetchedAt.get(key) || 0;
        if (!refresh && cached && fetchedAt > 0 && nowMs() - fetchedAt < CHAT_NAME_TTL_MS) return cached;
        try {
          const chatId = resolveChatId(chatKey);
          const info = await callApi('getChat', { chat_id: chatId }, { timeoutMs: 5000 });
          const title = String(info?.title || '').trim();
          chatNameFetchedAt.set(key, nowMs());
          if (title) {
            if (title !== cached) {
              chatNames.set(key, title);
              savePersistedState();
            }
            return title;
          }
          return cached;
        } catch {
          chatNameFetchedAt.set(key, nowMs() - CHAT_NAME_TTL_MS + CHAT_NAME_ERR_BACKOFF_MS);
          return cached;
        }
      },
      async getChatInfo(chatKey, { refresh = false } = {}) {
        loadPersistedState();
        const key = String(chatKey);
        const privMatch = /^tg:private:(\d+)$/.exec(key);
        const cached = chatNames.get(key) || '';
        const profileName = privMatch ? (userProfiles.get(privMatch[1])?.name || '') : '';
        let fallbackName = profileName || cached || '';
        if (privMatch && profileName && cached && profileName !== cached) {
          chatNames.set(key, profileName);
          savePersistedState();
        }
        const fetchedAt = chatNameFetchedAt.get(key) || 0;
        if (!refresh && fallbackName && fetchedAt > 0 && nowMs() - fetchedAt < CHAT_NAME_TTL_MS) {
          return { title: fallbackName, name: fallbackName };
        }
        try {
          const chatId = resolveChatId(chatKey);
          const info = await callApi('getChat', { chat_id: chatId }, { timeoutMs: 5000 });
          const name = String(info?.title || [info?.first_name, info?.last_name].filter(Boolean).join(' ') || info?.username || '').trim();
          chatNameFetchedAt.set(key, nowMs());
          if (name) {
            let changed = false;
            if (name !== cached) {
              chatNames.set(key, name);
              changed = true;
            }
            if (privMatch) {
              const profileChanged = recordUserProfile(userProfiles, {
                id: privMatch[1],
                first_name: info?.first_name || name,
                last_name: info?.last_name || '',
                username: info?.username || '',
              });
              if (profileChanged) changed = true;
            }
            if (changed) savePersistedState();
            fallbackName = name;
          }
          return { ...info, title: fallbackName, name: fallbackName };
        } catch {
          chatNameFetchedAt.set(key, nowMs() - CHAT_NAME_TTL_MS + CHAT_NAME_ERR_BACKOFF_MS);
          return fallbackName ? { title: fallbackName, name: fallbackName } : null;
        }
      },
      async getSelfMemberInfo() {
        return null;
      },
      async recall(messageId, chatKey) {
        if (!chatKey) return;
        const chatId = resolveChatId(chatKey);
        await callApi('deleteMessage', { chat_id: chatId, message_id: Number(messageId) }, { timeoutMs: 10_000 });
      },
    },
  };
}
