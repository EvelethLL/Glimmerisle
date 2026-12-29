import { button, row, dateTime } from '../ui.js';

const putText = (node, value) => {
  value = String(value ?? '');
  if (node.textContent !== value) node.textContent = value;
};

/**
 * Returns a deterministic time-bucket string (default 6-hour interval) so QQ
 * avatars periodically bust browser disk cache without hammering qlogo.cn.
 */
export function avatarCacheBucket(nowMs = Date.now(), intervalHours = 6) {
  const stepMs = Math.max(1, Number(intervalHours) || 6) * 3_600_000;
  return String(Math.floor(Math.max(0, Number(nowMs) || 0) / stepMs));
}

/**
 * Builds a QQ avatar URL for a valid 5–13 digit QQ number; returns '' otherwise.
 */
export function qqAvatarUrl(qqId, size = 100, cacheBust = '') {
  const match = /^\s*(\d{5,13})\s*$/.exec(String(qqId ?? ''));
  if (!match) return '';
  const sz = Number.isFinite(Number(size)) && Number(size) > 0 ? Math.round(Number(size)) : 100;
  const bust = String(cacheBust ?? '').trim();
  return `https://q1.qlogo.cn/g?b=qq&nk=${match[1]}&s=${sz}${bust ? `&t=${encodeURIComponent(bust)}` : ''}`;
}

function resolveFallbackQqId(ownerLinks, tgUserId) {
  const tid = String(tgUserId ?? '').trim();
  if (!tid || !ownerLinks) return '';
  if (Array.isArray(ownerLinks)) {
    for (const item of ownerLinks) {
      if (!item || typeof item !== 'object') continue;
      if (String(item.tgId ?? item.tg ?? '').trim() === tid) {
        return String(item.qqId ?? item.qq ?? '').trim();
      }
    }
    return '';
  }
  if (ownerLinks instanceof Map) return String(ownerLinks.get(tid) ?? '').trim();
  if (typeof ownerLinks === 'object') return String(ownerLinks[tid] ?? '').trim();
  return '';
}

/**
 * Resolves display name, QQ ID, TG user ID, avatar URL, and fallback monogram for both
 * incoming participants and the bot itself (`message.self === true`).
 */
export function resolveSenderProfile(message, { selfIdentity = null, chatKey = '', avatarVersion = '', tgAvatarUrl = '' } = {}) {
  const msg = message && typeof message === 'object' ? message : {};
  const extractDigits = (v, maxLen = 13) => {
    const re = new RegExp(`^\\s*(\\d{5,${maxLen}})\\s*$`);
    const m = re.exec(String(v ?? ''));
    return m ? m[1] : '';
  };

  let qqId = '';
  let name = '';
  if (msg.self) {
    qqId = extractDigits(selfIdentity?.selfId) || extractDigits(msg.senderId);
    const rawName = String(msg.senderName ?? '').trim();
    name = String(selfIdentity?.nickname ?? '').trim()
      || (rawName && rawName !== '我' ? rawName : '')
      || String(selfIdentity?.fallbackName ?? '').trim()
      || '我';
  } else {
    qqId = extractDigits(msg.senderId);
    if (!qqId) {
      const pm = /^private[_:](\d{5,13})$/.exec(String(chatKey ?? '').trim());
      if (pm) qqId = pm[1];
    }
    name = String(msg.senderName ?? '').trim()
      || qqId
      || String(msg.senderId ?? '').trim()
      || '未知';
  }

  const keyStr = String(chatKey ?? '').trim();
  const isTg = /^tg[:_]/i.test(keyStr);
  const firstChar = Array.from(name.trim())[0] || '?';
  const initial = /^[a-z]$/.test(firstChar) ? firstChar.toUpperCase() : firstChar;

  if (!isTg) {
    return {
      name,
      qqId,
      avatarUrl: qqAvatarUrl(qqId, 100, avatarVersion),
      initial,
    };
  }

  let tgUserId = '';
  if (msg.self) {
    tgUserId = 'bot';
  } else {
    const directTg = /^\s*(\d{1,19})\s*$/.exec(String(msg.senderId ?? ''));
    if (directTg) {
      tgUserId = directTg[1];
    } else {
      const pmTg = /^tg[_:]private[_:](\d{1,19})$/i.exec(keyStr);
      if (pmTg) tgUserId = pmTg[1];
    }
  }

  const validTgDataUrl = typeof tgAvatarUrl === 'string' && tgAvatarUrl.startsWith('data:image/') ? tgAvatarUrl : '';
  let fallbackQqId = '';
  if (msg.self) {
    fallbackQqId = extractDigits(selfIdentity?.selfId);
  } else if (tgUserId) {
    fallbackQqId = extractDigits(resolveFallbackQqId(selfIdentity?.ownerLinks, tgUserId));
  }
  const fallbackAvatarUrl = fallbackQqId ? qqAvatarUrl(fallbackQqId, 100, avatarVersion) : '';

  return {
    name,
    qqId: '',
    tgUserId,
    avatarUrl: validTgDataUrl || fallbackAvatarUrl,
    initial,
  };
}

/**
 * Deduplicates and caches Telegram avatar fetches via `/api/telegram/avatar` per
 * `(tgUserId, version)` so long TG chats never spam the backend or flash blank.
 */
export function createTgAvatarLoader({ request, onUpdate, maxConcurrent = 4, retryCooldownMs = 15_000, missCooldownMs = 5 * 60_000, maxAutoRetries = 2 } = {}) {
  const entries = new Map();
  const retryTimers = new Map();
  const queue = [];
  const queued = new Set();
  const cap = Math.max(1, Number(maxConcurrent) || 4);
  const cooldown = Math.max(0, Number(retryCooldownMs) || 15_000);
  const missCooldown = Math.max(0, Number(missCooldownMs) || 5 * 60_000);
  const autoRetryCap = Math.max(0, Math.floor(Number(maxAutoRetries) || 0));
  let active = 0;
  let disposed = false;

  const cancelRetry = (key) => {
    const timer = retryTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      retryTimers.delete(key);
    }
  };

  const clearAllRetries = () => {
    for (const timer of retryTimers.values()) clearTimeout(timer);
    retryTimers.clear();
  };

  const scheduleRetry = (key, version, retries) => {
    if (disposed || retries > autoRetryCap || cooldown <= 0) return;
    cancelRetry(key);
    const timer = setTimeout(() => {
      retryTimers.delete(key);
      if (disposed) return;
      const latest = entries.get(key);
      if (!latest || latest.version !== version || latest.status !== 'error') return;
      enqueue(key, { version, refresh: false });
    }, cooldown);
    timer.unref?.();
    retryTimers.set(key, timer);
  };

  const pump = () => {
    while (!disposed && active < cap && queue.length > 0) {
      const task = queue.shift();
      queued.delete(task.key);
      const cur = entries.get(task.key);
      if (!cur || cur.version !== task.version || cur.status !== 'loading') continue;
      active += 1;
      const query = task.refresh ? { userId: task.key, refresh: '1' } : { userId: task.key };
      void Promise.resolve()
        .then(() => request('GET', '/api/telegram/avatar', undefined, query))
        .then((res) => {
          if (disposed) return;
          const latest = entries.get(task.key);
          if (!latest || latest.version !== task.version) return;
          const nextUrl = res?.found && typeof res.dataUrl === 'string' && res.dataUrl.startsWith('data:image/')
            ? res.dataUrl
            : '';
          if (nextUrl) {
            cancelRetry(task.key);
            entries.set(task.key, { status: 'ready', dataUrl: nextUrl, version: task.version, retries: 0 });
            if (nextUrl !== task.prevDataUrl) onUpdate?.(task.key, nextUrl);
          } else if (res?.transient === true || res?.ok === false) {
            const nextRetries = (task.retries || 0) + 1;
            entries.set(task.key, {
              status: 'error',
              dataUrl: task.prevDataUrl,
              version: task.version,
              retryAfter: Date.now() + cooldown,
              retries: nextRetries,
            });
            scheduleRetry(task.key, task.version, nextRetries);
          } else {
            cancelRetry(task.key);
            entries.set(task.key, {
              status: 'miss',
              dataUrl: '',
              version: task.version,
              retryAfter: Date.now() + missCooldown,
              retries: 0,
            });
            if (task.prevDataUrl) onUpdate?.(task.key, '');
          }
        })
        .catch(() => {
          if (disposed) return;
          const latest = entries.get(task.key);
          if (latest && latest.version === task.version && latest.status === 'loading') {
            const nextRetries = (task.retries || 0) + 1;
            entries.set(task.key, {
              status: 'error',
              dataUrl: task.prevDataUrl,
              version: task.version,
              retryAfter: Date.now() + cooldown,
              retries: nextRetries,
            });
            scheduleRetry(task.key, task.version, nextRetries);
          }
        })
        .finally(() => {
          active = Math.max(0, active - 1);
          if (!disposed && queue.length > 0) pump();
        });
    }
  };

  const enqueue = (tgUserId, { version = '', refresh = false } = {}) => {
    const key = String(tgUserId ?? '').trim();
    if (disposed || !key || typeof request !== 'function') return;
    const existing = entries.get(key);
    if (existing && existing.version === version && existing.status === 'loading') return;
    if (existing && existing.version === version && !refresh) {
      if ((existing.status === 'error' || existing.status === 'miss') && Date.now() >= (existing.retryAfter || 0)) {
        // Cooldown elapsed: allow retry
      } else {
        return;
      }
    }

    cancelRetry(key);
    const prevDataUrl = existing?.dataUrl || '';
    const retries = refresh ? 0 : (existing?.retries || 0);
    entries.set(key, { status: 'loading', dataUrl: prevDataUrl, version, retries });

    if (refresh) {
      const idx = queue.findIndex((item) => item.key === key);
      if (idx >= 0) queue.splice(idx, 1);
      queued.delete(key);
    }
    if (!queued.has(key)) {
      queued.add(key);
      queue.push({ key, version, refresh, prevDataUrl, retries });
    }
    pump();
  };

  return {
    get(tgUserId) {
      const key = String(tgUserId ?? '').trim();
      return key ? (entries.get(key)?.dataUrl || '') : '';
    },
    ensure: enqueue,
    clear() {
      clearAllRetries();
      entries.clear();
      queue.length = 0;
      queued.clear();
    },
    dispose() {
      disposed = true;
      clearAllRetries();
      entries.clear();
      queue.length = 0;
      queued.clear();
    },
  };
}

/**
 * Splits chronological messages into older collapsible drawer batches (chunked
 * backwards from the recent boundary so loading older pages preserves drawer keys)
 * plus the always-expanded recent messages window.
 */
export function partitionHistoryDrawers(messages, { recentCount = 30, drawerSize = 40 } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const keep = Math.max(1, Number(recentCount) || 30);
  const chunkCap = Math.max(1, Number(drawerSize) || 40);
  if (list.length <= keep) {
    return { drawers: [], recent: list };
  }
  const cutoff = list.length - keep;
  const older = list.slice(0, cutoff);
  const recent = list.slice(cutoff);

  const chunks = [];
  for (let end = older.length; end > 0; end -= chunkCap) {
    const start = Math.max(0, end - chunkCap);
    chunks.push(older.slice(start, end));
  }
  chunks.reverse();

  const drawers = chunks.map((items) => ({
    key: `${items[0]?.id ?? '0'}-${items[items.length - 1]?.id ?? '0'}`,
    items,
    firstTs: items[0]?.ts ?? 0,
    lastTs: items[items.length - 1]?.ts ?? 0,
    count: items.length,
  }));
  return { drawers, recent };
}

/**
 * Viewport-aware automatic image loader with bounded concurrency and LRU eviction
 * so long chats or rapid scrolling do not bloat memory.
 */
export function createImageAutoLoader({ root = null, maxConcurrent = 3, maxLoaded = 24, Observer = globalThis.IntersectionObserver } = {}) {
  const entries = new Map();
  const lru = new Map();
  const queue = [];
  let inFlight = 0;
  let disposed = false;

  const touchLru = (entry) => {
    lru.delete(entry.el);
    lru.set(entry.el, entry);
  };

  const evictEntry = (entry) => {
    if (!entry || !entry.loaded) return;
    lru.delete(entry.el);
    entry.loaded = false;
    entry.unloadFn?.();
  };

  const evictIfNeeded = () => {
    while (lru.size > maxLoaded) {
      let victim = null;
      for (const candidate of lru.values()) {
        if (!candidate.intersecting) {
          victim = candidate;
          break;
        }
      }
      if (!victim) break;
      evictEntry(victim);
    }
  };

  const pump = () => {
    while (!disposed && inFlight < maxConcurrent && queue.length > 0) {
      const entry = queue.shift();
      entry.queued = false;
      if (entry.disposed || entry.loaded || entry.loading || entry.failed) continue;
      if (entry.el && entry.el.isConnected === false) continue;
      entry.loading = true;
      inFlight += 1;
      Promise.resolve()
        .then(() => entry.loadFn())
        .then((ok) => {
          if (disposed || entry.disposed) return;
          if (ok === false) {
            entry.failed = true;
            return;
          }
          entry.loaded = true;
          touchLru(entry);
          evictIfNeeded();
        })
        .catch(() => {
          if (!disposed && !entry.disposed) entry.failed = true;
        })
        .finally(() => {
          entry.loading = false;
          inFlight = Math.max(0, inFlight - 1);
          if (!disposed) pump();
        });
    }
  };

  const enqueue = (entry) => {
    if (disposed || !entry || entry.disposed || entry.loaded || entry.loading || entry.queued || entry.failed) return;
    entry.queued = true;
    queue.push(entry);
    pump();
  };

  const observer = typeof Observer === 'function'
    ? new Observer((records) => {
        if (disposed) return;
        for (const rec of records) {
          const entry = entries.get(rec.target);
          if (!entry) continue;
          entry.intersecting = Boolean(rec.isIntersecting);
          if (entry.intersecting) {
            if (entry.loaded) touchLru(entry);
            else enqueue(entry);
          }
        }
      }, { root: root || null, rootMargin: '200px 0px', threshold: 0.01 })
    : null;

  return {
    register(el, { load, unload } = {}) {
      if (disposed || !el || typeof load !== 'function') return;
      this.unregister(el);
      const entry = {
        el,
        loadFn: load,
        unloadFn: unload,
        loaded: false,
        loading: false,
        queued: false,
        intersecting: !observer,
        failed: false,
        disposed: false,
      };
      entries.set(el, entry);
      if (observer) {
        observer.observe(el);
      } else {
        enqueue(entry);
      }
    },
    unregister(el) {
      const entry = entries.get(el);
      if (!entry) return;
      entry.disposed = true;
      observer?.unobserve(el);
      entries.delete(el);
      lru.delete(el);
      const idx = queue.indexOf(entry);
      if (idx >= 0) queue.splice(idx, 1);
    },
    markLoaded(el) {
      const entry = entries.get(el);
      if (!entry || entry.disposed) return;
      entry.loaded = true;
      entry.failed = false;
      touchLru(entry);
      evictIfNeeded();
    },
    unloadSubtree(container) {
      if (!container) return;
      for (const entry of entries.values()) {
        if (entry.el === container || container.contains?.(entry.el)) {
          entry.intersecting = false;
          if (entry.queued) {
            entry.queued = false;
            const idx = queue.indexOf(entry);
            if (idx >= 0) queue.splice(idx, 1);
          }
          if (entry.loaded) evictEntry(entry);
        }
      }
    },
    clear() {
      for (const entry of entries.values()) {
        entry.disposed = true;
        observer?.unobserve(entry.el);
      }
      entries.clear();
      lru.clear();
      queue.length = 0;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      observer?.disconnect();
      this.clear();
    },
    stats() {
      return { registered: entries.size, loaded: lru.size, queued: queue.length, inFlight };
    },
  };
}

function mediaView(media, request, archive = null, { imageLoader = null, onPreviewImage = null } = {}) {
  const box = document.createElement('div');
  box.className = 'message-media';
  const kind = media.kind || media.type || 'image';
  if (kind === 'face') {
    box.textContent = `[表情 ${media.faceId || media.id || ''}]`;
    return box;
  }
  const type = kind === 'record' || kind === 'audio' ? 'audio' : kind === 'video' ? 'video' : 'image';
  const name = type === 'audio' ? '语音' : type === 'video' ? '视频' : '图片';
  const feedback = document.createElement('p');
  feedback.className = 'error message-media-error';
  feedback.hidden = true;
  feedback.setAttribute('role', 'status');
  const unavailable = `${name}暂时无法读取，请重试。`;

  const fetchMediaDataUrl = async () => {
    const largeInline = archive && [media.file, media.url, media.dataUrl, media.base64].some((v) => typeof v === 'string' && v.length > 512 * 1024);
    const result = await request('POST', '/api/media-data', { items: [largeInline ? { archive } : media] });
    const item = result.results?.[0];
    const url = typeof item === 'string' ? item : item?.dataUrl;
    if (!url || !url.startsWith(`data:${type}/`)) {
      throw new Error(item?.error || result.error || unavailable);
    }
    return url;
  };

  if (type === 'image') {
    const placeholder = document.createElement('div');
    placeholder.className = 'message-media-placeholder';
    placeholder.textContent = '正在加载图片…';

    const showRetry = (reason) => {
      if (!box.isConnected) return;
      putText(feedback, reason || unavailable);
      feedback.hidden = false;
      const retryBtn = button('重新加载图片', async () => {
        feedback.hidden = true;
        placeholder.textContent = '正在加载图片…';
        box.replaceChildren(placeholder, feedback);
        const ok = await loadImage();
        if (ok) imageLoader?.markLoaded(box);
      });
      box.replaceChildren(retryBtn, feedback);
    };

    const loadImage = async () => {
      if (!box.isConnected) return false;
      feedback.hidden = true;
      box.setAttribute('aria-busy', 'true');
      try {
        const url = await fetchMediaDataUrl();
        if (!box.isConnected) return false;
        const img = document.createElement('img');
        img.className = 'chat-media-img';
        img.alt = '聊天图片';
        img.loading = 'lazy';
        img.title = '点击查看大图';
        img.addEventListener('error', () => showRetry(unavailable), { once: true });
        img.addEventListener('click', () => onPreviewImage?.(url, '聊天图片'));
        img.src = url;
        box.replaceChildren(img);
        return true;
      } catch (err) {
        showRetry(err?.message || unavailable);
        return false;
      } finally {
        box.removeAttribute('aria-busy');
      }
    };

    const unloadImage = () => {
      const h = box.getBoundingClientRect?.().height || 0;
      if (h > 40) placeholder.style.minHeight = `${Math.round(h)}px`;
      const prevImg = box.querySelector('img');
      if (prevImg) prevImg.removeAttribute('src');
      placeholder.textContent = '图片已休眠（滑回自动加载）';
      box.replaceChildren(placeholder, feedback);
    };

    if (imageLoader) {
      box.append(placeholder, feedback);
      imageLoader.register(box, { load: loadImage, unload: unloadImage });
      return box;
    }

    const manualBtn = button('查看图片', () => void loadImage());
    box.append(manualBtn, feedback);
    return box;
  }

  const fail = (reason) => {
    if (!box.isConnected) return;
    putText(feedback, reason || unavailable);
    feedback.hidden = false;
    putText(load, `重新加载${name}`);
    box.replaceChildren(load, feedback);
  };
  const load = button(`播放${name}`, async () => {
    feedback.hidden = true;
    box.setAttribute('aria-busy', 'true');
    try {
      const url = await fetchMediaDataUrl();
      if (!box.isConnected) return;
      const node = document.createElement(type);
      node.addEventListener('error', () => fail(unavailable), { once: true });
      node.controls = true;
      node.src = url;
      node.style.maxWidth = '100%';
      box.replaceChildren(node);
    } catch (error) {
      fail(error?.message || unavailable);
    } finally {
      box.removeAttribute('aria-busy');
    }
  });
  box.append(load, feedback);
  return box;
}

// One local message identity owns its reading surfaces. Changes to text/read/
// recall never replace its checkbox, expanded forward or loaded media.
// This leaf remains replaceable through ui.assets independently of the panel.
export function createMessageView({ key, request, onSelection, expandedForwards, imageLoader = null, tgAvatarLoader = null, onPreviewImage = null }) {
  const node = document.createElement('div');
  node.className = 'message';
  const check = document.createElement('input');
  check.type = 'checkbox';
  check.addEventListener('change', onSelection);

  const avatar = document.createElement('div');
  avatar.className = 'message-avatar';
  const avatarFallback = document.createElement('span');
  avatarFallback.className = 'avatar-fallback';
  const avatarImg = document.createElement('img');
  avatarImg.className = 'avatar-img';
  avatarImg.alt = '';
  avatarImg.referrerPolicy = 'no-referrer';
  avatarImg.addEventListener('load', () => {
    avatarImg.classList.add('is-loaded');
    avatarFallback.hidden = true;
  });
  avatarImg.addEventListener('error', () => {
    avatarImg.classList.remove('is-loaded');
    avatarImg.removeAttribute('src');
    avatarFallback.hidden = false;
  });
  avatar.append(avatarFallback, avatarImg);

  const col = document.createElement('div');
  col.className = 'message-col';
  const meta = document.createElement('small');
  meta.className = 'meta';
  const sender = document.createElement('span');
  sender.className = 'message-sender';
  const time = document.createElement('span');
  time.className = 'message-time';
  const stamp = document.createTextNode('');
  const state = document.createElement('span');
  state.className = 'message-state';
  time.append(stamp, state);
  meta.append(sender, time);

  const bubble = document.createElement('div');
  bubble.className = 'message-bubble';
  const body = document.createElement('div');
  body.className = 'body';
  const tail = document.createComment('message attachments');
  bubble.append(body, tail);
  col.append(meta, bubble);
  node.append(check, avatar, col);

  let signature = '';
  let profileKey = '';
  let reply = null;
  let mediaSignature = null;
  let mediaNodes = [];
  let forward = null;
  let forwardContent = null;
  let forwardVersion = 0;
  let forwardSignature = '';
  let latest = null;

  const clearMediaNodes = () => {
    for (const old of mediaNodes) {
      imageLoader?.unregister(old);
      old.remove();
    }
    mediaNodes = [];
  };

  function appendForward(data) {
    const nextSignature = JSON.stringify(data);
    if (forwardContent && forwardSignature === nextSignature) return;
    forwardSignature = nextSignature;
    if (!forwardContent) {
      forwardContent = document.createElement('details');
      forwardContent.className = 'forward-content';
      forwardContent.open = true;
    }
    const heading = forwardContent.querySelector('summary') || document.createElement('summary');
    putText(heading, `合并转发 · ${data.count ?? data.messages?.length ?? 0} 条${data.truncated ? '（已截断）' : ''}`);
    forwardContent.replaceChildren(heading);
    for (const message of data.messages || []) {
      const card = row(message.senderName || message.senderId || '未知成员', `${dateTime(message.ts)} · ${message.text || ''}`);
      for (const media of message.media || []) {
        card.append(mediaView(media, request, null, { imageLoader, onPreviewImage }));
      }
      forwardContent.append(card);
    }
    if (forwardContent.parentElement !== bubble) bubble.insertBefore(forwardContent, tail);
  }

  return {
    node,
    dispose() {
      clearMediaNodes();
    },
    update(message, { checked = false, selecting = false, selfIdentity = null, avatarVersion = '', forceTgAvatarRefresh = false } = {}) {
      latest = message;
      const provisional = resolveSenderProfile(message, { selfIdentity, chatKey: key, avatarVersion });
      const cachedTgUrl = provisional.tgUserId ? (tgAvatarLoader?.get?.(provisional.tgUserId) || '') : '';
      const profile = cachedTgUrl
        ? resolveSenderProfile(message, { selfIdentity, chatKey: key, avatarVersion, tgAvatarUrl: cachedTgUrl })
        : provisional;
      if (profile.tgUserId) {
        tgAvatarLoader?.ensure?.(profile.tgUserId, { version: avatarVersion, refresh: forceTgAvatarRefresh });
      }
      const nextProfileKey = `${profile.name}|${profile.avatarUrl}`;
      if (profileKey !== nextProfileKey) {
        profileKey = nextProfileKey;
        putText(sender, profile.name);
        if (sender.title !== profile.name) sender.title = profile.name;
        putText(avatarFallback, profile.initial);
        if (profile.avatarUrl) {
          if (avatarImg.getAttribute('src') !== profile.avatarUrl) {
            if (!avatarImg.classList.contains('is-loaded')) {
              avatarFallback.hidden = false;
            }
            avatarImg.src = profile.avatarUrl;
            if (avatarImg.complete && avatarImg.naturalWidth > 0) {
              avatarImg.classList.add('is-loaded');
              avatarFallback.hidden = true;
            }
          }
        } else {
          avatarImg.classList.remove('is-loaded');
          avatarImg.removeAttribute('src');
          avatarFallback.hidden = false;
        }
      }

      const nextSignature = JSON.stringify(message);
      if (signature !== nextSignature) {
        signature = nextSignature;
        node.dataset.message = String(message.id);
        node.classList.toggle('is-self', Boolean(message.self));
        check.value = String(message.id);
        check.setAttribute('aria-label', `选择消息 ${message.id}`);
        const timestamp = dateTime(message.ts);
        if (stamp.nodeValue !== timestamp) stamp.nodeValue = timestamp;
        putText(state, [!message.read ? '未读' : '', message.recalled ? '已撤回' : ''].filter(Boolean).join(' · '));
        state.hidden = !state.textContent;

        const media = message.media || [];
        const hasRenderableMedia = media.some((m) => !['face', 'forward'].includes(m.kind || m.type || 'image'));
        const rawText = String(message.text ?? '').trim();
        const hideStubText = hasRenderableMedia && (!rawText || /^\[(图片|动画表情|非文本消息|视频|语音)\]$/.test(rawText));
        if (hideStubText) {
          body.hidden = true;
          putText(body, '');
        } else {
          body.hidden = false;
          putText(body, message.text || '[非文本消息]');
        }

        if (message.reply) {
          if (!reply) {
            reply = document.createElement('blockquote');
            bubble.insertBefore(reply, body);
          }
          putText(reply, `回复 ${message.reply.sender || ''}：${message.reply.text || ''}`);
        } else {
          reply?.remove();
          reply = null;
        }

        const nextMediaSignature = JSON.stringify(media);
        if (mediaSignature !== nextMediaSignature) {
          if (mediaSignature !== null) expandedForwards.delete(`${key}:${message.id}`);
          mediaSignature = nextMediaSignature;
          clearMediaNodes();
          mediaNodes = media.flatMap((m, mediaIndex) => (
            (m.kind || m.type) === 'forward'
              ? []
              : [mediaView(m, request, { chatKey: key, messageId: message.id, mediaIndex }, { imageLoader, onPreviewImage })]
          ));
          for (const box of mediaNodes) bubble.insertBefore(box, tail);
          forwardVersion++;
          forwardContent?.remove();
          forwardContent = null;
        }

        const hasForward = media.some((m) => (m.kind || m.type) === 'forward') || message.forward || message.text?.includes('[合并转发');
        if (hasForward && !forward) {
          forward = button('展开合并转发', async () => {
            const version = forwardVersion;
            const id = latest.id;
            const data = await request('GET', `/api/chats/${key}/messages/${id}/forward`);
            if (version !== forwardVersion || !forward) return;
            expandedForwards.set(`${key}:${id}`, data);
            if (node.isConnected) appendForward(data);
          });
          bubble.insertBefore(forward, tail);
        } else if (!hasForward && forward) {
          forwardVersion++;
          forward.remove();
          forward = null;
          forwardContent?.remove();
          forwardContent = null;
          expandedForwards.delete(`${key}:${message.id}`);
        }
        if (hasForward && expandedForwards.has(`${key}:${message.id}`)) {
          appendForward(expandedForwards.get(`${key}:${message.id}`));
        }
      }

      if (check.checked !== checked) check.checked = checked;
      const hidden = !selecting;
      if (check.hidden !== hidden) check.hidden = hidden;
    },
  };
}
