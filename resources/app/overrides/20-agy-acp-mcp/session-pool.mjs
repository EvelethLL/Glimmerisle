import { AcpWorker } from './acp-client.mjs';
import { resolveAgyBinary } from './config.mjs';

export function createSessionPool({ config, workspaceDir, log = console, spawnFactory = null } = {}) {
  const workers = new Set();
  const waiters = [];
  let closing = false;
  let crossWakeupReuses = 0;
  let activeMaxConcurrentSessions = Math.max(1, Number(config.maxConcurrentSessions) || 1);

  function effectiveMaxConcurrent(spec) {
    const n = Number(spec?.maxConcurrentSessions ?? config.maxConcurrentSessions);
    return Number.isInteger(n) && n >= 1 ? Math.min(16, n) : Math.max(1, Number(config.maxConcurrentSessions) || 1);
  }

  const reaperTimer = setInterval(() => {
    void reapIdleWorkers();
  }, Math.min(60_000, Math.max(5_000, Math.floor((config.sessionIdleTimeoutMs || 1_500_000) / 4))));
  reaperTimer.unref?.();

  function defaultSpec() {
    const resolved = typeof spawnFactory === 'function' && config.agyPath
      ? { found: true, path: config.agyPath }
      : resolveAgyBinary(config.agyPath);
    const bin = !resolved.found && typeof spawnFactory === 'function'
      ? { found: true, path: 'mock-acp' }
      : resolved;
    const args = ['acp', ...(Array.isArray(config.extraArgs) ? config.extraArgs : [])];
    return {
      binaryFound: bin.found,
      binaryPath: bin.path,
      binaryReason: bin.reason || '',
      args,
      maxConcurrentSessions: config.maxConcurrentSessions,
      maxWakeupsPerSession: config.maxWakeupsPerSession,
      maxSessionContextTokens: config.maxSessionContextTokens,
      turnTimeoutMs: config.turnTimeoutMs,
      signature: JSON.stringify({ bin: bin.path || 'agy', args }),
    };
  }

  function createWorker(spec) {
    const effective = spec || defaultSpec();
    let binaryFound = effective.binaryFound;
    let binaryPath = effective.binaryPath;
    if (!binaryFound && typeof spawnFactory === 'function') {
      binaryFound = true;
      binaryPath = effective.command || 'mock-acp';
    }
    if (!binaryFound) {
      throw new Error(effective.binaryReason || '未找到本地 ACP CLI 可执行文件，请在渠道配置中检查命令路径');
    }
    const worker = new AcpWorker({
      binaryPath,
      args: effective.args,
      workspaceDir,
      providerSignature: effective.signature || '',
      log,
      spawnFactory,
    });
    workers.add(worker);
    return worker;
  }

  async function destroyWorker(worker) {
    if (!worker) return;
    workers.delete(worker);
    try {
      await worker.dispose();
    } catch {
      // Ignore cleanup error.
    }
    pumpWaiters();
  }

  function pumpWaiters() {
    while (waiters.length > 0 && !closing) {
      const next = waiters[0];
      const spec = next.providerSpec || defaultSpec();
      const maxConcurrent = effectiveMaxConcurrent(spec);
      activeMaxConcurrentSessions = maxConcurrent;
      const idle = [...workers].find((w) => !w.busy && w.alive);
      if (idle && (!idle.providerSignature || idle.providerSignature === spec.signature)) {
        waiters.shift();
        next.clear();
        idle.busy = true;
        next.resolve(idle);
        continue;
      }
      if (workers.size < maxConcurrent) {
        waiters.shift();
        next.clear();
        try {
          const created = createWorker(spec);
          created.busy = true;
          next.resolve(created);
        } catch (err) {
          next.reject(err);
        }
        continue;
      }
      if (idle) {
        waiters.shift();
        next.clear();
        idle.busy = true;
        void destroyWorker(idle).then(() => {
          try {
            const created = createWorker(spec);
            created.busy = true;
            next.resolve(created);
          } catch (err) {
            next.reject(err);
          }
        });
        continue;
      }
      break;
    }
  }

  async function reapIdleWorkers() {
    if (closing) return;
    const now = Date.now();
    const idleLimit = config.sessionIdleTimeoutMs || 1_500_000;
    const expired = [...workers].filter((w) => !w.busy && (!w.alive || now - w.lastUsedAt >= idleLimit));
    await Promise.allSettled(expired.map((w) => destroyWorker(w)));
  }

  function canReuseSameChat(worker, { systemKey, chatScope, providerSpec }) {
    const sig = providerSpec?.signature || '';
    const maxWakeups = Math.max(1, Number(providerSpec?.maxWakeupsPerSession ?? config.maxWakeupsPerSession) || 1);
    const maxTokens = Math.max(10_000, Number(providerSpec?.maxSessionContextTokens ?? config.maxSessionContextTokens) || 100_000);
    return Boolean(
      maxWakeups > 1
      && chatScope
      && systemKey
      && worker.sessionId
      && (!sig || worker.providerSignature === sig)
      && worker.chatScope === chatScope
      && worker.systemKey === systemKey
      && worker.wakeupCount > 0
      && worker.wakeupCount < maxWakeups
      && worker.lastContextTokens < maxTokens,
    );
  }

  async function acquireWorker({ systemKey = '', chatScope = '', providerSpec = null, signal = null } = {}) {
    if (closing) throw new Error('agy-acp-mcp 正在关闭');
    if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('请求已中止'), { __aborted: true });

    const spec = providerSpec || defaultSpec();
    const maxConcurrent = effectiveMaxConcurrent(spec);
    activeMaxConcurrentSessions = maxConcurrent;

    for (const w of [...workers]) {
      if (!w.busy && !w.alive) {
        await destroyWorker(w);
      }
    }

    const idleWorkers = [...workers].filter((w) => !w.busy && w.alive);
    const matchingIdle = idleWorkers.filter((w) => !w.providerSignature || w.providerSignature === spec.signature);

    if (systemKey && chatScope) {
      const warm = matchingIdle.find((w) => canReuseSameChat(w, { systemKey, chatScope, providerSpec: spec }));
      if (warm) {
        warm.busy = true;
        crossWakeupReuses += 1;
        return { worker: warm, reused: true };
      }
    }

    if (workers.size < maxConcurrent) {
      const created = createWorker(spec);
      created.busy = true;
      return { worker: created, reused: false };
    }

    if (matchingIdle.length > 0) {
      matchingIdle.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
      const lru = matchingIdle[0];
      lru.busy = true;
      return { worker: lru, reused: false };
    }

    if (idleWorkers.length > 0) {
      idleWorkers.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
      const evicted = idleWorkers[0];
      await destroyWorker(evicted);
      const created = createWorker(spec);
      created.busy = true;
      return { worker: created, reused: false };
    }

    const worker = await new Promise((resolve, reject) => {
      const entry = {
        providerSpec: spec,
        resolve,
        reject,
        clear() {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        },
      };
      const onAbort = () => {
        const idx = waiters.indexOf(entry);
        if (idx !== -1) waiters.splice(idx, 1);
        entry.clear();
        reject(signal?.reason ?? Object.assign(new Error('请求已中止'), { __aborted: true }));
      };
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(entry);
        if (idx !== -1) waiters.splice(idx, 1);
        entry.clear();
        reject(new Error('等待空闲 ACP 会话超时'));
      }, spec.turnTimeoutMs || config.turnTimeoutMs || 180_000);
      timer.unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
      waiters.push(entry);
    });

    return { worker, reused: canReuseSameChat(worker, { systemKey, chatScope, providerSpec: spec }) };
  }

  function releaseWorker(worker) {
    if (!worker) return;
    if (!worker.alive || closing) {
      void destroyWorker(worker);
      return;
    }
    worker.busy = false;
    worker.lastUsedAt = Date.now();
    pumpWaiters();
  }

  function status() {
    return {
      workerCount: workers.size,
      maxConcurrentSessions: activeMaxConcurrentSessions,
      queuedWaiters: waiters.length,
      crossWakeupReuses,
      workers: [...workers].map((w) => ({
        alive: w.alive,
        busy: w.busy,
        providerSignature: w.providerSignature,
        sessionId: w.sessionId,
        chatScope: w.chatScope,
        wakeupCount: w.wakeupCount,
        currentModel: w.currentModel,
        currentThoughtLevel: w.currentThoughtLevel,
        lastContextTokens: w.lastContextTokens,
      })),
    };
  }

  async function close() {
    closing = true;
    clearInterval(reaperTimer);
    while (waiters.length > 0) {
      const next = waiters.shift();
      next.clear();
      next.reject(new Error('agy-acp-mcp 正在关闭'));
    }
    const list = [...workers];
    workers.clear();
    await Promise.allSettled(list.map((w) => w.dispose()));
  }

  return {
    acquireWorker,
    releaseWorker,
    destroyWorker,
    status,
    close,
  };
}
