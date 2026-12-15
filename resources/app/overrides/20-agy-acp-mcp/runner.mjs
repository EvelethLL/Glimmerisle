import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { emptyUsage, addUsage } from '../../src/kernel/llm.js';
import { resolveActiveAcpProvider, resolveNodeCommand, resolveProviderAcpSpec } from './config.mjs';
import { buildIncrementalUserPrompt, captureTranscriptSnapshot } from './delta-prompt.mjs';
import { splitTrailingDynamicHint } from './prompt-optimizer.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MCP_STDIO_ENTRY = path.join(__dirname, 'mcp-stdio-entry.mjs');
const HOOK_TIMEOUT_MS = 5000;

function sha256(value) {
  return crypto.createHash('sha256').update(String(value ?? '')).digest('hex');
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

export function userContentToAcpBlocks(content, dynamicHint = '') {
  const blocks = [];
  if (dynamicHint) {
    blocks.push({ type: 'text', text: `[本轮系统提示]\n${dynamicHint}\n` });
  }
  if (typeof content === 'string') {
    if (content) blocks.push({ type: 'text', text: content });
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'text' && typeof part.text === 'string' && part.text) {
        blocks.push({ type: 'text', text: part.text });
      } else if (part.type === 'image_url' && typeof part.image_url?.url === 'string') {
        const m = /^data:([^;]+);base64,(.+)$/i.exec(part.image_url.url);
        if (m) {
          blocks.push({ type: 'image', mimeType: m[1], data: m[2] });
        } else {
          blocks.push({ type: 'text', text: `[图片链接: ${part.image_url.url}]` });
        }
      }
    }
  }
  if (blocks.length === 0) {
    blocks.push({ type: 'text', text: ' ' });
  }
  return blocks;
}

export function mapAcpUsageToOpenAI(acpUsage) {
  if (!acpUsage || typeof acpUsage !== 'object') return null;
  const rawInput = Number(acpUsage.inputTokens) || 0;
  const outputTokens = Number(acpUsage.outputTokens) || 0;
  const cachedReadTokens = Number(acpUsage.cachedReadTokens) || 0;
  const cachedWriteTokens = Number(acpUsage.cachedWriteTokens) || 0;
  const thoughtTokens = Number(acpUsage.thoughtTokens) || 0;
  const reportedTotal = Number(acpUsage.totalTokens) || 0;
  if (!rawInput && !outputTokens && !cachedReadTokens && !cachedWriteTokens && !reportedTotal) {
    return null;
  }

  // agy acp inputTokens excludes cachedReadTokens/cachedWriteTokens;
  // OpenAI prompt_tokens contract always includes cached tokens.
  const inputExcludesCache = (cachedReadTokens > 0 || cachedWriteTokens > 0)
    && reportedTotal > 0
    && reportedTotal >= rawInput + cachedReadTokens + cachedWriteTokens + outputTokens - 8;

  const promptTokens = inputExcludesCache
    ? rawInput + cachedReadTokens + cachedWriteTokens
    : rawInput;
  const totalTokens = Math.max(promptTokens + outputTokens, reportedTotal);

  return {
    prompt_tokens: promptTokens,
    completion_tokens: outputTokens,
    total_tokens: totalTokens,
    prompt_tokens_details: {
      cached_tokens: Math.min(promptTokens, cachedReadTokens),
      ...(cachedWriteTokens > 0 ? { cache_write_tokens: Math.min(promptTokens, cachedWriteTokens) } : {}),
    },
    completion_tokens_details: {
      reasoning_tokens: thoughtTokens,
    },
  };
}

export function resolveDesiredModelAndThought(requestedModel, workerConfigOptions = [], defaultThought = 'medium', { forceThought = '' } = {}) {
  const req = String(requestedModel ?? '').trim();
  const baseValues = new Set(
    (Array.isArray(workerConfigOptions) ? workerConfigOptions.find((c) => c?.id === 'model')?.options : [])
      ?.map((o) => o?.value)
      .filter(Boolean) || [],
  );
  const thoughtValues = new Set(
    (Array.isArray(workerConfigOptions) ? workerConfigOptions.find((c) => c?.id === 'thought_level')?.options : [])
      ?.map((o) => o?.value)
      .filter(Boolean) || [],
  );

  let baseModel = req;
  let suffixThought = '';
  const m = req.match(/^(.*)-(low|medium|high|xhigh)$/i);
  if (m) {
    const candidateBase = m[1];
    if (baseValues.size === 0 || baseValues.has(candidateBase)) {
      baseModel = candidateBase;
      suffixThought = m[2].toLowerCase();
    }
  }

  const forced = String(forceThought || '').trim().toLowerCase();
  let thoughtLevel = forced || suffixThought || String(defaultThought || 'medium').trim().toLowerCase();
  if (thoughtValues.size > 0 && !thoughtValues.has(thoughtLevel)) {
    if (thoughtLevel === 'xhigh' && thoughtValues.has('high')) thoughtLevel = 'high';
    else if (thoughtValues.has('medium')) thoughtLevel = 'medium';
    else thoughtLevel = [...thoughtValues][0];
  }
  return { baseModel, thoughtLevel };
}

/**
 * Create the `core.agentRunner` implementation powered by native `agy acp` +
 * Glimmerisle's live stdio MCP bridge. Falls back to `previousRunAgent` when
 * the user switches to a non-ACP HTTP model provider.
 */
export function createAcpAgentRunner(previousRunAgent, { getController, nodeResolver = resolveNodeCommand } = {}) {
  return async function acpAgentRunner(args = {}) {
    const controller = typeof getController === 'function' ? getController() : null;
    const cfg = args.cfg ?? {};
    const acpCfg = controller?.getConfig?.() ?? null;
    const activeProvider = controller && acpCfg ? resolveActiveAcpProvider(cfg, acpCfg) : null;

    if (!activeProvider) {
      return previousRunAgent(args);
    }

    const providerSpec = resolveProviderAcpSpec(activeProvider, acpCfg);
    if (typeof controller.ensureStarted === 'function') {
      await controller.ensureStarted();
    } else {
      await controller.start();
    }
    const mcpBridge = controller.getMcpBridge();
    const pool = controller.getSessionPool();
    if (!mcpBridge || !pool) {
      throw new Error('本地 ACP + MCP 引擎未就绪，请检查渠道配置中的 CLI 命令路径');
    }

    const {
      session,
      systemPrompt,
      userPrompt,
      tools = [],
      execContext,
      log = console,
      invokeTool,
      hooksOf: readHooksOf = () => [],
      signal = null,
      onRound = null,
      skipBeforeContext = false,
    } = args;

    const chatKey = String(execContext?.chatKey ?? session?.chatKey ?? 'default');
    const hookContext = { session, signal, chatKey, botName: execContext?.botName };
    const messages = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ];
    const metadata = new Map();
    const sent = [];
    let usage = session?.usage ?? emptyUsage();
    let rounds = 0;
    let finishReason = null;
    let finished = false;
    let lastError = null;

    const allSent = () => {
      const out = [];
      for (const item of [...sent, ...(session?.sent ?? []), ...(execContext?.session?.sent ?? [])]) {
        if (!out.some((x) => x === item || (x.msgId != null && item.msgId != null && x.msgId === item.msgId && x.text === item.text))) {
          out.push(item);
        }
      }
      return out;
    };

    const publish = (progress = { phase: 'request', since: Date.now(), updatedAt: Date.now() }) => {
      onRound?.({
        round: rounds,
        messages: messages.map((m) => ({ ...m, ...metadata.get(m) })),
        sent: allSent(),
        usage,
        providerId: session?.providerId,
        provider: session?.provider,
        model: session?.model || cfg?.api?.model,
        vendor: activeProvider.baseUrl || activeProvider.baseURL || 'acp://local',
        providerName: session?.providerName || providerSpec.displayName || '本地 ACP',
        modelName: session?.modelName || cfg?.api?.model,
        progress,
        activeStep: null,
      });
    };

    publish({ phase: 'preparing', since: Date.now(), updatedAt: Date.now() });

    if (!skipBeforeContext) {
      await runHooks(readHooksOf('before-context'), { ...hookContext, messages }, log);
    }
    await runHooks(readHooksOf('before-llm-messages'), { ...hookContext, messages }, log);

    const { stableSystemText, dynamicHint } = splitTrailingDynamicHint(String(messages[0]?.content ?? ''));
    const nativeSearchEnabled = cfg?.webSearch?.enabled !== false && cfg?.webSearch?.useModelNativeSearch === true;
    const mcpGuide = '\n\n【原生 MCP 工具说明】\n你已通过官方 MCP 挂载了所有聊天与记忆工具（包括 send_message、finish 等）。需要发言请直接调用 send_message；若决定本轮不说话请调用 finish。'
      + (nativeSearchEnabled ? ' 已开启模型自带联网搜索：需要查询实时信息时请直接使用自带搜索工具（如 search_web）；无需寻找外部 web_search 工具。' : '');
    const systemPromptAppend = `${stableSystemText}${mcpGuide}`;
    const systemKey = sha256(systemPromptAppend);

    const allowedToolNames = mcpBridge.registerTurn(chatKey, {
      tools,
      invokeTool,
      execContext,
      hooksOf: readHooksOf,
      hookContext,
      log,
      onToolEvent: ({ name, args: toolArgs, resultText, ok, startedAt, durationMs, finished: didFinish, finishReason: fReason }) => {
        rounds += 1;
        const toolEntry = {
          role: 'tool',
          tool_call_id: `mcp_${rounds}`,
          content: resultText,
        };
        messages.push(toolEntry);
        metadata.set(toolEntry, {
          toolCall: {
            name,
            args: toolArgs,
            result: resultText,
            ok,
            sent: [],
            durationMs,
            startedAt,
            state: ok ? 'completed' : 'error',
          },
        });
        if (didFinish) {
          finished = true;
          finishReason = fReason || 'finish';
        }
        publish({ phase: 'tool', name, since: startedAt, updatedAt: Date.now() });
      },
    });

    const nodeCmd = nodeResolver(acpCfg.nodePath);
    let acquired = null;
    try {
      acquired = await pool.acquireWorker({ systemKey, chatScope: chatKey, providerSpec, signal });
      const { worker, reused } = acquired;

      if (!reused) {
        const mcpEnv = [
          { name: 'GLIMMERISLE_MCP_CALLBACK_URL', value: mcpBridge.baseUrl },
          { name: 'GLIMMERISLE_MCP_TOKEN', value: mcpBridge.token },
          { name: 'GLIMMERISLE_CHAT_KEY', value: chatKey },
          ...(nodeCmd.extraEnv || []),
        ];
        await worker.newSession({
          systemPromptAppend,
          systemKey,
          chatScope: chatKey,
          mcpServers: [{
            name: 'glimmerisle',
            command: nodeCmd.command,
            args: [MCP_STDIO_ENTRY],
            env: mcpEnv,
          }],
          allowedTools: allowedToolNames,
          allowBuiltInWebSearch: nativeSearchEnabled,
          timeoutMs: 25_000,
        });
      } else {
        worker.allowedTools = [...allowedToolNames];
        worker.allowBuiltInWebSearch = nativeSearchEnabled;
      }

      const effortHint = ['low', 'medium', 'high', 'xhigh'].includes(String(cfg?.api?.thinkingEffort || '').toLowerCase())
        ? String(cfg.api.thinkingEffort).toLowerCase()
        : providerSpec.defaultThoughtLevel;
      const { baseModel: desiredModel, thoughtLevel: desiredThought } = resolveDesiredModelAndThought(
        cfg?.api?.model,
        worker.configOptions,
        effortHint,
      );
      if (desiredModel && worker.currentModel !== desiredModel) {
        await worker.setConfigOption('model', desiredModel).catch((err) => {
          log?.warn?.(`[agy-acp-mcp] 切换模型 ${desiredModel} 失败：${err?.message ?? err}`);
        });
      }
      if (desiredThought && worker.currentThoughtLevel !== desiredThought) {
        await worker.setConfigOption('thought_level', desiredThought).catch(() => {});
      }

      const normAllowedTools = allowedToolNames.map((n) => String(n || '').toLowerCase().replace(/[^a-z0-9]/g, '')).filter(Boolean);
      const nativeSearchRecords = new Map();
      const isMcpToolTitle = (title) => {
        const lower = String(title || '').toLowerCase();
        if (!lower || lower.includes('glimmerisle')) return true;
        const norm = lower.replace(/^run\s+/i, '').replace(/[^a-z0-9]/g, '');
        return normAllowedTools.some((t) => norm === t || norm.endsWith(t));
      };

      let promptBlocks;
      let nextSnapshot = null;
      const rawUserContent = messages[1]?.content;
      if (reused && worker.lastTurnSnapshot && typeof rawUserContent === 'string') {
        const delta = buildIncrementalUserPrompt(rawUserContent, worker.lastTurnSnapshot);
        nextSnapshot = delta.nextSnapshot;
        if (delta.applied) {
          promptBlocks = userContentToAcpBlocks(delta.promptText, dynamicHint);
          metadata.set(messages[1], { ...metadata.get(messages[1]), acpDelta: delta.stats });
        } else {
          promptBlocks = userContentToAcpBlocks(rawUserContent, dynamicHint);
        }
      } else {
        promptBlocks = userContentToAcpBlocks(rawUserContent, dynamicHint);
        nextSnapshot = typeof rawUserContent === 'string' ? captureTranscriptSnapshot(rawUserContent) : null;
      }

      const acpRes = await worker.prompt({
        promptBlocks,
        timeoutMs: providerSpec.turnTimeoutMs || acpCfg.turnTimeoutMs,
        signal,
        onToolCall: (info) => {
          const title = String(info?.title || '').trim();
          if (!nativeSearchEnabled || !title || isMcpToolTitle(title)) return;
          const key = String(info?.id || title);
          const status = String(info?.status || '').toLowerCase();
          const ok = status !== 'failed' && status !== 'error' && status !== 'cancelled';
          const state = status === 'completed' ? 'completed' : (!ok ? 'error' : 'running');
          const now = Date.now();
          let rec = nativeSearchRecords.get(key);
          if (!rec) {
            rounds += 1;
            const entry = { role: 'tool', tool_call_id: `acp_${rounds}`, content: `模型内置搜索：${title}` };
            messages.push(entry);
            rec = { entry, startedAt: now };
            nativeSearchRecords.set(key, rec);
          } else if (state === 'completed') {
            rec.entry.content = `模型内置搜索完成：${title}`;
          } else if (state === 'error') {
            rec.entry.content = `模型内置搜索失败：${title}`;
          }
          metadata.set(rec.entry, {
            toolCall: {
              name: 'native_search',
              args: { query: title },
              result: state === 'completed' ? '已完成模型内置联网搜索' : (state === 'error' ? '搜索失败' : '搜索中…'),
              ok,
              sent: [],
              durationMs: now - rec.startedAt,
              startedAt: rec.startedAt,
              state,
            },
          });
          publish({ phase: 'tool', name: 'native_search', since: rec.startedAt, updatedAt: now });
        },
      });

      worker.wakeupCount += 1;
      worker.lastTurnSnapshot = nextSnapshot;
      rounds = Math.max(1, rounds);

      const turnUsage = mapAcpUsageToOpenAI(acpRes?.usage);
      if (turnUsage) {
        usage = addUsage(usage, turnUsage);
        usage.calls = (Number(usage.calls) || 0) + 1;
      } else if (acpRes?.contextTokens > 0 && !usage.promptTokens) {
        usage = addUsage(usage, { prompt_tokens: acpRes.contextTokens, completion_tokens: 0, total_tokens: acpRes.contextTokens });
        usage.calls = (Number(usage.calls) || 0) + 1;
      }

      if (acpRes?.text) {
        const assistantEntry = { role: 'assistant', content: acpRes.text };
        messages.push(assistantEntry);
        if (acpRes.thought) {
          metadata.set(assistantEntry, { reasoning: acpRes.thought });
        }
      }

      // Safety net: if model wrote plain conversational text instead of calling
      // send_message (and did NOT intentionally end via finish), deliver it.
      const canSendMsg = allowedToolNames.includes('send_message');
      if (!signal?.aborted && allSent().length === 0 && !finished && acpRes?.text && canSendMsg) {
        try {
          const r = await invokeTool('send_message', { text: acpRes.text }, execContext);
          if (r?.ok) {
            finishReason = finishReason || 'auto_send_text';
          }
        } catch (err) {
          log?.warn?.(`[agy-acp-mcp] 文本兜底发送失败：${err?.message ?? err}`);
        }
      }

      finishReason = finishReason || (allSent().length > 0 ? '已发送并结束本轮' : acpRes?.stopReason || 'end_turn');
    } catch (err) {
      lastError = err;
      if (acquired?.worker) {
        acquired.worker.lastTurnSnapshot = null;
        if (err?.code === 'AGY_TURN_TIMEOUT') {
          acquired.worker.tainted = true;
        }
      }
    } finally {
      mcpBridge.clearActiveTurn(chatKey);
      if (acquired?.worker) {
        pool.releaseWorker(acquired.worker);
      }
    }

    publish({ phase: lastError ? 'error' : 'done', since: Date.now(), updatedAt: Date.now() });

    return {
      sent: allSent(),
      rounds,
      usage,
      finishReason,
      messages: messages.map((m) => ({ ...m, ...metadata.get(m) })),
      activeStep: null,
      error: lastError,
    };
  };
}
