import { parseChatKey } from '../kernel/transport.js';
import { chatAllowed } from '../kernel/chat-access.js';

// Presentation scope for the memory/archive browser. It does not delete data
// or change runtime admission. Explicit per-kind all modes include stored chats;
// the historical empty-list runtime switch keeps its original display scope.
export function chatWhitelistKeys(cfg) {
  const keys = new Set();
  for (const [kind, list] of [['group', cfg?.allow?.groups], ['private', cfg?.allow?.private]]) {
    for (const value of Array.isArray(list) ? list : []) {
      if (typeof value !== 'string' && !(typeof value === 'number' && Number.isSafeInteger(value))) continue;
      const id = String(value).trim(); if (/^[1-9]\d{0,14}$/.test(id)) keys.add(`${kind}:${id}`);
    }
  }
  if (cfg?.telegram?.enabled === true) {
    for (const [kind, list] of [['group', cfg.telegram.allowGroups], ['private', cfg.telegram.allowPrivate]]) {
      for (const value of Array.isArray(list) ? list : []) {
        if (typeof value !== 'string' && !(typeof value === 'number' && Number.isSafeInteger(value))) continue;
        const id = String(value).trim().replace(/^-/, '');
        if (/^[1-9]\d{0,18}$/.test(id)) keys.add(`tg:${kind}:${id}`);
      }
    }
  }
  return keys;
}
export function chatIsVisible(cfg, key) {
  const parsed = parseChatKey(key);
  if (!parsed || !/^[1-9]\d{0,18}$/.test(parsed.id)) return false;
  if (parsed.platform === 'tg') {
    return chatAllowed(cfg, parsed.kind, parsed.id, 'tg');
  }
  if (!/^[1-9]\d{0,14}$/.test(parsed.id)) return false;
  return cfg?.allow?.[parsed.kind === 'group' ? 'allGroups' : 'allPrivate'] === true || chatWhitelistKeys(cfg).has(key);
}
