import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

export const TG_STICKER_EDGE = 512;
export const TG_STICKER_MAX_BYTES = 512 * 1024;
export const MAX_STICKER_CACHE_FILES = 200;

const PYTHON_WEBP_SCRIPT = `
import io, sys
from PIL import Image, ImageOps

raw = sys.stdin.buffer.read()
if not raw:
    sys.stderr.write("empty image input\\n")
    sys.exit(2)

im = Image.open(io.BytesIO(raw))
im = ImageOps.exif_transpose(im)

has_alpha = im.mode in ("RGBA", "LA", "PA") or (im.mode == "P" and "transparency" in im.info)
if has_alpha:
    if im.mode != "RGBA":
        im = im.convert("RGBA")
elif im.mode != "RGB":
    im = im.convert("RGB")

w, h = im.size
if w <= 0 or h <= 0:
    sys.stderr.write("invalid dimensions\\n")
    sys.exit(3)

if w >= h:
    nw = 512
    nh = max(1, min(512, round(h * 512 / w)))
else:
    nh = 512
    nw = max(1, min(512, round(w * 512 / h)))

if (w, h) != (nw, nh):
    resample = Image.Resampling.LANCZOS if hasattr(Image, "Resampling") else Image.LANCZOS
    im = im.resize((nw, nh), resample)

max_bytes = 512 * 1024
for q in (85, 75, 65, 50, 35):
    buf = io.BytesIO()
    im.save(buf, format="WEBP", quality=q, method=4)
    data = buf.getvalue()
    if len(data) <= max_bytes:
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()
        sys.exit(0)

sys.stderr.write("webp exceeds 512KB limit\\n")
sys.exit(4)
`.trim();

let cachedPythonBin = null;
const inFlightConversions = new Map();

function makeAbortError(signal) {
  const err = new Error(signal?.reason?.message || 'Telegram 贴纸转码已取消', { cause: signal?.reason });
  err.name = 'AbortError';
  return err;
}

export function inspectWebpHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 26) return null;
  if (buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WEBP') return null;
  const chunk = buf.toString('latin1', 12, 16);
  let width = 0;
  let height = 0;
  let animated = false;

  if (chunk === 'VP8X') {
    if (buf.length < 30) return null;
    animated = Boolean(buf[20] & 0x02);
    width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
  } else if (chunk === 'VP8L') {
    if (buf.length < 25 || buf[20] !== 0x2f) return null;
    const bits = buf.readUInt32LE(21);
    width = (bits & 0x3fff) + 1;
    height = ((bits >>> 14) & 0x3fff) + 1;
  } else if (chunk === 'VP8 ') {
    if (buf.length < 30 || buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a || (buf[20] & 1) !== 0) {
      return null;
    }
    width = buf.readUInt16LE(26) & 0x3fff;
    height = buf.readUInt16LE(28) & 0x3fff;
  } else {
    return null;
  }

  if (width <= 0 || height <= 0) return null;
  return { width, height, animated };
}

export function isCompliantStaticStickerWebp(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > TG_STICKER_MAX_BYTES) return false;
  const info = inspectWebpHeader(buf);
  if (!info || info.animated) return false;
  return Math.max(info.width, info.height) === TG_STICKER_EDGE
    && Math.min(info.width, info.height) <= TG_STICKER_EDGE;
}

function runPythonConvert(bin, sourceBuffer, { signal = null, timeoutMs = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeAbortError(signal));
      return;
    }
    const child = spawn(bin, ['-c', PYTHON_WEBP_SCRIPT], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;
    let stopError = null;

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(value);
    };
    const onAbort = () => {
      if (settled || stopError) return;
      stopError = makeAbortError(signal);
      try { child.kill(); } catch (err) { finish(err); }
    };

    const timer = setTimeout(() => {
      if (settled || stopError) return;
      stopError = new Error(`Telegram 贴纸转码超时（${timeoutMs}ms）`);
      try { child.kill(); } catch {}
    }, timeoutMs);

    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => {
      if (stderrChunks.reduce((n, b) => n + b.length, 0) < 4096) stderrChunks.push(chunk);
    });
    child.on('error', (err) => finish(stopError ?? err));
    child.on('close', (code) => {
      if (stopError) {
        finish(stopError);
        return;
      }
      const out = Buffer.concat(stdoutChunks);
      if (code !== 0 || out.length === 0) {
        const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
        finish(new Error(`Telegram 贴纸转码失败（code=${code}）：${stderrText || 'empty output'}`));
        return;
      }
      finish(null, out);
    });

    child.stdin.end(sourceBuffer);
  });
}

export async function convertBufferToStickerWebp(sourceBuffer, { signal = null, timeoutMs = 10_000, pythonBins = ['python', 'python3'] } = {}) {
  if (!Buffer.isBuffer(sourceBuffer) || sourceBuffer.length === 0) {
    throw new Error('Telegram 贴纸源图片为空');
  }
  const candidates = cachedPythonBin
    ? [cachedPythonBin, ...pythonBins.filter((b) => b !== cachedPythonBin)]
    : [...pythonBins];

  let lastErr = null;
  for (const bin of candidates) {
    try {
      const out = await runPythonConvert(bin, sourceBuffer, { signal, timeoutMs });
      cachedPythonBin = bin;
      return out;
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) throw err;
      lastErr = err;
      if (err?.code === 'ENOENT') {
        if (cachedPythonBin === bin) cachedPythonBin = null;
        continue;
      }
      throw err;
    }
  }
  throw lastErr ?? new Error('未找到可用的 Python Pillow 环境');
}

function cancellable(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(makeAbortError(signal));
  let onAbort;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      onAbort = () => reject(makeAbortError(signal));
      signal.addEventListener('abort', onAbort, { once: true });
    }),
  ]).finally(() => {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  });
}

export async function prepareTelegramStickerWebp(sourceBuffer, {
  isWebp = false,
  cacheDir = '',
  hash = '',
  signal = null,
  convertImpl = null,
  pruneCache = null,
} = {}) {
  if (!Buffer.isBuffer(sourceBuffer) || sourceBuffer.length === 0) return null;
  if (signal?.aborted) throw makeAbortError(signal);

  const imageHash = hash || crypto.createHash('sha256').update(sourceBuffer).digest('hex').slice(0, 24);

  if (isWebp && isCompliantStaticStickerWebp(sourceBuffer)) {
    return { buffer: sourceBuffer, filename: 'sticker.webp', converted: false, fromCache: false, hash: imageHash };
  }

  const cachePath = cacheDir ? path.join(cacheDir, `${imageHash}.webp`) : '';
  if (cachePath) {
    try {
      const st = await fs.promises.stat(cachePath);
      if (st.isFile() && st.size > 0 && st.size <= TG_STICKER_MAX_BYTES) {
        const cachedBuf = await fs.promises.readFile(cachePath);
        if (isCompliantStaticStickerWebp(cachedBuf)) {
          return { buffer: cachedBuf, filename: 'sticker.webp', converted: true, fromCache: true, hash: imageHash };
        }
      }
    } catch { /* cache miss */ }
  }

  const inflightKey = cachePath || imageHash;
  let task = inFlightConversions.get(inflightKey);
  if (!task) {
    const runConvert = convertImpl ?? convertBufferToStickerWebp;
    task = (async () => {
      const convertedBuf = await runConvert(sourceBuffer, { signal });
      if (!Buffer.isBuffer(convertedBuf) || convertedBuf.length === 0 || convertedBuf.length > TG_STICKER_MAX_BYTES) {
        throw new Error('转码后的 WebP 贴纸为空或超过 512KB 上限');
      }
      if (cachePath) {
        try {
          await fs.promises.mkdir(cacheDir, { recursive: true });
          const tmp = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
          await fs.promises.writeFile(tmp, convertedBuf);
          await fs.promises.rename(tmp, cachePath);
          void pruneCache?.(cacheDir, MAX_STICKER_CACHE_FILES);
        } catch { /* cache write is best-effort */ }
      }
      return { buffer: convertedBuf, filename: 'sticker.webp', converted: true, fromCache: false, hash: imageHash };
    })().finally(() => {
      if (inFlightConversions.get(inflightKey) === task) inFlightConversions.delete(inflightKey);
    });
    inFlightConversions.set(inflightKey, task);
  }

  try {
    return await cancellable(task, signal);
  } catch (err) {
    if (err?.name === 'AbortError' || signal?.aborted) throw err;
    if (isWebp) {
      return { buffer: sourceBuffer, filename: 'sticker.webp', converted: false, fromCache: false, fallbackOriginalWebp: true, hash: imageHash };
    }
    return null;
  }
}
