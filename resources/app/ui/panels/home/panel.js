/**
 * 星屿前厅：比例自适应图片展示画框 + 暖宣纸模块化 Bento 总览。
 */
import '../theme.js';
import { request, onShellEvent, navigatePanel, contentReady, notify } from '../panel-client.js';

/**
 * Counts active and total extensions across both `serializeSkill` (`active`, `loaded`, `code`)
 * and legacy (`status === 'active'`) shapes.
 */
export function summarizeExtensions(plugins) {
  const list = Array.isArray(plugins) ? plugins : [];
  const active = list.filter((p) => (
    p?.active === true || p?.loaded === true || p?.code === 'active' || p?.status === 'active'
  )).length;
  return { active, total: list.length };
}

/** Resolves display text for a glimmerisle-room life schedule event (`what` from her-life). */
export function formatScheduleEventLabel(ev, fallback = '生活片段') {
  const text = String(ev?.what || ev?.title || ev?.label || '').trim();
  return text || fallback;
}

function cleanLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * Formats a session summary into `{ title, preview, tooltip }` for the Front Hall
 * "此刻与流水 → 运行流水" list so both the chat/user name and message/reply content appear.
 */
export function formatSessionTimelineItem(session) {
  const s = session && typeof session === 'object' ? session : {};
  const chatName = cleanLine(s.chatName);
  const trigger = cleanLine(s.trigger);
  const errorText = cleanLine(s.error);
  const finishReason = cleanLine(s.finishReason);
  const title = chatName || trigger || cleanLine(s.chatKey) || cleanLine(s.id) || '会话';

  let cleanTrigger = trigger;
  if (cleanTrigger === title) {
    cleanTrigger = '';
  } else if (chatName) {
    if (cleanTrigger.startsWith(`${chatName}：`)) cleanTrigger = cleanTrigger.slice(chatName.length + 1).trim();
    else if (cleanTrigger.startsWith(`${chatName}:`)) cleanTrigger = cleanTrigger.slice(chatName.length + 1).trim();
  }

  const replyText = (Array.isArray(s.sent) ? s.sent : [])
    .map((item) => cleanLine(item?.text ?? item?.content))
    .filter(Boolean)
    .join(' / ');

  const isOutbound = s.kind === 'outbound' || /^插件主动发送/.test(trigger);
  let preview = '';
  if (s.status === 'error' && errorText) {
    preview = cleanTrigger && cleanTrigger.length <= 24 ? `${cleanTrigger} · 错误：${errorText}` : `错误：${errorText}`;
  } else if (isOutbound) {
    const m = /^插件主动发送\s*[·・]\s*(.+)$/.exec(trigger);
    const sourceLabel = m ? cleanLine(m[1]) : '';
    if (replyText) {
      preview = sourceLabel ? `${sourceLabel}：${replyText}` : `主动发送：${replyText}`;
    } else {
      preview = cleanTrigger || finishReason || '主动发送';
    }
  } else if (cleanTrigger && replyText) {
    preview = `${cleanTrigger}  ↳  ${replyText}`;
  } else if (replyText) {
    preview = `↳ ${replyText}`;
  } else if (cleanTrigger) {
    preview = cleanTrigger;
  } else if (finishReason) {
    preview = finishReason;
  }

  const tipLines = [title];
  if (trigger && trigger !== title) tipLines.push(`触发：${trigger}`);
  if (replyText) tipLines.push(`回复：${replyText}`);
  if (errorText) tipLines.push(`错误：${errorText}`);
  else if (finishReason && finishReason !== preview) tipLines.push(`状态：${finishReason}`);

  return {
    title,
    preview,
    tooltip: tipLines.join('\n'),
  };
}

/**
 * Classifies an image's natural aspect ratio into one of 4 adaptive layout modes
 * (`portrait`, `square`, `landscape`, `ultrawide`) and clamps extreme ratios for layout stability.
 */
export function classifyShowcaseAspect(width, height) {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return { mode: 'landscape', ratio: 1.5, label: '默认比例' };
  }
  const r = w / h;
  if (r < 0.85) {
    return { mode: 'portrait', ratio: Math.max(0.52, Number(r.toFixed(4))), label: '竖图 · 精致侧卡' };
  }
  if (r <= 1.25) {
    return { mode: 'square', ratio: Number(r.toFixed(4)), label: '方图 · 均衡双栏' };
  }
  if (r <= 1.85) {
    return { mode: 'landscape', ratio: Number(r.toFixed(4)), label: '横图 · 主视宽栏' };
  }
  return { mode: 'ultrawide', ratio: Math.min(3.2, Number(r.toFixed(4))), label: '宽幅 · 通栏画卷' };
}

/**
 * Computes a balanced left-column pixel width so the showcase image matches
 * the right column's height without awkward blank gaps or excessive cropping.
 * Returns `null` for `ultrawide` or narrow stacked viewports (`<= 980px`).
 */
export function computeBalancedShowcaseWidth({
  sideHeight,
  captionHeight = 72,
  containerWidth,
  ratio,
  mode,
} = {}) {
  if (mode === 'ultrawide') return null;
  const sh = Number(sideHeight);
  const cw = Number(containerWidth);
  const r = Number(ratio);
  if (!Number.isFinite(sh) || sh <= 0 || !Number.isFinite(cw) || cw <= 980 || !Number.isFinite(r) || r <= 0) {
    return null;
  }
  const capH = Math.max(48, Number(captionHeight) || 72);
  const targetMediaHeight = Math.max(200, sh - capH - 2);
  const idealWidth = targetMediaHeight * r;
  const maxByRight = Math.max(250, cw - 320 - 16);
  const ratioCap = mode === 'portrait' ? 0.44 : mode === 'square' ? 0.48 : 0.62;
  const maxLeft = Math.min(maxByRight, Math.round(cw * ratioCap));
  const minLeft = mode === 'portrait' ? 280 : mode === 'square' ? 300 : 360;
  return Math.round(Math.min(maxLeft, Math.max(Math.min(minLeft, maxLeft), idealWidth)));
}

/**
 * Aligns the bottom 3-card `.lower-bento` vertical seam with the middle `.main-bento`
 * showcase seam on desktop viewports (`> 980px`) so cards form clean vertical lines.
 */
export function computeLowerBentoColumns({
  showcaseWidth,
  containerWidth,
  mode,
  gap = 16,
} = {}) {
  if (mode === 'ultrawide') return null;
  const w = Math.round(Number(showcaseWidth));
  const cw = Number(containerWidth);
  const g = Number(gap) || 16;
  if (!Number.isFinite(w) || w <= 0 || !Number.isFinite(cw) || cw <= 980) {
    return null;
  }
  const rightWidth = Math.round(cw - w - g);
  if (w <= (cw - g) / 2) {
    const rightHalf = (rightWidth - g) / 2;
    if (w >= 260 && rightHalf >= 240) {
      return `${w}px minmax(0, 1fr) minmax(0, 1fr)`;
    }
  } else {
    const leftHalf = (w - g) / 2;
    if (rightWidth >= 260 && leftHalf >= 240) {
      return `minmax(0, 1fr) minmax(0, 1fr) ${rightWidth}px`;
    }
  }
  return null;
}

/**
 * Normalizes and validates stored `config.ui.homeShowcase` fields.
 */
export function normalizeShowcaseConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const urlRaw = String(src.imageUrl ?? '').trim();
  const safeUrl = /^(\/ui\/backgrounds\/|\/accounts\/[a-z0-9-]+\/ui\/backgrounds\/|data:image\/)/i.test(urlRaw)
    ? urlRaw
    : '';
  const w = Number(src.naturalWidth);
  const h = Number(src.naturalHeight);
  return {
    imageUrl: safeUrl,
    title: String(src.title ?? '').trim().slice(0, 60),
    description: String(src.description ?? '').trim().slice(0, 240),
    naturalWidth: Number.isFinite(w) && w > 0 ? Math.round(w) : 0,
    naturalHeight: Number.isFinite(h) && h > 0 ? Math.round(h) : 0,
  };
}

const ROOM_TOOL_NAME = 'glimmerisle-room__room';
const MAX_SHOWCASE_BYTES = 256 * 1024 * 1024;
const CHUNK_BYTES = 512 * 1024;
const ALLOWED_IMAGE_MIME = /^image\/(png|jpe?g|webp|gif)$/i;
const ALLOWED_IMAGE_EXT = /\.(png|jpe?g|webp|gif)$/i;

const formatDuration = (ms) => {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const sec = Math.floor(ms / 1000);
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}天 ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${Math.max(1, m)}m`;
};

const formatTokens = (n) => {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(num);
};

const formatTime = (ts) => {
  if (!ts) return '--:--';
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? '--:--' : d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
};

const sessionStateText = (s) => ({
  done: '✓ 已回复',
  running: '进行中',
  waiting: '等待中',
  error: '失败',
  aborted: '已中止',
  noreply: '未回复',
}[s] || (s || '—'));

function readDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('无法读取图片文件，请重新选择'));
    reader.readAsDataURL(blob);
  });
}

function readImageDimensionsFromUrl(url) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({
      naturalWidth: Number(img.naturalWidth) || 0,
      naturalHeight: Number(img.naturalHeight) || 0,
    });
    img.onerror = () => resolve({ naturalWidth: 0, naturalHeight: 0 });
    img.src = url;
  });
}

async function readLocalImageDimensions(file) {
  if (!file || file.size > 16 * 1024 * 1024) {
    return { naturalWidth: 0, naturalHeight: 0 };
  }
  try {
    const dataUrl = await readDataUrl(file);
    return await readImageDimensionsFromUrl(dataUrl);
  } catch {
    return { naturalWidth: 0, naturalHeight: 0 };
  }
}

async function uploadShowcaseImage(file, onProgress = () => {}) {
  if (!file || !file.size) throw new Error('图片文件为空，请重新选择');
  if (file.size > MAX_SHOWCASE_BYTES) throw new Error('图片文件不能超过 256MB');
  if (!ALLOWED_IMAGE_MIME.test(file.type || '') && !ALLOWED_IMAGE_EXT.test(file.name || '')) {
    throw new Error('请选择 PNG、JPG、WebP 或 GIF 图片');
  }

  const dims = await readLocalImageDimensions(file);
  if (file.size <= 8 * 1024 * 1024) {
    onProgress('正在上传图片…');
    const data = await readDataUrl(file);
    const res = await request('POST', '/api/uikit/background', { data });
    return { url: res?.url || '', ...dims };
  }

  let uploadId = '';
  try {
    const upload = await request('POST', '/api/uikit/background/uploads', { size: file.size });
    uploadId = upload.id;
    for (let offset = 0; offset < file.size; offset += CHUNK_BYTES) {
      const dataUrl = await readDataUrl(file.slice(offset, offset + CHUNK_BYTES));
      await request('POST', `/api/uikit/background/uploads/${uploadId}/chunk`, {
        offset,
        data: dataUrl.slice(dataUrl.indexOf(',') + 1),
      });
      const pct = Math.round((Math.min(file.size, offset + CHUNK_BYTES) / file.size) * 100);
      onProgress(`正在上传图片 · ${pct}%`);
    }
    const done = await request('POST', `/api/uikit/background/uploads/${uploadId}/complete`);
    return { url: done?.url || '', ...dims };
  } catch (err) {
    if (uploadId) {
      await request('DELETE', `/api/uikit/background/uploads/${uploadId}`).catch(() => {});
    }
    throw err;
  }
}

if (typeof document !== 'undefined' && document.querySelector?.('.home-bento')) {
  const $ = (s) => document.querySelector(s);

  const pauseBtn = $('#home-pause-btn');
  const mainBentoEl = $('#main-bento');
  const sideBentoEl = $('.side-bento');
  const lowerBentoEl = $('.lower-bento');
  const showcaseEl = $('#home-showcase');
  const showcaseImg = $('#showcase-img');
  const showcaseEmpty = $('#showcase-empty');
  const showcaseCaptionEl = $('.showcase-caption');
  const showcaseTitle = $('#showcase-title');
  const showcaseDesc = $('#showcase-desc');
  const memoryExcerpt = $('#memory-excerpt');
  const memoryMeta = $('#memory-meta');
  const memoryOpenBtn = $('#memory-open-btn');

  // Edit modal DOM
  const modalEl = $('#showcase-modal');
  const dropzoneEl = $('#showcase-dropzone');
  const previewImgEl = $('#showcase-preview-img');
  const previewPlaceholderEl = $('#showcase-preview-placeholder');
  const previewMetaEl = $('#showcase-preview-meta');
  const fileInputEl = $('#showcase-file-input');
  const inputTitleEl = $('#showcase-input-title');
  const inputDescEl = $('#showcase-input-desc');
  const editStatusEl = $('#showcase-edit-status');
  const saveBtnEl = $('#showcase-save-btn');
  const clearImgBtnEl = $('#showcase-clear-img-btn');

  let currentTimelineTab = 'sessions';
  let currentMemoryTab = 'diary';
  let currentPaused = null;
  let currentShowcaseMode = 'landscape';
  let currentShowcaseRatio = 1.5;
  let balanceRaf = 0;
  let loading = false;
  let refreshQueued = false;

  let snapshot = { status: {}, config: {}, chats: [], sessions: [], memoryFiles: [], panels: [] };
  let roomPanel = null;
  let roomSnapshot = null;
  let userPanels = [];

  let draft = {
    imageUrl: '',
    naturalWidth: 0,
    naturalHeight: 0,
    pendingFile: null,
    previewObjectUrl: '',
  };
  let savingShowcase = false;

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  };

  function getRoomPanel() {
    return snapshot.panels.find((p) => p?.kind === 'user' && (p.ownerId === 'glimmerisle-room' || p.id === 'glimmerisle')) || null;
  }

  async function fetchRoomSnapshot() {
    roomPanel = getRoomPanel();
    if (!roomPanel) {
      roomSnapshot = null;
      return;
    }
    try {
      const receipt = await request('POST', `/api/panels/${encodeURIComponent(roomPanel.id)}/call`, {
        generation: roomPanel.generation,
        tool: ROOM_TOOL_NAME,
        args: { action: 'snapshot' },
      });
      const data = receipt?.result ?? receipt;
      if (data?.ok) roomSnapshot = data;
    } catch {
      // 小屋快照拉取失败不影响前厅展示
    }
  }

  function syncShowcaseColumnWidth() {
    if (!mainBentoEl || !sideBentoEl) return;
    const cw = mainBentoEl.clientWidth;
    const width = computeBalancedShowcaseWidth({
      sideHeight: sideBentoEl.getBoundingClientRect().height,
      captionHeight: showcaseCaptionEl?.getBoundingClientRect().height || 72,
      containerWidth: cw,
      ratio: currentShowcaseRatio,
      mode: currentShowcaseMode,
    });
    if (width && width > 0) {
      mainBentoEl.style.setProperty('--showcase-col-width', `${width}px`);
    } else {
      mainBentoEl.style.removeProperty('--showcase-col-width');
    }
    lowerBentoEl?.style.removeProperty('--lower-bento-cols');
  }

  function scheduleBalance() {
    if (balanceRaf) return;
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 0);
    balanceRaf = raf(() => {
      balanceRaf = 0;
      syncShowcaseColumnWidth();
    });
  }

  function applyShowcaseLayout(width, height) {
    const info = classifyShowcaseAspect(width, height);
    currentShowcaseMode = info.mode;
    currentShowcaseRatio = info.ratio;
    if (mainBentoEl) mainBentoEl.dataset.showcaseLayout = info.mode;
    if (showcaseEl) showcaseEl.style.setProperty('--showcase-ratio', String(info.ratio));
    scheduleBalance();
    return info;
  }

  function renderShowcase() {
    const cfg = normalizeShowcaseConfig(snapshot.config?.ui?.homeShowcase);
    const hasImg = Boolean(cfg.imageUrl);
    if (showcaseEl) showcaseEl.classList.toggle('is-empty', !hasImg);

    if (showcaseImg) {
      if (hasImg) {
        if (showcaseImg.getAttribute('src') !== cfg.imageUrl) {
          showcaseImg.src = cfg.imageUrl;
        }
        showcaseImg.alt = cfg.title || '前厅展示图';
        showcaseImg.hidden = false;
      } else {
        showcaseImg.hidden = true;
        showcaseImg.removeAttribute('src');
        showcaseImg.alt = '';
      }
    }
    if (showcaseEmpty) showcaseEmpty.hidden = hasImg;
    if (showcaseTitle) showcaseTitle.textContent = cfg.title || 'Glimmerisle';
    if (showcaseDesc) showcaseDesc.textContent = cfg.description || '点击右上角编辑，上传图片并自定义名称与描述';

    if (hasImg && showcaseImg?.complete && showcaseImg.naturalWidth > 0 && showcaseImg.naturalHeight > 0) {
      applyShowcaseLayout(showcaseImg.naturalWidth, showcaseImg.naturalHeight);
    } else {
      applyShowcaseLayout(cfg.naturalWidth, cfg.naturalHeight);
    }
  }

  showcaseImg?.addEventListener('load', () => {
    if (showcaseImg.naturalWidth > 0 && showcaseImg.naturalHeight > 0) {
      applyShowcaseLayout(showcaseImg.naturalWidth, showcaseImg.naturalHeight);
    }
  });

  showcaseImg?.addEventListener('error', () => {
    if (showcaseImg) showcaseImg.hidden = true;
    if (showcaseEmpty) showcaseEmpty.hidden = false;
    showcaseEl?.classList.add('is-empty');
    applyShowcaseLayout(0, 0);
  });

  function revokePreviewUrl() {
    draft.previewObjectUrl = '';
  }

  function renderModalPreview() {
    const src = draft.previewObjectUrl || draft.imageUrl;
    const hasPreview = Boolean(src);
    if (previewImgEl) {
      if (hasPreview) {
        previewImgEl.src = src;
        previewImgEl.hidden = false;
      } else {
        previewImgEl.hidden = true;
        previewImgEl.removeAttribute('src');
      }
    }
    if (previewPlaceholderEl) previewPlaceholderEl.hidden = hasPreview;
    if (clearImgBtnEl) clearImgBtnEl.disabled = !hasPreview || savingShowcase;
    const info = classifyShowcaseAspect(draft.naturalWidth, draft.naturalHeight);
    if (previewMetaEl) {
      previewMetaEl.textContent = draft.naturalWidth > 0
        ? `${draft.naturalWidth}×${draft.naturalHeight} · ${info.label}`
        : (hasPreview ? '已选图片 · 保存后自适应比例' : '默认比例');
    }
  }

  function openShowcaseModal() {
    revokePreviewUrl();
    const cfg = normalizeShowcaseConfig(snapshot.config?.ui?.homeShowcase);
    draft = {
      imageUrl: cfg.imageUrl,
      naturalWidth: cfg.naturalWidth,
      naturalHeight: cfg.naturalHeight,
      pendingFile: null,
      previewObjectUrl: '',
    };
    if (inputTitleEl) inputTitleEl.value = cfg.title;
    if (inputDescEl) inputDescEl.value = cfg.description;
    if (fileInputEl) fileInputEl.value = '';
    if (editStatusEl) editStatusEl.textContent = '';
    renderModalPreview();
    if (modalEl) modalEl.hidden = false;
    inputTitleEl?.focus();
  }

  function closeShowcaseModal() {
    if (savingShowcase) return;
    revokePreviewUrl();
    draft.pendingFile = null;
    if (modalEl) modalEl.hidden = true;
  }

  async function selectDraftFile(file) {
    if (!file) return;
    if (!ALLOWED_IMAGE_MIME.test(file.type || '') && !ALLOWED_IMAGE_EXT.test(file.name || '')) {
      if (editStatusEl) editStatusEl.textContent = '仅支持 PNG、JPG、WebP 或 GIF 格式图片。';
      return;
    }
    if (file.size > MAX_SHOWCASE_BYTES) {
      if (editStatusEl) editStatusEl.textContent = '图片文件不能超过 256MB。';
      return;
    }
    revokePreviewUrl();
    draft.pendingFile = file;
    draft.naturalWidth = 0;
    draft.naturalHeight = 0;
    if (editStatusEl) editStatusEl.textContent = '';

    if (file.size <= 16 * 1024 * 1024) {
      try {
        const dataUrl = await readDataUrl(file);
        if (draft.pendingFile !== file) return;
        draft.previewObjectUrl = dataUrl;
        renderModalPreview();
        const dims = await readImageDimensionsFromUrl(dataUrl);
        if (draft.pendingFile === file) {
          draft.naturalWidth = dims.naturalWidth;
          draft.naturalHeight = dims.naturalHeight;
          renderModalPreview();
        }
      } catch (err) {
        if (draft.pendingFile === file && editStatusEl) {
          editStatusEl.textContent = err?.message || '无法读取图片文件';
        }
      }
    } else {
      renderModalPreview();
      if (previewMetaEl) previewMetaEl.textContent = `已选大图（${Math.round(file.size / 1024 / 1024)}MB）· 保存后自动适配比例`;
    }
  }

  async function saveShowcaseModal() {
    if (savingShowcase) return;
    savingShowcase = true;
    if (saveBtnEl) saveBtnEl.disabled = true;
    if (clearImgBtnEl) clearImgBtnEl.disabled = true;
    if (editStatusEl) editStatusEl.textContent = '正在保存…';

    try {
      let imageUrl = draft.imageUrl;
      let naturalWidth = draft.naturalWidth;
      let naturalHeight = draft.naturalHeight;

      if (draft.pendingFile) {
        const uploaded = await uploadShowcaseImage(draft.pendingFile, (msg) => {
          if (editStatusEl) editStatusEl.textContent = msg;
        });
        imageUrl = uploaded.url;
        if (uploaded.naturalWidth > 0) naturalWidth = uploaded.naturalWidth;
        if (uploaded.naturalHeight > 0) naturalHeight = uploaded.naturalHeight;
      }

      if (editStatusEl) editStatusEl.textContent = '正在写入配置…';
      const nextShowcase = normalizeShowcaseConfig({
        imageUrl,
        title: inputTitleEl?.value ?? '',
        description: inputDescEl?.value ?? '',
        naturalWidth,
        naturalHeight,
      });

      const res = await request('POST', '/api/config', { ui: { homeShowcase: nextShowcase } });
      if (res?.config) {
        snapshot.config = res.config;
      } else {
        snapshot.config = { ...(snapshot.config || {}), ui: { ...(snapshot.config?.ui || {}), homeShowcase: nextShowcase } };
      }

      savingShowcase = false;
      closeShowcaseModal();
      renderShowcase();
      void notify('前厅画框已更新');
    } catch (err) {
      if (editStatusEl) editStatusEl.textContent = err?.message || '保存失败，请重试';
    } finally {
      savingShowcase = false;
      if (saveBtnEl) saveBtnEl.disabled = false;
      renderModalPreview();
    }
  }

  function renderHero() {
    const { status, config } = snapshot;
    const paused = status?.orchestrator?.paused;
    currentPaused = typeof paused === 'boolean' ? paused : null;

    const pill = $('#status-pill-tag');
    const ob = status?.onebot ?? {};
    const obReady = ob.connected && (typeof ob.transportReady === 'boolean' ? ob.transportReady : true);
    if (typeof paused === 'boolean') {
      pill.textContent = paused ? '已暂停响应' : obReady ? '在馆值守' : '通道待连';
      pill.dataset.tone = paused ? 'warn' : obReady ? 'good' : 'warn';
      if (pauseBtn) {
        pauseBtn.disabled = false;
        pauseBtn.textContent = paused ? '恢复运行' : '全局暂停';
      }
    } else {
      pill.textContent = '检查中';
      if (pauseBtn) pauseBtn.disabled = true;
    }

    const personaName = config?.persona?.name?.trim();
    const model = config?.api?.model?.trim();
    $('#profile-name').textContent = personaName ? `${personaName} · Glimmerisle` : 'Glimmerisle';
    $('#profile-sub').textContent = `主模型：${model || '未配置'}`;
    const uptimeEl = $('#profile-uptime');
    if (uptimeEl) uptimeEl.textContent = `运行 ${formatDuration(status?.uptimeMs)}`;

    const thought = roomSnapshot?.life?.thought;
    if (thought && !paused) {
      $('#status-quote').textContent = `「${thought}」`;
    } else if (paused) {
      $('#status-quote').textContent = '「当前已暂停自动回复，新消息将继续收进聊天存档并标记为未读。」';
    } else if (obReady) {
      $('#status-quote').textContent = `「协议已连通${ob.selfNickname ? `（${ob.selfNickname}）` : ''}，正在静候新消息与自动化触发。」`;
    } else {
      $('#status-quote').textContent = '「QQ 协议尚未连接，点击下方「核心能力配置 → 协议通道」可快速完成接入。」';
    }

    const life = roomSnapshot?.life;
    $('#room-ambient-time').textContent = life?.nowLabel || new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
    $('#room-ambient-weather').textContent = life?.ambient?.weatherBrief || (life?.ambient?.weatherLine ? '室外实况' : '本地桌面');
    $('#room-ambient-state').textContent = life ? (life.asleep ? (life.awake ? '夜间小醒' : '休息中') : (life.mood || '清醒在线')) : (obReady ? '通道已就绪' : '待连接');

    const noteEl = $('#room-ambient-note');
    if (noteEl) {
      const noteText = String(life?.ambient?.weatherLine || '').trim();
      noteEl.textContent = noteText;
      noteEl.hidden = !noteText;
    }

    const openRoomBtn = $('#home-open-room-btn');
    if (openRoomBtn) openRoomBtn.disabled = !roomPanel;
  }

  function renderTimelineCard() {
    for (const btn of document.querySelectorAll('[data-timeline-tab]')) {
      const on = btn.dataset.timelineTab === currentTimelineTab;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-selected', String(on));
    }
    const ctxEl = $('#timeline-context');
    const list = $('#home-timeline');
    list.replaceChildren();
    const maxItems = 4;

    if (currentTimelineTab === 'schedule') {
      const events = roomSnapshot?.life?.events || [];
      if (ctxEl) {
        if (events.length) {
          ctxEl.replaceChildren(el('span', '', '小屋今日作息'), el('span', '', `${events.length} 项安排`));
          ctxEl.hidden = false;
        } else {
          ctxEl.replaceChildren();
          ctxEl.hidden = true;
        }
      }
      if (!events.length) {
        const li = document.createElement('li');
        const btn = el('button', '');
        btn.type = 'button';
        btn.addEventListener('click', () => {
          if (roomPanel) void navigatePanel(roomPanel.id);
          else void navigatePanel('plugins');
        });
        btn.append(el('span', 'tl-time', '--:--'), el('span', 'tl-title', roomPanel ? '今日暂未安排小屋日程片段' : '未启用小屋扩展，点击查看插件'), el('span', 'tl-tag', '前往'));
        li.append(btn);
        list.append(li);
        return;
      }
      for (const ev of events.slice(0, maxItems)) {
        const li = document.createElement('li');
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.addEventListener('click', () => { if (roomPanel) void navigatePanel(roomPanel.id); });
        const label = formatScheduleEventLabel(ev, '生活片段');
        const detail = String(ev?.detail || '').trim();
        btn.title = detail ? `${label}\n${detail}` : label;
        const tag = el('span', 'tl-tag', ev.status || (ev.done ? '✓' : '日程'));
        if (ev.done) tag.style.color = 'var(--good)';
        const main = el('div', 'tl-main');
        main.append(el('span', 'tl-title', label));
        if (detail) main.append(el('span', 'tl-msg', cleanLine(detail)));
        btn.append(el('span', 'tl-time', ev.time || '--:--'), main, tag);
        li.append(btn);
        list.append(li);
      }
      return;
    }

    const recent = snapshot.sessions.slice(0, maxItems);
    if (!recent.length) {
      if (ctxEl) {
        ctxEl.replaceChildren();
        ctxEl.hidden = true;
      }
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.addEventListener('click', () => void navigatePanel('sessions'));
      btn.append(el('span', 'tl-time', '--:--'), el('span', 'tl-title', '暂无最近运行流水，点击前往会话页'), el('span', 'tl-tag', '查看'));
      li.append(btn);
      list.append(li);
      return;
    }

    const items = recent.map((s) => ({ session: s, parsed: formatSessionTimelineItem(s) }));
    const distinctTitles = new Set(items.map((x) => x.parsed.title).filter(Boolean));
    const singleGroupMode = distinctTitles.size === 1 && items.length > 1;
    if (ctxEl) {
      if (singleGroupMode) {
        const sharedName = items[0].parsed.title;
        ctxEl.replaceChildren(el('span', '', `会话 · ${sharedName}`), el('span', '', `最近 ${items.length} 条触发`));
        ctxEl.hidden = false;
      } else {
        ctxEl.replaceChildren();
        ctxEl.hidden = true;
      }
    }

    for (const { session: s, parsed: item } of items) {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.addEventListener('click', () => void navigatePanel('sessions'));
      const st = s.status || s.state;
      const tag = el('span', 'tl-tag', sessionStateText(st));
      if (st === 'done') tag.style.color = 'var(--good)';
      else if (st === 'running' || st === 'waiting') tag.style.color = 'var(--accent)';
      else if (st === 'error') tag.style.color = 'var(--bad)';
      btn.title = item.tooltip;
      const main = el('div', 'tl-main');
      if (singleGroupMode) {
        main.append(el('span', 'tl-title', item.preview || item.title));
      } else {
        main.append(el('span', 'tl-title', item.title));
        if (item.preview) main.append(el('span', 'tl-msg', item.preview));
      }
      btn.append(
        el('span', 'tl-time', formatTime(s.endedAt || s.startedAt || s.updatedAt)),
        main,
        tag
      );
      li.append(btn);
      list.append(li);
    }
    scheduleBalance();
  }

  function renderMemoryCard() {
    const { chats, memoryFiles } = snapshot;
    for (const tabBtn of document.querySelectorAll('[data-memory-tab]')) {
      const active = tabBtn.dataset.memoryTab === currentMemoryTab;
      tabBtn.classList.toggle('is-active', active);
      tabBtn.setAttribute('aria-selected', String(active));
    }

    memoryExcerpt.replaceChildren();
    if (currentMemoryTab === 'diary') {
      const latest = roomSnapshot?.diary?.items?.[0];
      if (latest) {
        memoryExcerpt.append(el('p', 'excerpt-note', `「${latest.text}」`));
        memoryMeta.textContent = `小屋日记 · ${latest.fullDate || latest.dateLabel} · 共 ${roomSnapshot.diary.total} 篇`;
        memoryOpenBtn.textContent = roomPanel ? '在小屋中阅读' : '查看记忆页';
      } else {
        memoryExcerpt.append(el('p', 'excerpt-note', roomPanel ? '「今日尚未写下小屋日记，可切到「最近聊天」或「记忆档案」查看会话印象。」' : '「尚未连接小屋日记数据源，可切换到「最近聊天」或「记忆档案」浏览。」'));
        memoryMeta.textContent = '小屋日记 · 待记录';
        memoryOpenBtn.textContent = '前往记忆面板';
      }
    } else if (currentMemoryTab === 'chats') {
      const top = chats.slice(0, 2);
      if (!top.length) {
        memoryExcerpt.append(el('p', 'excerpt-note', '「暂无聊天存档记录，收到群聊或私聊消息后会在此留存摘要。」'));
      } else {
        for (const c of top) {
          const item = el('div', 'excerpt-chat');
          const row = el('div', 'excerpt-row');
          const unread = Number(c.unread ?? c.unreadCount) || 0;
          const left = el('span', '', `${c.chatName || c.name || c.chatKey}${unread > 0 ? ` · ${unread}未读` : ''}`);
          left.style.cssText = 'min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:550;';
          row.append(left, el('small', '', formatTime(c.lastTs || c.lastTime || c.updatedAt)));
          item.append(row);
          const preview = cleanLine(c.lastText);
          if (preview) item.append(el('div', 'excerpt-sub', preview));
          memoryExcerpt.append(item);
        }
      }
      memoryMeta.textContent = `聊天存档 · 共 ${chats.length} 个活跃会话`;
      memoryOpenBtn.textContent = '进入聊天存档';
    } else {
      const top = memoryFiles.slice(0, 2);
      if (!top.length) {
        memoryExcerpt.append(el('p', 'excerpt-note', '「尚未整理出成员长期印象档案，对话积累后可在记忆面板触发整理。」'));
      } else {
        for (const f of top) {
          const row = el('div', 'excerpt-row');
          const left = el('span', '', f.chatName || f.chatKey);
          left.style.cssText = 'min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
          row.append(left, el('small', '', `${f.memberCount ?? 0}人 · ${f.impressionCount ?? 0}条`));
          memoryExcerpt.append(row);
        }
      }
      memoryMeta.textContent = `记忆档案 · ${memoryFiles.length} 个会话记忆文件`;
      memoryOpenBtn.textContent = '查看长期记忆';
    }
    scheduleBalance();
  }

  function renderLowerModules() {
    const { status, config, panels } = snapshot;
    const { active, total } = summarizeExtensions(status?.plugins);

    const pluginPillEl = $('#ledger-plugin-pill');
    if (pluginPillEl) pluginPillEl.textContent = `扩展 ${active}/${total} 在线`;

    const usage = status?.usage ?? {};
    const runs = Number(usage.runs) || 0;
    const tokens = Number(usage.tokens ?? usage.totalTokens) || 0;
    const rate = typeof status?.cacheHitRate === 'number' ? Math.max(0, Math.min(1, status.cacheHitRate)) : 0;
    const pct = (rate * 100).toFixed(1);
    const freshPct = (100 - rate * 100).toFixed(1);
    const costVal = Number(status?.cost?.cost) || 0;

    $('#kpi-runs').textContent = String(runs);
    $('#kpi-cache').textContent = `${pct}%`;
    $('#kpi-cost').textContent = costVal > 0 ? `$${costVal.toFixed(4)}` : formatTokens(tokens);
    $('#usage-foot-note').textContent = `今日累计 ${formatTokens(tokens)} Tokens`;
    const cachedLegendEl = $('#hit-legend-cached');
    if (cachedLegendEl) cachedLegendEl.textContent = `缓存命中 ${pct}%`;
    const freshLegendEl = $('#hit-legend-fresh');
    if (freshLegendEl) freshLegendEl.textContent = `新增输入 ${freshPct}%`;
    const hitBar = $('#kpi-hit-bar');
    if (hitBar) hitBar.style.width = `${Math.max(4, rate * 100)}%`;

    const chipsHost = $('#home-slot-chips');
    chipsHost.replaceChildren();
    const ob = status?.onebot ?? {};
    const obReady = ob.connected && (typeof ob.transportReady === 'boolean' ? ob.transportReady : true);
    const modelName = config?.api?.model?.trim() || '未配置';
    const proactiveOn = config?.proactive?.enabled === true;
    const searchOn = config?.webSearch?.enabled === true;

    for (const [label, val, tone, panelId, section] of [
      ['主对话模型', modelName, modelName === '未配置' ? 'muted' : '', 'settings', 'models'],
      ['QQ 协议通道', obReady ? '已连接' : ob.connected ? '验证中' : '待接入', obReady ? 'good' : 'warn', 'settings', 'onebot'],
      ['主动响应', proactiveOn ? '开启' : '已关闭', proactiveOn ? 'good' : 'muted', 'settings', 'chat'],
      ['联网搜索', searchOn ? '启用' : '关闭', searchOn ? 'good' : 'muted', 'settings', 'search'],
    ]) {
      const chip = el('button', 'slot-chip');
      chip.type = 'button';
      const valEl = el('b', '');
      if (tone) valEl.dataset.tone = tone;
      if (tone === 'good' || tone === 'warn') {
        valEl.append(el('span', 'slot-dot'), document.createTextNode(val));
      } else {
        valEl.textContent = val;
      }
      chip.append(el('span', '', label), valEl);
      chip.addEventListener('click', () => void navigatePanel(panelId, section));
      chipsHost.append(chip);
    }

    userPanels = panels.filter((p) => p?.kind === 'user');
    const spaceHost = $('#home-user-panels');
    spaceHost.replaceChildren();
    if (!userPanels.length) {
      const tile = el('button', 'text-link');
      tile.type = 'button';
      tile.textContent = '暂无扩展画布 · 前往启用 →';
      tile.addEventListener('click', () => void navigatePanel('plugins'));
      spaceHost.append(tile);
    } else {
      for (const up of userPanels.slice(0, 3)) {
        const tile = el('button', 'text-link');
        tile.type = 'button';
        tile.textContent = `${up.title || up.id} ↗`;
        tile.addEventListener('click', () => void navigatePanel(up.id));
        spaceHost.append(tile);
      }
    }
  }

  async function refresh() {
    if (loading) {
      refreshQueued = true;
      return;
    }
    loading = true;
    try {
      const [stRes, cfgRes, chatsRes, sessRes, memRes, panelsRes] = await Promise.allSettled([
        request('GET', '/api/status'),
        request('GET', '/api/config'),
        request('GET', '/api/chats'),
        request('GET', '/api/sessions', undefined, { limit: 6 }),
        request('GET', '/api/memory-files'),
        request('GET', '/api/panels'),
      ]);

      const chats = chatsRes.status === 'fulfilled' && Array.isArray(chatsRes.value?.chats)
        ? [...chatsRes.value.chats].sort((a, b) => (Number(b.lastTs || b.lastTime || b.updatedAt || 0) - Number(a.lastTs || a.lastTime || a.updatedAt || 0)))
        : [];
      const sessions = sessRes.status === 'fulfilled' && Array.isArray(sessRes.value?.sessions)
        ? sessRes.value.sessions
        : [];
      const memoryFiles = memRes.status === 'fulfilled' && Array.isArray(memRes.value?.files)
        ? memRes.value.files
        : [];

      snapshot = {
        status: stRes.status === 'fulfilled' ? stRes.value : {},
        config: cfgRes.status === 'fulfilled' ? cfgRes.value : {},
        chats,
        sessions,
        memoryFiles,
        panels: panelsRes.status === 'fulfilled' && Array.isArray(panelsRes.value?.panels) ? panelsRes.value.panels : [],
      };

      await fetchRoomSnapshot();
      renderShowcase();
      renderHero();
      renderTimelineCard();
      renderMemoryCard();
      renderLowerModules();
      void contentReady();
    } finally {
      loading = false;
      if (refreshQueued) {
        refreshQueued = false;
        void refresh();
      }
    }
  }

  // Showcase edit events
  $('#showcase-edit-btn')?.addEventListener('click', openShowcaseModal);
  $('#showcase-empty-btn')?.addEventListener('click', openShowcaseModal);
  $('#showcase-modal-close')?.addEventListener('click', closeShowcaseModal);
  $('#showcase-cancel-btn')?.addEventListener('click', closeShowcaseModal);
  saveBtnEl?.addEventListener('click', () => void saveShowcaseModal());

  modalEl?.addEventListener('click', (e) => {
    if (e.target === modalEl) closeShowcaseModal();
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modalEl && !modalEl.hidden) {
      closeShowcaseModal();
    }
  });

  $('#showcase-pick-btn')?.addEventListener('click', () => fileInputEl?.click());
  dropzoneEl?.addEventListener('click', () => fileInputEl?.click());
  dropzoneEl?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInputEl?.click();
    }
  });

  dropzoneEl?.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzoneEl.classList.add('is-dragover');
  });
  dropzoneEl?.addEventListener('dragleave', () => {
    dropzoneEl.classList.remove('is-dragover');
  });
  dropzoneEl?.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzoneEl.classList.remove('is-dragover');
    const file = e.dataTransfer?.files?.[0];
    if (file) void selectDraftFile(file);
  });

  fileInputEl?.addEventListener('change', () => {
    const file = fileInputEl.files?.[0];
    if (file) void selectDraftFile(file);
  });

  clearImgBtnEl?.addEventListener('click', () => {
    revokePreviewUrl();
    draft.imageUrl = '';
    draft.naturalWidth = 0;
    draft.naturalHeight = 0;
    draft.pendingFile = null;
    if (fileInputEl) fileInputEl.value = '';
    if (editStatusEl) editStatusEl.textContent = '';
    renderModalPreview();
  });

  $('#home-open-room-btn')?.addEventListener('click', () => {
    if (roomPanel) void navigatePanel(roomPanel.id);
    else void navigatePanel('plugins');
  });

  for (const btn of document.querySelectorAll('[data-timeline-tab]')) {
    btn.addEventListener('click', () => {
      currentTimelineTab = btn.dataset.timelineTab;
      renderTimelineCard();
    });
  }

  for (const tabBtn of document.querySelectorAll('[data-memory-tab]')) {
    tabBtn.addEventListener('click', () => {
      currentMemoryTab = tabBtn.dataset.memoryTab;
      renderMemoryCard();
    });
  }

  memoryOpenBtn?.addEventListener('click', () => {
    if (currentMemoryTab === 'diary') {
      if (roomPanel) void navigatePanel(roomPanel.id);
      else void navigatePanel('memory');
    } else {
      void navigatePanel(currentMemoryTab === 'chats' ? 'chats' : 'memory');
    }
  });

  pauseBtn?.addEventListener('click', async () => {
    if (typeof currentPaused !== 'boolean') return;
    pauseBtn.disabled = true;
    try {
      const res = await request('POST', '/api/pause', { paused: !currentPaused });
      if (typeof res?.paused === 'boolean') currentPaused = res.paused;
      await refresh();
    } catch (err) {
      void notify(err?.message || '更新暂停状态失败');
      pauseBtn.disabled = false;
    }
  });

  $('#home-appearance-btn')?.addEventListener('click', () => void navigatePanel('settings', 'appearance'));
  $('#home-theme-btn')?.addEventListener('click', () => void navigatePanel('settings', 'appearance'));
  $('#home-settings-btn')?.addEventListener('click', () => void navigatePanel('settings'));
  $('#home-refresh-btn')?.addEventListener('click', () => void refresh());
  $('#usage-open-btn')?.addEventListener('click', () => void navigatePanel('usage'));
  $('#home-plugins-btn')?.addEventListener('click', () => void navigatePanel('plugins'));
  $('#home-skills-btn')?.addEventListener('click', () => void navigatePanel('skills'));

  onShellEvent((name) => {
    if (['status', 'onebot-status', 'session-start', 'session-end', 'accounts', 'memory.update', 'plugin-loaded', 'plugin-unloaded'].includes(name)) {
      void refresh();
    }
  });

  const layoutObserver = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => scheduleBalance())
    : null;
  if (layoutObserver) {
    if (sideBentoEl) layoutObserver.observe(sideBentoEl);
    if (mainBentoEl) layoutObserver.observe(mainBentoEl);
  }
  window.addEventListener('resize', scheduleBalance);

  const timeEvolutionTimer = setInterval(() => {
    if (document.visibilityState === 'visible') {
      void refresh();
    }
  }, 60_000);

  window.addEventListener('pagehide', () => {
    clearInterval(timeEvolutionTimer);
    layoutObserver?.disconnect();
    window.removeEventListener('resize', scheduleBalance);
    revokePreviewUrl();
  }, { once: true });

  void refresh();
}
