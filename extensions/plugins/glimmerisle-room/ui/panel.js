// Glimmerisle · 小屋 面板控制器（零 innerHTML，走窄 RPC ctx.call）
import { ctx, contentReady } from '/panels/panel-client.js';
import '/panels/theme.js';
import { FURNITURE_CATALOG } from './room-furniture.js';
import { createRoomScene } from './room-scene.js';

const TOOL_ROOM = 'glimmerisle-room__room';

const $ = (sel) => document.querySelector(sel);
const roomAppEl = $('#room-app');
const stageEl = $('#room-stage');
const fallbackEl = $('#webgl-fallback');
const fallbackReasonEl = $('#webgl-fallback-reason');
const hudStatusEl = $('#hud-status');
const hudMoodEl = $('#hud-mood');
const hoverTipEl = $('#hover-tip');
const hoverTipTitleEl = $('#hover-tip-title');
const hoverTipSubEl = $('#hover-tip-sub');
const hudHintEl = $('#hud-hint');

const btnLightCycle = $('#btn-light-cycle');
const btnRefresh = $('#btn-refresh');
const btnRoam = $('#btn-roam');
const btnResetView = $('#btn-reset-view');
const btnLayout = $('#btn-layout');

const quickDockEl = $('#quick-dock');
const infoDrawerEl = $('#info-drawer');
const drawerTitleEl = $('#drawer-title');
const drawerSubEl = $('#drawer-sub');
const drawerBodyEl = $('#drawer-body');
const drawerCloseBtn = $('#drawer-close');

const layoutDrawerEl = $('#layout-drawer');
const layoutCloseBtn = $('#layout-close');
const lightingPillsEl = $('#lighting-pills');
const weatherPillsEl = $('#weather-pills');
const palettePillsEl = $('#palette-pills');
const layoutSelectedNameEl = $('#layout-selected-name');
const layoutItemListEl = $('#layout-item-list');
const btnRotateItem = $('#btn-rotate-item');
const btnToggleItem = $('#btn-toggle-item');
const btnLayoutReset = $('#btn-layout-reset');
const btnLayoutSave = $('#btn-layout-save');

const stickerModalEl = $('#sticker-modal');
const modalTitleEl = $('#modal-sticker-title');
const modalImgEl = $('#modal-sticker-img');
const modalNoteEl = $('#modal-sticker-note');
const modalCloseBtn = $('#modal-close');
const knowledgeModalEl = $('#knowledge-modal');
const kbModalCloseBtn = $('#kb-modal-close');
const kbEditQuestionEl = $('#kb-edit-question');
const kbEditAnswerEl = $('#kb-edit-answer');
const kbEditCountEl = $('#kb-edit-count');
const kbEditCancelBtn = $('#kb-edit-cancel');
const kbEditSaveBtn = $('#kb-edit-save');
const starModalEl = $('#star-modal');
const starModalCloseBtn = $('#star-modal-close');
const starEditKindEl = $('#star-edit-kind');
const starEditTextEl = $('#star-edit-text');
const starEditCountEl = $('#star-edit-count');
const starEditCancelBtn = $('#star-edit-cancel');
const starEditSaveBtn = $('#star-edit-save');
const toastEl = $('#toast');

const CATALOG_BY_ID = new Map(FURNITURE_CATALOG.map((item) => [item.id, item]));

let active = true;
let reloadedForStale = false;
let snapshot = null;
let sceneCtrl = null;
let editMode = false;
let roamMode = false;
let lastDrawerOpenAt = 0;
let selectedItemId = 'main_desk';
let activeDrawerItemId = null;
let diaryIndex = 0;
let diaryFilter = '';
let booksTab = 'stars';
let starView = 'active';
let starBusy = false;
let confirmDeleteStarKey = null;
let editingStarItem = null;
let starTabBtnRef = null;
let kbFilter = '';
let editingKbId = null;
let confirmDeleteKbId = null;
let kbBusy = false;
let kbTabBtnRef = null;
let kbPaintTabRef = null;
let stickerImageCache = new Map();
let stickerLoadGen = 0;
let toastTimer = 0;
let mouseX = 0;
let mouseY = 0;

let workingLayout = buildDefaultLayout();

function buildDefaultLayout() {
  const items = {};
  for (const def of FURNITURE_CATALOG) {
    items[def.id] = { ...def.defaults };
  }
  return { lighting: 'auto', palette: 'washitsu', weather: 'auto', items };
}

function mergeSavedLayout(saved, settings) {
  const base = buildDefaultLayout();
  base.lighting = settings?.defaultLighting || 'auto';
  base.palette = settings?.defaultPalette || 'washitsu';
  if (saved && typeof saved === 'object') {
    if (saved.lighting) base.lighting = saved.lighting;
    if (saved.palette) base.palette = saved.palette;
    if (saved.weather) base.weather = saved.weather;
    if (saved.items && typeof saved.items === 'object') {
      for (const def of FURNITURE_CATALOG) {
        const s = saved.items[def.id];
        if (!s || typeof s !== 'object') continue;
        base.items[def.id] = {
          x: Number.isFinite(s.x) ? s.x : def.defaults.x,
          z: Number.isFinite(s.z) ? s.z : def.defaults.z,
          rotY: Number.isFinite(s.rotY) ? s.rotY : def.defaults.rotY,
          visible: typeof s.visible === 'boolean' ? s.visible : def.defaults.visible,
        };
      }
    }
  }
  return base;
}

function unwrapReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object') throw new Error('宿主返回为空');
  if (receipt.ok === false) throw new Error(receipt.error || '工具调用失败');
  const inner = receipt.result !== undefined ? receipt.result : receipt;
  if (inner && inner.ok === false) throw new Error(inner.error || '读取小屋数据失败');
  return inner;
}

function staleCheck(err) {
  const text = String(err?.message || err);
  if (!reloadedForStale && (text.includes('面板未授权') || text.includes('已重载') || text.includes('请重新打开'))) {
    reloadedForStale = true;
    setTimeout(() => location.reload(), 600);
    return true;
  }
  return false;
}

function showToast(msg) {
  clearTimeout(toastTimer);
  toastEl.textContent = String(msg || '');
  toastEl.hidden = false;
  toastTimer = setTimeout(() => {
    if (active) toastEl.hidden = true;
  }, 2600);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function makeCard(title, tagText, tagKind = '') {
  const card = el('article', 'd-card');
  const head = el('div', 'd-card-head');
  head.append(el('h4', '', title));
  if (tagText) {
    const tag = el('span', `d-tag${tagKind ? ` is-${tagKind}` : ''}`, tagText);
    head.append(tag);
  }
  card.append(head);
  return card;
}

function makeKv(rows) {
  const dl = el('dl', 'd-kv');
  for (const [k, v] of rows) {
    dl.append(el('dt', '', k), el('dd', '', v || '—'));
  }
  return dl;
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTime(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '—';
  const d = new Date(n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function resolveEffectiveLighting(mode) {
  if (mode !== 'auto') return mode;
  if (snapshot?.life?.asleep) return 'starlight';
  const h = new Date().getHours();
  if (h >= 19 || h < 6) return 'starlight';
  if (h >= 17 || h < 8) return 'dusk';
  return 'day';
}

function updateLightingButton() {
  const mode = workingLayout.lighting;
  const eff = resolveEffectiveLighting(mode);
  const labelMap = {
    auto: eff === 'starlight' ? '🌌 自动·星空' : eff === 'dusk' ? '🌆 自动·傍晚' : '☀ 自动·晴昼',
    day: '☀ 晴昼',
    dusk: '🌆 傍晚',
    starlight: '🌌 星空投影',
  };
  btnLightCycle.textContent = labelMap[mode] || '☀ 晴昼';
}

function resolveEffectiveWeather(mode) {
  if (mode && mode !== 'auto') {
    return { condition: mode, thunder: false };
  }
  const amb = snapshot?.life?.ambient;
  return {
    condition: amb?.weatherCondition || 'sunny',
    thunder: Boolean(amb?.hasThunder),
  };
}

function syncSceneAtmosphere() {
  if (!sceneCtrl) return;
  sceneCtrl.setLighting(resolveEffectiveLighting(workingLayout.lighting));
  const effWeather = resolveEffectiveWeather(workingLayout.weather);
  sceneCtrl.setWeather(effWeather.condition, { thunder: effWeather.thunder });
  sceneCtrl.setPalette(workingLayout.palette);
  sceneCtrl.setAsleep(Boolean(snapshot?.life?.asleep));
  sceneCtrl.applyLayout(workingLayout.items);
  if (snapshot?.life?.dayKey) {
    const certDate = snapshot?.cert?.hidden ? '' : (snapshot?.cert?.sinceDate || '');
    sceneCtrl.setCalendarDay(snapshot.life.dayKey, certDate);
  }
  updateLightingButton();
}

function updateHudHeader() {
  const life = snapshot?.life;
  if (!life) {
    hudStatusEl.textContent = '小屋状态尚未同步';
    hudMoodEl.hidden = true;
    return;
  }
  const stateLabel = life.asleep
    ? (life.awake ? '夜间小醒 · 星空灯微亮' : '休息中 · 星空投影开启')
    : '清醒在线 · 小屋中';
  const wBrief = life.ambient?.weatherBrief ? ` · ${life.ambient.weatherBrief}` : '';
  hudStatusEl.textContent = `${life.nowLabel || ''} · ${stateLabel}${wBrief}`;
  if (life.mood) {
    hudMoodEl.textContent = `「${life.mood}」`;
    hudMoodEl.hidden = false;
  } else {
    hudMoodEl.hidden = true;
  }
}

function updateDockActive() {
  for (const btn of quickDockEl.querySelectorAll('.dock-btn')) {
    btn.classList.toggle('is-active', !editMode && btn.dataset.item === activeDrawerItemId);
  }
}

/* ──────────────── 抽屉渲染（各家具对应板块） ──────────────── */

function renderDiarySection(body) {
  const life = snapshot?.life || {};
  const diary = snapshot?.diary || {};

  if (life.thought) {
    const tCard = makeCard('书桌便签 · 心事', life.thoughtAgo || '刚刚');
    tCard.append(el('p', 'd-quote', life.thought));
    body.append(tCard);
  }

  const card = makeCard('每日内心日记', `${Number(diary.total) || 0} 篇`);
  const items = Array.isArray(diary.items) ? diary.items : [];
  if (!items.length) {
    card.append(el('p', 'drawer-sub', '还没读到日记存档，每日写下的日记会收在这里。'));
    body.append(card);
    return;
  }

  const search = el('input', 'd-search');
  search.type = 'search';
  search.placeholder = '按日期或关键词翻日记…';
  search.value = diaryFilter;
  card.append(search);

  const nav = el('div', 'diary-nav');
  const prevBtn = el('button', 'hud-btn', '← 上一篇');
  const countSpan = el('span', '');
  const nextBtn = el('button', 'hud-btn', '下一篇 →');
  nav.append(prevBtn, countSpan, nextBtn);
  card.append(nav);

  const metaLine = el('div', 'drawer-sub');
  const textBody = el('p', 'diary-full');
  card.append(metaLine, textBody);

  const renderEntry = () => {
    const q = diaryFilter.trim().toLowerCase();
    const filtered = q
      ? items.filter((it) => it.text.toLowerCase().includes(q) || it.dateKey.includes(q))
      : items;
    if (!filtered.length) {
      countSpan.textContent = '0 / 0';
      metaLine.textContent = '没有匹配的日记';
      textBody.textContent = '换个关键词试试看。';
      prevBtn.disabled = true;
      nextBtn.disabled = true;
      return;
    }
    if (diaryIndex >= filtered.length) diaryIndex = 0;
    if (diaryIndex < 0) diaryIndex = filtered.length - 1;
    const entry = filtered[diaryIndex];
    countSpan.textContent = `${diaryIndex + 1} / ${filtered.length}`;
    metaLine.textContent = `${entry.fullDate} · ${entry.chars} 字`;
    textBody.textContent = entry.text;
    prevBtn.disabled = filtered.length <= 1;
    nextBtn.disabled = filtered.length <= 1;
  };

  search.addEventListener('input', () => {
    diaryFilter = search.value;
    diaryIndex = 0;
    renderEntry();
  });
  prevBtn.addEventListener('click', () => { diaryIndex -= 1; renderEntry(); });
  nextBtn.addEventListener('click', () => { diaryIndex += 1; renderEntry(); });
  renderEntry();
  body.append(card);
}

function renderCalendarSection(body) {
  const life = snapshot?.life || {};
  const cert = snapshot?.cert || {};
  const ambient = life?.ambient || null;

  if (ambient && (ambient.weatherLine || ambient.calendarTag || ambient.tempRange || ambient.warningText)) {
    const aCard = makeCard(
      '今日天气与历法',
      ambient.updatedAgo ? `更新于 ${ambient.updatedAgo}` : (life.dayKey || '今天'),
      ambient.warningText ? 'warn' : ''
    );
    const aRows = [];
    if (ambient.weatherLine) aRows.push(['实况天气', ambient.weatherLine]);
    if (ambient.tempRange) aRows.push(['今日气温', ambient.tempRange]);
    if (ambient.warningText) aRows.push(['气象预警', ambient.warningText]);
    if (ambient.calendarTag) aRows.push(['历法节律', ambient.calendarTag]);
    aCard.append(makeKv(aRows));
    body.append(aCard);
  }

  const certCard = makeCard(
    '双子星纪念相框',
    cert.hidden ? '已隐藏' : (cert.certified ? (cert.title || '已认下') : '未落档'),
    cert.certified && !cert.hidden ? 'good' : ''
  );
  if (cert.hidden) {
    certCard.append(el('p', 'drawer-sub', '当前伴侣信息已按隐私设置隐藏，可在「伴侣认证」插件里调整。'));
  } else if (cert.certified) {
    const rows = [
      ['认证称号', cert.title || '—'],
      ['认下日期', cert.sinceDate || '—'],
      ['并肩天数', cert.daysTogether ? `第 ${cert.daysTogether} 天` : '—'],
    ];
    if (cert.vow) rows.push(['心底的话', cert.vow]);
    certCard.append(makeKv(rows));
  } else {
    certCard.append(el('p', 'drawer-sub', '还没在伴侣认证里落档。'));
  }
  body.append(certCard);

  const ongoing = Array.isArray(life.ongoing) ? life.ongoing : [];
  if (ongoing.length) {
    const oCard = makeCard('手头在延续的事', `${ongoing.length} 件`);
    const ul = el('ul', 'd-list');
    for (const s of ongoing) ul.append(el('li', '', s));
    oCard.append(ul);
    body.append(oCard);
  }

  const events = Array.isArray(life.events) ? life.events : [];
  const eCard = makeCard('今日生活挂历', life.dayKey || '今天');
  if (!events.length) {
    eCard.append(el('p', 'drawer-sub', '今天的生活安排还没有生成，下一次醒来后会更新。'));
  } else {
    const ul = el('ul', 'd-list');
    for (const ev of events) {
      const li = el('li', ev.done ? 'is-done' : '');
      li.append(el('span', 'd-time', ev.time || '--:--'), el('span', '', ev.what || ''));
      ul.append(li);
    }
    eCard.append(ul);
  }
  body.append(eCard);
}

function renderBooksSection(body) {
  const mem = snapshot?.memories || {};
  const books = snapshot?.books || {};

  const tabs = el('div', 'sub-tabs');
  const tabStars = el('button', `sub-tab${booksTab === 'stars' ? ' is-active' : ''}`, `★ 长期精华 (${mem.totalStars || 0})`);
  const tabLib = el('button', `sub-tab${booksTab === 'library' ? ' is-active' : ''}`, `资料书架 (${books.total || 0})`);
  const tabKb = el('button', `sub-tab${booksTab === 'knowledge' ? ' is-active' : ''}`, `笔记词条 (${mem.knowledgeCount || 0})`);
  tabs.append(tabStars, tabLib, tabKb);
  body.append(tabs);

  const listWrap = el('div', '');
  listWrap.style.display = 'flex';
  listWrap.style.flexDirection = 'column';
  listWrap.style.gap = '10px';
  body.append(listWrap);

  const paintTab = () => {
    listWrap.replaceChildren();
    const curMem = snapshot?.memories || {};
    tabStars.textContent = `★ 长期精华 (${curMem.totalStars || 0})`;
    tabKb.textContent = `笔记词条 (${curMem.knowledgeCount || 0})`;
    tabStars.classList.toggle('is-active', booksTab === 'stars');
    tabLib.classList.toggle('is-active', booksTab === 'library');
    tabKb.classList.toggle('is-active', booksTab === 'knowledge');

    if (booksTab === 'stars') {
      const stars = Array.isArray(curMem.stars) ? curMem.stars : [];
      const archived = Array.isArray(curMem.archivedStars) ? curMem.archivedStars : [];
      const policy = curMem.starPolicy || {};

      const subbar = el('div', 'star-subbar');
      const pills = el('div', 'star-pill-group');
      const btnActive = el('button', `star-pill${starView === 'active' ? ' is-active' : ''}`, `★ 置顶精华 (${stars.length})`);
      btnActive.type = 'button';
      btnActive.addEventListener('click', () => { starView = 'active'; confirmDeleteStarKey = null; paintTab(); });
      const btnArch = el('button', `star-pill${starView === 'archived' ? ' is-active' : ''}`, `已退星归档 (${archived.length})`);
      btnArch.type = 'button';
      btnArch.addEventListener('click', () => { starView = 'archived'; confirmDeleteStarKey = null; paintTab(); });
      pills.append(btnActive, btnArch);

      const tidyBtn = el('button', 'kb-btn', starBusy ? '整理中…' : '✨ 立即整理一次');
      tidyBtn.type = 'button';
      tidyBtn.disabled = starBusy;
      tidyBtn.addEventListener('click', () => { void runStarTidy(); });
      subbar.append(pills, tidyBtn);
      listWrap.append(subbar);

      const policyHint = policy.decayEnabled !== false
        ? `自动淡忘：近况 ${policy.recentDays || 10} 天 / 其它 ${policy.otherDays || 30} 天无提及自动退星归档（永不真删）；「答应」与手动 🔒 锁定条目永久置顶。`
        : '自动退星已关闭，仅手动或定期整理调整置顶精华。';
      listWrap.append(el('div', 'kb-count-hint', policyHint));

      const items = starView === 'archived' ? archived : stars;
      if (!items.length) {
        listWrap.append(el('p', 'drawer-sub', starView === 'archived'
          ? '还没有退星归档的条目。自动淡忘或手动退星的记忆会收在这里，随时可重新置顶。'
          : '记忆簿里还没有标记 ★ 的长期精华条目。'));
        return;
      }

      const ul = el('ul', 'd-list');
      for (const s of items.slice(0, 60)) {
        const li = el('li', 'kb-item');
        const head = el('div', 'kb-item-head');
        const metaWrap = el('div', 'star-meta-row');
        metaWrap.append(el('span', 'drawer-sub', `${s.dateKey} · ${s.who}（${s.chatType} · ${s.kind}）`));
        if (starView === 'active') {
          if (s.starLocked) {
            metaWrap.append(el('span', 'star-badge star-badge-locked', '🔒 已锁定'));
          } else if (s.kind === '答应') {
            metaWrap.append(el('span', 'star-badge star-badge-locked', '永不淡忘'));
          } else if (typeof s.daysLeft === 'number') {
            metaWrap.append(el('span', `star-badge${s.daysLeft <= 2 ? ' star-badge-warn' : ''}`,
              s.daysLeft === 0 ? '待自动退星' : `约 ${s.daysLeft} 天后退星`));
          }
        } else {
          metaWrap.append(el('span', 'star-badge', s.demoteReason || '已退星归档'));
        }
        head.append(metaWrap);

        const actions = el('div', 'kb-actions');
        if (confirmDeleteStarKey === s.key) {
          const confirmBtn = el('button', 'kb-btn kb-btn-danger', '确认删除');
          confirmBtn.type = 'button';
          confirmBtn.disabled = starBusy;
          confirmBtn.addEventListener('click', () => { void deleteStarEntry(s); });

          const cancelBtn = el('button', 'kb-btn', '取消');
          cancelBtn.type = 'button';
          cancelBtn.disabled = starBusy;
          cancelBtn.addEventListener('click', () => {
            confirmDeleteStarKey = null;
            paintTab();
          });
          actions.append(confirmBtn, cancelBtn);
        } else {
          if (starView === 'active') {
            const lockBtn = el('button', 'kb-btn', s.starLocked ? '🔓 解锁' : '🔒 锁定');
            lockBtn.type = 'button';
            lockBtn.disabled = starBusy;
            lockBtn.addEventListener('click', () => { void mutateStarItem('starLock', s); });

            const demoteBtn = el('button', 'kb-btn', '☆ 退星');
            demoteBtn.type = 'button';
            demoteBtn.disabled = starBusy;
            demoteBtn.addEventListener('click', () => { void mutateStarItem('starToggle', s, { star: false }); });
            actions.append(lockBtn, demoteBtn);
          } else {
            const restoreBtn = el('button', 'kb-btn', '★ 重新置顶');
            restoreBtn.type = 'button';
            restoreBtn.disabled = starBusy;
            restoreBtn.addEventListener('click', () => { void mutateStarItem('starToggle', s, { star: true }); });
            actions.append(restoreBtn);
          }

          const editBtn = el('button', 'kb-btn', '编辑');
          editBtn.type = 'button';
          editBtn.disabled = starBusy;
          editBtn.addEventListener('click', () => { openStarModal(s); });

          const delBtn = el('button', 'kb-btn', '删除');
          delBtn.type = 'button';
          delBtn.disabled = starBusy;
          delBtn.addEventListener('click', () => {
            confirmDeleteStarKey = s.key;
            paintTab();
          });
          actions.append(editBtn, delBtn);
        }
        head.append(actions);
        li.append(head, el('div', 'kb-answer', s.text));
        ul.append(li);
      }
      listWrap.append(ul);
    } else if (booksTab === 'library') {
      const items = Array.isArray(books.items) ? books.items : [];
      if (!items.length) {
        listWrap.append(el('p', 'drawer-sub', 'kb-library 书架里还没有放资料文件。'));
        return;
      }
      const grouped = new Map();
      for (const item of items) {
        if (!grouped.has(item.category)) grouped.set(item.category, []);
        grouped.get(item.category).push(item);
      }
      for (const [cat, arr] of grouped.entries()) {
        const card = makeCard(cat, `${arr.length} 份`);
        const ul = el('ul', 'd-list');
        for (const f of arr) {
          const li = el('li', '');
          li.append(el('strong', '', f.title), el('div', 'drawer-sub', `${f.ext} · ${formatBytes(f.size)}`));
          ul.append(li);
        }
        card.append(ul);
        listWrap.append(card);
      }
    } else {
      const allItems = Array.isArray(curMem.knowledge) ? curMem.knowledge : [];
      if (!allItems.length) {
        listWrap.append(el('p', 'drawer-sub', '还没有保存的笔记词条。'));
        return;
      }

      const toolbar = el('div', 'kb-toolbar');
      const searchInput = el('input', 'd-search');
      searchInput.type = 'search';
      searchInput.placeholder = '搜索笔记标题或结论内容…';
      searchInput.value = kbFilter;
      const countHint = el('div', 'kb-count-hint');
      toolbar.append(searchInput, countHint);
      listWrap.append(toolbar);

      const listArea = el('div', '');
      listWrap.append(listArea);

      const paintKbList = () => {
        listArea.replaceChildren();
        const kw = kbFilter.trim().toLowerCase();
        const filtered = kw
          ? allItems.filter((k) => `${k.question || ''} ${k.answer || ''}`.toLowerCase().includes(kw))
          : allItems;
        countHint.textContent = kw
          ? `匹配 ${filtered.length} / 共 ${allItems.length} 条（可编辑或删除）`
          : `共 ${allItems.length} 条（点击右侧按钮可编辑或删除）`;

        if (!filtered.length) {
          listArea.append(el('p', 'drawer-sub', '没有匹配该关键词的笔记词条。'));
          return;
        }

        const ul = el('ul', 'd-list');
        for (const k of filtered) {
          const li = el('li', 'kb-item');
          const head = el('div', 'kb-item-head');
          head.append(el('strong', '', k.question || '未命名笔记'));

          const actions = el('div', 'kb-actions');
          if (confirmDeleteKbId === k.id) {
            const confirmBtn = el('button', 'kb-btn kb-btn-danger', '确认删除');
            confirmBtn.type = 'button';
            confirmBtn.disabled = kbBusy;
            confirmBtn.addEventListener('click', () => { void deleteKnowledgeEntry(k.id); });

            const cancelBtn = el('button', 'kb-btn', '取消');
            cancelBtn.type = 'button';
            cancelBtn.disabled = kbBusy;
            cancelBtn.addEventListener('click', () => {
              confirmDeleteKbId = null;
              paintKbList();
            });
            actions.append(confirmBtn, cancelBtn);
          } else {
            const editBtn = el('button', 'kb-btn', '编辑');
            editBtn.type = 'button';
            editBtn.disabled = kbBusy || !k.id;
            editBtn.addEventListener('click', () => { openKnowledgeModal(k); });

            const delBtn = el('button', 'kb-btn', '删除');
            delBtn.type = 'button';
            delBtn.disabled = kbBusy || !k.id;
            delBtn.addEventListener('click', () => {
              confirmDeleteKbId = k.id;
              paintKbList();
            });
            actions.append(editBtn, delBtn);
          }

          head.append(actions);
          li.append(head);

          const metaParts = [
            k.dateKey || '',
            Array.isArray(k.sources) && k.sources.length ? `来源 ${k.sources.length} 条` : '',
            k.star ? '★' : '',
          ].filter(Boolean);
          if (metaParts.length) li.append(el('div', 'drawer-sub', metaParts.join(' · ')));
          li.append(el('div', 'kb-answer', k.answer || ''));
          ul.append(li);
        }
        listArea.append(ul);
      };

      searchInput.addEventListener('input', () => {
        kbFilter = searchInput.value;
        confirmDeleteKbId = null;
        paintKbList();
      });

      paintKbList();
    }
  };

  starTabBtnRef = tabStars;
  kbTabBtnRef = tabKb;
  kbPaintTabRef = paintTab;
  tabStars.addEventListener('click', () => { booksTab = 'stars'; confirmDeleteKbId = null; confirmDeleteStarKey = null; paintTab(); });
  tabLib.addEventListener('click', () => { booksTab = 'library'; confirmDeleteKbId = null; confirmDeleteStarKey = null; paintTab(); });
  tabKb.addEventListener('click', () => { booksTab = 'knowledge'; confirmDeleteKbId = null; confirmDeleteStarKey = null; paintTab(); });
  paintTab();
}

function renderLifeSection(body) {
  const life = snapshot?.life || {};

  const sCard = makeCard(
    '作息与星空投影',
    life.asleep ? (life.awake ? '半夜醒着' : '睡着中') : '清醒中',
    life.asleep ? '' : 'good'
  );
  sCard.append(makeKv([
    ['当前时间', life.nowLabel || '—'],
    ['睡眠状态', life.sleepText || '—'],
    ['上次主动', life.lastProactive ? `${life.lastProactive.ago}：「${life.lastProactive.text}」` : '今天还没主动敲门'],
    ['今日主动', `${life.lastProactive?.dayCount || 0} 条`],
  ]));
  body.append(sCard);

  const lCard = makeCard('快速切换小屋氛围', workingLayout.lighting === 'auto' ? '跟随作息' : '手动固定');
  const row = el('div', 'pill-group');
  for (const [mode, label] of [['auto', '跟随作息'], ['day', '☀ 晴昼'], ['dusk', '🌆 傍晚'], ['starlight', '🌌 星空投影']]) {
    const btn = el('button', `choice-pill${workingLayout.lighting === mode ? ' is-active' : ''}`, label);
    btn.addEventListener('click', () => {
      workingLayout.lighting = mode;
      syncSceneAtmosphere();
      renderDrawerContent('life');
    });
    row.append(btn);
  }
  lCard.append(row);
  body.append(lCard);

  const logs = Array.isArray(life.recentLifeLog) ? life.recentLifeLog : [];
  if (logs.length) {
    const fCard = makeCard('近期生活碎片', `${logs.length} 条`);
    const ul = el('ul', 'd-list');
    for (const item of logs) ul.append(el('li', '', item));
    fCard.append(ul);
    body.append(fCard);
  }
}

function renderKeeperSection(body) {
  const keeper = snapshot?.keeper || {};
  const pending = Array.isArray(keeper.pending) ? keeper.pending : [];
  const groups = Array.isArray(keeper.backupGroups) ? keeper.backupGroups : [];

  const hCard = makeCard(
    '守夜巡检状态',
    pending.length ? `待观察 ${pending.length}` : '安稳运行',
    pending.length ? 'warn' : 'good'
  );
  hCard.append(makeKv([
    ['上次巡检', keeper.lastCheckAt ? `${formatTime(keeper.lastCheckAt)} · ${keeper.lastCheckResult || '无异常'}` : '未巡检'],
    ['上次备份', keeper.lastBackupAt ? formatTime(keeper.lastBackupAt) : '暂无记录'],
    ['备份总计', `${keeper.totalBackupFiles || 0} 份 · ${formatBytes(keeper.totalBackupBytes)}`],
  ]));
  body.append(hCard);

  if (pending.length) {
    const pCard = makeCard('日志异常摘要', `${pending.length} 类`, 'warn');
    const ul = el('ul', 'd-list');
    for (const p of pending.slice(0, 8)) {
      const li = el('li', '');
      li.append(el('strong', '', `[${p.level}] ${p.src} ×${p.count}`), el('div', 'drawer-sub', p.sample));
      ul.append(li);
    }
    pCard.append(ul);
    body.append(pCard);
  }

  if (groups.length) {
    const bCard = makeCard('滚动备份清单', `${groups.length} 项`);
    const ul = el('ul', 'd-list');
    for (const g of groups) {
      const li = el('li', '');
      li.append(
        el('strong', '', `${g.label}（${g.count} 份）`),
        el('div', 'drawer-sub', `${formatBytes(g.totalBytes)} · 最新：${g.latestName || '—'}`)
      );
      ul.append(li);
    }
    bCard.append(ul);
    body.append(bCard);
  }
}

async function ensureSingleSticker(id, topId) {
  if (!id || stickerImageCache.has(id)) return stickerImageCache.get(id) || '';
  const receipt = await ctx.call(TOOL_ROOM, { action: 'stickerImages', ids: [id] });
  if (!active) return '';
  const res = unwrapReceipt(receipt);
  const found = (res.images || []).find((x) => x?.id === id && x?.dataUrl);
  if (found) {
    stickerImageCache.set(found.id, found.dataUrl);
    if (found.id === topId) sceneCtrl?.setEaselImage(found.dataUrl);
    return found.dataUrl;
  }
  return '';
}

async function loadStickerThumbnailsInBatches(items, gen, onImageReady) {
  const topId = items[0]?.id || '';
  const queue = items.filter((it) => it.hasFile && !stickerImageCache.has(it.id)).map((it) => it.id);
  let batchSize = 8;

  while (queue.length > 0 && active && gen === stickerLoadGen) {
    const batch = queue.splice(0, batchSize);
    try {
      const receipt = await ctx.call(TOOL_ROOM, { action: 'stickerImages', ids: batch });
      if (!active || gen !== stickerLoadGen) return;
      const res = unwrapReceipt(receipt);
      const gotIds = new Set();
      for (const img of res.images || []) {
        if (img?.id && img?.dataUrl) {
          stickerImageCache.set(img.id, img.dataUrl);
          gotIds.add(img.id);
          if (img.id === topId) sceneCtrl?.setEaselImage(img.dataUrl);
          onImageReady?.(img.id, img.dataUrl);
        }
      }
      const leftover = batch.filter((id) => !gotIds.has(id));
      if (res.truncated && gotIds.size > 0 && leftover.length > 0) {
        queue.unshift(...leftover);
        batchSize = Math.max(2, Math.min(batchSize, gotIds.size));
      } else if (leftover.length > 0) {
        for (const missId of leftover) onImageReady?.(missId, '');
      }
    } catch (err) {
      if (!active || gen !== stickerLoadGen || staleCheck(err)) return;
      showToast(`加载表情预览失败：${err.message}`);
      return;
    }
  }
}

function openStickerModal(item, dataUrl) {
  modalTitleEl.textContent = item.desc || item.id;
  modalImgEl.src = dataUrl || '';
  modalImgEl.hidden = !dataUrl;
  modalNoteEl.textContent = `${item.pinned ? '⭐ 已置顶常驻池 · ' : ''}使用 ${item.useCount} 次${item.localNote ? ` · ${item.localNote}` : ''}`;
  stickerModalEl.hidden = false;
}

function setStickerThumbDom(box, item, dataUrl) {
  box.classList.remove('is-loading', 'is-empty');
  if (dataUrl) {
    const img = el('img', 'sticker-thumb');
    img.alt = item.desc || item.id;
    img.src = dataUrl;
    box.replaceChildren(img);
  } else {
    box.classList.add('is-empty');
    box.textContent = '暂无图片';
  }
}

function renderStickersSection(body) {
  const stickers = snapshot?.stickers || {};
  const items = Array.isArray(stickers.items) ? stickers.items : [];
  const topId = items[0]?.id || '';
  const card = makeCard('表情相框', `共 ${stickers.total || 0} 张 · 置顶 ${stickers.pinnedCount || 0}`);

  if (!items.length) {
    card.append(el('p', 'drawer-sub', '表情库里还没有收藏的表情。'));
    body.append(card);
    return;
  }

  const grid = el('div', 'sticker-grid');
  const boxById = new Map();
  const itemById = new Map();

  for (const it of items) {
    const tile = el('button', 'sticker-tile');
    tile.type = 'button';
    const thumbBox = el('div', 'sticker-thumb-box');
    const cached = stickerImageCache.get(it.id);
    if (cached) {
      setStickerThumbDom(thumbBox, it, cached);
    } else if (it.hasFile) {
      thumbBox.classList.add('is-loading');
    } else {
      setStickerThumbDom(thumbBox, it, '');
    }
    boxById.set(it.id, thumbBox);
    itemById.set(it.id, it);
    tile.append(thumbBox);
    if (it.pinned) tile.append(el('span', 'sticker-pin', '★'));
    tile.append(el('span', 'sticker-name', it.desc || it.id));
    tile.addEventListener('click', async () => {
      let src = stickerImageCache.get(it.id) || '';
      if (!src && it.hasFile) {
        try {
          src = await ensureSingleSticker(it.id, topId);
          if (src) setStickerThumbDom(thumbBox, it, src);
        } catch (err) {
          if (!staleCheck(err)) showToast(`加载表情预览失败：${err.message}`);
        }
      }
      openStickerModal(it, src);
    });
    grid.append(tile);
  }

  card.append(grid);
  body.append(card);

  const myGen = ++stickerLoadGen;
  void loadStickerThumbnailsInBatches(items, myGen, (id, dataUrl) => {
    const box = boxById.get(id);
    const it = itemById.get(id);
    if (box && it) setStickerThumbDom(box, it, dataUrl);
  });
}

function renderOverviewSection(body) {
  const life = snapshot?.life || {};
  const cert = snapshot?.cert || {};
  const card = makeCard('Glimmerisle · 小屋总览', life.dayKey || '');
  card.append(makeKv([
    ['原型风格', '浅灰蓝暗纹榻榻米 · 原木障子门 · 玻璃书柜 · 星空投影仪'],
    ['当前状态', life.sleepText || '—'],
    ['今日心情', life.mood || '—'],
    ['伴侣认证', cert.hidden ? '已隐私隐藏' : (cert.certified ? `${cert.title || '已认证'}（第 ${cert.daysTogether || 1} 天）` : '未认证')],
    ['收藏统计', `日记 ${snapshot?.diary?.total || 0} 篇 · ★记忆 ${snapshot?.memories?.totalStars || 0} 条 · 表情 ${snapshot?.stickers?.total || 0} 张`],
  ]));
  body.append(card);
}

function renderDrawerContent(section) {
  drawerBodyEl.replaceChildren();
  if (section === 'diary') renderDiarySection(drawerBodyEl);
  else if (section === 'calendar') renderCalendarSection(drawerBodyEl);
  else if (section === 'books') renderBooksSection(drawerBodyEl);
  else if (section === 'life') renderLifeSection(drawerBodyEl);
  else if (section === 'keeper') renderKeeperSection(drawerBodyEl);
  else if (section === 'stickers') renderStickersSection(drawerBodyEl);
  else renderOverviewSection(drawerBodyEl);
}

function openItemDrawer(itemId) {
  const def = CATALOG_BY_ID.get(itemId);
  if (!def) return;
  lastDrawerOpenAt = Date.now();
  activeDrawerItemId = itemId;
  selectedItemId = itemId;
  drawerTitleEl.textContent = def.label;
  drawerSubEl.textContent = def.sub;
  renderDrawerContent(def.section);
  infoDrawerEl.hidden = false;
  layoutDrawerEl.hidden = true;
  updateDockActive();
  sceneCtrl?.focusItem(itemId);
}

function closeInfoDrawer() {
  stickerLoadGen += 1;
  infoDrawerEl.hidden = true;
  activeDrawerItemId = null;
  updateDockActive();
}

/* ──────────────── 轻量布置编辑器 ──────────────── */

function renderLayoutEditor() {
  for (const btn of lightingPillsEl.querySelectorAll('.choice-pill')) {
    btn.classList.toggle('is-active', btn.dataset.lighting === workingLayout.lighting);
  }
  for (const btn of weatherPillsEl.querySelectorAll('.choice-pill')) {
    btn.classList.toggle('is-active', btn.dataset.weather === (workingLayout.weather || 'auto'));
  }
  for (const btn of palettePillsEl.querySelectorAll('.choice-pill')) {
    btn.classList.toggle('is-active', btn.dataset.palette === workingLayout.palette);
  }

  const selDef = CATALOG_BY_ID.get(selectedItemId);
  const selSpec = workingLayout.items[selectedItemId];
  layoutSelectedNameEl.textContent = selDef && selSpec
    ? `${selDef.label} (${selSpec.x}, ${selSpec.z}) · ${selSpec.rotY}°${selSpec.visible ? '' : ' · 已隐藏'}`
    : '点选家具以微调';

  layoutItemListEl.replaceChildren();
  for (const def of FURNITURE_CATALOG) {
    const spec = workingLayout.items[def.id];
    const row = el('button', `layout-item-row${def.id === selectedItemId ? ' is-selected' : ''}`);
    row.type = 'button';
    row.append(
      el('span', '', def.label),
      el('small', '', spec?.visible === false ? '已隐藏' : `${spec?.x ?? 0}, ${spec?.z ?? 0} · ${spec?.rotY ?? 0}°`)
    );
    row.addEventListener('click', () => {
      selectedItemId = def.id;
      sceneCtrl?.selectItem(def.id);
      renderLayoutEditor();
    });
    layoutItemListEl.append(row);
  }
}

function refreshHudHint() {
  if (!hudHintEl) return;
  if (roamMode) {
    hudHintEl.textContent = '拖动转头 · WASD 移动 · Q/E 升降 · Shift 慢速 · 滚轮前后 · Esc 退出';
  } else if (editMode) {
    hudHintEl.textContent = '拖拽选中家具换位 · 右键平移视角 · 滚轮缩放';
  } else {
    hudHintEl.textContent = '左键旋转 · 右键平移 · 滚轮贴近 · 双击聚焦 · 点击家具查看';
  }
}

function syncRoamUi(isRoam) {
  roamMode = Boolean(isRoam);
  roomAppEl?.classList.toggle('is-roam', roamMode);
  if (btnRoam) {
    btnRoam.setAttribute('aria-pressed', roamMode ? 'true' : 'false');
    btnRoam.textContent = roamMode ? '退出漫游' : '自由漫游';
  }
  if (roamMode) {
    closeInfoDrawer();
    if (editMode) setEditMode(false);
    hoverTipEl.hidden = true;
  }
  refreshHudHint();
}

function setEditMode(on) {
  editMode = Boolean(on);
  if (editMode && roamMode) {
    sceneCtrl?.setCameraMode('orbit');
  }
  btnLayout.setAttribute('aria-pressed', editMode ? 'true' : 'false');
  layoutDrawerEl.hidden = !editMode;
  if (editMode) {
    infoDrawerEl.hidden = true;
    activeDrawerItemId = null;
    sceneCtrl?.selectItem(selectedItemId);
    renderLayoutEditor();
  }
  sceneCtrl?.setEditMode(editMode);
  updateDockActive();
  refreshHudHint();
}

/* ──────────────── 数据刷新与事件绑定 ──────────────── */

async function loadSnapshot({ quiet = false } = {}) {
  btnRefresh.disabled = true;
  try {
    const receipt = await ctx.call(TOOL_ROOM, { action: 'snapshot' });
    if (!active) return;
    const data = unwrapReceipt(receipt);
    snapshot = data;
    workingLayout = mergeSavedLayout(data.layout, data.settings);
    updateHudHeader();
    syncSceneAtmosphere();
    if (editMode) renderLayoutEditor();
    else if (!infoDrawerEl.hidden && activeDrawerItemId) {
      const def = CATALOG_BY_ID.get(activeDrawerItemId);
      if (def) renderDrawerContent(def.section);
    }
    const topSticker = data.stickers?.items?.[0];
    if (topSticker?.hasFile) {
      void ensureSingleSticker(topSticker.id, topSticker.id).catch(() => {});
    }
    if (!quiet) showToast('已同步小屋最新状态');
  } catch (err) {
    if (!active || staleCheck(err)) return;
    hudStatusEl.textContent = `状态同步失败：${err.message}`;
    showToast(`同步失败：${err.message}`);
  } finally {
    if (active) btnRefresh.disabled = false;
  }
}

stageEl.addEventListener('pointermove', (e) => {
  mouseX = e.clientX;
  mouseY = e.clientY;
  if (!hoverTipEl.hidden) {
    hoverTipEl.style.left = `${Math.min(window.innerWidth - 250, mouseX + 14)}px`;
    hoverTipEl.style.top = `${Math.max(56, mouseY - 46)}px`;
  }
});

btnLightCycle.addEventListener('click', () => {
  const order = ['auto', 'day', 'dusk', 'starlight'];
  const next = order[(order.indexOf(workingLayout.lighting) + 1) % order.length];
  workingLayout.lighting = next;
  syncSceneAtmosphere();
  if (editMode) renderLayoutEditor();
  if (!infoDrawerEl.hidden && activeDrawerItemId === 'projector') renderDrawerContent('life');
});

btnRefresh.addEventListener('click', () => { void loadSnapshot(); });
btnRoam?.addEventListener('click', () => {
  sceneCtrl?.setCameraMode(roamMode ? 'orbit' : 'roam');
});
btnResetView.addEventListener('click', () => { sceneCtrl?.resetView(); });
btnLayout.addEventListener('click', () => { setEditMode(!editMode); });
layoutCloseBtn.addEventListener('click', () => { setEditMode(false); });
drawerCloseBtn.addEventListener('click', closeInfoDrawer);

for (const btn of quickDockEl.querySelectorAll('.dock-btn')) {
  btn.addEventListener('click', () => {
    if (editMode) setEditMode(false);
    openItemDrawer(btn.dataset.item);
  });
}

lightingPillsEl.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-lighting]');
  if (!btn) return;
  workingLayout.lighting = btn.dataset.lighting;
  syncSceneAtmosphere();
  renderLayoutEditor();
});

weatherPillsEl.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-weather]');
  if (!btn) return;
  workingLayout.weather = btn.dataset.weather;
  syncSceneAtmosphere();
  renderLayoutEditor();
});

palettePillsEl.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-palette]');
  if (!btn) return;
  workingLayout.palette = btn.dataset.palette;
  syncSceneAtmosphere();
  renderLayoutEditor();
});

for (const btn of document.querySelectorAll('.nudge-btn')) {
  btn.addEventListener('click', () => {
    const spec = workingLayout.items[selectedItemId];
    if (!spec) return;
    const dx = Number(btn.dataset.dx) || 0;
    const dz = Number(btn.dataset.dz) || 0;
    spec.x = Math.max(-4.95, Math.min(4.8, Math.round((spec.x + dx) * 100) / 100));
    spec.z = Math.max(-4.96, Math.min(4.8, Math.round((spec.z + dz) * 100) / 100));
    sceneCtrl?.applyLayout(workingLayout.items);
    renderLayoutEditor();
  });
}

btnRotateItem.addEventListener('click', () => {
  const spec = workingLayout.items[selectedItemId];
  if (!spec) return;
  spec.rotY = (spec.rotY + 90) % 360;
  sceneCtrl?.applyLayout(workingLayout.items);
  renderLayoutEditor();
});

btnToggleItem.addEventListener('click', () => {
  const spec = workingLayout.items[selectedItemId];
  if (!spec) return;
  spec.visible = !spec.visible;
  sceneCtrl?.applyLayout(workingLayout.items);
  renderLayoutEditor();
});

btnLayoutSave.addEventListener('click', async () => {
  btnLayoutSave.disabled = true;
  try {
    const receipt = await ctx.call(TOOL_ROOM, { action: 'saveLayout', layout: workingLayout });
    if (!active) return;
    const res = unwrapReceipt(receipt);
    if (res.layout) workingLayout = mergeSavedLayout(res.layout, snapshot?.settings);
    syncSceneAtmosphere();
    showToast('小屋布置已保存到本地');
  } catch (err) {
    if (!staleCheck(err)) showToast(`保存失败：${err.message}`);
  } finally {
    if (active) btnLayoutSave.disabled = false;
  }
});

btnLayoutReset.addEventListener('click', async () => {
  btnLayoutReset.disabled = true;
  try {
    const receipt = await ctx.call(TOOL_ROOM, { action: 'resetLayout' });
    if (!active) return;
    unwrapReceipt(receipt);
    workingLayout = mergeSavedLayout(null, snapshot?.settings);
    syncSceneAtmosphere();
    renderLayoutEditor();
    showToast('已恢复默认和室布置');
  } catch (err) {
    if (!staleCheck(err)) showToast(`恢复失败：${err.message}`);
  } finally {
    if (active) btnLayoutReset.disabled = false;
  }
});

function updateKbCount() {
  kbEditCountEl.textContent = `${kbEditAnswerEl.value.length} / 400`;
}

function openKnowledgeModal(item) {
  if (!item || !item.id) return;
  editingKbId = item.id;
  confirmDeleteKbId = null;
  kbEditQuestionEl.value = item.question || '';
  kbEditAnswerEl.value = item.answer || '';
  updateKbCount();
  knowledgeModalEl.hidden = false;
  kbEditQuestionEl.focus();
}

function closeKnowledgeModal() {
  editingKbId = null;
  knowledgeModalEl.hidden = true;
}

async function saveKnowledgeEntry() {
  if (!editingKbId || kbBusy) return;
  const question = kbEditQuestionEl.value.trim();
  const answer = kbEditAnswerEl.value.trim();
  if (!question) {
    showToast('标题不能为空');
    kbEditQuestionEl.focus();
    return;
  }
  if (!answer) {
    showToast('结论内容不能为空');
    kbEditAnswerEl.focus();
    return;
  }
  kbBusy = true;
  kbEditSaveBtn.disabled = true;
  kbEditCancelBtn.disabled = true;
  try {
    const receipt = await ctx.call(TOOL_ROOM, {
      action: 'updateKnowledge',
      id: editingKbId,
      question,
      answer,
    });
    if (!active) return;
    const res = unwrapReceipt(receipt);
    if (res.memories && snapshot) {
      snapshot.memories = res.memories;
      if (kbTabBtnRef) kbTabBtnRef.textContent = `笔记词条 (${res.memories.knowledgeCount || 0})`;
    }
    closeKnowledgeModal();
    if (!infoDrawerEl.hidden && activeDrawerItemId === 'bookshelf' && kbPaintTabRef) {
      kbPaintTabRef();
    }
    showToast('已更新笔记词条');
  } catch (err) {
    if (!staleCheck(err)) showToast(`保存失败：${err.message}`);
  } finally {
    kbBusy = false;
    if (active) {
      kbEditSaveBtn.disabled = false;
      kbEditCancelBtn.disabled = false;
    }
  }
}

async function deleteKnowledgeEntry(id) {
  if (!id || kbBusy) return;
  kbBusy = true;
  if (!infoDrawerEl.hidden && activeDrawerItemId === 'bookshelf' && kbPaintTabRef) {
    kbPaintTabRef();
  }
  try {
    const receipt = await ctx.call(TOOL_ROOM, { action: 'deleteKnowledge', id });
    if (!active) return;
    const res = unwrapReceipt(receipt);
    confirmDeleteKbId = null;
    if (res.memories && snapshot) {
      snapshot.memories = res.memories;
      if (kbTabBtnRef) kbTabBtnRef.textContent = `笔记词条 (${res.memories.knowledgeCount || 0})`;
    }
    showToast('已删除笔记词条');
  } catch (err) {
    if (!staleCheck(err)) showToast(`删除失败：${err.message}`);
  } finally {
    kbBusy = false;
    if (active && !infoDrawerEl.hidden && activeDrawerItemId === 'bookshelf' && kbPaintTabRef) {
      kbPaintTabRef();
    }
  }
}

modalCloseBtn.addEventListener('click', () => { stickerModalEl.hidden = true; });
stickerModalEl.addEventListener('click', (e) => {
  if (e.target === stickerModalEl) stickerModalEl.hidden = true;
});

kbModalCloseBtn.addEventListener('click', closeKnowledgeModal);
kbEditCancelBtn.addEventListener('click', closeKnowledgeModal);
knowledgeModalEl.addEventListener('click', (e) => {
  if (e.target === knowledgeModalEl && !kbBusy) closeKnowledgeModal();
});
kbEditAnswerEl.addEventListener('input', updateKbCount);
kbEditSaveBtn.addEventListener('click', () => { void saveKnowledgeEntry(); });

function updateStarCount() {
  starEditCountEl.textContent = `${starEditTextEl.value.length} / 300`;
}

function openStarModal(item) {
  if (!item || !item.key) return;
  editingStarItem = item;
  confirmDeleteStarKey = null;
  const kindOpts = ['做的事', '答应', '偏好', '近况', '梗'];
  starEditKindEl.value = kindOpts.includes(item.kind) ? item.kind : '近况';
  starEditTextEl.value = item.text || '';
  updateStarCount();
  starModalEl.hidden = false;
  starEditTextEl.focus();
}

function closeStarModal() {
  editingStarItem = null;
  starModalEl.hidden = true;
}

function applyMemoriesUpdate(memories) {
  if (!memories || !snapshot) return;
  snapshot.memories = memories;
  if (starTabBtnRef) starTabBtnRef.textContent = `★ 长期精华 (${memories.totalStars || 0})`;
  if (kbTabBtnRef) kbTabBtnRef.textContent = `笔记词条 (${memories.knowledgeCount || 0})`;
  if (!infoDrawerEl.hidden && activeDrawerItemId === 'bookshelf' && kbPaintTabRef) {
    kbPaintTabRef();
  }
}

async function mutateStarItem(action, item, extra = {}) {
  if (!item || starBusy) return;
  starBusy = true;
  if (!infoDrawerEl.hidden && activeDrawerItemId === 'bookshelf' && kbPaintTabRef) kbPaintTabRef();
  try {
    const receipt = await ctx.call(TOOL_ROOM, {
      action,
      id: item.id || '',
      key: item.key || '',
      chatKey: item.chatKey || '',
      memberId: item.memberId || '',
      ts: item.ts || 0,
      ...extra,
    });
    if (!active) return;
    const res = unwrapReceipt(receipt);
    applyMemoriesUpdate(res.memories);
    if (action === 'starLock') showToast(item.starLocked ? '已解除锁定' : '已锁定为永久置顶');
    else if (action === 'starToggle') showToast(extra.star ? '已重新置顶 ★' : '已退星收进归档');
  } catch (err) {
    if (!staleCheck(err)) showToast(`操作失败：${err.message}`);
  } finally {
    starBusy = false;
    if (active && !infoDrawerEl.hidden && activeDrawerItemId === 'bookshelf' && kbPaintTabRef) {
      kbPaintTabRef();
    }
  }
}

async function saveStarEntry() {
  if (!editingStarItem || starBusy) return;
  const text = starEditTextEl.value.trim();
  const kind = starEditKindEl.value;
  if (!text) {
    showToast('记忆内容不能为空');
    starEditTextEl.focus();
    return;
  }
  starBusy = true;
  starEditSaveBtn.disabled = true;
  starEditCancelBtn.disabled = true;
  try {
    const receipt = await ctx.call(TOOL_ROOM, {
      action: 'starUpdate',
      id: editingStarItem.id || '',
      key: editingStarItem.key || '',
      chatKey: editingStarItem.chatKey || '',
      memberId: editingStarItem.memberId || '',
      ts: editingStarItem.ts || 0,
      kind,
      text,
    });
    if (!active) return;
    const res = unwrapReceipt(receipt);
    closeStarModal();
    applyMemoriesUpdate(res.memories);
    showToast('已更新长期精华');
  } catch (err) {
    if (!staleCheck(err)) showToast(`保存失败：${err.message}`);
  } finally {
    starBusy = false;
    if (active) {
      starEditSaveBtn.disabled = false;
      starEditCancelBtn.disabled = false;
    }
  }
}

async function deleteStarEntry(item) {
  if (!item || starBusy) return;
  starBusy = true;
  if (!infoDrawerEl.hidden && activeDrawerItemId === 'bookshelf' && kbPaintTabRef) kbPaintTabRef();
  try {
    const receipt = await ctx.call(TOOL_ROOM, {
      action: 'starDelete',
      id: item.id || '',
      key: item.key || '',
      chatKey: item.chatKey || '',
      memberId: item.memberId || '',
      ts: item.ts || 0,
    });
    if (!active) return;
    const res = unwrapReceipt(receipt);
    confirmDeleteStarKey = null;
    applyMemoriesUpdate(res.memories);
    showToast('已永久删除该记忆条目');
  } catch (err) {
    if (!staleCheck(err)) showToast(`删除失败：${err.message}`);
  } finally {
    starBusy = false;
    if (active && !infoDrawerEl.hidden && activeDrawerItemId === 'bookshelf' && kbPaintTabRef) {
      kbPaintTabRef();
    }
  }
}

async function runStarTidy() {
  if (starBusy) return;
  starBusy = true;
  if (!infoDrawerEl.hidden && activeDrawerItemId === 'bookshelf' && kbPaintTabRef) kbPaintTabRef();
  try {
    const receipt = await ctx.call(TOOL_ROOM, { action: 'starTidy' });
    if (!active) return;
    const res = unwrapReceipt(receipt);
    applyMemoriesUpdate(res.memories);
    showToast(res.message || '整理完成');
  } catch (err) {
    if (!staleCheck(err)) showToast(`整理失败：${err.message}`);
  } finally {
    starBusy = false;
    if (active && !infoDrawerEl.hidden && activeDrawerItemId === 'bookshelf' && kbPaintTabRef) {
      kbPaintTabRef();
    }
  }
}

starModalCloseBtn.addEventListener('click', closeStarModal);
starEditCancelBtn.addEventListener('click', closeStarModal);
starModalEl.addEventListener('click', (e) => {
  if (e.target === starModalEl && !starBusy) closeStarModal();
});
starEditTextEl.addEventListener('input', updateStarCount);
starEditSaveBtn.addEventListener('click', () => { void saveStarEntry(); });

try {
  sceneCtrl = createRoomScene(stageEl, {
    initialPalette: workingLayout.palette,
    onSelectItem(itemId) {
      if (editMode) {
        selectedItemId = itemId;
        renderLayoutEditor();
      } else {
        openItemDrawer(itemId);
      }
    },
    onHoverItem(itemId) {
      if (!itemId) {
        hoverTipEl.hidden = true;
        return;
      }
      const def = CATALOG_BY_ID.get(itemId);
      if (!def) {
        hoverTipEl.hidden = true;
        return;
      }
      hoverTipTitleEl.textContent = def.label;
      hoverTipSubEl.textContent = editMode ? '按住拖动移动位置 · 点击选中微调' : def.sub;
      hoverTipEl.style.left = `${Math.min(window.innerWidth - 250, mouseX + 14)}px`;
      hoverTipEl.style.top = `${Math.max(56, mouseY - 46)}px`;
      hoverTipEl.hidden = false;
    },
    onMoveItem(itemId, x, z) {
      const spec = workingLayout.items[itemId];
      if (!spec) return;
      spec.x = x;
      spec.z = z;
      if (editMode) renderLayoutEditor();
    },
    onCameraModeChange(mode) {
      syncRoamUi(mode === 'roam');
    },
    onFocusPoint() {
      if (!infoDrawerEl.hidden && Date.now() - lastDrawerOpenAt < 450) {
        closeInfoDrawer();
      }
    },
    isKeyboardBlocked() {
      return !stickerModalEl.hidden || !knowledgeModalEl.hidden || !starModalEl.hidden;
    },
  });
} catch (err) {
  fallbackEl.hidden = false;
  fallbackReasonEl.textContent = err?.message || '无法创建 3D 场景';
}

window.addEventListener('pagehide', () => {
  active = false;
  clearTimeout(toastTimer);
  sceneCtrl?.dispose();
  sceneCtrl = null;
}, { once: true });

await loadSnapshot({ quiet: true });
await contentReady();
