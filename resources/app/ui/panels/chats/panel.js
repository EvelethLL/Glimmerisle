import { request, onShellEvent, onLeave, getViewState, onViewStateSnapshot, contentReady } from '../panel-client.js';
import { createSelectionState } from '../selection-state.js';
import { installListLayout } from '../list-layout.js';
import { createMessageSweep } from './message-sweep.js';
import { $, clear, row, selectableRow, button, destructiveButton, bindDestructiveAction, dateTime } from '../ui.js';
import { createChatHistory, captureMessageAnchor, restoreMessageAnchor } from './history.js';
import { createMessageView, createImageAutoLoader, createTgAvatarLoader, partitionHistoryDrawers, avatarCacheBucket } from './message-view.js';
import { createLiveRefresh } from '../live-refresh.js';

installListLayout(document.querySelector('section.grid'));
const list = $('#list'), detail = $('#detail');
detail.dataset.motion = 'off';
const putText = (node, value) => {
  value = String(value ?? '');
  if (node.textContent !== value) node.textContent = value;
};

let current = null, rendered = null, listVersion = 0, whitelistVersion = 0;
let items = [], messages = [], hasMore = false, selectionMode = false, sweep = null, pendingRestore = null, selectionPending = false;
let shell = null, deleteSelectionAction = null, deleteSelectionKey = '';
let imageLoader = null, lightbox = null, lightboxImg = null, pendingOpenNewDrawers = false;
let selfIdentity = { selfId: '', nickname: '', fallbackName: '', ownerLinks: [] };
let avatarManualSeq = 0;
let pendingTgAvatarRefresh = false;
let lastAvatarBucket = avatarCacheBucket(Date.now(), 6);
const tgAvatarLoader = createTgAvatarLoader({
  request,
  onUpdate: () => {
    if (shell && current && current === rendered) renderMessages();
  },
});

function currentAvatarVersion() {
  const bucket = avatarCacheBucket(Date.now(), 6);
  lastAvatarBucket = bucket;
  return avatarManualSeq > 0 ? `${bucket}-${avatarManualSeq}` : bucket;
}

const expandedForwards = new Map(), chatRows = new Map(), messageViews = new Map(), readingStates = new Map();
const drawerNodes = new Map(), drawerOpenState = new Map();

const navigation = createSelectionState({
  read: () => getViewState('navigation'),
  register: (provider) => onViewStateSnapshot('navigation', provider),
  getId: () => current,
  validId: (id) => typeof id === 'string' && /^(?:tg_)?(?:group|private)_\d{1,20}$/.test(id),
  restore: (id) => (id ? show(id, { restored: true }) : undefined),
});
onLeave(() => navigation.dispose());

sweep = createMessageSweep({
  root: detail,
  enabled: () => current === rendered && selectionMode,
  changed: updateSelection,
});

const history = createChatHistory({
  request: async (key, query) => {
    const version = whitelistVersion;
    const result = await request('GET', `/api/chats/${encodeURIComponent(key)}/messages`, undefined, { ...query, scope: 'allowlist' });
    if (version !== whitelistVersion) throw new DOMException('聊天白名单已变化', 'AbortError');
    return result;
  },
  onChange: commitHistory,
  onError: historyError,
});

let eventAll = false;
const eventKeys = new Set();

async function loadSelfIdentity() {
  const [stRes, cfgRes] = await Promise.allSettled([
    request('GET', '/api/status'),
    request('GET', '/api/config'),
  ]);
  const st = stRes.status === 'fulfilled' ? stRes.value : null;
  const cfg = cfgRes.status === 'fulfilled' ? cfgRes.value : null;
  const rawLinks = Array.isArray(cfg?.telegram?.ownerLinks) ? cfg.telegram.ownerLinks : [];
  const ownerLinks = rawLinks
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({
      qqId: String(item.qqId ?? item.qq ?? '').trim(),
      tgId: String(item.tgId ?? item.tg ?? '').trim(),
    }))
    .filter((item) => item.qqId && item.tgId);
  const next = {
    selfId: String(st?.onebot?.selfId ?? selfIdentity.selfId ?? '').trim(),
    nickname: String(st?.onebot?.selfNickname ?? selfIdentity.nickname ?? '').trim(),
    fallbackName: String(cfg?.persona?.name || cfg?.persona?.botName || selfIdentity.fallbackName || '').trim(),
    ownerLinks,
  };
  const changed = next.selfId !== selfIdentity.selfId
    || next.nickname !== selfIdentity.nickname
    || next.fallbackName !== selfIdentity.fallbackName
    || JSON.stringify(next.ownerLinks) !== JSON.stringify(selfIdentity.ownerLinks);
  selfIdentity = next;
  if (changed && shell && current && current === rendered) {
    renderMessages();
  }
}

function ensureLightbox() {
  if (lightbox) return;
  lightbox = document.createElement('div');
  lightbox.className = 'chat-lightbox';
  lightbox.hidden = true;
  lightbox.setAttribute('role', 'dialog');
  lightbox.setAttribute('aria-modal', 'true');
  lightbox.setAttribute('aria-label', '图片大图预览');

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'chat-lightbox-close';
  closeBtn.textContent = '×';
  closeBtn.setAttribute('aria-label', '关闭大图');

  lightboxImg = document.createElement('img');
  lightboxImg.className = 'chat-lightbox-img';
  lightboxImg.alt = '聊天图片大图';

  const close = () => {
    if (!lightbox || lightbox.hidden) return;
    lightbox.hidden = true;
    lightboxImg.removeAttribute('src');
  };
  closeBtn.addEventListener('click', close);
  lightbox.addEventListener('click', (e) => {
    if (e.target === lightbox) close();
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && lightbox && !lightbox.hidden) close();
  });

  lightbox.append(closeBtn, lightboxImg);
  document.body.append(lightbox);
}

function openLightbox(url, alt = '聊天图片大图') {
  ensureLightbox();
  lightboxImg.alt = alt;
  lightboxImg.src = url;
  lightbox.hidden = false;
}

function renderList() {
  const query = $('#search').value.toLowerCase(), unread = $('#unread-only').checked;
  const shown = items.filter((c) => (!unread || c.unread > 0) && `${c.chatName} ${c.key} ${c.lastText}`.toLowerCase().includes(query));
  putText($('#meta'), `${shown.length}/${items.length} 个聊天`);
  const live = new Set(items.map((chat) => chat.key || chat.chatKey?.replaceAll(':', '_'))), next = [];
  for (const [key, entry] of chatRows) {
    if (!live.has(key)) {
      entry.item.remove();
      chatRows.delete(key);
      readingStates.delete(key);
    }
  }
  for (const chat of shown) {
    const key = chat.key || chat.chatKey?.replaceAll(':', '_');
    let entry = chatRows.get(key);
    if (!entry) {
      entry = { chat, item: null };
      const item = row('', '', [
        button('标读', async () => { await request('POST', `/api/chats/${key}/mark-read`); await load(); if (current === key) await show(key, { refresh: true }); }),
        button('忽略当前未读', async () => { await request('POST', `/api/chats/${key}/mute`); await load(); if (current === key) await show(key, { refresh: true }); }),
        destructiveButton('清空', async () => { await request('POST', `/api/chats/${key}/clear`); if (current === key) await show(key, { refresh: true }); await load(); }, {
          clicks: 4,
          target: () => [entry.item, ...(current === key && rendered === key ? [detail] : [])],
          key: () => key,
          canActivate: () => items.some((c) => (c.key || c.chatKey?.replaceAll(':', '_')) === key),
          impact: () => `清空 ${entry.chat.chatName || key} 的全部聊天存档（当前 ${entry.chat.total ?? 0} 条）。`,
        }),
      ]);
      entry.item = item;
      entry.title = item.querySelector('strong');
      entry.summary = item.querySelector('.muted');
      item.dataset.chat = key;
      entry.open = selectableRow(item, () => void show(key));
      item.addEventListener('click', (event) => { if (!event.target.closest('button')) void show(key); });
      chatRows.set(key, entry);
    }
    entry.chat = chat;
    putText(entry.title, chat.chatName || key);
    putText(entry.summary, `${chat.total ?? 0} 条 · ${chat.lastText || ''}`);
    entry.item.classList.toggle('selected', key === current);
    entry.open.setAttribute('aria-current', String(key === current));
    next.push(entry.item);
  }
  const empty = list.querySelector('.empty');
  if (!shown.length && empty) next.push(empty);
  for (const node of [...list.children]) if (!next.includes(node)) node.remove();
  next.forEach((node, index) => { if (list.children[index] !== node) list.insertBefore(node, list.children[index] || null); });
  if (!shown.length && !list.querySelector('.empty')) {
    const emptyEl = document.createElement('div');
    emptyEl.className = 'empty';
    emptyEl.textContent = '没有匹配的聊天';
    list.append(emptyEl);
  }
  if (shell && current === rendered) putText(shell.title, chatRows.get(current)?.chat.chatName || current);
}

async function load({ refresh = false } = {}) {
  const version = ++listVersion;
  try {
    const query = refresh ? { scope: 'allowlist', refresh: '1' } : { scope: 'allowlist' };
    const data = await request('GET', '/api/chats', undefined, query);
    if (version !== listVersion) return;
    items = data.chats || [];
    if (current && !items.some((chat) => (chat.key || chat.chatKey?.replaceAll(':', '_')) === current)) {
      history.reset();
      sweep.reset();
      deleteSelectionAction?.dispose();
      deleteSelectionAction = null;
      imageLoader?.clear();
      for (const view of messageViews.values()) view.dispose?.();
      messageViews.clear();
      drawerNodes.clear();
      drawerOpenState.clear();
      current = rendered = null;
      messages = [];
      hasMore = false;
      selectionMode = false;
      pendingRestore = null;
      selectionPending = false;
      readingStates.clear();
      expandedForwards.clear();
      shell = null;
      detail.inert = false;
      detail.removeAttribute('aria-busy');
      putText(detail, '此聊天不在聊天白名单中');
    }
    renderList();
    await navigation.accept(items.map((chat) => chat.key || chat.chatKey?.replaceAll(':', '_')), { isCurrent: () => version === listVersion });
    if (version === listVersion) void contentReady();
  } catch (reason) {
    if (version === listVersion) {
      let notice = list.querySelector('.refresh-error');
      if (!notice) {
        notice = document.createElement('p');
        notice.className = 'error refresh-error';
        list.append(notice);
      }
      putText(notice, reason.message);
      void contentReady();
    }
  }
}

function selectedIds() {
  return [...detail.querySelectorAll('.messages input[type=checkbox]:checked')].map((x) => Number(x.value));
}

function selectionKey() {
  return `${current || ''}:delete:${selectedIds().sort((a, b) => a - b).join(',')}`;
}

function updateSelection() {
  const key = selectionKey();
  if (key !== deleteSelectionKey) {
    deleteSelectionKey = key;
    deleteSelectionAction?.reset({ preserveCommittedLayout: true });
  }
  deleteSelectionAction?.refresh();
  shell?.host.classList.toggle('is-selecting', selectionMode);
  if (shell) {
    const selecting = selectionMode, pressed = String(selecting);
    putText(shell.select, selecting ? '取消选择' : '选择消息');
    if (shell.select.getAttribute('aria-pressed') !== pressed) shell.select.setAttribute('aria-pressed', pressed);
    if (shell.remove.hidden === selecting) shell.remove.hidden = !selecting;
    if (shell.hint.hidden === selecting) shell.hint.hidden = !selecting;
    putText(shell.hint, `已选 ${selectedIds().length} 条`);
  }
}

function rememberReading() {
  if (!shell || current !== rendered) return;
  const anchor = captureMessageAnchor(shell.host), bounds = shell.host.getBoundingClientRect();
  const folds = [...shell.host.querySelectorAll('.message')].map((node) => ({
    id: node.dataset.message,
    details: [...node.querySelectorAll('details.forward-content')].map((fold) => ({ open: fold.open, scroll: fold.querySelector('pre')?.scrollTop || 0 })),
  }));
  readingStates.delete(current);
  readingStates.set(current, {
    floor: messages.length ? Number(messages[0].id) : null,
    anchor: anchor && { ...anchor, top: anchor.top - bounds.top },
    detailScroll: detail.scrollTop,
    checked: new Set(selectedIds().map(String)),
    selectionMode,
    draft: shell.input.value,
    folds,
  });
  while (readingStates.size > 8) {
    const oldest = readingStates.keys().next().value;
    readingStates.delete(oldest);
    for (const key of expandedForwards.keys()) if (key.startsWith(`${oldest}:`)) expandedForwards.delete(key);
  }
}

function ensureDetail() {
  if (shell) return;
  clear(detail);
  const head = document.createElement('div');
  head.className = 'row';
  const title = document.createElement('h3');
  const refresh = button('刷新', async () => {
    avatarManualSeq += 1;
    pendingTgAvatarRefresh = true;
    await load({ refresh: true });
    void loadSelfIdentity();
    if (current) {
      await show(current, { refresh: true });
      if (current === rendered) renderMessages();
    }
  });
  refresh.id = 'chat-refresh';
  head.append(title, refresh);

  const tools = document.createElement('div');
  tools.className = 'toolbar archive-toolbar';
  const actions = document.createElement('div'), sendTools = document.createElement('div');
  actions.className = 'archive-actions';
  sendTools.className = 'archive-test-send';

  const input = document.createElement('input');
  input.id = 'test-send-text';
  input.placeholder = '输入测试消息';
  input.maxLength = 4000;

  const hint = document.createElement('small');
  hint.className = 'selection-count';
  hint.hidden = true;

  const removeSelected = document.createElement('button');
  removeSelected.type = 'button';
  removeSelected.textContent = '删除选中消息';
  removeSelected.className = 'danger';
  removeSelected.hidden = true;

  deleteSelectionAction = bindDestructiveAction(removeSelected, {
    clicks: 2,
    key: selectionKey,
    canActivate: () => current === rendered && selectionMode && selectedIds().length > 0,
    target: () => [...detail.querySelectorAll('.messages input[type=checkbox]:checked')].map((check) => check.closest('.message')),
    impact: () => `从此聊天存档中删除选中的 ${selectedIds().length} 条消息。`,
    action: async () => {
      const key = rendered, ids = selectedIds();
      await request('POST', `/api/chats/${key}/delete-messages`, { ids });
      if (current === key) {
        messages = messages.filter((m) => !ids.includes(m.id));
        await show(key, { refresh: true });
      }
    },
  });

  sendTools.append(input, button('测试发送', async () => {
    if (current !== rendered) return;
    const key = current, draft = input.value;
    if (!draft.trim()) return;
    await request('POST', `/api/chats/${key}/test-send`, { text: draft.trim() });
    if (current === key && rendered === key) {
      if (input.value === draft) input.value = '';
      await show(key, { refresh: true });
    } else if (readingStates.get(key)?.draft === draft) {
      readingStates.get(key).draft = '';
    }
  }, 'primary'));

  const select = button('选择消息', () => {
    sweep.reset();
    selectionMode = !selectionMode;
    for (const check of detail.querySelectorAll('.messages input[type=checkbox]')) {
      if (!selectionMode) check.checked = false;
      check.hidden = !selectionMode;
    }
    updateSelection();
  });
  select.className = 'selection-toggle';
  select.setAttribute('aria-pressed', 'false');
  removeSelected.classList.add('delete-selection');

  actions.append(select, removeSelected, hint);
  tools.append(actions, sendTools);

  const older = button('加载更早消息（每次 40 条）', () => show(current, { older: true }));
  older.className = 'load-older';

  const host = document.createElement('div');
  host.className = 'messages';
  imageLoader?.dispose();
  imageLoader = createImageAutoLoader({ root: host, maxConcurrent: 3, maxLoaded: 24 });

  detail.append(head, tools, older, host);
  shell = { title, input, hint, host, older, select, remove: removeSelected };
}

function syncChildren(parent, desired) {
  for (const node of [...parent.children]) {
    if (!desired.includes(node)) node.remove();
  }
  desired.forEach((node, index) => {
    if (parent.children[index] !== node) parent.insertBefore(node, parent.children[index] || null);
  });
}

function renderMessages(restoreChecked) {
  const host = shell.host;
  const checked = restoreChecked || new Set(selectedIds().map(String));
  const live = new Set(messages.map((m) => String(m.id)));

  for (const [id, view] of messageViews) {
    if (!live.has(id)) {
      view.dispose?.();
      view.node.remove();
      messageViews.delete(id);
      expandedForwards.delete(`${current}:${id}`);
    }
  }

  const avatarVersion = currentAvatarVersion();
  const forceTgAvatarRefresh = pendingTgAvatarRefresh;
  pendingTgAvatarRefresh = false;
  const getOrUpdateView = (message) => {
    const id = String(message.id);
    let view = messageViews.get(id);
    if (!view) {
      view = createMessageView({
        key: current,
        request,
        onSelection: updateSelection,
        expandedForwards,
        imageLoader,
        tgAvatarLoader,
        onPreviewImage: openLightbox,
      });
      messageViews.set(id, view);
    }
    view.update(message, {
      checked: checked.has(id),
      selecting: selectionMode,
      selfIdentity,
      avatarVersion,
      forceTgAvatarRefresh,
    });
    return view.node;
  };

  const { drawers, recent } = partitionHistoryDrawers(messages, { recentCount: 30, drawerSize: 40 });
  const liveDrawerKeys = new Set(drawers.map((d) => d.key));
  for (const [dKey, entry] of drawerNodes) {
    if (!liveDrawerKeys.has(dKey)) {
      entry.details.remove();
      drawerNodes.delete(dKey);
    }
  }

  const hostChildren = [];
  for (const d of drawers) {
    let entry = drawerNodes.get(d.key);
    if (!entry) {
      const details = document.createElement('details');
      details.className = 'history-drawer';
      const initialOpen = drawerOpenState.has(d.key) ? drawerOpenState.get(d.key) : pendingOpenNewDrawers;
      details.open = Boolean(initialOpen);
      drawerOpenState.set(d.key, details.open);

      const summary = document.createElement('summary');
      const body = document.createElement('div');
      body.className = 'drawer-messages';
      details.append(summary, body);
      details.addEventListener('toggle', () => {
        drawerOpenState.set(d.key, details.open);
        if (!details.open) {
          imageLoader?.unloadSubtree(body);
        }
      });
      entry = { details, summary, body };
      drawerNodes.set(d.key, entry);
    }
    putText(entry.summary, `更早消息 · ${d.count} 条（${dateTime(d.firstTs)} ~ ${dateTime(d.lastTs)}）`);
    const drawerMsgNodes = d.items.map(getOrUpdateView);
    syncChildren(entry.body, drawerMsgNodes);
    hostChildren.push(entry.details);
  }
  pendingOpenNewDrawers = false;

  for (const message of recent) {
    hostChildren.push(getOrUpdateView(message));
  }

  const empty = host.querySelector('.empty');
  if (!messages.length && empty) hostChildren.push(empty);
  syncChildren(host, hostChildren);
  if (!messages.length && !host.querySelector('.empty')) {
    const emptyEl = document.createElement('div');
    emptyEl.className = 'empty';
    emptyEl.textContent = '暂无消息';
    host.append(emptyEl);
  }
  if (shell.older.hidden === hasMore) shell.older.hidden = !hasMore;
  updateSelection();
}

function commitHistory({ key, kind, messages: next, hasMore: nextHasMore }) {
  if (current !== key) return;
  const switched = rendered !== key, restoring = selectionPending, state = restoring ? pendingRestore : null;
  const anchor = restoring ? null : captureMessageAnchor(shell?.host), scroll = detail.scrollTop;
  ensureDetail();
  detail.querySelector('.refresh-error')?.remove();
  if (switched) {
    imageLoader?.clear();
    for (const view of messageViews.values()) view.dispose?.();
    messageViews.clear();
    drawerNodes.clear();
    drawerOpenState.clear();
  }
  pendingOpenNewDrawers = kind === 'older';
  if (restoring) {
    selectionMode = Boolean(state?.selectionMode);
    shell.input.value = state?.draft || '';
  }
  messages = next;
  hasMore = nextHasMore;
  rendered = key;
  detail.inert = false;
  detail.setAttribute('aria-busy', 'false');
  putText(shell.title, chatRows.get(key)?.chat.chatName || key);
  renderMessages(restoring ? state?.checked || new Set() : undefined);
  if (restoring && state) {
    for (const record of state.folds) {
      const node = messageViews.get(record.id)?.node;
      if (node) {
        [...node.querySelectorAll('details.forward-content')].forEach((fold, index) => {
          const saved = record.details[index];
          if (saved) {
            fold.open = saved.open;
            const pre = fold.querySelector('pre');
            if (pre) pre.scrollTop = saved.scroll;
          }
        });
      }
    }
    if (state.anchor) restoreMessageAnchor(shell.host, { ...state.anchor, top: state.anchor.top + shell.host.getBoundingClientRect().top });
    detail.scrollTop = state.detailScroll;
  } else {
    if (anchor) restoreMessageAnchor(shell.host, anchor);
    else shell.host.scrollTop = shell.host.scrollHeight;
    detail.scrollTop = scroll;
  }
  pendingRestore = null;
  selectionPending = false;
  renderList();
}

function historyError(reason, { key }) {
  if (current !== key) return;
  let notice = detail.querySelector('.refresh-error');
  if (!notice) {
    notice = document.createElement('p');
    notice.className = 'error refresh-error';
    detail.append(notice);
  }
  putText(notice, reason.message);
  detail.setAttribute('aria-busy', 'false');
}

function show(key, { refresh = false, older = false, restored = false } = {}) {
  if (!key || !items.some((chat) => (chat.key || chat.chatKey?.replaceAll(':', '_')) === key) || (refresh || older) && current !== key) return;
  const changed = current !== key;
  if (!refresh && !older && !restored) navigation.touch();
  if (changed) {
    rememberReading();
    sweep.reset();
    deleteSelectionAction?.reset();
    current = key;
    pendingRestore = readingStates.get(key) || null;
    selectionPending = true;
    detail.inert = true;
    detail.setAttribute('aria-busy', 'true');
    renderList();
    return history.select(key, { floor: pendingRestore?.floor });
  }
  if (!refresh && !older && rendered === key) return;
  return older ? history.older() : history.refresh();
}

$('#search').addEventListener('input', renderList);
$('#unread-only').addEventListener('change', renderList);
onShellEvent((name, payload) => {
  if (name === 'hello' || name === 'status' || name === 'onebot-status') {
    void loadSelfIdentity();
  }
  if (name !== 'hello' && name !== 'chat-update' && !(name === 'status' && payload?.configUpdated)) return;
  if (name === 'status' && payload?.configUpdated) { ++whitelistVersion; ++listVersion; }
  const normalized = typeof payload === 'string' ? payload.replaceAll(':', '_') : payload?.chatKey?.replaceAll(':', '_');
  if (name === 'hello' || name === 'status' || !payload || payload === '*' || eventKeys.size >= 256) {
    eventAll = true;
    eventKeys.clear();
  } else if (normalized && !eventAll) {
    eventKeys.add(normalized);
  }
  recovery.request();
});

const recovery = createLiveRefresh(async () => {
  const key = current, refreshCurrent = eventAll || eventKeys.has(current) || !eventKeys.size;
  eventAll = false;
  eventKeys.clear();
  await load();
  if (current && current === key && refreshCurrent) await show(current, { refresh: true });
});

const avatarBucketTimer = setInterval(() => {
  if (document.visibilityState !== 'visible') return;
  const bucket = avatarCacheBucket(Date.now(), 6);
  if (bucket !== lastAvatarBucket) {
    lastAvatarBucket = bucket;
    if (shell && current && current === rendered) renderMessages();
  }
}, 30 * 60_000);

function dispose() {
  clearInterval(avatarBucketTimer);
  tgAvatarLoader.dispose();
  recovery.dispose();
  history.dispose();
  sweep.dispose();
  deleteSelectionAction?.dispose();
  imageLoader?.dispose();
  imageLoader = null;
  for (const view of messageViews.values()) view.dispose?.();
  messageViews.clear();
  drawerNodes.clear();
  drawerOpenState.clear();
  lightbox?.remove();
  lightbox = null;
  lightboxImg = null;
  readingStates.clear();
  expandedForwards.clear();
}

onLeave(dispose);
window.addEventListener('pagehide', dispose, { once: true });
void loadSelfIdentity();
void load();
