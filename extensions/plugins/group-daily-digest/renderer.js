import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

const BROWSER_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
];

export function findBrowserExecutable(customPath = '') {
  const custom = String(customPath || '').trim();
  if (custom && fs.existsSync(custom)) return custom;
  for (const candidate of BROWSER_CANDIDATES) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // continue
    }
  }
  return '';
}

const TG_AVATAR_EXTS = [
  ['.jpg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
];
const TG_AVATAR_DISK_TTL_MS = 6 * 3600_000;
const TG_AVATAR_FETCH_TIMEOUT_MS = 12_000;

function readLocalServerConfig(dataDir) {
  if (!dataDir) return { port: 3210, token: '' };
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
    const port = Number(cfg?.server?.port);
    const token = typeof cfg?.server?.token === 'string' ? cfg.server.token.trim() : '';
    return { port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : 3210, token };
  } catch {
    return { port: 3210, token: '' };
  }
}

function readTelegramDiskAvatar(dataDir, uid) {
  if (!dataDir || !/^\d{1,19}$/.test(uid)) return { uri: '', fresh: false };
  const dir = path.join(dataDir, 'telegram-media-cache', 'avatars');
  const now = Date.now();
  for (const [ext, mime] of TG_AVATAR_EXTS) {
    const filePath = path.join(dir, `${uid}${ext}`);
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile() || stat.size < 128 || stat.size > 512 * 1024) continue;
      const buf = fs.readFileSync(filePath);
      return {
        uri: `data:${mime};base64,${buf.toString('base64')}`,
        fresh: now - stat.mtimeMs < TG_AVATAR_DISK_TTL_MS,
      };
    } catch {
      // try next extension
    }
  }
  return { uri: '', fresh: false };
}

function requestLocalTelegramAvatar({ port, token, uid, refresh = false, signal }) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(''); return; }
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    const reqPath = `/api/telegram/avatar?userId=${encodeURIComponent(uid)}${refresh ? '&refresh=1' : ''}`;
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method: 'GET',
      headers,
      timeout: TG_AVATAR_FETCH_TIMEOUT_MS,
    }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        resolve('');
        return;
      }
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > 1024 * 1024) {
          req.destroy();
          resolve('');
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          const json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const dataUrl = typeof json?.dataUrl === 'string' ? json.dataUrl.trim() : '';
          if (json?.found && /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(dataUrl)) {
            resolve(dataUrl.replace(/^data:image\/jpg;/i, 'data:image/jpeg;'));
          } else {
            resolve('');
          }
        } catch {
          resolve('');
        }
      });
    });

    const onAbort = () => {
      req.destroy();
      resolve('');
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('timeout', () => { req.destroy(); resolve(''); });
    req.on('error', () => resolve(''));
    req.on('close', () => signal?.removeEventListener('abort', onAbort));
    req.end();
  });
}

/**
 * 抓取群友真实头像：
 * - QQ 群（group:*）：通过宿主 ctx.http.fetch 拉取 q1.qlogo.cn（绝不调原生 fetch）。
 * - Telegram 群（tg:group:*）：优先读 dataDir/telegram-media-cache/avatars/ 本地缓存，
 *   缺失时通过 node:http 回退本机控制台 /api/telegram/avatar 接口。
 * 失败静默返回空项，由模板渲染精致衬线首字徽章兜底。
 */
export async function fetchAvatars({ members = [], quotes = [], chatKey = '', httpFetch = null, dataDir = '', signal } = {}) {
  const out = {};
  const ck = String(chatKey || '');
  const isQq = ck.startsWith('group:');
  const isTg = ck.startsWith('tg:group:');
  if (!isQq && !isTg) return out;

  const ids = [...new Set([
    ...members.map((m) => String(m?.userId ?? '').trim()),
    ...quotes.map((q) => String(q?.userId ?? '').trim()),
  ].filter((id) => (isQq ? /^\d{5,13}$/.test(id) : /^\d{1,19}$/.test(id))))].slice(0, 16);

  if (ids.length === 0) return out;

  if (isTg) {
    const missing = [];
    for (const uid of ids) {
      if (signal?.aborted) return out;
      const disk = readTelegramDiskAvatar(dataDir, uid);
      if (disk.uri) out[uid] = disk.uri;
      if (!disk.uri || !disk.fresh) missing.push({ uid, refresh: Boolean(disk.uri && !disk.fresh) });
    }
    if (missing.length === 0 || !dataDir) return out;

    const serverCfg = readLocalServerConfig(dataDir);
    const concurrency = 3;
    let cursor = 0;
    async function tgWorker() {
      while (cursor < missing.length) {
        if (signal?.aborted) return;
        const item = missing[cursor++];
        const uri = await requestLocalTelegramAvatar({
          port: serverCfg.port,
          token: serverCfg.token,
          uid: item.uid,
          refresh: item.refresh,
          signal,
        });
        if (uri) out[item.uid] = uri;
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, missing.length) }, () => tgWorker()));
    return out;
  }

  if (typeof httpFetch !== 'function') return out;

  const concurrency = 4;
  let cursor = 0;

  async function qqWorker() {
    while (cursor < ids.length) {
      if (signal?.aborted) return;
      const idx = cursor++;
      const uid = ids[idx];
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(new Error('avatar timeout')), 3000);
      const onParentAbort = () => ac.abort(signal.reason);
      signal?.addEventListener('abort', onParentAbort, { once: true });
      try {
        const res = await httpFetch(`https://q1.qlogo.cn/g?b=qq&nk=${uid}&s=100`, {
          method: 'GET',
          signal: ac.signal,
          maxBytes: 512 * 1024,
          timeoutMs: 3000,
        });
        if (!res || !res.ok) continue;
        const ct = String(res.headers?.get?.('content-type') || 'image/jpeg').split(';')[0].trim().toLowerCase();
        if (!/^image\/(?:png|jpeg|jpg|webp|gif)$/.test(ct)) continue;
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length < 128 || buf.length > 512 * 1024) continue;
        out[uid] = `data:${ct === 'image/jpg' ? 'image/jpeg' : ct};base64,${buf.toString('base64')}`;
      } catch {
        // silent fallback to monogram
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onParentAbort);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, () => qqWorker()));
  return out;
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.eventListeners = new Map();
  }

  async connect(timeoutMs = 10000) {
    const WS = globalThis.WebSocket;
    if (typeof WS !== 'function') throw new Error('当前 Node 环境不支持内置 WebSocket');
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('连接浏览器调试端口超时')), timeoutMs);
      const ws = new WS(this.wsUrl);
      this.ws = ws;
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('浏览器调试 WebSocket 连接失败'));
      }, { once: true });
      ws.addEventListener('message', (ev) => {
        let msg;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: ok, reject: fail, timer: pt } = this.pending.get(msg.id);
          clearTimeout(pt);
          this.pending.delete(msg.id);
          if (msg.error) fail(new Error(msg.error.message || JSON.stringify(msg.error)));
          else ok(msg.result);
        } else if (msg.method) {
          const key = `${msg.sessionId || ''}:${msg.method}`;
          const list = this.eventListeners.get(key);
          if (list) {
            for (const fn of [...list]) fn(msg.params);
          }
        }
      });
    });
  }

  send(method, params = {}, sessionId = '', timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 指令超时：${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
      this.ws.send(JSON.stringify(payload));
    });
  }

  waitEvent(method, sessionId = '', timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const key = `${sessionId || ''}:${method}`;
      const list = this.eventListeners.get(key) || [];
      const timer = setTimeout(() => {
        const cur = this.eventListeners.get(key) || [];
        this.eventListeners.set(key, cur.filter((x) => x !== handler));
        reject(new Error(`等待浏览器事件超时：${method}`));
      }, timeoutMs);
      const handler = (params) => {
        clearTimeout(timer);
        const cur = this.eventListeners.get(key) || [];
        this.eventListeners.set(key, cur.filter((x) => x !== handler));
        resolve(params);
      };
      list.push(handler);
      this.eventListeners.set(key, list);
    });
  }

  close() {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('CDP 连接已关闭'));
    }
    this.pending.clear();
    this.eventListeners.clear();
    try { this.ws?.close(); } catch { /* ignore */ }
  }
}

function waitForWsEndpoint(proc, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => {
      reject(new Error(`等待无头浏览器启动超时：${stderr.slice(-300)}`));
    }, timeoutMs);

    const onData = (chunk) => {
      stderr += String(chunk || '');
      const m = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/[^\s]+)/i.exec(stderr);
      if (m) {
        clearTimeout(timer);
        proc.stderr?.off('data', onData);
        resolve(m[1]);
      }
    };

    proc.stderr?.on('data', onData);
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`无头浏览器提前退出（code=${code}）：${stderr.slice(-300)}`));
    });
    proc.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function buildCleanBrowserEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toUpperCase() === '__COMPAT_LAYER') continue;
    env[k] = v;
  }
  return env;
}

function isEdgeExecutable(exePath) {
  return /(?:^|[\\/])msedge(?:\.exe)?$/i.test(String(exePath || '').trim());
}

function killProcessTree(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  if (process.platform === 'win32' && Number.isInteger(proc.pid) && proc.pid > 0) {
    try {
      const killer = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => { /* fallback below */ });
      killer.unref?.();
    } catch {
      // fallback below
    }
  }
  try { proc.kill('SIGKILL'); } catch { /* ignore */ }
}

function waitProcessExit(proc, timeoutMs = 1500) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      proc.off?.('exit', done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    timer.unref?.();
    proc.once('exit', done);
  });
}

function removeDirSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup error on Windows file lock race
  }
}

/**
 * 使用本机无头 Edge/Chrome CDP 渲染 HTML 为自适应高分辨率竖版 PNG 长图。
 * 自动测量 #digest-root 实际高度，并在像素和超过 9200 时自动下调 DPR，兼容 QQ/Telegram 发送上限。
 */
export async function renderHtmlToPng({
  html,
  outputPath,
  browserPath = '',
  width = 760,
  preferredDpr = 2,
  signal,
} = {}) {
  const exe = findBrowserExecutable(browserPath);
  if (!exe) {
    throw new Error('未找到可用的 Microsoft Edge / Google Chrome，请在插件设置中填写 browserPath');
  }

  const outDir = path.dirname(outputPath);
  fs.mkdirSync(outDir, { recursive: true });

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmer-digest-'));
  const htmlFile = path.join(tmpRoot, 'digest.html');
  const profileDir = path.join(tmpRoot, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(htmlFile, html, 'utf8');

  let proc = null;
  let cdp = null;
  const onAbort = () => {
    killProcessTree(proc);
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const args = [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-sync',
      '--hide-scrollbars',
      '--mute-audio',
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
    ];
    if (isEdgeExecutable(exe)) {
      args.push('--edge-skip-compat-layer-relaunch');
    }
    args.push('about:blank');

    proc = spawn(exe, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      env: buildCleanBrowserEnv(),
    });

    const wsUrl = await waitForWsEndpoint(proc, 15000);
    cdp = new CdpClient(wsUrl);
    await cdp.connect(10000);

    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });

    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height: 1200,
      deviceScaleFactor: preferredDpr,
      mobile: false,
    }, sessionId);

    const loadPromise = cdp.waitEvent('Page.loadEventFired', sessionId, 15000);
    await cdp.send('Page.navigate', { url: pathToFileURL(htmlFile).href }, sessionId);
    await loadPromise;

    // 等待思源宋体/黑体全部加载完毕并稳定排布两帧
    const measureRes = await cdp.send('Runtime.evaluate', {
      expression: `(async () => {
        if (document.fonts && document.fonts.ready) {
          await Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, 4000))]);
        }
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const root = document.getElementById('digest-root') || document.body;
        const rect = root.getBoundingClientRect();
        return {
          width: Math.ceil(rect.width || ${width}),
          height: Math.ceil(Math.max(rect.height, root.scrollHeight, document.documentElement.scrollHeight)),
        };
      })()`,
      awaitPromise: true,
      returnByValue: true,
    }, sessionId, 15000);

    const fullHeight = Math.max(400, Number(measureRes?.result?.value?.height) || 1400);
    let dpr = preferredDpr;
    if ((width + fullHeight) * dpr > 9200) {
      dpr = Math.max(1, Math.floor((9200 / (width + fullHeight)) * 100) / 100);
    }

    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height: fullHeight,
      deviceScaleFactor: dpr,
      mobile: false,
    }, sessionId);

    const shot = await cdp.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
      fromSurface: true,
      clip: { x: 0, y: 0, width, height: fullHeight, scale: 1 },
    }, sessionId, 20000);

    if (!shot?.data) throw new Error('无头浏览器未返回 PNG 截图数据');
    const pngBuffer = Buffer.from(shot.data, 'base64');
    const tmpPng = `${outputPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPng, pngBuffer);
    fs.renameSync(tmpPng, outputPath);

    return {
      outputPath,
      bytes: pngBuffer.length,
      logicalWidth: width,
      logicalHeight: fullHeight,
      dpr,
      pixelWidth: Math.round(width * dpr),
      pixelHeight: Math.round(fullHeight * dpr),
    };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (cdp) {
      try { await cdp.send('Browser.close', {}, '', 2000); } catch { /* ignore */ }
      await waitProcessExit(proc, 1500);
    }
    try { cdp?.close(); } catch { /* ignore */ }
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      killProcessTree(proc);
    }
    setTimeout(() => {
      removeDirSafe(tmpRoot);
      if (fs.existsSync(tmpRoot)) {
        setTimeout(() => removeDirSafe(tmpRoot), 1500).unref?.();
      }
    }, 400).unref?.();
  }
}
