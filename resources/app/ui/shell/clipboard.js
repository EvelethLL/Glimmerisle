// Copy in the host document: settings frames have an opaque sandbox origin.
const PNG_DATA_URL = /^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/;
const MAX_CARD_BYTES = 8 * 1024 * 1024;

function decodePngBlob(dataUrl, win) {
  const match = PNG_DATA_URL.exec(String(dataUrl ?? '').trim());
  if (!match) throw new Error('名片图片格式无效（仅支持 PNG）');
  const b64 = match[1].replace(/\s+/g, '');
  if (!b64 || b64.length % 4 === 1) throw new Error('名片图片数据不完整');
  const approxBytes = Math.floor((b64.length * 3) / 4);
  if (approxBytes > MAX_CARD_BYTES) throw new Error('名片图片过大（超过 8 MB）');
  const atobFn = win?.atob ?? globalThis.atob;
  const binary = atobFn(b64);
  if (binary.length > MAX_CARD_BYTES) throw new Error('名片图片过大（超过 8 MB）');
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const BlobCtor = win?.Blob ?? globalThis.Blob;
  return new BlobCtor([bytes], { type: 'image/png' });
}

export async function writeClipboardText(value,doc=document){
  try{await doc.defaultView.navigator.clipboard.writeText(value);return;}catch{/* Older desktop/browser clipboard implementations use selection. */}
  const active=doc.activeElement,selection=doc.defaultView.getSelection(),ranges=[];
  for(let i=0;i<(selection?.rangeCount||0);i++)ranges.push(selection.getRangeAt(i).cloneRange());
  const field=doc.createElement('textarea');field.value=value;field.readOnly=true;field.setAttribute('aria-hidden','true');field.style.cssText='position:fixed;left:-10000px;top:0;opacity:0;';
  doc.body.append(field);
  try{field.select();if(!doc.execCommand('copy'))throw Error('复制失败，请重试');}
  finally{field.value='';field.remove();active?.focus?.({preventScroll:true});if(selection){selection.removeAllRanges();for(const range of ranges)selection.addRange(range);}}
}

export async function writeClipboardImage(dataUrl, doc = document) {
  const win = doc.defaultView ?? globalThis;
  const blob = decodePngBlob(dataUrl, win);
  // 桌面端优先走 Electron 主进程原生剪贴板，绕开沙箱 iframe 焦点限制。
  if (typeof win?.glimmerisleShell?.writeClipboardImage === 'function') {
    const res = await win.glimmerisleShell.writeClipboardImage(dataUrl);
    if (res?.ok === true) return;
    throw new Error(res?.error || '写入系统剪贴板失败，请重试或改用「保存 PNG」');
  }
  const clip = win?.navigator?.clipboard;
  const ItemCtor = win?.ClipboardItem ?? globalThis.ClipboardItem;
  if (typeof clip?.write !== 'function' || typeof ItemCtor !== 'function') {
    throw new Error('当前环境不支持直接复制图片，请点击「保存 PNG」');
  }
  try {
    win?.focus?.();
    await clip.write([new ItemCtor({ 'image/png': blob })]);
  } catch (err) {
    const detail = err?.message ? `（${err.message}）` : '';
    throw new Error(`写入系统剪贴板失败${detail}，请重试或改用「保存 PNG」`);
  }
}

export function downloadImageDataUrl(dataUrl, filename = 'mbti-card.png', doc = document) {
  const win = doc.defaultView ?? globalThis;
  const blob = decodePngBlob(dataUrl, win);
  let safe = String(filename ?? 'mbti-card.png').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim().slice(0, 100).replace(/[. ]+$/, '') || 'mbti-card.png';
  if (!/\.png$/i.test(safe)) safe += '.png';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(safe)) safe = 'card-' + safe;
  const url = win.URL.createObjectURL(blob);
  const link = doc.createElement('a');
  link.href = url;
  link.download = safe;
  link.hidden = true;
  doc.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    win.setTimeout(() => win.URL.revokeObjectURL(url), 1000);
  }
}
