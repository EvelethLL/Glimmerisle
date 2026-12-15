import { ctx, contentReady } from '/panels/panel-client.js';
import '/panels/theme.js';

const TOOL_STATUS = 'her-life__status';

const metaLineEl = document.querySelector('#meta-line');
const statusPillEl = document.querySelector('#status-pill');
const refreshBtn = document.querySelector('#refresh');
const bannerEl = document.querySelector('#banner');

const mLifeMain = document.querySelector('#m-life-main');
const mLifeSub = document.querySelector('#m-life-sub');
const mCertMain = document.querySelector('#m-cert-main');
const mCertSub = document.querySelector('#m-cert-sub');
const mDiaryMain = document.querySelector('#m-diary-main');
const mDiarySub = document.querySelector('#m-diary-sub');
const mKeeperMain = document.querySelector('#m-keeper-main');
const mKeeperSub = document.querySelector('#m-keeper-sub');

const tabButtons = [...document.querySelectorAll('[role="tab"][data-tab]')];
const panes = {
  overview: document.querySelector('#pane-overview'),
  diary: document.querySelector('#pane-diary'),
  keeper: document.querySelector('#pane-keeper'),
};

const lifeDayTag = document.querySelector('#life-day-tag');
const lifeDl = document.querySelector('#life-dl');
const lifeEventsEl = document.querySelector('#life-events');
const lifeThoughtWrap = document.querySelector('#life-thought-wrap');
const lifeThoughtAgo = document.querySelector('#life-thought-ago');
const lifeThoughtEl = document.querySelector('#life-thought');
const lifeLogCard = document.querySelector('#life-log-card');
const lifeLogList = document.querySelector('#life-log-list');

const certBadge = document.querySelector('#cert-badge');
const certDl = document.querySelector('#cert-dl');
const certHint = document.querySelector('#cert-hint');

const latestDiaryMeta = document.querySelector('#latest-diary-meta');
const latestDiaryText = document.querySelector('#latest-diary-text');
const keeperSummaryDl = document.querySelector('#keeper-summary-dl');

const diaryCountTag = document.querySelector('#diary-count-tag');
const diarySearchInput = document.querySelector('#diary-search');
const diaryListEl = document.querySelector('#diary-list');
const readerDateEl = document.querySelector('#reader-date');
const readerSubEl = document.querySelector('#reader-sub');
const readerBodyEl = document.querySelector('#reader-body');
const diaryPrevBtn = document.querySelector('#diary-prev');
const diaryNextBtn = document.querySelector('#diary-next');

const keeperHealthTag = document.querySelector('#keeper-health-tag');
const keeperCheckDl = document.querySelector('#keeper-check-dl');
const keeperPendingTag = document.querySelector('#keeper-pending-tag');
const keeperPendingEmpty = document.querySelector('#keeper-pending-empty');
const keeperPendingList = document.querySelector('#keeper-pending-list');
const keeperBackupTag = document.querySelector('#keeper-backup-tag');
const keeperBackupEmpty = document.querySelector('#keeper-backup-empty');
const keeperBackupsEl = document.querySelector('#keeper-backups');

let active = true;
let activeTab = 'overview';
let payload = null;
let selectedDiaryId = null;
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
  if (n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTime(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '—';
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return '—';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function formatDateOnly(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '—';
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return '—';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function setDlRows(dlEl, rows) {
  dlEl.replaceChildren();
  for (const [label, value] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = label;
    const dd = document.createElement('dd');
    dd.textContent = value || '—';
    dlEl.append(dt, dd);
  }
}

function switchTab(tabName) {
  if (!panes[tabName]) return;
  activeTab = tabName;
  for (const btn of tabButtons) {
    const on = btn.dataset.tab === tabName;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-selected', on ? 'true' : 'false');
  }
  for (const [k, el] of Object.entries(panes)) {
    el.hidden = k !== tabName;
  }
}

function renderMetrics(data) {
  const life = data.life || {};
  const cert = data.cert || {};
  const diary = data.diary || {};
  const keeper = data.keeper || {};

  // 顶部状态行
  metaLineEl.textContent = `${life.nowLabel || '—'} · 已同步于 ${formatTime(data.generatedAt)}`;
  statusPillEl.hidden = false;
  if (life.enabled === false) {
    statusPillEl.textContent = '生活调度已暂停';
    statusPillEl.className = 'pill is-warn';
  } else if (life.asleep) {
    statusPillEl.textContent = life.awake ? '半夜醒着' : '睡着中';
    statusPillEl.className = 'pill';
  } else {
    statusPillEl.textContent = '清醒在线';
    statusPillEl.className = 'pill is-good';
  }

  // 1. 生活
  mLifeMain.textContent = life.enabled === false ? '已关闭' : (life.asleep ? (life.awake ? '半夜醒着' : '睡着中') : '醒着');
  mLifeSub.textContent = `今日主动 ${life.dayCountText || '0 条'}${life.inQuiet ? ' · 静默中' : ''}`;

  // 2. 认证
  if (!cert.pluginActive) {
    mCertMain.textContent = '未启用';
    mCertSub.textContent = '认证插件未开启';
  } else if (cert.hidden) {
    mCertMain.textContent = '已隐藏';
    mCertSub.textContent = '可在认证设置中调整隐私';
  } else if (cert.certified) {
    mCertMain.textContent = cert.title || '已认证';
    mCertSub.textContent = cert.since ? `自 ${formatDateOnly(cert.since)} 起` : '已落档';
  } else {
    mCertMain.textContent = '未认证';
    mCertSub.textContent = cert.configured ? '等待主人发认证命令' : '尚未配置主人 QQ';
  }

  // 3. 日记
  mDiaryMain.textContent = `${Number(diary.total) || 0} 篇`;
  mDiarySub.textContent = diary.latestDate ? `最新：${diary.latestDate}` : (diary.available === false ? '记忆簿存档未就绪' : '还没有日记');

  // 4. 守夜
  const pendingCount = Array.isArray(keeper.pending) ? keeper.pending.length : 0;
  const totalBackups = Number(keeper.totalBackupFiles) || 0;
  if (keeper.available === false) {
    mKeeperMain.textContent = '未就绪';
    mKeeperSub.textContent = '未读到守夜存档';
  } else {
    mKeeperMain.textContent = pendingCount > 0 ? `待观察 ${pendingCount}` : '正常';
    mKeeperSub.textContent = `备份共 ${totalBackups} 份 · ${keeper.lastCheckResult || '已巡检'}`;
  }
}

function renderOverview(data) {
  const life = data.life || {};
  const cert = data.cert || {};
  const diary = data.diary || {};
  const keeper = data.keeper || {};

  // 今日生活
  lifeDayTag.textContent = life.dayKey || '—';
  const lifeRows = [
    ['睡眠状态', life.sleep || '—'],
    ['今日环境', life.ambientText || '—'],
  ];
  if (life.warningText) lifeRows.push(['气象预警', life.warningText]);
  lifeRows.push(
    ['今日心情', life.todaySummary || '还没生成'],
    ['主动对象', life.owner || '未配置（不主动发送）'],
    ['开口由头', life.trigger || '暂时没有'],
    ['出门由头', life.departure || '无'],
    ['上次主动', life.lastProactive || '还没主动过'],
    ['今日主动', life.dayCountText || '0 条'],
    ['静默时段', life.quiet || '不限制'],
    ['上次检查', life.lastCheck || '还没醒过'],
  );
  setDlRows(lifeDl, lifeRows);

  lifeEventsEl.replaceChildren();
  const events = Array.isArray(life.events) ? life.events : [];
  if (events.length === 0) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = '今天还没有安排记录';
    lifeEventsEl.append(li);
  } else {
    for (const ev of events) {
      const li = document.createElement('li');
      if (ev.done) li.classList.add('is-done');
      const timeSpan = document.createElement('span');
      timeSpan.className = 'tl-time';
      timeSpan.textContent = ev.time || '--:--';
      const whatSpan = document.createElement('span');
      whatSpan.textContent = ev.what || '';
      li.append(timeSpan, whatSpan);
      if (ev.done) {
        const chk = document.createElement('span');
        chk.className = 'tl-check';
        chk.textContent = '已过';
        li.append(chk);
      }
      lifeEventsEl.append(li);
    }
  }

  if (life.thought) {
    lifeThoughtWrap.hidden = false;
    lifeThoughtEl.textContent = life.thought;
    lifeThoughtAgo.textContent = life.thoughtAgo ? `（${life.thoughtAgo}）` : '';
  } else {
    lifeThoughtWrap.hidden = true;
  }

  const logs = Array.isArray(life.recentLifeLog) ? life.recentLifeLog : [];
  if (logs.length > 0) {
    lifeLogCard.hidden = false;
    lifeLogList.replaceChildren();
    for (const item of logs) {
      const li = document.createElement('li');
      li.textContent = item;
      lifeLogList.append(li);
    }
  } else {
    lifeLogCard.hidden = true;
  }

  // 身份认证（去伴侣化展示）
  if (!cert.pluginActive) {
    certBadge.textContent = '未启用';
    certBadge.className = 'tag';
    setDlRows(certDl, [['认证状态', '未启用认证插件（生活板块仍可独立使用）']]);
    certHint.hidden = true;
  } else if (cert.hidden) {
    certBadge.textContent = '已隐藏';
    certBadge.className = 'tag';
    setDlRows(certDl, [
      ['认证状态', '认证详情已按隐私设置隐藏'],
      ['主人识别', cert.configured ? '已配置 QQ 号' : '尚未配置主人 QQ 号'],
    ]);
    certHint.hidden = true;
  } else if (cert.certified) {
    certBadge.textContent = '已认证';
    certBadge.className = 'tag is-good';
    const certRows = [
      ['认证称呼', cert.title || '—'],
      ['认证对象', cert.partnerQq ? `QQ ${cert.partnerQq}` : '—'],
      ['认证日期', formatDateOnly(cert.since)],
      ['历史归档', `${Number(cert.historyCount) || 0} 段`],
    ];
    if (cert.vow) certRows.push(['留存誓言', `「${cert.vow}」`]);
    setDlRows(certDl, certRows);
    if (cert.certDateOk === false) {
      certHint.hidden = false;
      certHint.textContent = '提示：认证设置里的日期格式有误（应为 YYYY-MM-DD），新认证将改用当天日期。';
    } else {
      certHint.hidden = true;
    }
  } else {
    certBadge.textContent = '未认证';
    certBadge.className = 'tag';
    setDlRows(certDl, [
      ['认证状态', '当前未认证（此项可选，不强制认证）'],
      ['主人识别', cert.configured ? '已配置 QQ 号' : '尚未配置主人 QQ 号'],
    ]);
    certHint.hidden = true;
  }

  // 最近一篇日记
  const items = Array.isArray(diary.items) ? diary.items : [];
  if (items.length > 0) {
    const newest = items[0];
    latestDiaryMeta.textContent = `${newest.fullDate || newest.dateKey} · ${newest.chars} 字`;
    latestDiaryText.textContent = newest.text || '';
  } else {
    latestDiaryMeta.textContent = diary.available === false ? '未读取到记忆簿存档' : '暂无日记';
    latestDiaryText.textContent = '每天 23:30 记忆簿会自动记录一篇日记。';
  }

  // 守夜摘要
  if (keeper.available === false) {
    setDlRows(keeperSummaryDl, [['守夜状态', '未读取到守夜存档']]);
  } else {
    setDlRows(keeperSummaryDl, [
      ['上次巡检', keeper.lastCheckAt ? `${formatTime(keeper.lastCheckAt)}（${keeper.lastCheckResult || '完成'}）` : '暂无'],
      ['待观察项', `${(keeper.pending || []).length} 条`],
      ['上次备份', formatTime(keeper.lastBackupAt)],
      ['现存备份', `${Number(keeper.totalBackupFiles) || 0} 份（${formatBytes(keeper.totalBackupBytes)}）`],
    ]);
  }
}

function filteredDiaries() {
  const items = Array.isArray(payload?.diary?.items) ? payload.diary.items : [];
  const q = diarySearchInput.value.trim().toLowerCase();
  if (!q) return items;
  return items.filter((d) => `${d.dateKey} ${d.dateLabel} ${d.text}`.toLowerCase().includes(q));
}

function renderDiaryTab() {
  const all = Array.isArray(payload?.diary?.items) ? payload.diary.items : [];
  const list = filteredDiaries();
  diaryCountTag.textContent = `${list.length} / ${all.length} 篇`;

  if (!list.some((d) => d.id === selectedDiaryId)) {
    selectedDiaryId = list[0]?.id ?? null;
  }

  diaryListEl.replaceChildren();
  if (list.length === 0) {
    const li = document.createElement('li');
    li.className = 'muted small-meta';
    li.textContent = all.length === 0 ? '暂无日记记录。' : '没有匹配的日记。';
    diaryListEl.append(li);
  } else {
    for (const d of list) {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'diary-item' + (d.id === selectedDiaryId ? ' is-active' : '');
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', d.id === selectedDiaryId ? 'true' : 'false');

      const top = document.createElement('div');
      top.className = 'diary-item-top';
      const dateSpan = document.createElement('span');
      dateSpan.textContent = `${d.star ? '★ ' : ''}${d.dateKey}`;
      const lenSpan = document.createElement('span');
      lenSpan.className = 'muted';
      lenSpan.textContent = `${d.chars} 字`;
      top.append(dateSpan, lenSpan);

      const preview = document.createElement('div');
      preview.className = 'diary-item-preview';
      preview.textContent = d.preview || d.text || '';

      btn.append(top, preview);
      btn.addEventListener('click', () => {
        selectedDiaryId = d.id;
        renderDiaryTab();
      });
      li.append(btn);
      diaryListEl.append(li);
    }
  }

  const idx = list.findIndex((d) => d.id === selectedDiaryId);
  const current = idx >= 0 ? list[idx] : null;
  diaryPrevBtn.disabled = idx <= 0;
  diaryNextBtn.disabled = idx < 0 || idx >= list.length - 1;

  if (!current) {
    readerDateEl.textContent = '暂无日记';
    readerSubEl.textContent = '';
    readerBodyEl.textContent = all.length === 0 ? '每天 23:30 会自动生成一篇内心日记。' : '请选择左侧日记查看全文。';
    readerBodyEl.classList.add('muted');
  } else {
    readerDateEl.textContent = `${current.star ? '★ ' : ''}${current.dateKey}（${current.weekday || ''}）`;
    readerSubEl.textContent = `记录时间：${current.fullDate || current.dateKey} · 共 ${current.chars} 字`;
    readerBodyEl.textContent = current.text || '';
    readerBodyEl.classList.remove('muted');
  }
}

function renderKeeperTab(data) {
  const keeper = data.keeper || {};
  const pending = Array.isArray(keeper.pending) ? keeper.pending : [];
  const groups = Array.isArray(keeper.backupGroups) ? keeper.backupGroups : [];

  if (keeper.available === false) {
    keeperHealthTag.textContent = '未就绪';
    keeperHealthTag.className = 'tag';
    setDlRows(keeperCheckDl, [['状态', '未读取到守夜存档（data/plugins/keeper/kv.json）']]);
  } else {
    keeperHealthTag.textContent = pending.length > 0 ? `待观察 ${pending.length} 条` : '巡检正常';
    keeperHealthTag.className = pending.length > 0 ? 'tag is-warn' : 'tag is-good';
    const bs = keeper.backupStats || {};
    setDlRows(keeperCheckDl, [
      ['最近巡检', formatTime(keeper.lastCheckAt)],
      ['巡检结论', keeper.lastCheckResult || '—'],
      ['最近告警', keeper.lastAlertAt ? formatTime(keeper.lastAlertAt) : '无记录'],
      ['最近备份', formatTime(keeper.lastBackupAt)],
      ['备份累计', `新建 ${Number(bs.created) || 0} 份 · 滚动清理 ${Number(bs.pruned) || 0} 份`],
    ]);
  }

  keeperPendingTag.textContent = `${pending.length} 条`;
  keeperPendingList.replaceChildren();
  keeperPendingEmpty.hidden = pending.length > 0;
  for (const item of pending) {
    const li = document.createElement('li');
    li.className = 'pending-item' + (item.level === 'error' ? ' is-error' : '');
    const top = document.createElement('div');
    top.className = 'pending-top';
    const left = document.createElement('span');
    left.textContent = `[${String(item.level || 'warn').toUpperCase()}] ${item.src || 'app'} · 累计 ${Number(item.count) || 1} 次`;
    const right = document.createElement('span');
    right.textContent = `最近：${formatTime(item.lastAt)}`;
    top.append(left, right);

    const sample = document.createElement('div');
    sample.className = 'pending-sample';
    sample.textContent = item.sample || '（无日志摘要）';
    li.append(top, sample);
    keeperPendingList.append(li);
  }

  keeperBackupTag.textContent = `${Number(keeper.totalBackupFiles) || 0} 份 · ${formatBytes(keeper.totalBackupBytes)}`;
  keeperBackupsEl.replaceChildren();
  keeperBackupEmpty.hidden = groups.length > 0;
  for (const g of groups) {
    const details = document.createElement('details');
    details.className = 'backup-group';
    const summary = document.createElement('summary');
    const title = document.createElement('span');
    title.className = 'backup-title';
    title.textContent = `${g.label}（${g.count} 份）`;
    const meta = document.createElement('span');
    meta.className = 'backup-meta';
    meta.textContent = `最新：${formatTime(g.latestAt)} · 合计 ${formatBytes(g.totalBytes)}`;
    summary.append(title, meta);

    const ul = document.createElement('ul');
    ul.className = 'backup-files';
    for (const f of g.recentFiles || []) {
      const li = document.createElement('li');
      const nameSpan = document.createElement('span');
      nameSpan.textContent = f.name;
      const fMeta = document.createElement('span');
      fMeta.className = 'bf-meta';
      fMeta.textContent = `${formatBytes(f.size)} · ${formatTime(f.mtime)}`;
      li.append(nameSpan, fMeta);
      ul.append(li);
    }
    if (g.count > (g.recentFiles?.length || 0)) {
      const more = document.createElement('li');
      more.className = 'bf-meta';
      more.textContent = `仅展示最近 ${g.recentFiles.length} 份（共 ${g.count} 份）`;
      ul.append(more);
    }
    details.append(summary, ul);
    keeperBackupsEl.append(details);
  }
}

async function refresh() {
  refreshBtn.disabled = true;
  try {
    const receipt = await ctx.call(TOOL_STATUS, { view: 'panel' });
    if (!active) return;
    if (!receipt?.ok) throw new Error(receipt?.error || '读取状态失败');
    const data = receipt.result ?? {};
    if (data.ok === false) throw new Error(data.error || '读取总览失败');
    payload = data;
    showBanner('');
    renderMetrics(data);
    renderOverview(data);
    renderDiaryTab();
    renderKeeperTab(data);
  } catch (err) {
    if (staleCheck(err)) return;
    if (active) showBanner(`读取「认证 · 生活」数据失败：${String(err?.message || err)}`, true);
  } finally {
    if (active) refreshBtn.disabled = false;
  }
}

for (const btn of tabButtons) {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
}
for (const btn of document.querySelectorAll('[data-jump]')) {
  btn.addEventListener('click', () => switchTab(btn.dataset.jump));
}
diarySearchInput.addEventListener('input', renderDiaryTab);
diaryPrevBtn.addEventListener('click', () => {
  const list = filteredDiaries();
  const idx = list.findIndex((d) => d.id === selectedDiaryId);
  if (idx > 0) { selectedDiaryId = list[idx - 1].id; renderDiaryTab(); }
});
diaryNextBtn.addEventListener('click', () => {
  const list = filteredDiaries();
  const idx = list.findIndex((d) => d.id === selectedDiaryId);
  if (idx >= 0 && idx < list.length - 1) { selectedDiaryId = list[idx + 1].id; renderDiaryTab(); }
});
refreshBtn.addEventListener('click', refresh);

void contentReady();
void refresh();
