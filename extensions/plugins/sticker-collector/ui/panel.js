import { ctx, contentReady } from '/panels/panel-client.js';
import '/panels/theme.js';

const TOOL_ALBUM = 'sticker-collector__album';

const summaryEl = document.querySelector('#summary');
const refreshBtn = document.querySelector('#refresh');
const searchInput = document.querySelector('#search');
const filterScopeSelect = document.querySelector('#filter-scope');
const sortSelect = document.querySelector('#sort');
const selectAllBtn = document.querySelector('#select-all');
const clearSelectBtn = document.querySelector('#clear-select');
const batchPinBtn = document.querySelector('#batch-pin');
const batchUnpinBtn = document.querySelector('#batch-unpin');
const batchDeleteBtn = document.querySelector('#batch-delete');
const bannerEl = document.querySelector('#banner');
const emptyStateEl = document.querySelector('#empty-state');
const emptyTextEl = document.querySelector('#empty-text');
const gridEl = document.querySelector('#grid');

const previewDialog = document.querySelector('#preview-dialog');
const previewTitle = document.querySelector('#preview-title');
const previewImg = document.querySelector('#preview-img');
const previewMissing = document.querySelector('#preview-missing');
const previewMeta = document.querySelector('#preview-meta');
const previewCloseBtn = document.querySelector('#preview-close');
const previewPinBtn = document.querySelector('#preview-pin');
const previewEditBtn = document.querySelector('#preview-edit');
const previewDeleteBtn = document.querySelector('#preview-delete');

const editDialog = document.querySelector('#edit-dialog');
const editForm = document.querySelector('#edit-form');
const editNameInput = document.querySelector('#edit-name');
const editNoteInput = document.querySelector('#edit-note');
const editErrorEl = document.querySelector('#edit-error');
const editCancelBtn = document.querySelector('#edit-cancel');
const editCancelTopBtn = document.querySelector('#edit-cancel-top');
const editSaveBtn = document.querySelector('#edit-save');

const confirmDialog = document.querySelector('#confirm-dialog');
const confirmDescEl = document.querySelector('#confirm-desc');
const confirmListEl = document.querySelector('#confirm-list');
const confirmCancelBtn = document.querySelector('#confirm-cancel');
const confirmOkBtn = document.querySelector('#confirm-ok');

let active = true;
let allItems = [];
let stats = { totalAiCount: 0, pinnedCount: 0, promptMaxStickers: 20, inPromptCount: 0, maxAlbum: 500, dailyUsed: 0, maxPerDay: 30 };
const selectedIds = new Set();
const imageCache = new Map(); // id -> { dataUrl?, missing?, error? }
let loadGeneration = 0;
let currentPreviewId = null;
let currentEditId = null;
let pendingDeleteIds = [];
let reloadedForStale = false;

window.addEventListener('pagehide', () => { active = false; }, { once: true });

function staleCheck(err) {
  const text = String(err?.message || err);
  if (!reloadedForStale && (text.includes('面板未授权') || text.includes('已重载') || text.includes('请重新打开'))) {
    reloadedForStale = true;
    setTimeout(() => location.reload(), 600);
    return true;
  }
  return false;
}

async function callAlbum(args) {
  const receipt = await ctx.call(TOOL_ALBUM, args);
  if (!receipt?.ok) throw new Error(receipt?.error || '调用失败');
  const inner = receipt.result ?? {};
  if (inner.ok === false) throw new Error(inner.error || '操作失败');
  return inner;
}

function showBanner(msg, isError = false) {
  if (!msg) {
    bannerEl.hidden = true;
    bannerEl.textContent = '';
    bannerEl.classList.remove('is-error');
    return;
  }
  bannerEl.textContent = msg;
  bannerEl.classList.toggle('is-error', isError);
  bannerEl.hidden = false;
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTime(isoOrMs) {
  if (!isoOrMs) return '—';
  const d = new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return '—';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function visibleItems() {
  const q = searchInput.value.trim().toLowerCase();
  const scope = filterScopeSelect.value;
  let list = allItems.filter((item) => {
    if (scope === 'in-prompt' && !item.inPrompt) return false;
    if (scope === 'pinned' && !item.pinned) return false;
    if (scope === 'cold' && item.inPrompt) return false;
    if (q && !`${item.desc} ${item.localNote} ${item.id} ${item.fileName}`.toLowerCase().includes(q)) return false;
    return true;
  });
  const sortMode = sortSelect.value;
  if (sortMode === 'prompt-order') {
    list.sort((a, b) => (a.promptRank - b.promptRank));
  } else if (sortMode === 'most-used') {
    list.sort((a, b) => (b.useCount - a.useCount) || (a.promptRank - b.promptRank));
  } else if (sortMode === 'name') {
    list.sort((a, b) => (a.desc || a.id).localeCompare(b.desc || b.id, 'zh-CN'));
  } else {
    list.sort((a, b) => Date.parse(b.createdAt || b.updatedAt || 0) - Date.parse(a.createdAt || a.updatedAt || 0));
  }
  return list;
}

function updateHeaderAndBatchBar() {
  const coldCount = Math.max(0, stats.totalAiCount - stats.inPromptCount);
  summaryEl.textContent = `AI 收藏 ${stats.totalAiCount} 张 · 提示词常驻前 ${stats.promptMaxStickers} 张（已置顶 ${stats.pinnedCount}，冷库 ${coldCount}）· 今日已收 ${stats.dailyUsed} / ${stats.maxPerDay}`;
  const count = selectedIds.size;
  batchDeleteBtn.textContent = `删除选中 (${count})`;
  batchDeleteBtn.disabled = count === 0;
  batchPinBtn.disabled = count === 0;
  clearSelectBtn.hidden = count === 0;
  const hasPinnedSelected = [...selectedIds].some((id) => allItems.find((x) => x.id === id)?.pinned);
  batchUnpinBtn.hidden = !hasPinnedSelected;
}

function applyImageToNode(imgEl, placeholderEl, id) {
  const cached = imageCache.get(id);
  if (!cached) {
    imgEl.hidden = true;
    imgEl.removeAttribute('src');
    placeholderEl.hidden = false;
    placeholderEl.textContent = '加载中…';
    return;
  }
  if (cached.dataUrl) {
    imgEl.src = cached.dataUrl;
    imgEl.hidden = false;
    placeholderEl.hidden = true;
  } else {
    imgEl.hidden = true;
    imgEl.removeAttribute('src');
    placeholderEl.hidden = false;
    placeholderEl.textContent = cached.error || '图片不可用';
  }
}

function renderGrid() {
  const list = visibleItems();
  gridEl.replaceChildren();
  updateHeaderAndBatchBar();

  if (list.length === 0) {
    emptyStateEl.hidden = false;
    emptyTextEl.textContent = allItems.length === 0
      ? '还没有 AI 收藏的表情。聊天里看到喜欢的图时可以让她收进收藏夹。'
      : '没有匹配当前搜索条件的表情。';
    return;
  }
  emptyStateEl.hidden = true;

  const frag = document.createDocumentFragment();
  for (const item of list) {
    const card = document.createElement('article');
    card.className = 'sticker-card' + (selectedIds.has(item.id) ? ' is-selected' : '') + (!item.inPrompt ? ' is-cold' : '');
    card.dataset.id = item.id;

    const top = document.createElement('div');
    top.className = 'card-top';

    const selectWrap = document.createElement('label');
    selectWrap.className = 'select-wrap';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = selectedIds.has(item.id);
    cb.setAttribute('aria-label', `选择 ${item.desc || item.id}`);
    cb.addEventListener('change', () => {
      if (cb.checked) selectedIds.add(item.id);
      else selectedIds.delete(item.id);
      card.classList.toggle('is-selected', cb.checked);
      updateHeaderAndBatchBar();
    });
    const cbText = document.createElement('span');
    cbText.textContent = '选中';
    selectWrap.append(cb, cbText);

    const badgeGroup = document.createElement('div');
    badgeGroup.className = 'badge-group';
    const poolBadge = document.createElement('span');
    if (item.pinned) {
      poolBadge.className = 'pool-badge is-pinned';
      poolBadge.textContent = item.inPrompt ? `⭐ 常驻 #${item.promptRank}` : `⭐ 置顶 #${item.promptRank}`;
      poolBadge.title = item.inPrompt ? '已置顶，常驻注入提示词' : '已置顶，但超过当前提示词上限';
    } else if (item.inPrompt) {
      poolBadge.className = 'pool-badge is-in-prompt';
      poolBadge.textContent = `常驻 #${item.promptRank}`;
      poolBadge.title = `排在前 ${stats.promptMaxStickers} 位，当前会注入提示词`;
    } else {
      poolBadge.className = 'pool-badge is-cold';
      poolBadge.textContent = '冷库';
      poolBadge.title = '超出常驻上限，仅在 AI 调用 list_stickers 搜索时可见';
    }
    const extBadge = document.createElement('span');
    extBadge.className = 'ext-badge';
    extBadge.textContent = item.ext ? item.ext.slice(1).toUpperCase() : '缺失';
    badgeGroup.append(poolBadge, extBadge);
    top.append(selectWrap, badgeGroup);

    const thumbBox = document.createElement('div');
    thumbBox.className = 'thumb-box';
    thumbBox.title = '点击查看大图';
    thumbBox.tabIndex = 0;
    thumbBox.setAttribute('role', 'button');
    thumbBox.setAttribute('aria-label', `预览 ${item.desc || item.id}`);
    const img = document.createElement('img');
    img.alt = item.desc || item.id;
    const placeholder = document.createElement('span');
    placeholder.className = 'thumb-placeholder';
    applyImageToNode(img, placeholder, item.id);
    thumbBox.append(img, placeholder);
    const open = () => openPreview(item.id);
    thumbBox.addEventListener('click', open);
    thumbBox.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
    });

    const title = document.createElement('div');
    title.className = 'card-title';
    title.textContent = item.desc || '（未命名）';
    title.title = item.desc || item.id;

    const note = document.createElement('div');
    note.className = 'card-note';
    note.textContent = item.localNote || '暂无用途/备注';
    note.title = item.localNote || '';

    const meta = document.createElement('div');
    meta.className = 'card-meta';
    const usedSpan = document.createElement('span');
    usedSpan.textContent = `用过 ${item.useCount} 次`;
    const sizeSpan = document.createElement('span');
    sizeSpan.textContent = formatBytes(item.fileSize);
    meta.append(usedSpan, sizeSpan);

    const actions = document.createElement('div');
    actions.className = 'card-actions';
    const pinBtn = document.createElement('button');
    pinBtn.type = 'button';
    pinBtn.className = item.pinned ? 'is-pinned-btn' : '';
    pinBtn.textContent = item.pinned ? '取消置顶' : '⭐ 置顶';
    pinBtn.title = item.pinned ? '移出置顶常驻池' : '置顶到提示词常驻池前排';
    pinBtn.addEventListener('click', () => setPinned([item.id], !item.pinned));
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.textContent = '改备注';
    editBtn.addEventListener('click', () => openEdit(item.id));
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'danger';
    delBtn.textContent = '删除';
    delBtn.addEventListener('click', () => openDeleteConfirm([item.id]));
    actions.append(pinBtn, editBtn, delBtn);

    card.append(top, thumbBox, title, note, meta, actions);
    frag.append(card);
  }
  gridEl.append(frag);
}

function updateRenderedCardImage(id) {
  const card = gridEl.querySelector(`.sticker-card[data-id="${CSS.escape(id)}"]`);
  if (!card) return;
  const img = card.querySelector('.thumb-box img');
  const placeholder = card.querySelector('.thumb-box .thumb-placeholder');
  if (img && placeholder) applyImageToNode(img, placeholder, id);
}

async function fetchImagesInBatches(ids, generation) {
  const queue = ids.filter((id) => !imageCache.has(id));
  const batchSize = 6;
  for (let i = 0; i < queue.length; i += batchSize) {
    if (!active || generation !== loadGeneration) return;
    const chunk = queue.slice(i, i + batchSize);
    try {
      const res = await callAlbum({ action: 'image', ids: chunk });
      if (!active || generation !== loadGeneration) return;
      const gotIds = new Set();
      for (const entry of res.images ?? []) {
        gotIds.add(entry.id);
        imageCache.set(entry.id, entry.dataUrl ? { dataUrl: entry.dataUrl } : { missing: true, error: entry.error || '文件缺失' });
        updateRenderedCardImage(entry.id);
        if (currentPreviewId === entry.id && previewDialog.open) refreshPreviewImage(entry.id);
      }
      // 如果服务端因总大小限制只返回了部分，把未返回的再推回队列单独拉
      const missed = chunk.filter((id) => !gotIds.has(id));
      for (const id of missed) {
        if (!active || generation !== loadGeneration) return;
        try {
          const single = await callAlbum({ action: 'image', ids: [id] });
          const entry = single.images?.[0];
          imageCache.set(id, entry?.dataUrl ? { dataUrl: entry.dataUrl } : { missing: true, error: entry?.error || '图片过大或缺失' });
        } catch (err) {
          imageCache.set(id, { missing: true, error: String(err?.message || '读取失败') });
        }
        updateRenderedCardImage(id);
        if (currentPreviewId === id && previewDialog.open) refreshPreviewImage(id);
      }
    } catch (err) {
      if (staleCheck(err)) return;
      for (const id of chunk) {
        imageCache.set(id, { missing: true, error: '加载失败' });
        updateRenderedCardImage(id);
      }
    }
  }
}

async function loadAlbum({ clearImageCache = false } = {}) {
  const gen = ++loadGeneration;
  refreshBtn.disabled = true;
  if (clearImageCache) imageCache.clear();
  try {
    const res = await callAlbum({ action: 'list' });
    if (!active || gen !== loadGeneration) return;
    allItems = Array.isArray(res.items) ? res.items : [];
    stats = {
      totalAiCount: Number(res.totalAiCount) || allItems.length,
      pinnedCount: Number(res.pinnedCount) || 0,
      promptMaxStickers: Number(res.promptMaxStickers) || 20,
      inPromptCount: Number(res.inPromptCount) || 0,
      maxAlbum: Number(res.maxAlbum) || 500,
      dailyUsed: Number(res.dailyUsed) || 0,
      maxPerDay: Number(res.maxPerDay) || 30,
    };
    const validIds = new Set(allItems.map((x) => x.id));
    for (const id of [...selectedIds]) {
      if (!validIds.has(id)) selectedIds.delete(id);
    }
    showBanner('');
    renderGrid();
    void fetchImagesInBatches(allItems.map((x) => x.id), gen);
  } catch (err) {
    if (staleCheck(err)) return;
    if (active) showBanner(`读取表情收藏夹失败：${String(err?.message || err)}`, true);
  } finally {
    if (active) refreshBtn.disabled = false;
  }
}

function refreshPreviewImage(id) {
  const cached = imageCache.get(id);
  if (cached?.dataUrl) {
    previewImg.src = cached.dataUrl;
    previewImg.hidden = false;
    previewMissing.hidden = true;
  } else {
    previewImg.hidden = true;
    previewImg.removeAttribute('src');
    previewMissing.hidden = false;
    previewMissing.textContent = cached ? (cached.error || '本地图片文件缺失') : '图片加载中…';
  }
}

function openPreview(id) {
  const item = allItems.find((x) => x.id === id);
  if (!item) return;
  currentPreviewId = id;
  previewTitle.textContent = item.desc || item.id;
  previewImg.alt = item.desc || item.id;
  refreshPreviewImage(id);

  previewMeta.replaceChildren();
  const poolDesc = item.pinned
    ? (item.inPrompt ? `⭐ 已置顶 · 常驻第 ${item.promptRank} 位（前 ${stats.promptMaxStickers} 位注入提示词）` : `⭐ 已置顶 · 第 ${item.promptRank} 位（超出前 ${stats.promptMaxStickers} 位上限）`)
    : (item.inPrompt ? `常驻第 ${item.promptRank} 位（未手动置顶，顺位进入提示词）` : `冷库第 ${item.promptRank} 位（不占常驻，需 list_stickers 搜索）`);
  previewPinBtn.textContent = item.pinned ? '取消置顶' : '⭐ 置顶常驻';
  previewPinBtn.classList.toggle('is-pinned-btn', Boolean(item.pinned));
  const rows = [
    ['表情 ID', item.id],
    ['提示词池', poolDesc],
    ['用途 / 备注', item.localNote || '（无）'],
    ['本地文件', item.fileName || '（缺失）'],
    ['文件大小', formatBytes(item.fileSize)],
    ['使用次数', `${item.useCount} 次`],
    ['收藏时间', formatTime(item.createdAt)],
    ['最近使用', formatTime(item.lastUsedAt)],
  ];
  for (const [k, v] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    previewMeta.append(dt, dd);
  }
  previewDialog.showModal();
}

function openEdit(id) {
  const item = allItems.find((x) => x.id === id);
  if (!item) return;
  currentEditId = id;
  editNameInput.value = item.desc || '';
  editNoteInput.value = item.localNote || '';
  editErrorEl.hidden = true;
  editErrorEl.textContent = '';
  editDialog.showModal();
  editNameInput.focus();
}

function openDeleteConfirm(ids) {
  const items = ids.map((id) => allItems.find((x) => x.id === id)).filter(Boolean);
  if (items.length === 0) return;
  pendingDeleteIds = items.map((x) => x.id);
  confirmDescEl.textContent = items.length === 1
    ? `确定要删除「${items[0].desc || items[0].id}」吗？`
    : `确定要删除选中的 ${items.length} 个表情吗？`;
  confirmListEl.replaceChildren();
  for (const item of items.slice(0, 30)) {
    const li = document.createElement('li');
    li.textContent = `${item.desc || '（未命名）'}（${item.fileName || item.id}）`;
    confirmListEl.append(li);
  }
  if (items.length > 30) {
    const li = document.createElement('li');
    li.textContent = `……以及另外 ${items.length - 30} 个表情`;
    confirmListEl.append(li);
  }
  confirmOkBtn.disabled = false;
  confirmDialog.showModal();
}

async function performDelete() {
  if (pendingDeleteIds.length === 0) return;
  const ids = [...pendingDeleteIds];
  confirmOkBtn.disabled = true;
  try {
    const res = await callAlbum({ action: 'delete', ids });
    if (!active) return;
    const deleted = new Set(res.deletedIds ?? ids);
    allItems = allItems.filter((x) => !deleted.has(x.id));
    for (const id of deleted) {
      selectedIds.delete(id);
      imageCache.delete(id);
    }
    stats.totalAiCount = Number.isFinite(res.remainingAiCount) ? res.remainingAiCount : allItems.length;
    confirmDialog.close();
    if (previewDialog.open && deleted.has(currentPreviewId)) previewDialog.close();
    renderGrid();
    const msg = `已删除 ${deleted.size} 个表情（同步更新 stickers.json 并移除本地图片）`;
    showBanner(msg);
    void ctx.notify(msg).catch(() => {});
  } catch (err) {
    if (staleCheck(err)) return;
    confirmDialog.close();
    showBanner(`删除失败：${String(err?.message || err)}`, true);
  } finally {
    if (active) confirmOkBtn.disabled = false;
    pendingDeleteIds = [];
  }
}

editForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!currentEditId) return;
  const name = editNameInput.value.trim();
  const localNote = editNoteInput.value.trim();
  if (!name) {
    editErrorEl.textContent = '名字不能为空';
    editErrorEl.hidden = false;
    return;
  }
  editSaveBtn.disabled = true;
  editErrorEl.hidden = true;
  try {
    const res = await callAlbum({ action: 'note', id: currentEditId, desc: name, localNote });
    if (!active) return;
    const item = allItems.find((x) => x.id === currentEditId);
    if (item && res.item) {
      item.desc = res.item.desc;
      item.localNote = res.item.localNote;
      item.updatedAt = res.item.updatedAt;
    }
    editDialog.close();
    renderGrid();
    if (previewDialog.open && currentPreviewId === currentEditId) openPreview(currentEditId);
    const msg = `已更新「${name}」的备注`;
    showBanner(msg);
    void ctx.notify(msg).catch(() => {});
  } catch (err) {
    if (staleCheck(err)) return;
    editErrorEl.textContent = String(err?.message || err);
    editErrorEl.hidden = false;
  } finally {
    if (active) editSaveBtn.disabled = false;
  }
});

async function setPinned(ids, pinned) {
  if (!Array.isArray(ids) || ids.length === 0) return;
  try {
    const res = await callAlbum({ action: 'pin', ids, pinned });
    if (!active) return;
    await loadAlbum();
    if (!active) return;
    if (previewDialog.open && currentPreviewId) openPreview(currentPreviewId);
    const msg = res.content || (pinned ? `已置顶 ${ids.length} 个表情` : `已取消置顶 ${ids.length} 个表情`);
    showBanner(msg);
    void ctx.notify(msg).catch(() => {});
  } catch (err) {
    if (staleCheck(err)) return;
    if (active) showBanner(`置顶操作失败：${String(err?.message || err)}`, true);
  }
}

refreshBtn.addEventListener('click', () => loadAlbum({ clearImageCache: true }));
searchInput.addEventListener('input', renderGrid);
filterScopeSelect.addEventListener('change', renderGrid);
sortSelect.addEventListener('change', renderGrid);
selectAllBtn.addEventListener('click', () => {
  for (const item of visibleItems()) selectedIds.add(item.id);
  renderGrid();
});
clearSelectBtn.addEventListener('click', () => {
  selectedIds.clear();
  renderGrid();
});
batchPinBtn.addEventListener('click', () => setPinned([...selectedIds], true));
batchUnpinBtn.addEventListener('click', () => setPinned([...selectedIds], false));
batchDeleteBtn.addEventListener('click', () => openDeleteConfirm([...selectedIds]));

previewCloseBtn.addEventListener('click', () => previewDialog.close());
previewPinBtn.addEventListener('click', () => {
  const item = allItems.find((x) => x.id === currentPreviewId);
  if (item) void setPinned([item.id], !item.pinned);
});
previewEditBtn.addEventListener('click', () => {
  if (currentPreviewId) openEdit(currentPreviewId);
});
previewDeleteBtn.addEventListener('click', () => {
  if (currentPreviewId) openDeleteConfirm([currentPreviewId]);
});
editCancelBtn.addEventListener('click', () => editDialog.close());
editCancelTopBtn.addEventListener('click', () => editDialog.close());
confirmCancelBtn.addEventListener('click', () => confirmDialog.close());
confirmOkBtn.addEventListener('click', performDelete);

void contentReady();
void loadAlbum();
