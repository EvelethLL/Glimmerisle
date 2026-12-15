import { wrapMethods } from '../../src/kernel/composition-methods.js';
import { APP_ROOT, resolveDataDir } from '../../src/kernel/env.js';
import {
  isAcpProvider,
  isAcpTarget,
  loadAcpConfig,
  parseArgsString,
  prepareWorkspaceDir,
  resolveActiveAcpProvider,
  resolveAgyBinary,
  resolveCommandBinary,
  resolveProviderAcpSpec,
} from './config.mjs';
import { AcpWorker } from './acp-client.mjs';
import { createMcpBridgeServer } from './mcp-bridge-server.mjs';
import { createSessionPool } from './session-pool.mjs';
import { createAcpAgentRunner, resolveDesiredModelAndThought } from './runner.mjs';
import { createSingleTurnExecutor, resolveSingleTurnAcpTarget } from './single-turn.mjs';
import { moveDynamicSpeakerHintToTail } from './prompt-optimizer.mjs';
import { getPrimaryController, registerController, unregisterController } from './registry.mjs';

const PROBE_CACHE_TTL_MS = 60_000;

export function wrapKernel(previousFactory) {
  return (options = {}) => {
    const kernel = previousFactory(options);
    const env = options.env ?? process.env;
    if (env.GLIMMERISLE_ACCOUNTS_CHILD === '1' || env.AGY_ACP_MCP_DISABLED === '1') {
      return kernel;
    }

    const appRoot = options.appRoot ?? APP_ROOT;
    const dataDir = resolveDataDir(env, appRoot);
    const lifecycle = options.lifecycle ?? null;
    const log = kernel?.log ?? console;

    let acpConfig = null;
    let mcpBridge = null;
    let pool = null;
    let running = false;
    let startPromise = null;
    let stopPromise = null;
    let lastError = null;
    let unregisterStop = null;
    const probeCacheBySig = new Map();
    const probeInFlightBySig = new Map();
    let singleTurn = null;

    const getSingleTurn = () => {
      if (!singleTurn) {
        singleTurn = createSingleTurnExecutor({
          dataDir,
          env,
          getConfig: () => controller.getConfig(),
          log,
        });
      }
      return singleTurn;
    };

    const controller = {
      getConfig() {
        return acpConfig ?? loadAcpConfig({ dataDir, env });
      },
      getMcpBridge() {
        return mcpBridge;
      },
      getSessionPool() {
        return pool;
      },
      async completeSingleTurn(args = {}, target = null) {
        return getSingleTurn().execute(args, target);
      },
      detectAcp({ command = '', args = undefined, preset = '', baseUrl = '' } = {}) {
        const cfg = this.getConfig();
        const resolvedArgs = Array.isArray(args)
          ? args.map((s) => String(s ?? '').trim()).filter(Boolean)
          : typeof args === 'string' && args.trim()
            ? parseArgsString(args)
            : null;
        const spec = resolveProviderAcpSpec({
          id: 'detect',
          baseUrl: String(baseUrl || (preset === 'antigravity' ? 'acp://antigravity' : '')).trim(),
          protocol: 'acp',
          acp: {
            ...(preset ? { preset: String(preset).trim() } : {}),
            ...(command ? { command: String(command).trim() } : {}),
            ...(resolvedArgs ? { args: resolvedArgs } : {}),
          },
        }, cfg, env);
        const binary = resolveCommandBinary(spec.command, {
          preset: spec.preset,
          baseUrl: spec.baseUrl,
          configuredAgyPath: cfg.agyPath,
          env,
        });
        return {
          ok: binary.found,
          binaryFound: binary.found,
          binaryPath: binary.path,
          args: spec.args,
          error: binary.found ? '' : (binary.reason || '未找到可用的本地 ACP CLI 命令'),
        };
      },
      async probeAcp({ providerSpec = null, useCache = false } = {}) {
        const cfg = this.getConfig();
        const spec = providerSpec || resolveProviderAcpSpec({
          id: cfg.acpProviderId || 'antigravity',
          displayName: 'Antigravity ACP',
          protocol: 'acp',
          baseUrl: 'acp://antigravity',
          acp: { preset: 'antigravity' },
        }, cfg, env);

        const sig = spec.signature || 'default';
        const cached = probeCacheBySig.get(sig);
        if (useCache && cached && (Date.now() - cached.at) < PROBE_CACHE_TTL_MS) {
          return cached.result;
        }
        if (probeInFlightBySig.has(sig)) {
          return probeInFlightBySig.get(sig);
        }

        const flight = (async () => {
          const started = Date.now();
          if (!spec.binaryFound) {
            return {
              ok: false,
              latencyMs: Date.now() - started,
              models: [],
              error: spec.binaryReason || '未找到本地 ACP CLI 可执行文件，请在渠道设置中填写 CLI 命令路径',
            };
          }
          const workspaceDir = prepareWorkspaceDir(dataDir);
          const worker = new AcpWorker({
            binaryPath: spec.binaryPath,
            args: spec.args,
            workspaceDir,
            providerSignature: sig,
            log,
          });
          try {
            const session = await worker.newSession({ mcpServers: [], timeoutMs: 20_000 });
            const models = (session.availableModels || []).map((m) => ({
              id: String(m.modelId || m.id || '').trim(),
              name: String(m.name || m.modelId || '').trim(),
            })).filter((m) => m.id);
            const result = {
              ok: true,
              latencyMs: Date.now() - started,
              models,
              currentModel: session.currentModel || spec.defaultThoughtLevel || cfg.defaultThoughtLevel,
            };
            probeCacheBySig.set(sig, { at: Date.now(), result });
            return result;
          } catch (err) {
            return {
              ok: false,
              latencyMs: Date.now() - started,
              models: [],
              error: String(err?.message ?? err),
            };
          } finally {
            await worker.dispose().catch(() => {});
          }
        })().finally(() => {
          probeInFlightBySig.delete(sig);
        });

        probeInFlightBySig.set(sig, flight);
        return flight;
      },
      async testNativeSearch({ cfgSnapshot = {}, providerSpec = null } = {}) {
        const cfg = this.getConfig();
        const activeProvider = resolveActiveAcpProvider(cfgSnapshot, cfg);
        const spec = providerSpec || resolveProviderAcpSpec(activeProvider || {
          id: cfg.acpProviderId || 'antigravity',
          displayName: 'Antigravity ACP',
          protocol: 'acp',
          baseUrl: 'acp://antigravity',
          acp: { preset: 'antigravity' },
        }, cfg, env);
        const started = Date.now();
        if (!spec.binaryFound) {
          return {
            ok: false,
            supported: false,
            verdict: 'error',
            channel: 'acp',
            providerName: spec.displayName,
            model: cfgSnapshot?.api?.model || '',
            latencyMs: Date.now() - started,
            error: spec.binaryReason || '未找到本地 ACP CLI 可执行文件，请在渠道设置中检查命令路径',
          };
        }
        const workspaceDir = prepareWorkspaceDir(dataDir);
        const worker = new AcpWorker({
          binaryPath: spec.binaryPath,
          args: spec.args,
          workspaceDir,
          providerSignature: spec.signature,
          log,
        });
        const toolCalls = [];
        try {
          const session = await worker.newSession({
            systemPromptAppend: '你是一个能力检测助手。请立即调用你自带的联网搜索工具查询信息；如果你没有任何自带的联网搜索能力，请只回复 NO_NATIVE_SEARCH，不要编造。',
            mcpServers: [],
            allowedTools: [],
            rejectAllTools: false,
            allowBuiltInWebSearch: true,
            timeoutMs: 25_000,
          });
          const { baseModel } = resolveDesiredModelAndThought(
            cfgSnapshot?.api?.model,
            session.configOptions,
            'low',
          );
          if (baseModel && worker.currentModel !== baseModel) {
            await worker.setConfigOption('model', baseModel).catch(() => {});
          }
          await worker.setConfigOption('thought_level', 'low').catch(() => {});
          const res = await worker.prompt({
            promptBlocks: [{
              type: 'text',
              text: '请使用你自带的联网搜索工具查询 "Node.js current LTS version"，用一句话简短回答结果。如果没有自带搜索工具，只回复 NO_NATIVE_SEARCH。',
            }],
            timeoutMs: 45_000,
            onToolCall: (info) => {
              const idx = info?.id ? toolCalls.findIndex((item) => item.id && item.id === info.id) : -1;
              const entry = {
                id: String(info?.id || ''),
                title: String(info?.title || ''),
                status: String(info?.status || ''),
              };
              if (idx >= 0) toolCalls[idx] = entry;
              else toolCalls.push(entry);
            },
          });
          const reply = String(res?.text || '').trim();
          const searchToolCalled = toolCalls.some((c) => c.status === 'completed' || /web|search/i.test(c.title));
          const explicitNo = /NO_NATIVE_SEARCH|无法联网|没有联网|不能访问互联网/i.test(reply);
          const supported = searchToolCalled && !explicitNo && Boolean(reply);
          const verdict = explicitNo ? 'unsupported' : (supported ? 'supported' : 'uncertain');
          const note = explicitNo
            ? '当前 ACP 模型明确回复不具备自带联网搜索能力。'
            : supported
              ? `实测已触发模型内置搜索（${toolCalls.map((c) => c.title || c.id).filter(Boolean).join('；') || 'search_web'}），可正常返回实时联网结果。`
              : '模型未触发内置搜索工具调用，无法确认是否自带联网搜索能力。';
          return {
            ok: true,
            supported,
            verdict,
            channel: 'acp',
            providerName: spec.displayName,
            model: cfgSnapshot?.api?.model || baseModel || session.currentModel || '',
            latencyMs: Date.now() - started,
            reply,
            toolCalls,
            note,
          };
        } catch (err) {
          return {
            ok: false,
            supported: false,
            verdict: 'error',
            channel: 'acp',
            providerName: spec.displayName,
            model: cfgSnapshot?.api?.model || '',
            latencyMs: Date.now() - started,
            toolCalls,
            error: String(err?.message ?? err),
          };
        } finally {
          await worker.dispose().catch(() => {});
        }
      },
      async start() {
        if (lifecycle?.signal?.aborted) return true;
        if (running && mcpBridge && pool) return true;
        if (startPromise) return startPromise;

        startPromise = (async () => {
          try {
            lastError = null;
            acpConfig = loadAcpConfig({ dataDir, env });
            const workspaceDir = prepareWorkspaceDir(dataDir);
            mcpBridge = createMcpBridgeServer({ log });
            const callbackUrl = await mcpBridge.start();
            pool = createSessionPool({ config: acpConfig, workspaceDir, log });
            running = true;
            log.info?.(`[agy-acp-mcp] 原生 ACP + MCP 引擎已就绪（回调 ${callbackUrl}，并发=${acpConfig.maxConcurrentSessions}）`);
            return true;
          } catch (err) {
            lastError = String(err?.message ?? err);
            running = false;
            log.warn?.(`[agy-acp-mcp] 初始化失败：${lastError}`);
            try { await mcpBridge?.close?.(); } catch { /* ignore */ }
            mcpBridge = null;
            pool = null;
            return false;
          } finally {
            startPromise = null;
          }
        })();

        return startPromise;
      },
      async ensureStarted() {
        return this.start();
      },
      async stop() {
        if (stopPromise) return stopPromise;
        stopPromise = (async () => {
          unregisterStop?.();
          unregisterStop = null;
          if (startPromise) {
            try { await startPromise; } catch { /* ignore */ }
          }
          running = false;
          const activePool = pool;
          const activeBridge = mcpBridge;
          const activeSingleTurn = singleTurn;
          pool = null;
          mcpBridge = null;
          singleTurn = null;
          try {
            await activeSingleTurn?.close?.();
            await activePool?.close?.();
            await activeBridge?.close?.();
          } finally {
            unregisterController(dataDir, controller);
            stopPromise = null;
          }
        })();
        return stopPromise;
      },
      status() {
        const cfg = this.getConfig();
        const bin = resolveAgyBinary(cfg.agyPath, env);
        return {
          mode: 'native-acp-mcp',
          lazy: true,
          running,
          configPath: cfg.configPath,
          binaryFound: bin.found,
          binaryPath: bin.path,
          mcpCallbackUrl: mcpBridge?.baseUrl ?? null,
          singleTurn: singleTurn?.status?.() ?? {
            active: 0,
            queued: 0,
            completedCount: 0,
            errorCount: 0,
            thoughtLevel: cfg.singleTurnThoughtLevel || 'medium',
          },
          pool: pool?.status?.() ?? null,
          lastError,
        };
      },
    };

    registerController(dataDir, controller);
    if (lifecycle && typeof lifecycle.onStop === 'function' && !lifecycle.signal?.aborted) {
      unregisterStop = lifecycle.onStop(() => controller.stop());
    }

    // Lazy kernel wrapping: start() does NOT eagerly create ACP workspace or files
    // on disk until an ACP turn or probe actually requires them.
    return wrapMethods(kernel, {
      async start(next, ...args) {
        return next(...args);
      },
      async stop(next, ...args) {
        try {
          await controller.stop();
        } finally {
          await next(...args);
        }
      },
    });
  };
}

export function wrapAgentRunner(previousRunAgent) {
  return createAcpAgentRunner(previousRunAgent, {
    getController: () => getPrimaryController(),
  });
}

function isTransientSingleTurnError(err) {
  const code = String(err?.code || '');
  if (code === 'AGY_PROCESS_EXITED' || code === 'AGY_TURN_TIMEOUT') return true;
  return /返回空内容/.test(String(err?.message ?? err ?? ''));
}

export function wrapLlmComplete(previousComplete, { getController = getPrimaryController } = {}) {
  return async function acpAwareComplete(args = {}, retries = 2) {
    const controller = typeof getController === 'function' ? getController() : null;
    const acpConfig = controller?.getConfig?.() ?? null;
    const acpTarget = resolveSingleTurnAcpTarget(args, acpConfig);
    if (acpTarget) {
      if (!controller || typeof controller.completeSingleTurn !== 'function') {
        throw new Error('本地 ACP 单轮纯文本引擎未就绪，请检查主程序或 ACP 渠道配置');
      }
      const explicitEffort = String(args.overrides?.thinkingEffort ?? args.cfg?.api?.backgroundThinkingEffort ?? '').trim().toLowerCase();
      const thought = ['low', 'medium', 'high', 'xhigh'].includes(explicitEffort)
        ? explicitEffort
        : (acpConfig?.singleTurnThoughtLevel || 'medium');
      const label = acpTarget.provider.displayName || acpTarget.provider.name || acpTarget.provider.id || '本地 ACP';
      args.log?.info?.(`[agy-acp-mcp] 单轮纯文本任务走本地 ACP（${label} / ${acpTarget.model || 'default'}，思考=${thought}）`);

      const maxRetries = Math.min(1, Math.max(0, Number(retries) || 0));
      let lastErr = null;
      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        if (args.signal?.aborted) {
          throw args.signal.reason ?? Object.assign(new Error('请求已中止'), { __aborted: true });
        }
        try {
          return await controller.completeSingleTurn(args, acpTarget);
        } catch (err) {
          lastErr = err;
          if (args.signal?.aborted || attempt >= maxRetries || !isTransientSingleTurnError(err)) {
            throw err;
          }
          args.log?.warn?.(`[agy-acp-mcp] 单轮 ACP 异常，正在重试一次：${err?.message ?? err}`);
        }
      }
      throw lastErr;
    }

    return previousComplete(args, retries);
  };
}

export function wrapSystemPrompt(previousBuild) {
  return function optimizedSystemPrompt(args) {
    return moveDynamicSpeakerHintToTail(previousBuild(args));
  };
}

function resolveRequestAcpProvider(body = {}, cfgSnapshot = {}, acpCfg = null) {
  const providerId = String(body?.providerId ?? body?.provider?.id ?? '').trim();
  const baseUrl = String(body?.baseUrl ?? body?.provider?.baseUrl ?? body?.provider?.baseURL ?? '').trim();
  if (providerId || baseUrl) {
    const providers = Array.isArray(cfgSnapshot?.providers) ? cfgSnapshot.providers : [];
    const matched = providerId ? providers.find((p) => p?.id === providerId) : null;
    const candidate = matched
      ? { ...matched, ...(baseUrl ? { baseUrl } : {}), ...(body?.acp ? { acp: { ...(matched.acp || {}), ...body.acp } } : {}) }
      : { id: providerId || 'acp-custom', baseUrl, protocol: body?.provider?.protocol || body?.protocol, acp: body?.acp || body?.provider?.acp || {} };
    return isAcpProvider(candidate, acpCfg) ? candidate : null;
  }
  return resolveActiveAcpProvider(cfgSnapshot, acpCfg);
}

/**
 * Wrap `console.routes` so Settings UI connectivity tests and model fetches
 * targeting any Local ACP (`acp://`) channel route directly to `probeAcp()`.
 */
export function wrapConsoleRoutes(previousRegister, { getController = getPrimaryController } = {}) {
  return function acpAwareConsoleRoutes(http, deps = {}) {
    const readCfg = () => {
      try {
        return typeof deps?.config?.get === 'function' ? deps.config.get() : {};
      } catch {
        return {};
      }
    };

    const wrapRouteRegistrar = (origRoute) => (method, routePath, handler) => {
      const m = String(method || '').toUpperCase();
      if (m === 'POST' && routePath === '/api/test/api') {
        return origRoute(method, routePath, async (ctx) => {
          const controller = getController();
          const cfgSnapshot = readCfg();
          const acpCfg = controller?.getConfig?.() ?? null;
          const provider = controller && acpCfg ? resolveActiveAcpProvider(cfgSnapshot, acpCfg) : null;
          if (provider) {
            const providerSpec = resolveProviderAcpSpec(provider, acpCfg);
            const probe = await controller.probeAcp({ providerSpec, useCache: false });
            if (!probe.ok) {
              return { ok: false, error: probe.error, latencyMs: probe.latencyMs };
            }
            return {
              ok: true,
              model: cfgSnapshot?.api?.model || probe.currentModel || '',
              reply: `本地 ACP + 原生 MCP 已连通（${providerSpec.displayName}，可用模型 ${probe.models.length} 个）`,
              latencyMs: probe.latencyMs,
            };
          }
          return handler(ctx);
        });
      }

      if (m === 'POST' && routePath === '/api/providers/test-one') {
        return origRoute(method, routePath, async (ctx) => {
          const controller = getController();
          const cfgSnapshot = readCfg();
          const acpCfg = controller?.getConfig?.() ?? null;
          const provider = controller && acpCfg ? resolveRequestAcpProvider(ctx?.body, cfgSnapshot, acpCfg) : null;
          if (provider) {
            const providerSpec = resolveProviderAcpSpec(provider, acpCfg);
            const probe = await controller.probeAcp({ providerSpec, useCache: false });
            return {
              ok: true,
              result: probe.ok
                ? { ok: true, verdict: 'ok', note: `本地 ACP + 原生 MCP 已连通（${probe.models.length} 个模型）`, latencyMs: probe.latencyMs }
                : { ok: false, verdict: 'error', note: probe.error, latencyMs: probe.latencyMs },
            };
          }
          return handler(ctx);
        });
      }

      if (m === 'POST' && routePath === '/api/providers/test-chat') {
        return origRoute(method, routePath, async (ctx) => {
          const controller = getController();
          const cfgSnapshot = readCfg();
          const acpCfg = controller?.getConfig?.() ?? null;
          const provider = controller && acpCfg ? resolveRequestAcpProvider(ctx?.body, cfgSnapshot, acpCfg) : null;
          if (provider) {
            const providerSpec = resolveProviderAcpSpec(provider, acpCfg);
            const probe = await controller.probeAcp({ providerSpec, useCache: false });
            return {
              ok: true,
              result: probe.ok
                ? { ok: true, latencyMs: probe.latencyMs, note: '本地 ACP + 原生 MCP 已连通' }
                : { ok: false, latencyMs: probe.latencyMs, note: probe.error },
              thinking: null,
            };
          }
          return handler(ctx);
        });
      }

      if (m === 'POST' && routePath === '/api/providers/test-all') {
        return origRoute(method, routePath, async (ctx) => {
          const res = await handler(ctx);
          const controller = getController();
          const cfgSnapshot = readCfg();
          const acpCfg = controller?.getConfig?.() ?? null;
          if (!controller || !acpCfg || !res?.results) return res;

          const acpProviders = (cfgSnapshot.providers || []).filter((p) => isAcpProvider(p, acpCfg));
          if (acpProviders.length === 0) return res;

          const nextResults = { ...res.results };
          for (const provider of acpProviders) {
            const providerSpec = resolveProviderAcpSpec(provider, acpCfg);
            const probe = await controller.probeAcp({ providerSpec, useCache: true });
            nextResults[provider.id] = probe.ok
              ? { ok: true, verdict: 'ok', note: '本地 ACP + 原生 MCP 已连通', latencyMs: probe.latencyMs }
              : { ok: false, verdict: 'error', note: probe.error, latencyMs: probe.latencyMs };
          }
          return {
            ...res,
            results: nextResults,
            okCount: Object.values(nextResults).filter((r) => r?.ok).length,
          };
        });
      }

      if (m === 'POST' && routePath === '/api/providers/fetch-models') {
        return origRoute(method, routePath, async (ctx) => {
          const controller = getController();
          const cfgSnapshot = readCfg();
          const acpCfg = controller?.getConfig?.() ?? null;
          const provider = controller && acpCfg ? resolveRequestAcpProvider(ctx?.body, cfgSnapshot, acpCfg) : null;
          if (provider) {
            const providerSpec = resolveProviderAcpSpec(provider, acpCfg);
            const probe = await controller.probeAcp({ providerSpec, useCache: true });
            if (!probe.ok) throw Object.assign(new Error(probe.error), { expose: true, status: 502 });
            return { ok: true, models: probe.models };
          }
          return handler(ctx);
        });
      }

      if (m === 'GET' && routePath === '/api/models') {
        return origRoute(method, routePath, async (ctx) => {
          const controller = getController();
          const cfgSnapshot = readCfg();
          const acpCfg = controller?.getConfig?.() ?? null;
          const provider = controller && acpCfg ? resolveActiveAcpProvider(cfgSnapshot, acpCfg) : null;
          if (provider) {
            const providerSpec = resolveProviderAcpSpec(provider, acpCfg);
            const probe = await controller.probeAcp({ providerSpec, useCache: true });
            if (!probe.ok) throw Object.assign(new Error(probe.error), { expose: true, status: 502 });
            return { models: probe.models.map((item) => ({ id: item.id })) };
          }
          return handler(ctx);
        });
      }

      if (m === 'POST' && routePath === '/api/search/test-native') {
        return origRoute(method, routePath, async (ctx) => {
          const controller = getController();
          const cfgSnapshot = readCfg();
          const acpCfg = controller?.getConfig?.() ?? null;
          const provider = controller && acpCfg ? resolveActiveAcpProvider(cfgSnapshot, acpCfg) : null;
          if (provider && typeof controller.testNativeSearch === 'function') {
            const providerSpec = resolveProviderAcpSpec(provider, acpCfg);
            return controller.testNativeSearch({ cfgSnapshot, providerSpec });
          }
          return handler(ctx);
        });
      }

      return origRoute(method, routePath, handler);
    };

    const wrapScope = (scope) => {
      if (!scope || typeof scope !== 'object') return scope;
      const origRoute = typeof scope.route === 'function' ? scope.route.bind(scope) : null;
      if (!origRoute) return scope;
      return Object.create(scope, {
        route: { value: wrapRouteRegistrar(origRoute), enumerable: true },
      });
    };

    const descriptors = {};
    if (typeof http?.route === 'function') {
      descriptors.route = { value: wrapRouteRegistrar(http.route.bind(http)), enumerable: true };
    }
    if (typeof http?.createRouteScope === 'function') {
      descriptors.createRouteScope = {
        value: (...scopeArgs) => wrapScope(http.createRouteScope(...scopeArgs)),
        enumerable: true,
      };
    }
    const wrappedHttp = Object.create(http, descriptors);

    return previousRegister(wrappedHttp, deps);
  };
}
