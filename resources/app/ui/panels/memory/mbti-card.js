// 莫奈取色 MBTI 性格名片（零第三方依赖，纯函数可直接 Node 单测）

export const MBTI_GROUPS = Object.freeze({
  nt: { label: '分析家 · NT', hex: '#7c3aed' },
  nf: { label: '外交家 · NF', hex: '#059669' },
  sj: { label: '守护者 · SJ', hex: '#2563eb' },
  sp: { label: '探险家 · SP', hex: '#d97706' },
});

export const MBTI_META = Object.freeze({
  INTJ: { group: 'nt', groupLabel: '分析家', title: '建筑师', fallbackHex: '#7c3aed' },
  INTP: { group: 'nt', groupLabel: '分析家', title: '逻辑学家', fallbackHex: '#7c3aed' },
  ENTJ: { group: 'nt', groupLabel: '分析家', title: '指挥官', fallbackHex: '#7c3aed' },
  ENTP: { group: 'nt', groupLabel: '分析家', title: '辩论家', fallbackHex: '#7c3aed' },
  INFJ: { group: 'nf', groupLabel: '外交家', title: '提倡者', fallbackHex: '#059669' },
  INFP: { group: 'nf', groupLabel: '外交家', title: '调停者', fallbackHex: '#059669' },
  ENFJ: { group: 'nf', groupLabel: '外交家', title: '主人公', fallbackHex: '#059669' },
  ENFP: { group: 'nf', groupLabel: '外交家', title: '竞选者', fallbackHex: '#059669' },
  ISTJ: { group: 'sj', groupLabel: '守护者', title: '物流师', fallbackHex: '#2563eb' },
  ISFJ: { group: 'sj', groupLabel: '守护者', title: '守卫者', fallbackHex: '#2563eb' },
  ESTJ: { group: 'sj', groupLabel: '守护者', title: '总经理', fallbackHex: '#2563eb' },
  ESFJ: { group: 'sj', groupLabel: '守护者', title: '执政官', fallbackHex: '#2563eb' },
  ISTP: { group: 'sp', groupLabel: '探险家', title: '鉴赏家', fallbackHex: '#d97706' },
  ISFP: { group: 'sp', groupLabel: '探险家', title: '探险家', fallbackHex: '#d97706' },
  ESTP: { group: 'sp', groupLabel: '探险家', title: '企业家', fallbackHex: '#d97706' },
  ESFP: { group: 'sp', groupLabel: '探险家', title: '表演者', fallbackHex: '#d97706' },
});

export const MBTI_OPTIONS = Object.freeze([
  { value: '', label: '留空（由整理自动判断）' },
  ...Object.entries(MBTI_META).map(([type, meta]) => ({
    value: type,
    label: `${type} · ${meta.title}（${meta.groupLabel}）`,
  })),
]);

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

function hexToRgb(hex) {
  const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(String(hex ?? '').trim());
  if (!m) return { r: 124, g: 58, b: 237 };
  return { r: parseInt(m[1], 16), g: parseInt(m[2], 16), b: parseInt(m[3], 16) };
}

function rgbToHsl(r, g, b) {
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn);
  const d = max - min;
  const l = (max + min) / 2;
  if (d === 0) return { h: 0, s: 0, l };
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) / 6;
  else if (max === gn) h = ((bn - rn) / d + 2) / 6;
  else h = ((rn - gn) / d + 4) / 6;
  return { h: h * 360, s, l };
}

function hslToHex(h, s, l) {
  const hn = ((h % 360) + 360) % 360;
  const sn = clamp(s, 0, 1);
  const ln = clamp(l, 0, 1);
  const c = (1 - Math.abs(2 * ln - 1)) * sn;
  const x = c * (1 - Math.abs(((hn / 60) % 2) - 1));
  const m = ln - c / 2;
  let r = 0, g = 0, b = 0;
  if (hn < 60) { r = c; g = x; }
  else if (hn < 120) { r = x; g = c; }
  else if (hn < 180) { g = c; b = x; }
  else if (hn < 240) { g = x; b = c; }
  else if (hn < 300) { r = x; b = c; }
  else { r = c; b = x; }
  const toHex = (v) => Math.round(clamp((v + m) * 255, 0, 255)).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function hslToRgba(h, s, l, a) {
  const { r, g, b } = hexToRgb(hslToHex(h, s, l));
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

function hueDistance(a, b) {
  const d = Math.abs((((a - b) % 360) + 360) % 360);
  return d > 180 ? 360 - d : d;
}

/**
 * 从 RGBA 像素数组提取柔和协调的「莫奈色板」。
 * 有效彩色像素不足时自动回退到 fallbackHex（MBTI 四阵营主色）。
 */
export function extractMonetPaletteFromPixels(rgba, width = 0, height = 0, fallbackHex = '#7c3aed') {
  const fbRgb = hexToRgb(fallbackHex);
  const fbHsl = rgbToHsl(fbRgb.r, fbRgb.g, fbRgb.b);
  let primaryHue = fbHsl.h;
  let primarySat = clamp(fbHsl.s, 0.35, 0.68);
  let secondaryHue = (primaryHue + 28) % 360;
  let secondarySat = clamp(primarySat * 0.85, 0.25, 0.6);

  const buckets = new Array(36).fill(null).map(() => ({ weight: 0, sinSum: 0, cosSum: 0, satSum: 0 }));
  let totalWeight = 0;
  const totalPixels = Math.min(Math.floor((rgba?.length ?? 0) / 4), width > 0 && height > 0 ? width * height : Infinity);
  const step = totalPixels > 4096 ? Math.floor(totalPixels / 2048) : 1;

  for (let i = 0; i < totalPixels; i += step) {
    const off = i * 4;
    const a = rgba[off + 3];
    if (a < 128) continue;
    const r = rgba[off], g = rgba[off + 1], b = rgba[off + 2];
    const { h, s, l } = rgbToHsl(r, g, b);
    if (l > 0.93 || l < 0.08 || s < 0.14) continue;
    const midLightAffinity = 1 - Math.abs(l - 0.5) * 1.45;
    if (midLightAffinity <= 0) continue;
    const w = s * s * midLightAffinity * (a / 255);
    const idx = Math.floor(((h % 360) + 360) % 360 / 10) % 36;
    const rad = (h * Math.PI) / 180;
    buckets[idx].weight += w;
    buckets[idx].sinSum += Math.sin(rad) * w;
    buckets[idx].cosSum += Math.cos(rad) * w;
    buckets[idx].satSum += s * w;
    totalWeight += w;
  }

  let bestIdx = -1;
  let bestWeight = 0;
  if (totalWeight >= 0.45) {
    for (let i = 0; i < 36; i++) {
      // 平滑相邻桶避免边界抖动
      const score = buckets[i].weight * 1.0
        + buckets[(i + 35) % 36].weight * 0.4
        + buckets[(i + 1) % 36].weight * 0.4;
      if (score > bestWeight) { bestWeight = score; bestIdx = i; }
    }
  }

  if (bestIdx >= 0 && buckets[bestIdx].weight > 0) {
    const b = buckets[bestIdx];
    primaryHue = ((Math.atan2(b.sinSum, b.cosSum) * 180) / Math.PI + 360) % 360;
    primarySat = clamp(b.satSum / b.weight, 0.3, 0.68);
    let secIdx = -1;
    let secScore = 0;
    for (let i = 0; i < 36; i++) {
      const candidateHue = i * 10 + 5;
      if (hueDistance(candidateHue, primaryHue) < 35) continue;
      const score = buckets[i].weight * 1.0
        + buckets[(i + 35) % 36].weight * 0.35
        + buckets[(i + 1) % 36].weight * 0.35;
      if (score > secScore) { secScore = score; secIdx = i; }
    }
    if (secIdx >= 0 && buckets[secIdx].weight > totalWeight * 0.08) {
      const sb = buckets[secIdx];
      secondaryHue = ((Math.atan2(sb.sinSum, sb.cosSum) * 180) / Math.PI + 360) % 360;
      secondarySat = clamp(sb.satSum / sb.weight, 0.24, 0.58);
    } else {
      secondaryHue = (primaryHue + 28) % 360;
      secondarySat = clamp(primarySat * 0.8, 0.24, 0.56);
    }
  }

  const tertiaryHue = (primaryHue + 336) % 360;
  return {
    primaryHue,
    secondaryHue,
    canvasBg: hslToHex(primaryHue, clamp(primarySat * 0.28, 0.1, 0.22), 0.96),
    headerStart: hslToHex(primaryHue, clamp(primarySat * 0.42, 0.16, 0.32), 0.92),
    headerEnd: hslToHex(secondaryHue, clamp(secondarySat * 0.38, 0.14, 0.28), 0.95),
    aura1: hslToRgba(primaryHue, clamp(primarySat * 0.85, 0.3, 0.65), 0.72, 0.26),
    aura2: hslToRgba(secondaryHue, clamp(secondarySat * 0.85, 0.28, 0.62), 0.75, 0.22),
    surface: 'rgba(255, 255, 255, 0.88)',
    surfaceTint: hslToRgba(primaryHue, clamp(primarySat * 0.55, 0.2, 0.42), 0.94, 0.78),
    border: hslToRgba(primaryHue, clamp(primarySat * 0.45, 0.16, 0.36), 0.62, 0.28),
    accent: hslToHex(primaryHue, clamp(primarySat * 0.95, 0.38, 0.72), 0.38),
    accentSoft: hslToRgba(primaryHue, clamp(primarySat * 0.8, 0.28, 0.6), 0.52, 0.13),
    ink: hslToHex(primaryHue, clamp(primarySat * 0.32, 0.14, 0.26), 0.16),
    muted: hslToHex(primaryHue, clamp(primarySat * 0.22, 0.1, 0.2), 0.42),
    avatarStart: hslToHex(primaryHue, clamp(primarySat * 0.75, 0.3, 0.58), 0.58),
    avatarEnd: hslToHex(secondaryHue, clamp(secondarySat * 0.75, 0.28, 0.55), 0.66),
    swatches: [
      hslToHex(primaryHue, clamp(primarySat * 0.85, 0.34, 0.68), 0.52),
      hslToHex(secondaryHue, clamp(secondarySat * 0.8, 0.3, 0.62), 0.6),
      hslToHex(tertiaryHue, clamp(primarySat * 0.65, 0.24, 0.52), 0.7),
    ],
  };
}

/**
 * 中英文混排换行函数：按measureFn(str)宽度逐行切分，保留显式换行符。
 */
export function wrapTextLines(measureFn, text, maxWidth) {
  const paragraphs = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const lines = [];
  const limit = Math.max(24, Number(maxWidth) || 320);

  for (const para of paragraphs) {
    if (!para) { lines.push(''); continue; }
    let line = '';
    for (const ch of Array.from(para)) {
      const next = line + ch;
      if (line && measureFn(next) > limit) {
        lines.push(line);
        line = ch === ' ' ? '' : ch;
      } else {
        line = next;
      }
    }
    if (line || !paragraphs.length) lines.push(line);
  }
  return lines.length ? lines : [''];
}

function drawRoundedRect(ctx, x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function formatDateShort(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (v) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function extractPaletteFromImage(img, fallbackHex) {
  try {
    const size = 48;
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx) return extractMonetPaletteFromPixels(new Uint8ClampedArray(0), 0, 0, fallbackHex);
    ctx.drawImage(img, 0, 0, size, size);
    const { data } = ctx.getImageData(0, 0, size, size);
    return extractMonetPaletteFromPixels(data, size, size, fallbackHex);
  } catch {
    return extractMonetPaletteFromPixels(new Uint8ClampedArray(0), 0, 0, fallbackHex);
  }
}

function groupBadgeColors(group) {
  switch (group) {
    case 'nt': return { bg: 'rgba(124, 58, 237, 0.13)', border: 'rgba(124, 58, 237, 0.42)', text: '#6d28d9' };
    case 'nf': return { bg: 'rgba(5, 150, 105, 0.13)', border: 'rgba(5, 150, 105, 0.42)', text: '#047857' };
    case 'sj': return { bg: 'rgba(37, 99, 235, 0.13)', border: 'rgba(37, 99, 235, 0.42)', text: '#1d4ed8' };
    case 'sp': return { bg: 'rgba(217, 119, 6, 0.14)', border: 'rgba(217, 119, 6, 0.45)', text: '#b45309' };
    default: return { bg: 'rgba(100, 116, 139, 0.12)', border: 'rgba(100, 116, 139, 0.36)', text: '#475569' };
  }
}

const MODEL_ACRONYMS = new Set(['gpt', 'glm', 'llm', 'ai', 'vl', 'tts', 'r1', 'r2']);
const MODEL_BRAND_CASING = Object.freeze({
  deepseek: 'DeepSeek',
  chatgpt: 'ChatGPT',
  openai: 'OpenAI',
  minimax: 'MiniMax',
  qwq: 'QwQ',
});

/**
 * 格式化模型 ID 为干净展示名：去掉渠道与斜杠，保留小数版本号并统一品牌大小写。
 * 例：'vendor / gpt-6.1-sol' -> 'GPT 6.1 Sol'，'gpt-6.3-astra' -> 'GPT 6.3 Astra'
 */
export function formatModelDisplayName(rawModel) {
  const s = String(rawModel ?? '').trim();
  if (!s) return '';
  const tail = s.split(/[\\/]/).pop().trim();
  if (!tail) return '';
  return tail
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((token) => {
      const lower = token.toLowerCase();
      if (MODEL_BRAND_CASING[lower]) return MODEL_BRAND_CASING[lower];
      if (MODEL_ACRONYMS.has(lower)) return lower.toUpperCase();
      if (/^v\d/i.test(token)) return `V${token.slice(1)}`;
      if (/^[a-z]/.test(token)) return token[0].toUpperCase() + token.slice(1).toLowerCase();
      return token;
    })
    .join(' ');
}

export function formatMbtiConfidence(confidence) {
  const s = String(confidence ?? '').trim().toLowerCase();
  if (s === 'high' || s === '高' || s === '高把握') return '高把握';
  if (s === 'medium' || s === 'mid' || s === '中' || s === '中等' || s === '中等把握') return '中等把握';
  if (s === 'low' || s === '低' || s === '低把握') return '低把握';
  return '';
}

export function resolveMemoryModelFromConfig(config) {
  if (config?.memory?.useChatModel === false) {
    return String(config?.memory?.model ?? '').trim();
  }
  return String(config?.api?.model ?? '').trim();
}

/**
 * 渲染 2x 高清性格名片 Canvas（逻辑宽 720px，物理 1440px，高度动态自适应）。
 */
export function renderMbtiCardCanvas({ member, displayName, chatName, chatKey, avatarImg = null, palette = null, hideId = false, memoryModel = '' }) {
  const dpr = 2;
  const W = 720;
  const padX = 36;
  const innerW = W - padX * 2;
  const mbti = member?.mbti?.type ? member.mbti : null;
  const meta = mbti ? (MBTI_META[mbti.type] ?? null) : null;
  const pal = palette ?? extractMonetPaletteFromPixels(new Uint8ClampedArray(0), 0, 0, meta?.fallbackHex ?? '#7c3aed');
  const badgeColor = groupBadgeColors(meta?.group);
  const sans = "'Segoe UI', 'Microsoft YaHei UI', 'PingFang SC', system-ui, sans-serif";
  const mono = "'Cascadia Mono', 'SFMono-Regular', Consolas, monospace";

  const rawImps = (Array.isArray(member?.impressions) ? member.impressions : [])
    .map((x) => String(typeof x === 'string' ? x : x?.content ?? '').trim())
    .filter(Boolean);
  const visibleImps = rawImps.slice(0, 8);
  const overflowCount = Math.max(0, rawImps.length - visibleImps.length);
  const career = String(member?.profile?.career ?? '').trim();
  const chatGuide = String(member?.profile?.chatGuide ?? '').trim();
  const activePeriod = member?.activePeriod && typeof member.activePeriod === 'object' ? member.activePeriod : null;

  // 第一遍测量文字高度
  const probe = document.createElement('canvas');
  const pctx = probe.getContext('2d');
  const reasonText = String(mbti?.reason ?? '').trim() || '依据当前长期发言风格综合推断。';
  pctx.font = `400 15.5px ${sans}`;
  const reasonLines = mbti ? wrapTextLines((s) => pctx.measureText(s).width, reasonText, innerW - 44) : [];
  pctx.font = `400 14.5px ${sans}`;
  const guideLines = chatGuide ? wrapTextLines((s) => pctx.measureText(s).width, chatGuide, innerW - 44) : [];

  pctx.font = `400 15px ${sans}`;
  const impLayouts = visibleImps.map((text) => wrapTextLines((s) => pctx.measureText(s).width, text, innerW - 60));

  // 计算各区高度
  const topPad = 36;
  const headerH = career ? 118 : 104;
  const sectionGap = 20;
  const hasMidCard = Boolean(mbti || chatGuide);
  let midBoxH = 0;
  if (mbti && chatGuide) {
    midBoxH = 48 + reasonLines.length * 26 + 14 + 1 + 14 + 22 + guideLines.length * 24 + 18;
  } else if (mbti) {
    midBoxH = 48 + reasonLines.length * 26 + 20;
  } else if (chatGuide) {
    midBoxH = 46 + guideLines.length * 24 + 20;
  }
  const impLineTotalH = impLayouts.reduce((sum, lines) => sum + lines.length * 25 + 12, 0);
  const impOverflowH = overflowCount > 0 ? 28 : 0;
  const impEmptyH = visibleImps.length ? 0 : 40;
  const impBoxH = 54 + impLineTotalH + impEmptyH + impOverflowH + 16;
  const footerH = 44;
  const bottomPad = 24;
  const H = Math.max(400, topPad + headerH + sectionGap + (hasMidCard ? midBoxH + sectionGap : 0) + impBoxH + sectionGap + footerH + bottomPad);

  const canvas = document.createElement('canvas');
  canvas.width = W * dpr;
  canvas.height = H * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);

  // 背景底色渐变
  const bgGrad = ctx.createLinearGradient(0, 0, W, H);
  bgGrad.addColorStop(0, pal.headerStart);
  bgGrad.addColorStop(0.38, pal.canvasBg);
  bgGrad.addColorStop(1, pal.headerEnd);
  drawRoundedRect(ctx, 0, 0, W, H, 28);
  ctx.fillStyle = bgGrad;
  ctx.fill();

  // 莫奈散景氛围光晕
  ctx.save();
  drawRoundedRect(ctx, 0, 0, W, H, 28);
  ctx.clip();
  const aura1 = ctx.createRadialGradient(W * 0.14, 70, 10, W * 0.14, 70, 320);
  aura1.addColorStop(0, pal.aura1);
  aura1.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = aura1;
  ctx.fillRect(0, 0, W, H);
  const aura2 = ctx.createRadialGradient(W * 0.88, H * 0.86, 20, W * 0.88, H * 0.86, 340);
  aura2.addColorStop(0, pal.aura2);
  aura2.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = aura2;
  ctx.fillRect(0, 0, W, H);
  ctx.restore();

  // 外框细描边
  drawRoundedRect(ctx, 1, 1, W - 2, H - 2, 27);
  ctx.strokeStyle = pal.border;
  ctx.lineWidth = 1.5;
  ctx.stroke();

  let y = topPad;

  // 顶部区域：头像 + 名字 + 所属群聊 + 右侧 MBTI 大铭牌
  const avatarR = 44;
  const ax = padX + avatarR;
  const ay = y + headerH / 2;

  // 头像光环
  ctx.save();
  ctx.beginPath();
  ctx.arc(ax, ay, avatarR + 5, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(255,255,255,0.72)';
  ctx.fill();
  ctx.strokeStyle = pal.border;
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.restore();

  // 头像本体
  ctx.save();
  ctx.beginPath();
  ctx.arc(ax, ay, avatarR, 0, Math.PI * 2);
  ctx.clip();
  if (avatarImg) {
    const iw = avatarImg.naturalWidth || avatarImg.width || 1;
    const ih = avatarImg.naturalHeight || avatarImg.height || 1;
    const scale = Math.max((avatarR * 2) / iw, (avatarR * 2) / ih);
    const dw = iw * scale, dh = ih * scale;
    ctx.drawImage(avatarImg, ax - dw / 2, ay - dh / 2, dw, dh);
  } else {
    const avGrad = ctx.createLinearGradient(ax - avatarR, ay - avatarR, ax + avatarR, ay + avatarR);
    avGrad.addColorStop(0, pal.avatarStart);
    avGrad.addColorStop(1, pal.avatarEnd);
    ctx.fillStyle = avGrad;
    ctx.fillRect(ax - avatarR, ay - avatarR, avatarR * 2, avatarR * 2);
    const ch = Array.from(String(displayName || '?').trim())[0] || '?';
    ctx.font = `700 34px ${sans}`;
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(/^[a-z]$/.test(ch) ? ch.toUpperCase() : ch, ax, ay + 2);
  }
  ctx.restore();

  // 右侧 MBTI 大铭牌
  const badgeW = mbti ? 148 : 0;
  if (mbti && meta) {
    const bx = W - padX - badgeW;
    const by = ay - 38;
    const bh = 76;
    drawRoundedRect(ctx, bx, by, badgeW, bh, 18);
    ctx.fillStyle = badgeColor.bg;
    ctx.fill();
    ctx.strokeStyle = badgeColor.border;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.font = `700 28px ${mono}`;
    ctx.fillStyle = badgeColor.text;
    ctx.fillText(mbti.type, bx + badgeW / 2, by + 39);

    ctx.font = `600 13px ${sans}`;
    ctx.fillStyle = badgeColor.text;
    ctx.fillText(meta.title, bx + badgeW / 2, by + 62);
  }

  // 昵称、扁平「适配方向」认证铭牌与来源信息
  const textX = padX + avatarR * 2 + 22;
  const maxNameW = innerW - avatarR * 2 - 22 - (badgeW ? badgeW + 18 : 0);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  let nameStr = String(displayName || member?.userId || '未知成员');
  ctx.font = career ? `700 26px ${sans}` : `700 27px ${sans}`;
  while (nameStr.length > 1 && ctx.measureText(nameStr).width > maxNameW) {
    nameStr = nameStr.slice(0, -1);
  }
  if (nameStr !== String(displayName || member?.userId || '未知成员')) nameStr += '…';
  ctx.fillStyle = pal.ink;
  ctx.fillText(nameStr, textX, career ? ay - 18 : ay - 6);

  if (career) {
    const chipY = ay - 6;
    const chipH = 26;
    const chipPadX = 10;
    const starText = '✦ ';
    const prefixText = '适配方向 · ';
    ctx.font = `700 12px ${sans}`;
    const starW = ctx.measureText(starText).width;
    ctx.font = `600 12px ${sans}`;
    const prefixW = ctx.measureText(prefixText).width;
    ctx.font = `700 12.5px ${sans}`;
    const maxCareerW = Math.max(40, maxNameW - chipPadX * 2 - starW - prefixW);
    let careerText = career;
    while (careerText.length > 1 && ctx.measureText(careerText).width > maxCareerW) {
      careerText = careerText.slice(0, -1);
    }
    if (careerText !== career) careerText += '…';
    const careerW = ctx.measureText(careerText).width;
    const chipW = Math.min(maxNameW, chipPadX * 2 + starW + prefixW + careerW);

    drawRoundedRect(ctx, textX, chipY, chipW, chipH, 7);
    ctx.fillStyle = pal.accentSoft;
    ctx.fill();
    ctx.strokeStyle = pal.border;
    ctx.lineWidth = 1;
    ctx.stroke();

    const chipBaseline = chipY + 17.5;
    let cx = textX + chipPadX;
    ctx.font = `700 12px ${sans}`;
    ctx.fillStyle = pal.accent;
    ctx.fillText(starText, cx, chipBaseline);
    cx += starW;
    ctx.font = `600 12px ${sans}`;
    ctx.fillStyle = pal.muted;
    ctx.fillText(prefixText, cx, chipBaseline);
    cx += prefixW;
    ctx.font = `700 12.5px ${sans}`;
    ctx.fillStyle = pal.accent;
    ctx.fillText(careerText, cx, chipBaseline);
  }

  const isTg = String(chatKey ?? '').startsWith('tg:');
  const idPart = (!hideId && member?.userId) ? `${isTg ? 'TG' : 'QQ'} ${member.userId}` : '';
  const originPart = String(chatName || chatKey || '').trim();
  const subParts = [originPart, idPart].filter(Boolean);
  let subStr = subParts.join('  ·  ');
  ctx.font = `500 ${career ? '12.5px' : '13.5px'} ${sans}`;
  while (subStr.length > 1 && ctx.measureText(subStr).width > maxNameW) {
    subStr = subStr.slice(0, -1);
  }
  ctx.fillStyle = pal.muted;
  ctx.fillText(subStr, textX, career ? ay + 40 : ay + 20);

  y += headerH + sectionGap;

  // 中部卡片：MBTI 推断依据 + 一句话相处指南
  if (hasMidCard) {
    drawRoundedRect(ctx, padX, y, innerW, midBoxH, 18);
    ctx.fillStyle = pal.surfaceTint;
    ctx.fill();
    ctx.strokeStyle = pal.border;
    ctx.lineWidth = 1;
    ctx.stroke();

    // 左侧细竖条（有 MBTI 用四阵营色，无 MBTI 用莫奈强调色）
    drawRoundedRect(ctx, padX + 12, y + 16, 4, midBoxH - 32, 2);
    ctx.fillStyle = mbti ? badgeColor.text : pal.accent;
    ctx.fill();

    let my = y;
    if (mbti && meta) {
      const sourceLabel = mbti.source === 'manual'
        ? '已确认'
        : (() => {
            const modelLabel = formatModelDisplayName(mbti.model || memoryModel);
            const confLabel = formatMbtiConfidence(mbti.confidence);
            return `${modelLabel || '模型'} 推测${confLabel ? `（${confLabel}）` : ''}`;
          })();
      const groupRightText = `${meta.groupLabel} · ${meta.group.toUpperCase()}`;
      ctx.textAlign = 'right';
      ctx.font = `600 12.5px ${sans}`;
      const groupRightW = ctx.measureText(groupRightText).width;
      ctx.fillStyle = badgeColor.text;
      ctx.fillText(groupRightText, padX + innerW - 18, my + 32);

      ctx.textAlign = 'left';
      ctx.font = `700 13px ${sans}`;
      const fullHeaderText = `MBTI 推断依据  ·  ${sourceLabel}`;
      const maxHeaderW = Math.max(80, innerW - 28 - 18 - groupRightW - 16);
      let headerText = fullHeaderText;
      while (headerText.length > 1 && ctx.measureText(headerText).width > maxHeaderW) {
        headerText = headerText.slice(0, -1);
      }
      if (headerText !== fullHeaderText) headerText += '…';
      ctx.fillStyle = pal.accent;
      ctx.fillText(headerText, padX + 28, my + 32);

      ctx.textAlign = 'left';
      ctx.font = `400 15.5px ${sans}`;
      ctx.fillStyle = pal.ink;
      let ry = my + 60;
      for (const line of reasonLines) {
        ctx.fillText(line, padX + 28, ry);
        ry += 26;
      }

      if (chatGuide) {
        const divY = my + 48 + reasonLines.length * 26 + 8;
        ctx.beginPath();
        ctx.moveTo(padX + 28, divY);
        ctx.lineTo(padX + innerW - 18, divY);
        ctx.strokeStyle = pal.border;
        ctx.lineWidth = 1;
        ctx.stroke();

        const gyStart = divY + 26;
        ctx.font = `700 12.5px ${sans}`;
        ctx.fillStyle = pal.accent;
        ctx.fillText('相处指南', padX + 28, gyStart);

        ctx.font = `400 14.5px ${sans}`;
        ctx.fillStyle = pal.ink;
        let gy = gyStart + 24;
        for (const line of guideLines) {
          ctx.fillText(line, padX + 28, gy);
          gy += 24;
        }
      }
    } else if (chatGuide) {
      ctx.textAlign = 'left';
      ctx.font = `700 13px ${sans}`;
      ctx.fillStyle = pal.accent;
      ctx.fillText('相处指南', padX + 28, my + 32);

      ctx.font = `400 14.5px ${sans}`;
      ctx.fillStyle = pal.ink;
      let gy = my + 58;
      for (const line of guideLines) {
        ctx.fillText(line, padX + 28, gy);
        gy += 24;
      }
    }
    y += midBoxH + sectionGap;
  }

  // 近期长期印象卡片
  drawRoundedRect(ctx, padX, y, innerW, impBoxH, 18);
  ctx.fillStyle = pal.surface;
  ctx.fill();
  ctx.strokeStyle = pal.border;
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.textAlign = 'left';
  ctx.font = `700 14.5px ${sans}`;
  ctx.fillStyle = pal.ink;
  ctx.fillText('近期长期印象', padX + 20, y + 34);

  const countText = `${rawImps.length} 条`;
  ctx.font = `600 12px ${sans}`;
  const cw = ctx.measureText(countText).width + 18;
  drawRoundedRect(ctx, padX + innerW - 20 - cw, y + 17, cw, 24, 12);
  ctx.fillStyle = pal.accentSoft;
  ctx.fill();
  ctx.textAlign = 'center';
  ctx.fillStyle = pal.accent;
  ctx.fillText(countText, padX + innerW - 20 - cw / 2, y + 33);

  ctx.textAlign = 'left';
  let iy = y + 64;
  if (!visibleImps.length) {
    ctx.font = `400 14.5px ${sans}`;
    ctx.fillStyle = pal.muted;
    ctx.fillText('暂无长期印象记录', padX + 20, iy + 4);
  } else {
    impLayouts.forEach((lines, idx) => {
      // 莫奈圆点
      ctx.beginPath();
      ctx.arc(padX + 26, iy - 5, 3.8, 0, Math.PI * 2);
      ctx.fillStyle = pal.swatches[idx % pal.swatches.length];
      ctx.fill();

      ctx.font = `400 15px ${sans}`;
      ctx.fillStyle = pal.ink;
      for (const line of lines) {
        ctx.fillText(line, padX + 42, iy);
        iy += 25;
      }
      iy += 12;
    });
    if (overflowCount > 0) {
      ctx.font = `500 13px ${sans}`;
      ctx.fillStyle = pal.muted;
      ctx.fillText(`+ 其余 ${overflowCount} 条印象未在此展开`, padX + 42, iy + 2);
    }
  }

  y += impBoxH + sectionGap;

  // 底部落款、莫奈取色色点与真实出没时段
  ctx.textAlign = 'left';
  const brandText = 'Glimmerisle · 长期记忆名片';
  ctx.font = `600 12.5px ${sans}`;
  ctx.fillStyle = pal.muted;
  ctx.fillText(brandText, padX + 4, y + 22);
  const brandW = ctx.measureText(brandText).width;

  // 3 枚莫奈色珠（紧随品牌落款后，避免与右侧出没时段重叠）
  const dotCenterY = y + 18;
  const firstDotX = padX + 4 + brandW + 18;
  pal.swatches.forEach((hex, idx) => {
    const dx = firstDotX + idx * 18;
    ctx.beginPath();
    ctx.arc(dx, dotCenterY, 5, 0, Math.PI * 2);
    ctx.fillStyle = hex;
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.lineWidth = 1.5;
    ctx.stroke();
  });

  const dateText = formatDateShort(mbti?.updatedAt || member?.profile?.updatedAt || member?.updatedAt);
  const activeText = activePeriod?.label
    ? `◷ ${activePeriod.label}${activePeriod.range ? ` ${activePeriod.range}` : ''}`
    : '';
  const rightMetaFull = [activeText, dateText].filter(Boolean).join(' · ');
  if (rightMetaFull) {
    const leftEnd = firstDotX + 18 * 2 + 18;
    const maxRightW = Math.max(80, W - padX - 4 - leftEnd);
    ctx.textAlign = 'right';
    ctx.font = `500 12px ${sans}`;
    let rightMeta = rightMetaFull;
    while (rightMeta.length > 1 && ctx.measureText(rightMeta).width > maxRightW) {
      rightMeta = rightMeta.slice(0, -1);
    }
    if (rightMeta !== rightMetaFull) rightMeta += '…';
    ctx.fillStyle = pal.muted;
    ctx.fillText(rightMeta, W - padX - 4, y + 22);
  }

  return canvas;
}

function loadImageElement(src) {
  return new Promise((resolve) => {
    if (!src) { resolve(null); return; }
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function resolveFallbackQq(ownerLinks, tgId) {
  if (!tgId || !Array.isArray(ownerLinks)) return '';
  for (const item of ownerLinks) {
    if (String(item?.tgId ?? item?.tg ?? '').trim() === String(tgId)) {
      const qq = String(item?.qqId ?? item?.qq ?? '').trim();
      if (/^\d{5,13}$/.test(qq)) return qq;
    }
  }
  return '';
}

async function fetchMemberAvatarDataUrl({ chatKey, userId, ownerLinks, request, refresh = false }) {
  const uid = String(userId ?? '').trim();
  if (!uid) return '';
  const isTg = String(chatKey ?? '').startsWith('tg:');
  const buildQuery = (id) => (refresh ? { userId: id, refresh: '1' } : { userId: id });
  try {
    if (isTg) {
      const tg = await request('GET', '/api/telegram/avatar', undefined, buildQuery(uid));
      if (tg?.dataUrl && tg.dataUrl.startsWith('data:image/')) return tg.dataUrl;
      const fallbackQq = resolveFallbackQq(ownerLinks, uid);
      if (fallbackQq) {
        const qqRes = await request('GET', '/api/member-avatar', undefined, buildQuery(fallbackQq));
        if (qqRes?.dataUrl && qqRes.dataUrl.startsWith('data:image/')) return qqRes.dataUrl;
      }
      return '';
    }
    if (/^\d{5,13}$/.test(uid)) {
      const qqRes = await request('GET', '/api/member-avatar', undefined, buildQuery(uid));
      if (qqRes?.dataUrl && qqRes.dataUrl.startsWith('data:image/')) return qqRes.dataUrl;
    }
  } catch { /* 头像加载失败时平滑回退到首字头像 */ }
  return '';
}

/**
 * 打开莫奈取色性格名片弹窗（所见即所得：预览图 = 复制/导出的 2x PNG）。
 */
export function openMbtiCardDialog({ member, displayName, chatName, chatKey, ownerLinks = [], memoryModel = '', request, copyCardImage, saveCardImage, installDisposableDialog }) {
  const dialog = document.createElement('dialog');
  dialog.className = 'mbti-profile-dialog';
  dialog.setAttribute('aria-label', `${displayName || member?.userId || '成员'} 的性格名片`);

  const titleRow = document.createElement('div');
  titleRow.className = 'mbti-dialog-head';
  const heading = document.createElement('h3');
  heading.textContent = `${displayName || member?.userId || '成员'} · 性格名片`;
  const paletteHint = document.createElement('div');
  paletteHint.className = 'mbti-palette-swatches';
  titleRow.append(heading, paletteHint);

  const previewWrap = document.createElement('div');
  previewWrap.className = 'mbti-card-preview-wrap';
  const previewImg = document.createElement('img');
  previewImg.className = 'mbti-card-preview';
  previewImg.alt = '性格名片预览';
  previewWrap.append(previewImg);

  const feedback = document.createElement('p');
  feedback.className = 'mbti-card-feedback muted';
  feedback.setAttribute('role', 'status');

  const controls = document.createElement('div');
  controls.className = 'mbti-card-controls';
  const hideIdLabel = document.createElement('label');
  hideIdLabel.className = 'mbti-hide-id-toggle';
  const hideIdCheck = document.createElement('input');
  hideIdCheck.type = 'checkbox';
  const hideIdText = document.createElement('span');
  hideIdText.textContent = '隐藏账号 ID';
  hideIdLabel.append(hideIdCheck, hideIdText);

  const actions = document.createElement('div');
  actions.className = 'actions';
  const refreshAvatarBtn = document.createElement('button');
  refreshAvatarBtn.type = 'button';
  refreshAvatarBtn.textContent = '刷新头像';
  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'primary';
  copyBtn.textContent = '复制为图片';
  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.textContent = '保存 PNG';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.textContent = '关闭';
  actions.append(refreshAvatarBtn, copyBtn, saveBtn, closeBtn);
  controls.append(hideIdLabel, actions);

  dialog.append(titleRow, previewWrap, feedback, controls);

  const fallbackHex = MBTI_META[member?.mbti?.type]?.fallbackHex ?? '#7c3aed';
  let closed = false;
  let currentAvatar = null;
  let currentPalette = extractMonetPaletteFromPixels(new Uint8ClampedArray(0), 0, 0, fallbackHex);
  let currentDataUrl = '';

  const renderSwatches = (pal) => {
    paletteHint.replaceChildren();
    const label = document.createElement('span');
    label.className = 'muted';
    label.textContent = currentAvatar ? '莫奈取色' : '阵营默认色';
    paletteHint.append(label);
    for (const hex of pal.swatches) {
      const dot = document.createElement('i');
      dot.style.background = hex;
      paletteHint.append(dot);
    }
  };

  const redraw = () => {
    if (closed) return;
    const canvas = renderMbtiCardCanvas({
      member,
      displayName,
      chatName,
      chatKey,
      avatarImg: currentAvatar,
      palette: currentPalette,
      hideId: hideIdCheck.checked,
      memoryModel,
    });
    currentDataUrl = canvas.toDataURL('image/png');
    previewImg.src = currentDataUrl;
    renderSwatches(currentPalette);
  };

  hideIdCheck.addEventListener('change', redraw);
  closeBtn.addEventListener('click', () => dialog.close());

  copyBtn.addEventListener('click', async () => {
    if (!currentDataUrl) return;
    copyBtn.disabled = true;
    feedback.className = 'mbti-card-feedback muted';
    feedback.textContent = '正在复制到剪贴板…';
    try {
      await copyCardImage(currentDataUrl);
      feedback.className = 'mbti-card-feedback good';
      feedback.textContent = '已复制到剪贴板，可直接 Ctrl+V 粘贴分享';
    } catch (err) {
      feedback.className = 'mbti-card-feedback bad';
      feedback.textContent = err?.message || '复制失败，请改用「保存 PNG」';
    } finally {
      copyBtn.disabled = false;
    }
  });

  saveBtn.addEventListener('click', async () => {
    if (!currentDataUrl) return;
    saveBtn.disabled = true;
    const safeName = String(displayName || member?.userId || 'member').replace(/[<>:"/\\|?*\s]+/g, '_').slice(0, 40);
    const filename = `${safeName}${member?.mbti?.type ? `-${member.mbti.type}` : ''}-名片.png`;
    try {
      await saveCardImage(currentDataUrl, filename);
      feedback.className = 'mbti-card-feedback good';
      feedback.textContent = `已开始保存：${filename}`;
    } catch (err) {
      feedback.className = 'mbti-card-feedback bad';
      feedback.textContent = err?.message || '保存失败';
    } finally {
      saveBtn.disabled = false;
    }
  });

  installDisposableDialog(dialog, { onClosed: () => { closed = true; } });
  document.body.append(dialog);
  dialog.showModal();

  let avatarSeq = 0;
  const loadAvatar = ({ refresh = false } = {}) => {
    const seq = ++avatarSeq;
    refreshAvatarBtn.disabled = true;
    feedback.className = 'mbti-card-feedback muted';
    feedback.textContent = refresh ? '正在强制刷新头像并重新取色…' : '正在加载头像并提取莫奈配色…';
    void fetchMemberAvatarDataUrl({ chatKey, userId: member?.userId, ownerLinks, request, refresh })
      .then(async (dataUrl) => {
        if (closed || seq !== avatarSeq) return;
        if (!dataUrl) {
          if (refresh) {
            currentAvatar = null;
            currentPalette = extractMonetPaletteFromPixels(new Uint8ClampedArray(0), 0, 0, fallbackHex);
            redraw();
          }
          feedback.textContent = '未获取到头像，已使用默认阵营配色（可直接复制或保存）';
          return;
        }
        const img = await loadImageElement(dataUrl);
        if (closed || seq !== avatarSeq) return;
        if (!img) {
          feedback.textContent = '头像解码失败，已使用默认阵营配色';
          return;
        }
        currentAvatar = img;
        currentPalette = extractPaletteFromImage(img, fallbackHex);
        redraw();
        feedback.textContent = refresh ? '已强制刷新头像并完成莫奈取色' : '已根据头像完成莫奈取色，可直接复制或保存';
      })
      .finally(() => {
        if (!closed && seq === avatarSeq) refreshAvatarBtn.disabled = false;
      });
  };

  refreshAvatarBtn.addEventListener('click', () => loadAvatar({ refresh: true }));

  // 先用首字头像 + 默认四阵营色渲染首帧，避免白屏
  redraw();
  loadAvatar({ refresh: false });

  return dialog;
}
