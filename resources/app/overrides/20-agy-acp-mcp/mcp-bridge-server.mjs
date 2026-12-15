import http from 'node:http';
import crypto from 'node:crypto';

const HOOK_TIMEOUT_MS = 5000;

function constantTimeEqual(a, b) {
  const bufA = Buffer.from(String(a ?? ''), 'utf8');
  const bufB = Buffer.from(String(b ?? ''), 'utf8');
  if (!bufA.length || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  const raw = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(raw),
    'cache-control': 'no-store',
  });
  res.end(raw);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 10 * 1024 * 1024) {
        req.destroy();
        reject(new Error('Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sanitizeSchema(parameters) {
  const schema = parameters && typeof parameters === 'object' ? JSON.parse(JSON.stringify(parameters)) : {};
  if (!schema.type) schema.type = 'object';
  if (schema.type === 'object' && (!schema.properties || typeof schema.properties !== 'object')) {
    schema.properties = {};
  }
  return schema;
}

export function toMcpToolDefinitions(tools = []) {
  if (!Array.isArray(tools)) return [];
  return tools
    .map((t) => {
      const fn = t?.function ?? t;
      const name = String(fn?.name ?? '').trim();
      if (!name) return null;
      return {
        name,
        description: String(fn?.description ?? ''),
        inputSchema: sanitizeSchema(fn?.parameters),
      };
    })
    .filter(Boolean);
}

function extractImageBlocks(mediaParts = []) {
  const images = [];
  for (const part of mediaParts) {
    if (part?.type === 'image_url' && typeof part.image_url?.url === 'string') {
      const m = /^data:([^;\s]+);base64,([\s\S]+)$/i.exec(part.image_url.url.trim());
      if (m) {
        images.push({ type: 'image', mimeType: m[1], data: m[2].replace(/\s+/g, '') });
      }
    }
  }
  return images;
}

async function runHooks(hooks, payload, log) {
  for (const { ownerId, fn, recordError, managesTimeout } of hooks || []) {
    let timer;
    try {
      const call = Promise.resolve(fn(payload));
      const r = await (managesTimeout ? call : Promise.race([
        call,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ __timeout: true }), HOOK_TIMEOUT_MS);
        }),
      ]));
      if (r?.__timeout) {
        recordError?.(new Error(`hook 超时（${HOOK_TIMEOUT_MS}ms）`));
        log?.warn?.(`[agy-acp-mcp] hook ${ownerId} 超时，跳过`);
      }
    } catch (err) {
      log?.error?.(`[agy-acp-mcp] hook ${ownerId} 异常（不阻断）：${err?.message ?? err}`);
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Loopback-only HTTP bridge enabling the spawned stdio MCP server to inspect
 * and invoke Glimmerisle's live per-turn tool registry and hooks.
 */
export function createMcpBridgeServer({ log = console } = {}) {
  const token = `mcpb_${crypto.randomBytes(24).toString('hex')}`;
  const activeTurns = new Map();
  const lastToolsByChat = new Map();
  let port = 0;

  async function handleRequest(req, res) {
    const auth = String(req.headers.authorization ?? '');
    const m = auth.match(/^Bearer\s+(.+)$/i);
    if (!m || !constantTimeEqual(m[1].trim(), token)) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized' });
      return;
    }

    let url;
    try {
      url = new URL(req.url || '/', `http://127.0.0.1:${port || 80}`);
    } catch {
      sendJson(res, 400, { ok: false, error: 'Invalid URL' });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/tools') {
      const chatKey = String(url.searchParams.get('chatKey') || '').trim();
      const active = activeTurns.get(chatKey);
      const tools = active?.mcpTools ?? lastToolsByChat.get(chatKey) ?? [];
      sendJson(res, 200, { ok: true, tools });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/call') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, 400, { ok: false, isError: true, text: `错误：${err.message}` });
        return;
      }

      const chatKey = String(body?.chatKey || '').trim();
      const name = String(body?.name || '').trim();
      const args = body?.arguments && typeof body.arguments === 'object' ? body.arguments : {};
      const turn = activeTurns.get(chatKey);

      if (!turn) {
        sendJson(res, 200, { ok: false, isError: true, text: '错误：当前对话轮次已结束，请勿重复调用工具' });
        return;
      }

      const startedAt = Date.now();
      const argsRaw = JSON.stringify(args);
      await runHooks(turn.hooksOf?.('before-tool'), { ...turn.hookContext, toolName: name, argsRaw }, turn.log || log);

      let toolOk = false;
      let resultText = '';
      let imageBlocks = [];
      let finished = false;
      let finishReason = null;

      try {
        let r = await turn.invokeTool(name, args, turn.execContext);
        // registry 包一层执行结果；捆绑工具自身也有业务 ok/result，兼容直接注入调用。
        if (r?.ok && r.result && typeof r.result === 'object' && typeof r.result.ok === 'boolean') {
          r = r.result;
        }
        if (Array.isArray(r?.mediaParts) && r.mediaParts.length > 0) {
          imageBlocks = extractImageBlocks(r.mediaParts);
        }
        if (r?.ok) {
          toolOk = true;
          const { mediaParts: _omitted, ...business } = r;
          const value = Object.hasOwn(r, 'result') ? r.result : business;
          resultText = typeof value === 'string' ? value : JSON.stringify(value);
          if (name === 'finish') {
            finished = true;
            finishReason = args.reason ?? args.summary ?? 'finish';
          }
        } else {
          resultText = `错误：${r?.error ?? '执行失败'}`;
        }
      } catch (err) {
        resultText = `错误：${err?.message ?? err}`;
      }

      const durationMs = Math.max(0, Date.now() - startedAt);
      await runHooks(
        turn.hooksOf?.('after-tool'),
        { ...turn.hookContext, toolName: name, argsRaw, result: resultText },
        turn.log || log,
      );

      turn.onToolEvent?.({
        name,
        args,
        resultText,
        ok: toolOk,
        startedAt,
        durationMs,
        finished,
        finishReason,
      });

      sendJson(res, 200, {
        ok: toolOk,
        isError: !toolOk,
        text: resultText,
        images: imageBlocks,
        finished,
        finishReason,
      });
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Not found' });
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      log?.warn?.(`[agy-acp-mcp] MCP 桥接请求处理异常：${err?.message ?? err}`);
      if (!res.destroyed && !res.writableEnded) {
        sendJson(res, 500, { ok: false, isError: true, error: 'Internal bridge error' });
      }
    });
  });

  return {
    get token() {
      return token;
    },
    get baseUrl() {
      return port ? `http://127.0.0.1:${port}` : '';
    },
    registerTurn(chatKey, ctx) {
      const key = String(chatKey || 'default');
      const mcpTools = toMcpToolDefinitions(ctx.tools);
      lastToolsByChat.set(key, mcpTools);
      activeTurns.set(key, { ...ctx, mcpTools });
      return mcpTools.map((t) => t.name);
    },
    clearActiveTurn(chatKey) {
      activeTurns.delete(String(chatKey || 'default'));
    },
    async start() {
      if (port) return this.baseUrl;
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.removeListener('error', reject);
          const addr = server.address();
          port = typeof addr === 'object' && addr ? addr.port : 0;
          resolve();
        });
      });
      return this.baseUrl;
    },
    async close() {
      activeTurns.clear();
      if (!server.listening) return;
      await new Promise((resolve) => server.close(() => resolve()));
      port = 0;
    },
  };
}
