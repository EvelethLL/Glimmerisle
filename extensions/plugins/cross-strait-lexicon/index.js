// 两岸用语彩蛋（cross-strait-lexicon）—— Glimmerisle 原生插件。
// 零大模型消耗：监听 chat.update 增量扫描群聊消息，识别大陆↔台湾常用语差异后
// 直接通过 ctx.send 发送提示语，不写入记忆/印象，不续活跃期；
// 群友引用回复或 @ 追问时，对话记录里保留了刚发出的那句，大模型可自然衔接。
import { CURATED_PAIRS } from './curated-lexicon.js';
import { buildCharMap, cleanMessageText, buildLexiconIndex, findBestMatch } from './matcher.js';
import { syncOpenCcDictionary } from './sync.js';

const LOG_TAG = '[两岸用语彩蛋]';
const STORAGE_CACHE_KEY = 'openccCache';
const STORAGE_COOLDOWN_KEY = 'cooldowns';
const STARTUP_SYNC_DELAY_MS = 15_000;
const SYNC_CHECK_INTERVAL_MS = 60 * 60 * 1000;

function isGroupChat(chatKey) {
  const s = String(chatKey ?? '');
  return /^group:/i.test(s) || /^[a-z][a-z0-9_-]*:group:/i.test(s);
}

function groupIdOf(chatKey) {
  const s = String(chatKey ?? '');
  const parts = s.split(':');
  return String(parts[parts.length - 1] ?? '').replace(/^-/, '');
}

function parseTargets(raw) {
  const set = new Set();
  for (const part of String(raw ?? '').split(/[,，;；\s\r\n]+/)) {
    const id = part.trim().replace(/^-/, '');
    if (/^\d+$/.test(id)) set.add(id);
  }
  return set;
}

function num(value, fallback, min = 0, max = 1e9) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}

export default {
  setup(ctx) {
    const startedAt = Date.now();
    const lastSeenId = new Map();       // chatKey -> latest seen entry.id
    const debounceTimers = new Map();   // chatKey -> Timeout
    const chatQueues = new Map();       // chatKey -> Promise (串行防重入)
    let startupSyncTimer = null;
    let syncing = false;
    let stopped = false;

    const readSettings = () => {
      let raw = {};
      try { raw = ctx.config.all?.() ?? {}; } catch { raw = {}; }
      return {
        enabled: raw.enabled !== false,
        enableCnToTw: raw.enableCnToTw !== false,
        enableTwToCn: raw.enableTwToCn !== false,
        groupCooldownMinutes: num(raw.groupCooldownMinutes, 10, 0, 1440),
        termCooldownHours: num(raw.termCooldownHours, 24, 0, 720),
        autoSyncDaily: raw.autoSyncDaily !== false,
        syncIntervalHours: Math.round(num(raw.syncIntervalHours, 24, 1, 168)),
        targets: String(raw.targets ?? ''),
        customPairs: String(raw.customPairs ?? ''),
        ignoreTerms: String(raw.ignoreTerms ?? ''),
        yieldToLlmDelayMs: Math.round(num(raw.yieldToLlmDelayMs, 450, 100, 3000)),
      };
    };

    const loadCache = () => {
      try {
        const v = ctx.storage.get(STORAGE_CACHE_KEY);
        if (v && Array.isArray(v.pairs)) return v;
      } catch { /* ignore */ }
      return { syncedAt: 0, source: '', count: 0, pairs: [], extraT2S: {} };
    };

    const loadCooldowns = () => {
      try {
        const v = ctx.storage.get(STORAGE_COOLDOWN_KEY);
        if (v && typeof v === 'object') {
          return {
            groupLastAt: v.groupLastAt && typeof v.groupLastAt === 'object' ? { ...v.groupLastAt } : {},
            termLastAt: v.termLastAt && typeof v.termLastAt === 'object' ? { ...v.termLastAt } : {},
          };
        }
      } catch { /* ignore */ }
      return { groupLastAt: {}, termLastAt: {} };
    };

    let openccCache = loadCache();
    let cooldowns = loadCooldowns();
    let lastSyncError = null;
    let index = null;

    const rebuildIndex = () => {
      const s = readSettings();
      const { toSimplifiedMap } = buildCharMap('', '', openccCache.extraT2S);
      index = buildLexiconIndex({
        curated: CURATED_PAIRS,
        synced: openccCache.pairs ?? [],
        customPairsText: s.customPairs,
        ignoreTermsText: s.ignoreTerms,
        toSimplifiedMap,
      });
    };

    const pruneAndSaveCooldowns = (s = readSettings()) => {
      const now = Date.now();
      const groupMaxAge = Math.max(24 * 3600_000, s.groupCooldownMinutes * 60_000 * 2);
      const termMaxAge = Math.max(24 * 3600_000, s.termCooldownHours * 3600_000);
      for (const [k, ts] of Object.entries(cooldowns.groupLastAt)) {
        if (!Number.isFinite(ts) || now - ts > groupMaxAge) delete cooldowns.groupLastAt[k];
      }
      for (const [k, ts] of Object.entries(cooldowns.termLastAt)) {
        if (!Number.isFinite(ts) || now - ts > termMaxAge) delete cooldowns.termLastAt[k];
      }
      try { ctx.storage.set(STORAGE_COOLDOWN_KEY, cooldowns); } catch { /* ignore */ }
    };

    const getCapability = (name) => {
      try { return ctx.hasCapability?.(name) ? ctx.capability(name) : null; }
      catch { return null; }
    };

    const initCursors = async () => {
      try {
        const store = getCapability('data.messages');
        if (!store?.listChats || !store?.recent) return;
        const chats = await store.listChats();
        if (!Array.isArray(chats)) return;
        for (const chat of chats) {
          if (stopped) return;
          const chatKey = typeof chat === 'string' ? chat : chat?.chatKey;
          if (!isGroupChat(chatKey)) continue;
          try {
            const rows = await store.recent(chatKey, 1);
            const latest = Array.isArray(rows) ? rows[rows.length - 1] : null;
            if (latest && Number.isFinite(Number(latest.id))) {
              lastSeenId.set(chatKey, Number(latest.id));
            }
          } catch { /* single chat read failure ignored */ }
        }
      } catch (err) {
        ctx.log.warn?.(`${LOG_TAG} 初始化消息游标失败：${err?.message ?? err}`);
      }
    };

    const isTargetAllowed = (chatKey, s) => {
      if (!isGroupChat(chatKey)) return false;
      const targets = parseTargets(s.targets);
      if (targets.size === 0) return true;
      return targets.has(groupIdOf(chatKey));
    };

    const processChat = async (chatKey) => {
      if (stopped) return;
      const s = readSettings();
      if (!s.enabled || (!s.enableCnToTw && !s.enableTwToCn)) return;
      if (!isTargetAllowed(chatKey, s)) return;

      try {
        const store = getCapability('data.messages');
        if (!store?.recent) return;
        const rows = await store.recent(chatKey, 15);
        if (!Array.isArray(rows) || rows.length === 0) return;

        // 找出本批增量消息，并立即推进游标防止重复扫描
        const hasCursor = lastSeenId.has(chatKey);
        const prevId = hasCursor ? lastSeenId.get(chatKey) : -1;
        let maxId = prevId;
        const unseen = [];
        const now = Date.now();
        for (const row of rows) {
          const rid = Number(row?.id);
          if (Number.isFinite(rid) && rid > maxId) maxId = rid;
          if (hasCursor) {
            if (Number.isFinite(rid) && rid > prevId) unseen.push(row);
          } else {
            const ts = Number(row?.ts) || 0;
            if (ts >= startedAt && (now - ts) <= 60_000) unseen.push(row);
          }
        }
        if (maxId > prevId) lastSeenId.set(chatKey, maxId);
        if (unseen.length === 0) return;

        // 筛选合格的群友文本消息
        const candidates = unseen.filter((entry) => (
          entry
          && entry.self !== true
          && entry.isPoke !== true
          && entry.recalled !== true
          && entry.atMe !== true
          && typeof entry.text === 'string'
          && entry.text.trim().length > 0
        ));
        if (candidates.length === 0) return;

        // 群级冷却检查
        const groupCooldownMs = s.groupCooldownMinutes * 60_000;
        const lastGroupAt = Number(cooldowns.groupLastAt[chatKey]) || 0;
        if (groupCooldownMs > 0 && lastGroupAt > 0 && (now - lastGroupAt) < groupCooldownMs) return;

        // 避让正在等待或运行的大模型会话，绝不抢话
        const sessions = getCapability('data.sessions');
        if (sessions?.current) {
          try {
            const curSession = await sessions.current(chatKey);
            if (curSession && (curSession.status === 'waiting' || curSession.status === 'running')) {
              return;
            }
          } catch { /* 会话读取失败不阻断 */ }
        }

        // 从最新消息开始找第一条存在有效命中的消息
        const termCooldownMs = s.termCooldownHours * 3600_000;
        const isTermOnCooldown = (termId) => {
          if (termCooldownMs <= 0) return false;
          const ts = Number(cooldowns.termLastAt[`${chatKey}::${termId}`]) || 0;
          return ts > 0 && (now - ts) < termCooldownMs;
        };

        let matched = null;
        for (let i = candidates.length - 1; i >= 0; i--) {
          const cleaned = cleanMessageText(candidates[i]);
          if (!cleaned) continue;
          const hit = findBestMatch(cleaned, index, {
            enableCnToTw: s.enableCnToTw,
            enableTwToCn: s.enableTwToCn,
            isTermOnCooldown,
          });
          if (hit) {
            matched = hit;
            break;
          }
        }
        if (!matched) return;

        // 乐观写入冷却锁，发送失败则回滚
        const termKey = `${chatKey}::${matched.entry.id}`;
        const prevGroupTs = cooldowns.groupLastAt[chatKey];
        const prevTermTs = cooldowns.termLastAt[termKey];
        cooldowns.groupLastAt[chatKey] = now;
        cooldowns.termLastAt[termKey] = now;

        try {
          await ctx.send(chatKey, [{ type: 'text', text: matched.replyText }], { signal: ctx.lifecycle.signal });
          pruneAndSaveCooldowns(s);
          ctx.log.info?.(`${LOG_TAG} ${chatKey} 触发：${matched.replyText}`);
        } catch (err) {
          if (prevGroupTs === undefined) delete cooldowns.groupLastAt[chatKey];
          else cooldowns.groupLastAt[chatKey] = prevGroupTs;
          if (prevTermTs === undefined) delete cooldowns.termLastAt[termKey];
          else cooldowns.termLastAt[termKey] = prevTermTs;
          ctx.log.warn?.(`${LOG_TAG} 发送失败（已回滚冷却）：${err?.message ?? err}`);
        }
      } catch (err) {
        ctx.log.warn?.(`${LOG_TAG} 处理 ${chatKey} 异常：${err?.message ?? err}`);
      }
    };

    const scheduleChatCheck = (chatKey) => {
      if (stopped) return;
      const s = readSettings();
      if (!s.enabled || !isTargetAllowed(chatKey, s)) return;
      if (debounceTimers.has(chatKey)) return; // 已有待处理防抖，避免高活跃群饿死检查

      const timer = setTimeout(() => {
        debounceTimers.delete(chatKey);
        const prev = chatQueues.get(chatKey) ?? Promise.resolve();
        const next = prev.then(() => processChat(chatKey), () => processChat(chatKey));
        chatQueues.set(chatKey, next.catch(() => {}));
      }, s.yieldToLlmDelayMs);
      if (typeof timer.unref === 'function') timer.unref();
      debounceTimers.set(chatKey, timer);
    };

    const maybeSync = async ({ force = false } = {}) => {
      if (stopped || syncing) return null;
      const s = readSettings();
      if (!force && !s.autoSyncDaily) return null;
      const intervalMs = s.syncIntervalHours * 3600_000;
      const lastAt = Number(openccCache.syncedAt) || 0;
      if (!force && lastAt > 0 && (Date.now() - lastAt) < intervalMs) return null;

      syncing = true;
      try {
        const res = await syncOpenCcDictionary({
          httpFetch: (url, opts) => ctx.http.fetch(url, opts),
          signal: ctx.lifecycle.signal,
          log: ctx.log,
        });
        openccCache = {
          syncedAt: res.syncedAt,
          source: res.source,
          count: res.count,
          pairs: res.pairs,
          extraT2S: res.extraT2S,
        };
        lastSyncError = null;
        try { ctx.storage.set(STORAGE_CACHE_KEY, openccCache); } catch { /* ignore */ }
        rebuildIndex();
        return res;
      } catch (err) {
        lastSyncError = String(err?.message ?? err);
        ctx.log.warn?.(`${LOG_TAG} OpenCC 同步失败，沿用本地词库：${lastSyncError}`);
        return null;
      } finally {
        syncing = false;
      }
    };

    // 初始化索引 & 监听
    rebuildIndex();
    ctx.config.onChange(() => rebuildIndex());
    ctx.events.on('chat.update', (chatKey) => {
      if (typeof chatKey === 'string') scheduleChatCheck(chatKey);
    });

    // 状态探针能力（供状态卡片/面板软依赖读取）
    ctx.registerCapability('status.cross-strait-lexicon', () => {
      const s = readSettings();
      return {
        enabled: s.enabled,
        totalPairs: index?.stats?.totalPairs ?? 0,
        curatedCount: index?.stats?.curatedCount ?? 0,
        syncedCount: index?.stats?.openccCount ?? 0,
        customCount: index?.stats?.customCount ?? 0,
        lastSyncedAt: Number(openccCache.syncedAt) || 0,
        lastSyncError,
      };
    });

    // 异步初始化游标，避免启动时把历史消息误判为新消息
    void initCursors();

    // 定时同步（启动 15 秒后首次检查 + 每小时巡检是否满同步间隔）
    startupSyncTimer = setTimeout(() => {
      startupSyncTimer = null;
      void maybeSync();
    }, STARTUP_SYNC_DELAY_MS);
    if (typeof startupSyncTimer.unref === 'function') startupSyncTimer.unref();

    const syncJob = ctx.scheduler.every(SYNC_CHECK_INTERVAL_MS, () => {
      void maybeSync();
    });

    ctx.lifecycle.onStop(() => {
      stopped = true;
      if (startupSyncTimer) {
        clearTimeout(startupSyncTimer);
        startupSyncTimer = null;
      }
      for (const timer of debounceTimers.values()) clearTimeout(timer);
      debounceTimers.clear();
      syncJob?.stop?.();
    });

    ctx.log.info?.(`${LOG_TAG} 已就绪（共 ${index?.stats?.totalPairs ?? 0} 条词对，精选 ${index?.stats?.curatedCount ?? 0} / OpenCC ${index?.stats?.openccCount ?? 0}）`);
  },
};
