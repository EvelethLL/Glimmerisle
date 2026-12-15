import http from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';

export const fail = (status, code) => Object.assign(new Error(code), { status, code });
const count = value => Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0;
const safeCode = value => typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,80}$/.test(value) ? value : undefined;
export function reply(res, status, body) {
  if (res.destroyed || res.writableEnded) return;
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(text);
}
function matchesToken(header, token) {
  if (typeof token !== 'string' || token.length < 24 || token === '******') return false;
  const actual = Buffer.from(String(header || ''));
  const expected = Buffer.from(`Bearer ${token}`);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
async function readBody(req) {
  const chunks = []; let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 2 * 1024 * 1024) throw fail(413, 'request_too_large');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw fail(400, 'invalid_json'); }
}
function textContent(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every(part => part?.type === 'text' && typeof part.text === 'string')) return value.map(part => part.text).join('\n');
  throw fail(400, 'text_only');
}
/** One independent DSH model call. No conversation context, tools, or direct project writes. */
export function toModelRequest(body, route, signal) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail(400, 'invalid_request');
  if (body.stream === true) throw fail(400, 'background_nonstream_only');
  if (body.tools?.length || body.functions?.length) throw fail(400, 'tools_not_supported');
  if (![route.model, 'dsh-background'].includes(body.model)) throw fail(400, 'model_not_bound');
  if (!Array.isArray(body.messages) || !body.messages.length || body.messages.length > 512) throw fail(400, 'invalid_messages');
  const system = [], messages = []; let hasUser = false;
  for (const message of body.messages) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) throw fail(400, 'invalid_message');
    if (message.tool_calls?.length || message.function_call) throw fail(400, 'tools_not_supported');
    const text = textContent(message.content);
    if (message.role === 'system' || message.role === 'developer') {
      if (messages.length) throw fail(400, 'system_message_must_precede_conversation');
      system.push(text);
    } else if (message.role === 'user') {
      hasUser = true; messages.push({ role: 'user', content: [{ type: 'text', text }] });
    } else if (message.role === 'assistant') {
      messages.push({ id: randomUUID(), role: 'assistant', source: { kind: 'model', provider: route.provider, model: route.model }, content: [{ type: 'text', text }] });
    } else throw fail(400, 'unsupported_role');
  }
  if (!hasUser) throw fail(400, 'user_message_required');
  const requestedMax = body.max_completion_tokens ?? body.max_tokens;
  if (requestedMax != null && (!Number.isInteger(requestedMax) || requestedMax <= 0)) throw fail(400, 'invalid_max_tokens');
  if (body.temperature != null && (typeof body.temperature !== 'number' || !Number.isFinite(body.temperature))) throw fail(400, 'invalid_temperature');
  if (body.stop != null && !(typeof body.stop === 'string' || Array.isArray(body.stop) && body.stop.every(value => typeof value === 'string'))) throw fail(400, 'invalid_stop');
  return { ...route, messages, ...(system.length ? { system: system.join('\n\n') } : {}), ...(body.temperature != null ? { temperature: body.temperature } : {}), ...(body.stop != null ? { stop: typeof body.stop === 'string' ? [body.stop] : body.stop } : {}), maxTokens: Math.min(requestedMax ?? 8192, 16384), tools: [], signal, purpose: 'glimmerisle-background' };
}

export function createBackgroundBridge({ llm, route, readToken, port = 18791, timeoutMs = 165000, maxConcurrent = 2 }) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid bridge port.');
  if (!Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > 180000) throw new Error('Invalid bridge timeout.');
  // Local resource protection only; the upstream provider's usable limit is measured separately.
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 32) throw new Error('Invalid bridge concurrency.');
  if (!route?.provider || !route?.model) throw new Error('A DSH provider/model binding is required.');
  route = Object.freeze({ provider: route.provider, model: route.model, ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}) });
  let actualPort = port, calls = 0, completed = 0, failed = 0, closing = false, closePromise, listening = false;
  let lastError = null, lastTest = null, startedAt = new Date().toISOString();
  const active = new Set(), requests = [];
  const server = http.createServer((req, res) => {
    handle(req, res).catch(error => reply(res, error.status || 500, { error: { type: 'bridge_error', code: safeCode(error.code) || 'bridge_error', message: safeCode(error.code) || 'bridge_error' } }));
  });
  server.headersTimeout = 10000; server.requestTimeout = 20000; server.keepAliveTimeout = 3000;

  function status() {
    return { ok: listening && !closing, listening, enabled: !closing, configured: true, route: { ...route }, address: `http://127.0.0.1:${actualPort}/v1`, startedAt, uptimeMs: Math.max(0, Date.now() - Date.parse(startedAt)), active: active.size, maxConcurrent, calls, completed, failed, lastError, lastTest: lastTest && { ...lastTest }, textOnly: true, sessionHistory: false, tools: false, requests: requests.map(item => ({ ...item, durationMs: item.status === 'running' ? Math.max(0, Date.now() - Date.parse(item.startedAt)) : item.durationMs })) };
  }

  async function complete(body, { source = 'project', signal } = {}) {
    if (closing) throw fail(503, 'bridge_stopping');
    const controller = new AbortController();
    const options = toModelRequest(body, route, controller.signal);
    if (active.size >= maxConcurrent) throw fail(429, 'bridge_busy');
    if (signal?.aborted) throw fail(499, 'client_disconnected');
    const request = { id: randomUUID(), startedAt: new Date().toISOString(), finishedAt: null, durationMs: 0, source, status: 'running', errorCode: null, inputChars: body.messages.reduce((n, message) => n + textContent(message.content).length, 0), outputChars: 0 };
    requests.unshift(request);
    if (requests.length > 30) requests.length = 30;
    active.add(controller); calls++;
    const began = Date.now();
    const abort = () => controller.abort(fail(499, 'client_disconnected'));
    signal?.addEventListener('abort', abort, { once: true });
    let abortListener;
    const aborted = new Promise((_, reject) => {
      abortListener = () => reject(controller.signal.reason || fail(499, 'request_cancelled'));
      controller.signal.addEventListener('abort', abortListener, { once: true });
    });
    const timeout = setTimeout(() => controller.abort(fail(504, 'model_timeout')), timeoutMs);
    try {
      const consume = async () => {
        const blocks = new Map(); let usage = {}, finish;
        for await (const chunk of llm.stream(options)) {
          if (controller.signal.aborted) throw controller.signal.reason;
          if (chunk.type === 'text-delta') {
            blocks.set(chunk.index, (blocks.get(chunk.index) || '') + chunk.text);
            request.outputChars += chunk.text.length;
            if (request.outputChars > 2 * 1024 * 1024) throw fail(502, 'model_response_too_large');
          }
          if (chunk.type === 'block-end' && chunk.block?.type === 'text' && !blocks.has(chunk.index)) {
            blocks.set(chunk.index, chunk.block.text || '');
            request.outputChars += (chunk.block.text || '').length;
            if (request.outputChars > 2 * 1024 * 1024) throw fail(502, 'model_response_too_large');
          }
          if (chunk.type === 'tool-call-delta' || chunk.type === 'block-end' && chunk.block?.type === 'tool-call') throw fail(502, 'unexpected_model_tool_call');
          if (chunk.type === 'usage') usage = chunk.usage || {};
          if (chunk.type === 'finish') {
            if (finish) throw fail(502, 'invalid_model_response');
            finish = chunk.reason;
          }
        }
        if (controller.signal.aborted) throw controller.signal.reason;
        if (finish?.kind === 'error' || finish?.kind === 'aborted') {
          const error = fail(finish.failure?.status === 429 ? 429 : 502, 'upstream_model_error');
          error.upstreamCode = safeCode(finish.failure?.code); throw error;
        }
        if (finish?.kind === 'max-tokens') throw fail(502, 'truncated_model_response');
        if (!finish || finish.kind !== 'stop') throw fail(502, 'incomplete_model_response');
        const content = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(entry => entry[1]).join('');
        if (!content.trim()) throw fail(502, 'empty_model_response');
        const input = count(usage.inputTokens), output = count(usage.outputTokens);
        return { id: `chatcmpl-dsh-${request.id}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: route.model, choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: input, completion_tokens: output, total_tokens: count(usage.totalTokens) || input + output, prompt_tokens_details: { cached_tokens: Math.min(input, count(usage.cacheReadTokens)), cache_write_tokens: count(usage.cacheWriteTokens) }, completion_tokens_details: { reasoning_tokens: count(usage.reasoningTokens) } } };
      };
      const result = await Promise.race([consume(), aborted]);
      request.status = 'succeeded'; completed++; lastError = null;
      return result;
    } catch (error) {
      const code = safeCode(error.code) || 'model_request_failed';
      request.status = code === 'client_disconnected' || code === 'bridge_stopping' ? 'cancelled' : 'failed';
      request.errorCode = safeCode(error.upstreamCode) || code;
      failed++; lastError = request.errorCode;
      if (!controller.signal.aborted) controller.abort(fail(error.status || 502, code));
      throw Object.assign(fail(error.status || 502, code), { upstreamCode: safeCode(error.upstreamCode) });
    } finally {
      clearTimeout(timeout); signal?.removeEventListener('abort', abort);
      controller.signal.removeEventListener('abort', abortListener);
      request.finishedAt = new Date().toISOString(); request.durationMs = Date.now() - began;
      active.delete(controller);
    }
  }
  async function selfTest(signal) {
    const began = Date.now();
    try {
      const result = await complete({ model: route.model, max_tokens: 1024, messages: [{ role: 'system', content: 'This is a connection test using fictional data. Reply with exactly BRIDGE_OK and nothing else.' }, { role: 'user', content: 'Return BRIDGE_OK.' }] }, { source: 'self-test', signal });
      if (result.choices[0].message.content.trim() !== 'BRIDGE_OK') throw fail(502, 'self_test_unexpected_output');
      lastTest = { ok: true, model: route.model, durationMs: Date.now() - began, testedAt: new Date().toISOString() };
      return { ...lastTest };
    } catch (error) {
      lastTest = { ok: false, model: route.model, durationMs: Date.now() - began, errorCode: safeCode(error.upstreamCode) || safeCode(error.code) || 'self_test_failed', testedAt: new Date().toISOString() };
      return { ...lastTest };
    }
  }
  async function handle(req, res) {
    if (closing) throw fail(503, 'bridge_stopping');
    if (![`127.0.0.1:${actualPort}`, `localhost:${actualPort}`].includes(req.headers.host) || req.headers.origin) throw fail(403, 'local_api_only');
    let token;
    try { token = await readToken(); } catch { throw fail(503, 'project_config_unavailable'); }
    if (typeof token !== 'string' || token.length < 24) throw fail(503, 'bridge_token_not_configured');
    if (!matchesToken(req.headers.authorization, token)) throw fail(401, 'unauthorized');
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    if (req.method === 'GET' && pathname === '/health') return reply(res, 200, status());
    if (req.method === 'GET' && pathname === '/v1/models') return reply(res, 200, { object: 'list', data: [{ id: route.model, object: 'model', owned_by: 'dsh' }, { id: 'dsh-background', object: 'model', owned_by: 'dsh' }] });
    if (req.method !== 'POST' || pathname !== '/v1/chat/completions') throw fail(404, 'not_found');
    if (!String(req.headers['content-type'] || '').startsWith('application/json')) throw fail(415, 'json_required');
    if (active.size >= maxConcurrent) throw fail(429, 'bridge_busy');
    const body = await readBody(req), controller = new AbortController();
    const disconnect = () => { if (!res.writableEnded) controller.abort(); };
    res.on('close', disconnect);
    try { reply(res, 200, await complete(body, { signal: controller.signal })); }
    catch (error) { reply(res, error.status || 502, { error: { type: 'bridge_error', code: error.code || 'model_request_failed', message: `DSH background request failed (${error.upstreamCode || error.code || 'model_request_failed'}).` } }); }
    finally { res.off('close', disconnect); }
  }
  return {
    status, complete, selfTest,
    async start() {
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); }); });
      actualPort = server.address().port; listening = true; startedAt = new Date().toISOString(); return actualPort;
    },
    close() {
      if (closePromise) return closePromise;
      closing = true; listening = false;
      for (const controller of active) controller.abort(fail(503, 'bridge_stopping'));
      closePromise = new Promise((resolve, reject) => { if (!server.listening) return resolve(); server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); });
      return closePromise;
    },
  };
}
