// New per-kind flags override the historical empty-list policy. Missing flags
// retain old configurations without rewriting their saved lists or permissions.
export function normalizePlatformId(id, platform = 'qq', kind = 'private') {
  const s = String(id ?? '').trim();
  if (!s) return '';
  if (platform === 'tg' && kind === 'group') {
    return s.startsWith('-') ? s.slice(1) : s;
  }
  return s;
}

export function allChatsAllowed(cfg, kind, platform = 'qq') {
  if (kind !== 'group' && kind !== 'private') return false;
  if (platform === 'tg') {
    const tg = cfg?.telegram ?? {};
    if (tg.enabled !== true) return false;
    return kind === 'group' ? tg.allowAllGroups === true : tg.allowAllPrivate === true;
  }
  const key = kind === 'group' ? 'groups' : 'private', flag = cfg?.allow?.[kind === 'group' ? 'allGroups' : 'allPrivate'];
  return flag !== undefined ? flag === true : cfg?.allowAllWhenEmpty === true && !(cfg?.allow?.[key]?.length);
}

export function chatAllowed(cfg, kind, id, platform = 'qq') {
  if (kind !== 'group' && kind !== 'private') return false;
  if (platform === 'tg') {
    const tg = cfg?.telegram ?? {};
    if (tg.enabled !== true) return false;
    const norm = normalizePlatformId(id, 'tg', kind);
    if (!norm) return false;
    const allowList = kind === 'group' ? tg.allowGroups : tg.allowPrivate;
    const denyList = kind === 'group' ? tg.denyGroups : tg.denyPrivate;
    const has = (list) => Array.isArray(list) && list.map((v) => normalizePlatformId(v, 'tg', kind)).includes(norm);
    return !has(denyList) && (allChatsAllowed(cfg, kind, 'tg') || has(allowList));
  }
  const key = kind === 'group' ? 'groups' : 'private', has = list => Array.isArray(list) && list.map(String).includes(String(id));
  return !has(cfg?.deny?.[key]) && (allChatsAllowed(cfg, kind) || has(cfg?.allow?.[key]));
}
