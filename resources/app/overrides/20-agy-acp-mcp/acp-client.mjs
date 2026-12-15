import { spawn, execFile } from 'node:child_process';
import readline from 'node:readline';

const STDERR_TAIL_LIMIT = 4096;

function waitForExit(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.removeListener('exit', finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    child.once('exit', finish);
  });
}

function runTaskkill(pid) {
  return new Promise((resolve) => {
    execFile('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true }, () => resolve());
  });
}

export async function killProcessTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try { child.stdin?.end?.(); } catch { /* ignore */ }
  await waitForExit(child, 80);
  if (child.exitCode !== null || child.signalCode !== null) return;
  try { child.kill(); } catch { /* ignore */ }
  await waitForExit(child, 500);
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    await runTaskkill(child.pid);
    await waitForExit(child, 1000);
  } else {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    await waitForExit(child, 1000);
  }
}

function currentConfigValue(configOptions, id) {
  const opt = Array.isArray(configOptions) ? configOptions.find((c) => c?.id === id) : null;
  return opt?.currentValue ?? null;
}

/**
 * Resolve the current session context occupancy after a turn completes.
 * Prefer `usage_update.used` when provided by the ACP agent; otherwise avoid
 * letting cumulative multi-tool-call `usage.totalTokens` overwrite it.
 */
export function resolveTurnContextTokens({ usageUpdateUsed = 0, usage = null, prevContextTokens = 0, toolCallCount = 0 } = {}) {
  const prev = Math.max(0, Number(prevContextTokens) || 0);
  const used = Number(usageUpdateUsed);
  if (Number.isFinite(used) && used > 0) {
    return Math.round(used);
  }

  if (usage && typeof usage === 'object') {
    const rawInput = Number(usage.inputTokens) || 0;
    const outputTokens = Number(usage.outputTokens) || 0;
    const cachedReadTokens = Number(usage.cachedReadTokens) || 0;
    const cachedWriteTokens = Number(usage.cachedWriteTokens) || 0;
    const reportedTotal = Number(usage.totalTokens) || 0;
    const inputExcludesCache = (cachedReadTokens > 0 || cachedWriteTokens > 0)
      && reportedTotal > 0
      && reportedTotal >= rawInput + cachedReadTokens + cachedWriteTokens + outputTokens - 8;

    if (inputExcludesCache) {
      const estimated = prev + rawInput + cachedWriteTokens + outputTokens;
      return reportedTotal > 0 ? Math.min(reportedTotal, estimated) : estimated;
    }
    if (reportedTotal > 0) {
      const calls = Number(toolCallCount) > 0 ? Number(toolCallCount) + 1 : 1;
      return calls > 1 ? Math.max(prev, Math.round(reportedTotal / calls)) : reportedTotal;
    }
    if (rawInput + outputTokens > 0) {
      return rawInput + outputTokens;
    }
  }

  return prev;
}

function normalizeToolIdentifier(name) {
  return String(name ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function isBuiltInWebSearchTool(params = {}) {
  const toolCall = params?.toolCall && typeof params.toolCall === 'object' ? params.toolCall : {};
  const candidates = [
    toolCall.title,
    toolCall.name,
    toolCall.toolName,
    toolCall.serverName,
    toolCall._meta?.mcp?.serverName,
    toolCall._meta?.mcp?.toolName,
    params?.title,
    params?.name,
  ]
    .map((v) => String(v ?? '').trim())
    .filter(Boolean);

  if (candidates.some((raw) => /glimmerisle/i.test(raw))) return false;
  if (String(toolCall.kind || '').trim().toLowerCase() === 'search') return true;
  return candidates.some((raw) => {
    const clean = raw.replace(/^run\s+/i, '').trim();
    return /^(?:search_web|google_search|web_search)$/i.test(clean) || /\bon\s+web$/i.test(clean);
  });
}

/**
 * Approve ONLY permission requests matching our `glimmerisle` MCP server or
 * one of the turn's active Glimmerisle tool names (plus read-only built-in web
 * search when `allowBuiltInWebSearch` is true). Reject all other built-in tools,
 * or unconditionally reject everything when `rejectAll` is true.
 */
export function evaluateToolPermission(
  params = {},
  allowedToolNames = [],
  { rejectAll = false, allowBuiltInWebSearch = false } = {},
) {
  if (rejectAll === true) {
    return { allowed: false, outcome: { outcome: 'cancelled' } };
  }
  const toolCall = params?.toolCall && typeof params.toolCall === 'object' ? params.toolCall : {};
  const candidates = [
    toolCall.title,
    toolCall.name,
    toolCall.toolName,
    toolCall.serverName,
    toolCall._meta?.mcp?.serverName,
    toolCall._meta?.mcp?.toolName,
    params?.title,
    params?.name,
  ]
    .map((v) => String(v ?? '').trim())
    .filter(Boolean);

  const normalizedAllowed = (Array.isArray(allowedToolNames) ? allowedToolNames : [])
    .map((n) => normalizeToolIdentifier(n))
    .filter(Boolean);

  const isAllowedMcp = candidates.some((raw) => {
    const lower = raw.toLowerCase();
    if (lower.includes('glimmerisle')) return true;
    const norm = normalizeToolIdentifier(raw.replace(/^run\s+/i, ''));
    return normalizedAllowed.some((toolNorm) => norm === toolNorm || norm.endsWith(toolNorm));
  });
  const isAllowedSearch = allowBuiltInWebSearch === true && isBuiltInWebSearchTool(params);

  if (!isAllowedMcp && !isAllowedSearch) {
    return { allowed: false, outcome: { outcome: 'cancelled' } };
  }

  const options = Array.isArray(params?.options) ? params.options : [];
  const allowOpt = options.find((o) => o?.kind === 'allow_once' || o?.optionId === 'allow_once' || o?.id === 'allow_once')
    || options.find((o) => String(o?.kind || '').startsWith('allow') || String(o?.optionId || o?.id || '').startsWith('allow'));
  const optionId = allowOpt?.optionId || allowOpt?.id || 'allow_once';

  return {
    allowed: true,
    outcome: { outcome: 'selected', optionId },
  };
}

export class AcpWorker {
  constructor({ binaryPath, args = null, extraArgs = [], workspaceDir, providerSignature = '', log = console, spawnFactory = null } = {}) {
    this.binaryPath = binaryPath;
    this.extraArgs = extraArgs;
    this.cliArgs = Array.isArray(args) && args.length > 0 ? [...args] : ['acp', ...extraArgs];
    this.workspaceDir = workspaceDir;
    this.providerSignature = providerSignature;
    this.log = log;
    this.spawnFactory = spawnFactory;

    this.child = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.activeTurn = null;
    this.stderrTail = '';

    this.initialized = false;
    this.supportsSystemPromptAppend = false;
    this.sessionId = null;
    this.systemKey = '';
    this.chatScope = '';
    this.wakeupCount = 0;
    this.lastContextTokens = 0;
    this.lastTurnSnapshot = null;
    this.allowedTools = [];
    this.rejectAllTools = false;
    this.allowBuiltInWebSearch = false;
    this.models = null;
    this.configOptions = [];
    this.currentModel = null;
    this.currentThoughtLevel = null;

    this.busy = false;
    this.tainted = false;
    this.disposed = false;
    this.lastUsedAt = Date.now();
  }

  get alive() {
    return !this.disposed && !this.tainted && this.child !== null
      && this.child.exitCode === null && this.child.signalCode === null;
  }

  start() {
    if (this.child) return;
    const args = this.cliArgs;
    if (typeof this.spawnFactory === 'function') {
      this.child = this.spawnFactory({ binaryPath: this.binaryPath, args, cwd: this.workspaceDir });
    } else {
      const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(this.binaryPath);
      this.child = spawn(this.binaryPath, args, {
        cwd: this.workspaceDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: useShell,
      });
    }

    this.child.stdin?.on('error', () => { /* ignore EPIPE */ });
    this.child.stderr?.on('data', (chunk) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL_LIMIT);
    });

    this.rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.rl.on('line', (line) => this.#handleLine(line));

    this.child.once('error', (err) => {
      this.#failAll(Object.assign(new Error(`agy acp 启动失败：${err?.message ?? err}`), {
        code: err?.code === 'ENOENT' ? 'AGY_BINARY_MISSING' : 'AGY_ACP_SPAWN_ERROR',
      }));
    });
    this.child.once('exit', (code, signal) => {
      this.tainted = true;
      const suffix = this.stderrTail.trim() ? ` (${this.stderrTail.trim().slice(-300)})` : '';
      this.#failAll(Object.assign(new Error(`agy acp 进程已退出（code=${code}, signal=${signal}）${suffix}`), {
        code: 'AGY_PROCESS_EXITED',
      }));
    });
  }

  #write(payload) {
    if (!this.child?.stdin || this.child.stdin.destroyed || !this.child.stdin.writable) {
      throw Object.assign(new Error('agy acp stdin 不可写'), { code: 'AGY_PROCESS_EXITED' });
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  #sendRequest(method, params, timeoutMs = 30_000) {
    this.start();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(new Error(`agy acp 请求超时：${method}`), { code: 'AGY_TURN_TIMEOUT' }));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.#write({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  #sendNotification(method, params) {
    try {
      this.#write({ jsonrpc: '2.0', method, params });
    } catch {
      // Best-effort notification.
    }
  }

  #failAll(err) {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(err);
    }
    if (this.activeTurn) {
      const turn = this.activeTurn;
      this.activeTurn = null;
      turn.reject(err);
    }
  }

  #handleLine(rawLine) {
    const line = String(rawLine ?? '').trim();
    if (!line) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }

    if (typeof msg.method === 'string' && msg.id !== undefined && msg.id !== null) {
      if (msg.method === 'session/request_permission') {
        const decision = evaluateToolPermission(msg.params, this.allowedTools, {
          rejectAll: this.rejectAllTools,
          allowBuiltInWebSearch: this.allowBuiltInWebSearch,
        });
        if (!decision.allowed) {
          this.log.warn?.(`[agy-acp-mcp] 已拒绝未授权的内置工具请求：${msg.params?.toolCall?.title || msg.params?.toolCall?.kind || 'unknown'}`);
        }
        try {
          this.#write({ jsonrpc: '2.0', id: msg.id, result: { outcome: decision.outcome } });
        } catch {
          // Ignore write failure during teardown.
        }
        return;
      }
      try {
        this.#write({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Method ${msg.method} is not supported` },
        });
      } catch {
        // Ignore.
      }
      return;
    }

    if (msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      clearTimeout(entry.timer);
      this.pending.delete(msg.id);
      if (msg.error) {
        const detail = msg.error.data ? ` ${typeof msg.error.data === 'string' ? msg.error.data : JSON.stringify(msg.error.data)}` : '';
        entry.reject(new Error(`${msg.error.message || 'ACP error'}${detail}`.trim()));
      } else {
        entry.resolve(msg.result ?? {});
      }
      return;
    }

    if (msg.method === 'session/update') {
      this.#handleSessionUpdate(msg.params?.update);
    }
  }

  #handleSessionUpdate(update) {
    if (!update || typeof update !== 'object') return;

    if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
      this.configOptions = update.configOptions;
      this.currentModel = currentConfigValue(this.configOptions, 'model') ?? this.currentModel;
      this.currentThoughtLevel = currentConfigValue(this.configOptions, 'thought_level') ?? this.currentThoughtLevel;
      return;
    }

    if (update.sessionUpdate === 'usage_update' && Number.isFinite(Number(update.used))) {
      const used = Math.max(0, Number(update.used));
      this.lastContextTokens = used;
      if (this.activeTurn && used > 0) {
        this.activeTurn.usageUpdateUsed = used;
      }
      return;
    }

    if (!this.activeTurn) return;

    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      const id = String(update.toolCallId || update.id || '');
      if (id) {
        this.activeTurn.toolCallIds?.add(id);
      } else if (update.sessionUpdate === 'tool_call') {
        this.activeTurn.anonymousToolCalls = (this.activeTurn.anonymousToolCalls || 0) + 1;
      }
      this.activeTurn.onToolCall?.({
        id,
        title: String(update.title || update.name || update.kind || ''),
        status: String(update.status || ''),
      });
      return;
    }

    if (update.sessionUpdate === 'agent_message_chunk') {
      if (update.content?.type === 'text' && typeof update.content.text === 'string' && update.content.text) {
        this.activeTurn.onText?.(update.content.text);
      }
      return;
    }

    if (update.sessionUpdate === 'agent_thought_chunk') {
      if (update.content?.type === 'text' && typeof update.content.text === 'string' && update.content.text) {
        this.activeTurn.onThought?.(update.content.text);
      }
    }
  }

  async initialize(timeoutMs = 20_000) {
    if (this.initialized) return;
    const res = await this.#sendRequest('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: 'glimmerisle-acp-mcp', version: '1.0.0' },
    }, timeoutMs);
    this.initialized = true;
    this.supportsSystemPromptAppend = Boolean(res?.agentCapabilities?._meta?.antigravity?.systemPrompt?.append);
    return res;
  }

  async newSession({
    systemPromptAppend = '',
    systemKey = '',
    chatScope = '',
    mcpServers = [],
    allowedTools = [],
    rejectAllTools = false,
    allowBuiltInWebSearch = false,
    timeoutMs = 25_000,
  } = {}) {
    await this.initialize(timeoutMs);
    if (this.sessionId) {
      await this.closeSession();
    }
    const params = {
      cwd: this.workspaceDir,
      mcpServers: Array.isArray(mcpServers) ? mcpServers : [],
    };
    if (this.supportsSystemPromptAppend && systemPromptAppend) {
      params._meta = {
        antigravity: {
          systemPrompt: { append: systemPromptAppend },
        },
      };
    }
    const res = await this.#sendRequest('session/new', params, timeoutMs);
    this.sessionId = res.sessionId;
    this.systemKey = systemKey;
    this.chatScope = chatScope;
    this.allowedTools = Array.isArray(allowedTools) ? [...allowedTools] : [];
    this.rejectAllTools = Boolean(rejectAllTools);
    this.allowBuiltInWebSearch = Boolean(allowBuiltInWebSearch);
    this.wakeupCount = 0;
    this.lastContextTokens = 0;
    this.lastTurnSnapshot = null;
    this.models = res.models ?? null;
    this.configOptions = Array.isArray(res.configOptions) ? res.configOptions : [];
    this.currentModel = currentConfigValue(this.configOptions, 'model') ?? res.models?.currentModelId ?? null;
    this.currentThoughtLevel = currentConfigValue(this.configOptions, 'thought_level');
    this.lastUsedAt = Date.now();
    return {
      sessionId: this.sessionId,
      availableModels: res.models?.availableModels ?? [],
      configOptions: this.configOptions,
      currentModel: this.currentModel,
      currentThoughtLevel: this.currentThoughtLevel,
    };
  }

  async setConfigOption(configId, value, timeoutMs = 15_000) {
    if (!this.sessionId) return;
    const res = await this.#sendRequest('session/set_config_option', {
      sessionId: this.sessionId,
      configId,
      value,
    }, timeoutMs);
    if (Array.isArray(res?.configOptions)) {
      this.configOptions = res.configOptions;
      this.currentModel = currentConfigValue(this.configOptions, 'model') ?? this.currentModel;
      this.currentThoughtLevel = currentConfigValue(this.configOptions, 'thought_level') ?? this.currentThoughtLevel;
    } else if (configId === 'model') {
      this.currentModel = value;
    } else if (configId === 'thought_level') {
      this.currentThoughtLevel = value;
    }
  }

  async closeSession() {
    const sid = this.sessionId;
    this.sessionId = null;
    this.systemKey = '';
    this.chatScope = '';
    this.rejectAllTools = false;
    this.allowBuiltInWebSearch = false;
    this.wakeupCount = 0;
    this.lastContextTokens = 0;
    this.lastTurnSnapshot = null;
    if (!sid || !this.alive) return;
    try {
      await this.#sendRequest('session/close', { sessionId: sid }, 5_000);
    } catch {
      // Ignore close error.
    }
  }

  async prompt({ promptBlocks, timeoutMs = 180_000, signal = null, onText = null, onThought = null, onToolCall = null } = {}) {
    if (!this.sessionId) throw new Error('ACP session 未初始化');
    let text = '';
    let thought = '';
    const prevContextTokens = this.lastContextTokens;

    const onAbort = () => {
      if (this.sessionId) {
        this.#sendNotification('session/cancel', { sessionId: this.sessionId });
      }
      if (this.activeTurn) {
        const t = this.activeTurn;
        this.activeTurn = null;
        t.reject(signal?.reason ?? Object.assign(new Error('请求已中止'), { __aborted: true }));
      }
    };
    if (signal?.aborted) {
      throw signal.reason ?? Object.assign(new Error('请求已中止'), { __aborted: true });
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    const turnPromise = new Promise((resolve, reject) => {
      this.activeTurn = {
        usageUpdateUsed: 0,
        toolCallIds: new Set(),
        anonymousToolCalls: 0,
        onText: (chunk) => {
          text += chunk;
          onText?.(chunk);
        },
        onThought: (chunk) => {
          thought += chunk;
          onThought?.(chunk);
        },
        onToolCall: (info) => onToolCall?.(info),
        resolve,
        reject,
      };
    });

    const rpcPromise = this.#sendRequest('session/prompt', {
      sessionId: this.sessionId,
      prompt: promptBlocks,
    }, timeoutMs).then(
      (res) => {
        if (this.activeTurn) {
          const t = this.activeTurn;
          this.activeTurn = null;
          const toolCallCount = (t.toolCallIds?.size || 0) + (t.anonymousToolCalls || 0);
          const nextContextTokens = resolveTurnContextTokens({
            usageUpdateUsed: t.usageUpdateUsed || 0,
            usage: res?.usage || null,
            prevContextTokens,
            toolCallCount,
          });
          if (Number.isFinite(nextContextTokens) && nextContextTokens > 0) {
            this.lastContextTokens = nextContextTokens;
          }
          t.resolve({
            text: text.trim(),
            thought: thought.trim(),
            stopReason: res?.stopReason || 'end_turn',
            usage: res?.usage || null,
            contextTokens: this.lastContextTokens,
          });
        }
      },
      (err) => {
        if (this.activeTurn) {
          const t = this.activeTurn;
          this.activeTurn = null;
          t.reject(err);
        }
      },
    );

    try {
      this.lastUsedAt = Date.now();
      const [result] = await Promise.all([turnPromise, rpcPromise.catch(() => {})]);
      this.lastUsedAt = Date.now();
      return result;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    try { await this.closeSession(); } catch { /* ignore */ }
    this.rl?.close();
    const child = this.child;
    this.child = null;
    await killProcessTree(child);
  }
}
