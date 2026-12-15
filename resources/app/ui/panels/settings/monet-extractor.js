/**
 * Offline Monet color extractor and WCAG-calibrated palette generator.
 * Processes user-selected images purely in local Canvas memory without copying assets.
 */
import { createIcon } from '../icons.js';

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

function parseHex(hex) {
  let s = String(hex || '').trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(s)) s = s[0] + s[0] + s[1] + s[1] + s[2] + s[2];
  if (!/^[0-9a-f]{6}$/i.test(s)) return null;
  return [
    parseInt(s.slice(0, 2), 16),
    parseInt(s.slice(2, 4), 16),
    parseInt(s.slice(4, 6), 16),
  ];
}

function rgbToHex(r, g, b) {
  return `#${[r, g, b].map((c) => clamp(Math.round(c), 0, 255).toString(16).padStart(2, '0')).join('')}`;
}

function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let h = 0, s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
  }
  return [h, s * 100, l * 100];
}

function hslToHex(h, s, l) {
  const hue = ((h % 360) + 360) % 360;
  const sat = clamp(s, 0, 100) / 100;
  const lig = clamp(l, 0, 100) / 100;
  const c = (1 - Math.abs(2 * lig - 1)) * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = lig - c / 2;
  let r = 0, g = 0, b = 0;
  if (hue < 60) { r = c; g = x; }
  else if (hue < 120) { r = x; g = c; }
  else if (hue < 180) { g = c; b = x; }
  else if (hue < 240) { g = x; b = c; }
  else if (hue < 300) { r = x; b = c; }
  else { r = c; b = x; }
  return rgbToHex((r + m) * 255, (g + m) * 255, (b + m) * 255);
}

function relLuminance(hex) {
  const rgb = parseHex(hex);
  if (!rgb) return 0;
  const [r, g, b] = rgb.map((v) => {
    const n = v / 255;
    return n <= 0.03928 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(hex1, hex2) {
  const l1 = relLuminance(hex1);
  const l2 = relLuminance(hex2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function calibrateAccent(hex, bgHex, isLight) {
  const [r, g, b] = parseHex(hex) ?? [91, 107, 232];
  const [h, rawS, rawL] = rgbToHsl(r, g, b);
  const s = clamp(rawS, 38, 88);
  let l = isLight ? clamp(rawL, 30, 48) : clamp(rawL, 62, 78);
  let candidate = hslToHex(h, s, l);
  for (let i = 0; i < 14 && contrastRatio(candidate, bgHex) < 4.5; i += 1) {
    l = clamp(isLight ? l - 3 : l + 3, 14, 92);
    candidate = hslToHex(h, s, l);
  }
  return candidate;
}

function pickInk(bgHex) {
  return contrastRatio('#0d0f1e', bgHex) >= contrastRatio('#fcfbff', bgHex) ? '#0d0f1e' : '#fcfbff';
}

/**
 * Extracts up to 5 perceptually separated seed hex colors from RGBA pixel buffer.
 */
export function extractMonetSeedsFromImageData(data, width, height) {
  const bins = Array.from({ length: 24 }, () => ({ weight: 0, rSum: 0, gSum: 0, bSum: 0, count: 0 }));
  const len = width * height * 4;
  for (let p = 0; p < len; p += 4) {
    if (data[p + 3] < 180) continue;
    const r = data[p], g = data[p + 1], b = data[p + 2];
    const [h, s, l] = rgbToHsl(r, g, b);
    if (l < 8 || l > 94 || s < 12) continue;
    const w = (s / 100) ** 1.35 * (1 - Math.abs(l - 54) / 68);
    if (w <= 0.02) continue;
    const idx = Math.floor(h / 15) % 24;
    bins[idx].weight += w;
    bins[idx].rSum += r * w;
    bins[idx].gSum += g * w;
    bins[idx].bSum += b * w;
    bins[idx].count += 1;
  }

  const candidates = [];
  for (const bin of bins) {
    if (bin.weight > 0 && bin.count > 0) {
      const rAvg = bin.rSum / bin.weight;
      const gAvg = bin.gSum / bin.weight;
      const bAvg = bin.bSum / bin.weight;
      candidates.push({ hue: rgbToHsl(rAvg, gAvg, bAvg)[0], weight: bin.weight, hex: rgbToHex(rAvg, gAvg, bAvg) });
    }
  }
  candidates.sort((a, b) => b.weight - a.weight);

  const hueDist = (h1, h2) => {
    const d = Math.abs(h1 - h2) % 360;
    return d > 180 ? 360 - d : d;
  };
  const picked = [];
  for (const c of candidates) {
    if (picked.length >= 5) break;
    if (!picked.some((p) => hueDist(p.hue, c.hue) < 28)) picked.push(c);
  }
  if (!picked.length) return ['#8c9bff', '#df8dff', '#f2ca74', '#68c3e8', '#b5b8eb'];

  const baseHue = picked[0].hue;
  const offsets = [36, 150, 210, 300];
  let oi = 0;
  while (picked.length < 5) {
    const nextHue = (baseHue + offsets[oi % offsets.length]) % 360;
    picked.push({ hue: nextHue, hex: hslToHex(nextHue, 68, 66) });
    oi += 1;
  }
  return picked.map((item) => item.hex);
}

/**
 * Derives a complete theme token patch compatible with `ui.uikit` and WCAG AA contrast.
 */
export function deriveMonetTheme({ accent, secondary, warm, isLight = true, mood = 'balanced' } = {}) {
  const safeMood = mood === 'quiet' || mood === 'vivid' ? mood : 'balanced';
  const satScale = safeMood === 'quiet' ? 12 : safeMood === 'vivid' ? 28 : 20;
  const rawAccent = parseHex(accent) ? accent : (isLight ? '#5b6be8' : '#8c9bff');
  const rawSecondary = parseHex(secondary) ? secondary : (isLight ? '#b056d9' : '#df8dff');
  const rawWarm = parseHex(warm) ? warm : (isLight ? '#c48c24' : '#f2ca74');

  const [r, g, b] = parseHex(rawAccent);
  const [bgHue] = rgbToHsl(r, g, b);

  const bg = isLight
    ? hslToHex(bgHue, Math.min(satScale * 0.30, 7), 96.6)
    : hslToHex(bgHue, Math.min(satScale * 0.45, 11), 7.8);
  const surface = isLight
    ? hslToHex(bgHue, 2.5, 99.7)
    : hslToHex(bgHue, Math.min(satScale * 0.45, 12), 11.2);
  const surface2 = isLight
    ? hslToHex(bgHue, Math.min(satScale * 0.35, 8.5), 94.0)
    : hslToHex(bgHue, Math.min(satScale * 0.48, 13), 15.2);
  const surface3 = isLight
    ? hslToHex(bgHue, Math.min(satScale * 0.40, 10), 89.5)
    : hslToHex(bgHue, Math.min(satScale * 0.50, 14), 20.0);

  const text = isLight ? hslToHex(bgHue, 16, 12) : '#f3f4fa';

  let mutedL = isLight ? 42 : 70;
  let muted = hslToHex(bgHue, 12, mutedL);
  for (let i = 0; i < 16 && contrastRatio(muted, surface) < 5.2; i += 1) {
    mutedL = clamp(isLight ? mutedL - 2.5 : mutedL + 2.5, 14, 88);
    muted = hslToHex(bgHue, 12, mutedL);
  }

  let faintL = isLight ? 50 : 62;
  let faint = hslToHex(bgHue, 10, faintL);
  for (let i = 0; i < 16 && contrastRatio(faint, surface) < 4.5; i += 1) {
    faintL = clamp(isLight ? faintL - 2.5 : faintL + 2.5, 16, 84);
    faint = hslToHex(bgHue, 10, faintL);
  }

  const lineBase = isLight ? hslToHex(bgHue, 16, 16) : hslToHex(bgHue, 24, 88);
  const line = `${lineBase}${isLight ? '1a' : '21'}`;
  const lineSoft = `${lineBase}${isLight ? '0e' : '11'}`;

  const calibratedAccent = calibrateAccent(rawAccent, surface, isLight);
  const calibratedSecondary = calibrateAccent(rawSecondary, surface, isLight);
  const calibratedWarm = calibrateAccent(rawWarm, surface, isLight);
  const accentInk = pickInk(calibratedAccent);

  return {
    tokens: {
      bg,
      surface,
      surface2,
      surface3,
      text,
      muted,
      faint,
      accent: calibratedAccent,
      accent2: calibratedSecondary,
      accentInk,
      good: isLight ? '#2c8a66' : '#59c79b',
      warn: calibratedWarm,
      bad: isLight ? '#c74c62' : '#ec7386',
      line,
      lineSoft,
      gradient: false,
      styleMode: 'astral',
    },
    metrics: {
      textContrast: Number(contrastRatio(text, surface).toFixed(2)),
      accentContrast: Number(contrastRatio(calibratedAccent, surface).toFixed(2)),
    },
  };
}

function extractSeedsFromFile(file) {
  return new Promise((resolve, reject) => {
    if (!file) {
      reject(new Error('未选择图片文件'));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.onload = () => {
      const dataUrl = reader.result;
      const img = new Image();
      img.onerror = () => reject(new Error('图片解码失败，请换一张 PNG / JPG / WEBP'));
      img.onload = () => {
        const size = 64;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, size, size);
        const { data } = ctx.getImageData(0, 0, size, size);
        resolve({ seeds: extractMonetSeedsFromImageData(data, size, size), previewUrl: dataUrl });
      };
      img.src = dataUrl;
    };
    reader.readAsDataURL(file);
  });
}

/**
 * Builds the interactive Monet Color Studio card for the Settings appearance section.
 */
export function createMonetCard({ getIsLight, onApply, report } = {}) {
  const card = document.createElement('section');
  card.className = 'monet-card full';

  let seeds = ['#5b6be8', '#b056d9', '#c48c24', '#2e8ab0', '#e54d5d'];
  let activeSeedIdx = 0;
  let isLight = Boolean(getIsLight?.() ?? true);
  let mood = 'balanced';

  const head = document.createElement('div');
  head.className = 'monet-head';
  const title = document.createElement('strong');
  title.textContent = '莫奈取色工坊';
  const metricsEl = document.createElement('span');
  head.append(title, metricsEl);

  const drop = document.createElement('div');
  drop.className = 'monet-drop';
  drop.tabIndex = 0;
  drop.setAttribute('role', 'button');
  drop.setAttribute('aria-label', '上传图片提取莫奈配色');

  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = 'image/png,image/jpeg,image/webp,image/*';
  fileInput.hidden = true;

  const thumb = document.createElement('img');
  thumb.className = 'monet-thumb';
  thumb.alt = '取色预览';

  const dropText = document.createElement('div');
  dropText.style.cssText = 'display:flex;flex-direction:column;gap:2px;';
  const dropMain = document.createElement('strong');
  dropMain.style.fontSize = '12px';
  dropMain.textContent = '点击或拖入图片进行莫奈取色';
  const dropSub = document.createElement('small');
  dropSub.className = 'field-hint';
  dropSub.textContent = '纯本地 Canvas 离线采样 5 组色相，自动校准 WCAG 对比度（不保存原图）';
  dropText.append(dropMain, dropSub);
  drop.append(thumb, dropText, fileInput);

  const swatchRow = document.createElement('div');
  swatchRow.className = 'monet-swatches';

  const controls = document.createElement('div');
  controls.className = 'monet-controls';

  const segWrap = document.createElement('div');
  segWrap.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;align-items:center;';

  const baseSeg = document.createElement('div');
  baseSeg.className = 'monet-seg';
  baseSeg.setAttribute('role', 'group');
  baseSeg.setAttribute('aria-label', '生成底色明暗');

  const moodSeg = document.createElement('div');
  moodSeg.className = 'monet-seg';
  moodSeg.setAttribute('role', 'group');
  moodSeg.setAttribute('aria-label', '色彩情绪浓度');

  const applyBtn = document.createElement('button');
  applyBtn.type = 'button';
  applyBtn.className = 'primary';
  applyBtn.append(createIcon('check', { size: 15 }), document.createTextNode(' 应用莫奈配色'));

  segWrap.append(baseSeg, moodSeg);
  controls.append(segWrap, applyBtn);
  card.append(head, drop, swatchRow, controls);

  const currentDerived = () => {
    const accent = seeds[activeSeedIdx % seeds.length];
    const secondary = seeds[(activeSeedIdx + 1) % seeds.length];
    const warm = seeds[(activeSeedIdx + 2) % seeds.length];
    return deriveMonetTheme({ accent, secondary, warm, isLight, mood });
  };

  function renderState() {
    const { metrics } = currentDerived();
    metricsEl.textContent = `文本对比度 ${metrics.textContrast}x · 强调对比度 ${metrics.accentContrast}x`;

    swatchRow.replaceChildren();
    seeds.forEach((hex, idx) => {
      const pill = document.createElement('button');
      pill.type = 'button';
      pill.className = 'monet-seed';
      pill.setAttribute('aria-pressed', idx === activeSeedIdx ? 'true' : 'false');
      const dot = document.createElement('span');
      dot.className = 'monet-dot';
      dot.style.background = hex;
      const code = document.createElement('span');
      code.textContent = idx === activeSeedIdx ? `主色 ${hex}` : hex;
      pill.append(dot, code);
      pill.addEventListener('click', () => {
        activeSeedIdx = idx;
        renderState();
      });
      swatchRow.append(pill);
    });

    baseSeg.replaceChildren();
    for (const [val, label] of [[true, '浅色基底'], [false, '深色基底']]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.setAttribute('aria-pressed', isLight === val ? 'true' : 'false');
      b.addEventListener('click', () => {
        isLight = val;
        renderState();
      });
      baseSeg.append(b);
    }

    moodSeg.replaceChildren();
    for (const [val, label] of [['quiet', '静谧'], ['balanced', '均衡'], ['vivid', '鲜明']]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.setAttribute('aria-pressed', mood === val ? 'true' : 'false');
      b.addEventListener('click', () => {
        mood = val;
        renderState();
      });
      moodSeg.append(b);
    }
  }

  async function handleFile(file) {
    if (!file) return;
    try {
      const result = await extractSeedsFromFile(file);
      seeds = result.seeds;
      activeSeedIdx = 0;
      thumb.src = result.previewUrl;
      thumb.classList.add('has-img');
      dropMain.textContent = `已从「${file.name || '图片'}」提取 5 组色彩`;
      renderState();
      const derived = currentDerived();
      onApply?.(derived.tokens, { ...derived, isLight, autoExtracted: true });
      report?.('已提取莫奈配色并实时应用');
    } catch (err) {
      report?.(err?.message || '提取图片色彩失败', true);
    }
  }

  drop.addEventListener('click', () => fileInput.click());
  drop.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInput.click();
    }
  });
  fileInput.addEventListener('change', () => {
    const [file] = fileInput.files ?? [];
    if (file) void handleFile(file);
    fileInput.value = '';
  });
  drop.addEventListener('dragover', (e) => {
    e.preventDefault();
    drop.classList.add('is-drag');
  });
  drop.addEventListener('dragleave', () => drop.classList.remove('is-drag'));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('is-drag');
    const [file] = e.dataTransfer?.files ?? [];
    if (file) void handleFile(file);
  });

  applyBtn.addEventListener('click', () => {
    const derived = currentDerived();
    onApply?.(derived.tokens, { ...derived, isLight, autoExtracted: false });
    report?.(`已应用${isLight ? '浅色' : '深色'}莫奈配色（对比度 ${derived.metrics.accentContrast}x）`);
  });

  renderState();
  return card;
}
