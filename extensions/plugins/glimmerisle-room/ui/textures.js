// Procedural canvas textures for the Washitsu diorama (100% offline, no external URLs)
import * as THREE from './vendor/three.module.js';

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

function asTexture(canvas, { repeatX = 1, repeatY = 1, linear = false } = {}) {
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = linear ? THREE.NoColorSpace : THREE.SRGBColorSpace;
  if (repeatX !== 1 || repeatY !== 1) {
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(repeatX, repeatY);
  }
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

/**
 * 浅灰蓝暗纹黑边榻榻米 / 星屿夜蓝 / 暖木地板纹理
 */
export function createFloorTexture(palette = 'washitsu') {
  const c = makeCanvas(512, 512);
  const ctx = c.getContext('2d');

  if (palette === 'warmwood') {
    ctx.fillStyle = '#e7cfab';
    ctx.fillRect(0, 0, 512, 512);
    const plankW = 64;
    for (let x = 0; x < 512; x += plankW) {
      ctx.fillStyle = (x / plankW) % 2 === 0 ? '#e5cba4' : '#ebd4b2';
      ctx.fillRect(x, 0, plankW, 512);
      ctx.strokeStyle = 'rgba(138, 98, 56, 0.24)';
      ctx.lineWidth = 2;
      ctx.strokeRect(x + 0.5, 0, plankW - 1, 512);
      for (let y = 0; y < 512; y += 16) {
        ctx.fillStyle = 'rgba(155, 110, 66, 0.06)';
        ctx.fillRect(x + 4, y + (x % 3) * 4, plankW - 8, 2);
      }
      const jointY = ((x / plankW) * 140 + 60) % 512;
      ctx.fillStyle = 'rgba(128, 88, 48, 0.28)';
      ctx.fillRect(x, jointY, plankW, 2);
    }
    return asTexture(c, { repeatX: 2, repeatY: 2 });
  }

  const isGlimmer = palette === 'glimmer';
  const baseBg = isGlimmer ? '#8ca0b8' : '#b7cad4';
  const weaveTone = isGlimmer ? 'rgba(68, 86, 114, 0.14)' : 'rgba(130, 154, 168, 0.18)';
  const ringStroke = isGlimmer ? 'rgba(218, 229, 248, 0.34)' : 'rgba(244, 249, 252, 0.42)';
  const ringDark = isGlimmer ? 'rgba(42, 56, 82, 0.18)' : 'rgba(98, 122, 138, 0.18)';
  const borderColor = isGlimmer ? '#222b3d' : '#1e2833';

  ctx.fillStyle = baseBg;
  ctx.fillRect(0, 0, 512, 512);

  // Subtle tatami rush weave lines
  ctx.fillStyle = weaveTone;
  for (let y = 0; y < 512; y += 4) {
    ctx.fillRect(0, y, 512, 1);
  }

  // Damask floral/circle motif inspired by the real room's tatami
  for (let row = 0; row < 4; row++) {
    for (let col = 0; col < 4; col++) {
      const cx = col * 128 + (row % 2 === 0 ? 48 : 80);
      const cy = row * 128 + 64;
      ctx.strokeStyle = ringStroke;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(cx, cy, 26, 0, Math.PI * 2);
      ctx.stroke();

      ctx.strokeStyle = ringDark;
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(cx + 22, cy - 18, 14, 0, Math.PI * 2);
      ctx.stroke();

      ctx.fillStyle = ringStroke;
      ctx.beginPath();
      ctx.arc(cx - 26, cy + 20, 6, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Tatami black-navy cloth borders (2x2 mats across 512x512)
  ctx.fillStyle = borderColor;
  ctx.fillRect(0, 0, 512, 10);
  ctx.fillRect(0, 250, 512, 12);
  ctx.fillRect(0, 502, 512, 10);
  ctx.fillRect(0, 0, 10, 512);
  ctx.fillRect(251, 0, 10, 512);
  ctx.fillRect(502, 0, 10, 512);

  // Subtle gold/ice-blue geometric trim on border
  ctx.fillStyle = isGlimmer ? 'rgba(164, 188, 255, 0.22)' : 'rgba(186, 206, 224, 0.2)';
  ctx.fillRect(0, 255, 512, 2);
  ctx.fillRect(255, 0, 2, 512);

  return asTexture(c, { repeatX: 1, repeatY: 1 });
}

/**
 * 原木和纸障子推拉门贴图
 */
export function createShojiTexture(night = false) {
  const c = makeCanvas(256, 384);
  const ctx = c.getContext('2d');

  ctx.fillStyle = night ? '#d9cfa8' : '#f7f3e8';
  ctx.fillRect(0, 0, 256, 384);

  // Outer pale wood frame
  const wood = '#d6b68d';
  const woodShade = '#be9b70';
  ctx.fillStyle = wood;
  ctx.fillRect(0, 0, 256, 18);
  ctx.fillRect(0, 366, 256, 18);
  ctx.fillRect(0, 0, 18, 384);
  ctx.fillRect(238, 0, 18, 384);

  // Inner kumiko lattice
  ctx.fillStyle = woodShade;
  for (let x = 64; x < 238; x += 56) {
    ctx.fillRect(x, 18, 6, 348);
  }
  for (let y = 76; y < 366; y += 58) {
    ctx.fillRect(18, y, 220, 6);
  }

  return asTexture(c);
}

/**
 * 桌面屏幕小图（iMac / 笔记本 / 游戏本 / 平板）
 */
export function createScreenTexture(kind = 'imac') {
  const c = makeCanvas(256, 160);
  const ctx = c.getContext('2d');

  if (kind === 'imac') {
    ctx.fillStyle = '#182030';
    ctx.fillRect(0, 0, 256, 160);
    ctx.fillStyle = '#253147';
    ctx.fillRect(0, 0, 56, 160);
    ctx.fillStyle = '#6f8ef2';
    ctx.fillRect(12, 16, 32, 8);
    ctx.fillStyle = 'rgba(220, 232, 255, 0.24)';
    for (let y = 38; y < 142; y += 16) ctx.fillRect(10, y, 36, 6);
    // Main structured note/chat bubbles
    ctx.fillStyle = '#2c3a54';
    ctx.fillRect(70, 18, 168, 28);
    ctx.fillStyle = '#9db8ff';
    ctx.fillRect(80, 27, 118, 5);
    ctx.fillStyle = '#2a364c';
    ctx.fillRect(70, 56, 150, 36);
    ctx.fillStyle = '#dce6fa';
    ctx.fillRect(80, 66, 124, 4);
    ctx.fillRect(80, 76, 90, 4);
    ctx.fillStyle = '#4e69b8';
    ctx.fillRect(128, 104, 110, 30);
    ctx.fillStyle = '#f2f6ff';
    ctx.fillRect(138, 115, 82, 5);
  } else if (kind === 'gaming') {
    ctx.fillStyle = '#14263a';
    ctx.fillRect(0, 0, 256, 160);
    // Sea-horizon game backdrop
    const grad = ctx.createLinearGradient(0, 0, 0, 110);
    grad.addColorStop(0, '#5a8ec9');
    grad.addColorStop(1, '#265380');
    ctx.fillStyle = grad;
    ctx.fillRect(8, 8, 240, 112);
    ctx.fillStyle = '#1b3d5c';
    ctx.fillRect(8, 86, 240, 34);
    // Hotbars at bottom
    ctx.fillStyle = '#101824';
    ctx.fillRect(42, 126, 172, 22);
    for (let i = 0; i < 8; i++) {
      ctx.fillStyle = i % 2 === 0 ? '#68c3ff' : '#96a8ff';
      ctx.fillRect(48 + i * 20, 131, 14, 12);
    }
  } else if (kind === 'macbook') {
    ctx.fillStyle = '#1a1f32';
    ctx.fillRect(0, 0, 256, 160);
    ctx.fillStyle = '#495896';
    ctx.fillRect(16, 18, 138, 108);
    ctx.fillStyle = '#c4a8ff';
    ctx.fillRect(32, 36, 26, 68);
    ctx.fillStyle = '#92d2ff';
    ctx.fillRect(66, 44, 24, 60);
    ctx.fillStyle = '#f7c2da';
    ctx.fillRect(98, 40, 26, 64);
    ctx.fillStyle = '#262e48';
    ctx.fillRect(166, 18, 74, 108);
    for (let y = 28; y < 118; y += 14) {
      ctx.fillStyle = 'rgba(216, 226, 255, 0.36)';
      ctx.fillRect(174, y, 56, 5);
    }
  } else {
    // Tablet warm notes
    ctx.fillStyle = '#fdf4de';
    ctx.fillRect(0, 0, 256, 160);
    ctx.fillStyle = '#5c4b3a';
    for (let y = 22; y < 142; y += 16) {
      ctx.fillRect(22, y, y % 32 === 0 ? 180 : 148, 5);
    }
  }

  return asTexture(c);
}

/**
 * 墙面生活挂历贴图
 */
export function createCalendarTexture(dayKey = '', certSinceDate = '') {
  const c = makeCanvas(256, 320);
  const ctx = c.getContext('2d');

  ctx.fillStyle = '#faf8f2';
  ctx.fillRect(0, 0, 256, 320);
  ctx.fillStyle = '#627cd6';
  ctx.fillRect(0, 0, 256, 72);

  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayKey || ''));
  const monthLabel = m ? `${m[1]}.${m[2]}` : 'GLIMMER';
  const dayNum = m ? Number(m[3]) : 28;

  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 28px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(monthLabel, 128, 46);

  ctx.fillStyle = '#d8e0ef';
  for (let r = 0; r < 5; r++) {
    for (let col = 0; col < 7; col++) {
      const idx = r * 7 + col + 1;
      if (idx > 31) continue;
      const x = 22 + col * 31;
      const y = 102 + r * 38;
      if (idx === dayNum) {
        ctx.fillStyle = '#627cd6';
        ctx.beginPath();
        ctx.arc(x + 10, y + 10, 12, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#ffffff';
      } else {
        ctx.fillStyle = '#5b667d';
      }
      ctx.font = 'bold 14px sans-serif';
      ctx.fillText(String(idx), x + 10, y + 15);
    }
  }

  const cm = /^\d{4}-(\d{2})-(\d{2})$/.exec(String(certSinceDate || '').trim());
  const footerText = cm ? `✦ ${cm[1]}.${cm[2]} 纪念日` : '✦ GLIMMERISLE';
  ctx.fillStyle = '#8b9ac2';
  ctx.font = '14px sans-serif';
  ctx.fillText(footerText, 128, 300);

  return asTexture(c);
}

/**
 * 双子星纪念挂画贴图
 */
export function createTwinStarArtTexture() {
  const c = makeCanvas(256, 256);
  const ctx = c.getContext('2d');
  const grad = ctx.createLinearGradient(0, 0, 256, 256);
  grad.addColorStop(0, '#0f1c3f');
  grad.addColorStop(1, '#26386e');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 256, 256);

  const drawStar = (cx, cy, r, color) => {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(cx, cy - r);
    ctx.quadraticCurveTo(cx + r * 0.18, cy - r * 0.18, cx + r, cy);
    ctx.quadraticCurveTo(cx + r * 0.18, cy + r * 0.18, cx, cy + r);
    ctx.quadraticCurveTo(cx - r * 0.18, cy + r * 0.18, cx - r, cy);
    ctx.quadraticCurveTo(cx - r * 0.18, cy - r * 0.18, cx, cy - r);
    ctx.fill();
  };

  drawStar(102, 144, 54, '#eaf2ff');
  drawStar(176, 86, 28, '#ffd98a');

  return asTexture(c);
}

/**
 * 银河星空粒子柔光贴图
 */
export function createStarSpriteTexture() {
  const c = makeCanvas(64, 64);
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(32, 32, 1, 32, 32, 31);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.28, 'rgba(220,235,255,0.85)');
  g.addColorStop(0.6, 'rgba(160,190,255,0.22)');
  g.addColorStop(1, 'rgba(160,190,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  return asTexture(c);
}
