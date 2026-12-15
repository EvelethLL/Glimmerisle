import { AcpWorker } from './acp-client.mjs';
import {
  DEFAULT_ACP_CONFIG,
  isAcpProvider,
  isAcpUrl,
  prepareWorkspaceDir,
  resolveActiveAcpProvider,
  resolveProviderAcpSpec,
} from './config.mjs';
import {
  mapAcpUsageToOpenAI,
  resolveDesiredModelAndThought,
  userContentToAcpBlocks,
} from './runner.mjs';

const SINGLE_TURN_PLAIN_GUIDE = '\n\n【纯文本生成模式】\n本轮仅做纯文本或结构化内容生成，未挂载任何外部工具；请勿调用文件、终端、搜索或任何内置工具，直接按上述要求输出最终结果。';

function extractTextContent(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (part?.type === 'text' && typeof part.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
}

/**
 * Convert OpenAI-style chat messages into ACP `systemPromptAppend` + `promptBlocks`
 * for an isolated, tool-free single-turn plain-text request.
 */
export function messagesToAcpSingleTurn(messages = [], { supportsSystemPromptAppend = true } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const systemParts = [];
  const nonSystem = [];

  for (const msg of list) {
    if (!msg || typeof msg !== 'object') continue;
    if (msg.role === 'system') {
      const text = extractTextContent(msg.content);
      if (text) systemParts.push(text);
    } else {
      nonSystem.push(msg);
    }
  }

  let systemPromptAppend = systemParts.length
    ? `${systemParts.join('\n\n')}${SINGLE_TURN_PLAIN_GUIDE}`
    : SINGLE_TURN_PLAIN_GUIDE.trim();

  const promptBlocks = [];
  if (nonSystem.length === 1 && nonSystem[0]?.role === 'user') {
    promptBlocks.push(...userContentToAcpBlocks(nonSystem[0].content));
  } else if (nonSystem.length > 0) {
    const roleLabel = { user: '用户', assistant: '助手', tool: '工具' };
    for (const msg of nonSystem) {
      const label = roleLabel[msg.role] || String(msg.role || '消息');
      const blocks = userContentToAcpBlocks(msg.content);
      if (blocks.length === 1 && blocks[0].type === 'text') {
        promptBlocks.push({ type: 'text', text: `[${label}]\n${blocks[0].text}` });
      } else {
        promptBlocks.push({ type: 'text', text: `[${label}]` }, ...blocks);
      }
    }
  }

  if (!supportsSystemPromptAppend && systemPromptAppend) {
    promptBlocks.unshift({ type: 'text', text: `[系统指令]\n${systemPromptAppend}\n` });
    systemPromptAppend = '';
  }

  if (promptBlocks.length === 0) {
    promptBlocks.push({ type: 'text', text: ' ' });
  }

  return { systemPromptAppend, promptBlocks };
}

/**
 * Determine whether an `llm.complete` call should run on the local ACP
 * single-turn plain-text adapter. Returns null for HTTP providers/overrides
 * (e.g., `memory-service` pointing at DSH or another HTTP API).
 */
export function resolveSingleTurnAcpTarget(args = {}, acpCfg = null) {
  const cfg = args?.cfg;
  if (!cfg || typeof cfg !== 'object') return null;

  const overrides = args?.overrides;
  if (overrides && typeof overrides === 'object') {
    const providers = Array.isArray(cfg.providers) ? cfg.providers : [];
    const providerId = typeof overrides.provider === 'string' ? overrides.provider.trim() : '';
    const matched = providerId ? providers.find((p) => p && p.id === providerId) || null : null;
    const baseUrl = String(overrides.baseUrl ?? overrides.baseURL ?? matched?.baseURL ?? matched?.baseUrl ?? '').trim();
    const candidate = matched
      ? { ...matched, ...(baseUrl ? { baseUrl } : {}) }
      : { id: providerId || 'acp-override', baseUrl, protocol: overrides.protocol };

    if (!isAcpProvider(candidate, acpCfg) && !isAcpUrl(baseUrl, acpCfg)) {
      return null;
    }

    return {
      provider: candidate,
      model: String(overrides.model ?? cfg.api?.model ?? '').trim(),
      timeoutMs: overrides.timeoutMs ?? cfg.api?.timeoutMs,
    };
  }

  const activeProvider = resolveActiveAcpProvider(cfg, acpCfg);
  if (!activeProvider) return null;

  return {
    provider: activeProvider,
    model: String(cfg.api?.model ?? '').trim(),
    timeoutMs: cfg.api?.timeoutMs,
  };
}

/**
 * Isolated serialized ephemeral executor for single-turn ACP plain-text
 * completions (`her-life`, `memory-book`, etc.). Never shares or evicts
 * interactive chat workers in `session-pool.mjs`, mounts zero MCP servers,
 * and rejects every tool permission request.
 */
export function createSingleTurnExecutor({
  dataDir,
  env = process.env,
  getConfig = () => DEFAULT_ACP_CONFIG,
  log = console,
  spawnFactory = null,
} = {}) {
  const activeWorkers = new Set();
  const waiters = [];
  let busy = false;
  let closed = false;
  let completedCount = 0;
  let errorCount = 0;

  function pumpNext() {
    if (busy || closed || waiters.length === 0) return;
    const next = waiters.shift();
    next.clear();
    busy = true;
    next.resolve();
  }

  async function acquireSlot(signal) {
    if (closed) throw new Error('agy-acp-mcp 单轮通道正在关闭');
    if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('请求已中止'), { __aborted: true });
    if (!busy) {
      busy = true;
      return;
    }
    await new Promise((resolve, reject) => {
      const entry = {
        resolve,
        reject,
        clear() {
          signal?.removeEventListener('abort', onAbort);
        },
      };
      const onAbort = () => {
        const idx = waiters.indexOf(entry);
        if (idx !== -1) waiters.splice(idx, 1);
        entry.clear();
        reject(signal?.reason ?? Object.assign(new Error('请求已中止'), { __aborted: true }));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      waiters.push(entry);
    });
  }

  function releaseSlot() {
    busy = false;
    pumpNext();
  }

  async function execute(args = {}, resolvedTarget = null) {
    if (closed) throw new Error('agy-acp-mcp 单轮通道已关闭');
    if (args?.signal?.aborted) {
      throw args.signal.reason ?? Object.assign(new Error('请求已中止'), { __aborted: true });
    }
    if (Array.isArray(args?.tools) && args.tools.length > 0) {
      throw Object.assign(new Error('本地 ACP 单轮纯文本接口不支持工具调用'), { status: 400 });
    }

    const acpCfg = getConfig?.() || DEFAULT_ACP_CONFIG;
    const target = resolvedTarget || resolveSingleTurnAcpTarget(args, acpCfg);
    if (!target) {
      throw new Error('未找到有效的本地 ACP 单轮目标渠道');
    }

    const providerSpec = resolveProviderAcpSpec(target.provider, acpCfg, env);
    if (!providerSpec.binaryFound && typeof spawnFactory !== 'function') {
      throw new Error(providerSpec.binaryReason || '未找到本地 ACP CLI 可执行文件，请在渠道设置中检查命令路径');
    }

    await acquireSlot(args.signal);
    const workspaceDir = prepareWorkspaceDir(dataDir);
    const worker = new AcpWorker({
      binaryPath: providerSpec.binaryPath || providerSpec.command || 'mock-acp',
      args: providerSpec.args,
      workspaceDir,
      providerSignature: providerSpec.signature,
      log,
      spawnFactory,
    });
    activeWorkers.add(worker);

    try {
      const effectiveTimeoutMs = Math.max(
        5_000,
        Number(target.timeoutMs ?? providerSpec.turnTimeoutMs ?? acpCfg.turnTimeoutMs) || 180_000,
      );
      await worker.initialize(Math.min(20_000, effectiveTimeoutMs));

      const { systemPromptAppend, promptBlocks } = messagesToAcpSingleTurn(args.messages, {
        supportsSystemPromptAppend: worker.supportsSystemPromptAppend,
      });

      await worker.newSession({
        systemPromptAppend,
        mcpServers: [],
        allowedTools: [],
        rejectAllTools: true,
        timeoutMs: Math.min(25_000, effectiveTimeoutMs),
      });

      const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);
      const explicitEffort = String(args.overrides?.thinkingEffort ?? args.cfg?.api?.backgroundThinkingEffort ?? '').trim().toLowerCase();
      const desiredThoughtDefault = VALID_EFFORTS.has(explicitEffort)
        ? explicitEffort
        : (acpCfg.singleTurnThoughtLevel || DEFAULT_ACP_CONFIG.singleTurnThoughtLevel || 'medium');
      const { baseModel: desiredModel, thoughtLevel: desiredThought } = resolveDesiredModelAndThought(
        target.model || args.cfg?.api?.model,
        worker.configOptions,
        desiredThoughtDefault,
        { forceThought: desiredThoughtDefault },
      );

      if (desiredModel && worker.currentModel !== desiredModel) {
        await worker.setConfigOption('model', desiredModel).catch((err) => {
          log?.warn?.(`[agy-acp-mcp] 单轮切换模型 ${desiredModel} 失败：${err?.message ?? err}`);
        });
      }
      if (desiredThought && worker.currentThoughtLevel !== desiredThought) {
        await worker.setConfigOption('thought_level', desiredThought).catch((err) => {
          log?.warn?.(`[agy-acp-mcp] 单轮设置思考档位 ${desiredThought} 失败：${err?.message ?? err}`);
        });
      }

      const usedModel = target.model || desiredModel || worker.currentModel || '';
      const usedApi = {
        provider: providerSpec.providerId,
        baseUrl: providerSpec.baseUrl,
        model: usedModel,
        timeoutMs: effectiveTimeoutMs,
      };
      args.onRequest?.({ api: { ...usedApi }, model: usedModel });

      const acpRes = await worker.prompt({
        promptBlocks,
        timeoutMs: effectiveTimeoutMs,
        signal: args.signal,
      });

      if (!acpRes?.text) {
        throw new Error('本地 ACP 单轮生成返回空内容');
      }

      const mappedUsage = mapAcpUsageToOpenAI(acpRes?.usage);
      completedCount += 1;

      return {
        message: { role: 'assistant', content: acpRes.text },
        finishReason: acpRes.stopReason || 'stop',
        usage: mappedUsage,
        model: usedModel,
        _usedModel: usedModel,
        _usedApi: usedApi,
        raw: {
          usage: mappedUsage,
          stopReason: acpRes.stopReason || 'end_turn',
          thought: acpRes.thought || '',
        },
        degraded: false,
        degradeNote: null,
        reasoning: acpRes.thought || null,
        extraUsage: {
          reasoningTokens: Number(acpRes?.usage?.thoughtTokens) || 0,
        },
      };
    } catch (err) {
      errorCount += 1;
      throw err;
    } finally {
      activeWorkers.delete(worker);
      await worker.dispose().catch(() => {});
      releaseSlot();
    }
  }

  async function close() {
    closed = true;
    while (waiters.length > 0) {
      const next = waiters.shift();
      next.clear();
      next.reject(new Error('agy-acp-mcp 单轮通道正在关闭'));
    }
    const list = [...activeWorkers];
    activeWorkers.clear();
    await Promise.allSettled(list.map((w) => w.dispose()));
  }

  function status() {
    const cfg = getConfig?.() || DEFAULT_ACP_CONFIG;
    return {
      active: activeWorkers.size,
      queued: waiters.length,
      completedCount,
      errorCount,
      thoughtLevel: cfg.singleTurnThoughtLevel || 'medium',
    };
  }

  return {
    execute,
    close,
    status,
  };
}
