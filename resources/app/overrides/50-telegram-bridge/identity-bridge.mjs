import { parseChatKey } from '../../src/kernel/transport.js';
import { stripInlineReply } from '../../src/kernel/store.js';
import { formatShortTime } from '../../src/kernel/prompt.js';

const DIGITS_RE = /^[1-9]\d{0,18}$/;

export function normalizeOwnerLinks(cfg) {
  const raw = cfg?.telegram?.ownerLinks;
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const qqId = String(item.qqId ?? item.qq ?? '').trim();
    const tgId = String(item.tgId ?? item.tg ?? '').trim();
    if (!DIGITS_RE.test(qqId) || !DIGITS_RE.test(tgId)) continue;
    const pairKey = `${qqId}:${tgId}`;
    if (seen.has(pairKey)) continue;
    seen.add(pairKey);
    out.push({ qqId, tgId });
  }
  return out;
}

export function findLinkByQq(cfg, qqId) {
  const target = String(qqId ?? '').trim();
  if (!target) return null;
  return normalizeOwnerLinks(cfg).find((link) => link.qqId === target) ?? null;
}

export function findLinkByTg(cfg, tgId) {
  const target = String(tgId ?? '').trim();
  if (!target) return null;
  return normalizeOwnerLinks(cfg).find((link) => link.tgId === target) ?? null;
}

export function resolveCanonicalMemoryTarget(cfg, chatKey, opts = {}) {
  const shareEnabled = cfg?.telegram?.crossPlatformContext?.shareOwnerMemory !== false;
  if (!shareEnabled) {
    return {
      chatKey,
      userId: opts.userId,
      userIds: opts.userIds,
      preferredUserIds: opts.preferredUserIds,
      mapped: false,
    };
  }
  const parsed = parseChatKey(chatKey);
  if (!parsed || parsed.platform !== 'tg' || parsed.kind !== 'private') {
    return {
      chatKey,
      userId: opts.userId,
      userIds: opts.userIds,
      preferredUserIds: opts.preferredUserIds,
      mapped: false,
    };
  }
  const link = findLinkByTg(cfg, parsed.id);
  if (!link) {
    return {
      chatKey,
      userId: opts.userId,
      userIds: opts.userIds,
      preferredUserIds: opts.preferredUserIds,
      mapped: false,
    };
  }
  const mapUserId = (uid) => (String(uid ?? '').trim() === link.tgId ? link.qqId : uid);
  const mapList = (list) => (Array.isArray(list) ? list.map(mapUserId) : list);
  return {
    chatKey: `private:${link.qqId}`,
    userId: opts.userId !== undefined ? mapUserId(opts.userId) : undefined,
    userIds: mapList(opts.userIds),
    preferredUserIds: mapList(opts.preferredUserIds),
    mapped: true,
    link,
  };
}

function formatCrossPlatformTime(ts) {
  const d = new Date(Number(ts) || Date.now());
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${min}`;
}

export function buildCrossPlatformRecencySection({ cfg, store, chatKey, now = Date.now() } = {}) {
  if (!cfg || !store || typeof store.recent !== 'function' || !chatKey) return '';
  const tgCfg = cfg.telegram ?? {};
  if (tgCfg.enabled !== true) return '';
  const ctxCfg = tgCfg.crossPlatformContext ?? {};
  if (ctxCfg.enabled === false) return '';

  const parsed = parseChatKey(chatKey);
  if (!parsed || parsed.kind !== 'private') return '';

  let siblingChatKey = '';
  let siblingLabel = '';
  if (parsed.platform === 'qq') {
    const link = findLinkByQq(cfg, parsed.id);
    if (!link) return '';
    siblingChatKey = `tg:private:${link.tgId}`;
    siblingLabel = 'Telegram';
  } else if (parsed.platform === 'tg') {
    const link = findLinkByTg(cfg, parsed.id);
    if (!link) return '';
    siblingChatKey = `private:${link.qqId}`;
    siblingLabel = 'QQ';
  } else {
    return '';
  }

  const maxMessages = Math.max(1, Math.min(20, Math.floor(Number(ctxCfg.maxMessages) || 6)));
  const maxAgeMinutes = Math.max(1, Math.min(1440, Number(ctxCfg.maxAgeMinutes) || 180));
  const cutoffTs = now - maxAgeMinutes * 60_000;

  let raw;
  try {
    raw = store.recent(siblingChatKey, maxMessages * 3);
  } catch {
    return '';
  }
  if (!Array.isArray(raw) || raw.length === 0) return '';

  const eligible = raw
    .filter((m) => m && !m.recalled && !m.isPoke && Number(m.ts) >= cutoffTs)
    .slice(-maxMessages);
  if (eligible.length === 0) return '';

  const lines = eligible.map((m) => {
    const time = typeof formatShortTime === 'function' ? formatShortTime(m.ts) : formatCrossPlatformTime(m.ts);
    const who = m.self ? '我' : (m.senderName || '对方');
    const body = typeof stripInlineReply === 'function'
      ? stripInlineReply(m.text, m.reply)
      : String(m.text ?? '');
    const clipped = body.length > 220 ? `${body.slice(0, 220)}…` : body;
    return `[${time}] ${who}：${clipped}`;
  });

  return `【跨软件近期私聊参考（刚刚在 ${siblingLabel} 上聊过的最近 ${lines.length} 条，仅作上下文衔接；本轮回复仍发往当前软件）】\n${lines.join('\n')}`;
}
