import fs from 'node:fs';
import path from 'node:path';
import { BUILTIN_MODEL_PRICES, BUILTIN_PRICE_SNAPSHOT } from './builtin-model-prices.js';

export const MODELS_DEV_URL = 'https://models.dev/api.json';
export const LITELLM_JSDELIVR_URL = 'https://cdn.jsdelivr.net/gh/BerriAI/litellm@main/model_prices_and_context_window.json';
export const PRICE_FEED_URL = MODELS_DEV_URL;
export const GITHUB_REPO = 'EvelethLL/Glimmerisle';
export const UPDATE_INFO_URL = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
export const UPDATE_WEB_LATEST_URL = `https://github.com/${GITHUB_REPO}/releases/latest`;
export const UPDATE_RELEASES_PAGE_URL = `https://github.com/${GITHUB_REPO}/releases`;
export const DEFAULT_USD_TO_CNY = 7.0;
export const FETCH_TIMEOUT_MS = 15_000;
export const FX_TIMEOUT_MS = 8_000;

export const FX_SOURCES = [
  {
    id: 'jsdelivr-currency-api',
    name: 'jsDelivr 汇率源',
    url: 'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.json',
    extract: (j) => ({ rate: Number(j?.usd?.cny), date: String(j?.date || '') }),
  },
  {
    id: 'frankfurter',
    name: 'Frankfurter (ECB)',
    url: 'https://api.frankfurter.dev/v1/latest?base=USD&symbols=CNY',
    extract: (j) => ({ rate: Number(j?.rates?.CNY), date: String(j?.date || '') }),
  },
  {
    id: 'open-er-api',
    name: 'ExchangeRate-API',
    url: 'https://open.er-api.com/v6/latest/USD',
    extract: (j) => ({ rate: Number(j?.rates?.CNY), date: String(j?.time_last_update_utc || '') }),
  },
];

export const PRICE_SOURCES = [
  { id: 'models.dev', name: 'models.dev', url: MODELS_DEV_URL },
  { id: 'litellm', name: 'LiteLLM (jsDelivr)', url: LITELLM_JSDELIVR_URL },
];

const MODELS_DEV_PROVIDERS = [
  'xai', 'minimax', 'minimax-cn', 'alibaba', 'alibaba-cn',
  'moonshotai', 'moonshotai-cn', 'zhipuai', 'deepseek',
  'anthropic', 'google', 'openai',
];

const LITELLM_RESELLER_PREFIXES = [
  'azure/', 'azure_ai/', 'bedrock/', 'bedrock_converse/', 'vertex_ai/', 'sagemaker/',
  'openrouter/', 'together_ai/', 'fireworks_ai/', 'groq/', 'cloudflare/', 'databricks/',
  'snowflake/', 'replicate/', 'huggingface/', 'perplexity/', 'anyscale/', 'deepinfra/',
  'mistral/', 'cohere/', 'watsonx/', 'volcengine/', 'hosted_vllm/', 'triton/',
  'ollama/', 'vllm/', 'palm/', 'predibase/', 'friendliai/', 'nlp_cloud/',
  'aleph_alpha/', 'voyage/', 'jina_ai/',
];

const LITELLM_DIRECT_PREFIXES = [
  'openai/', 'anthropic/', 'gemini/', 'deepseek/', 'xai/',
  'moonshot/', 'minimax/', 'zai/', 'dashscope/',
];

const META_KEYS = new Set(['updated', 'version', 'meta', 'comment', 'url', 'fetchedAt', 'schema', 'sourceId', 'sourceName', 'fxRate', 'fxSource', 'fxDate']);

function roundRate(value) {
  return Math.round(value * 10000) / 10000;
}

function validFxRate(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 3 && value <= 15;
}

function rate(value, source) {
  // Remote feeds remain strict; legacy custom numeric strings are normalized once.
  const number = source === 'local' && typeof value === 'string' && value.trim() ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) && number >= 0 ? number : null;
}

function normalizeEntry(id, value, source = 'remote') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const normalizedId = String(id).trim().toLowerCase();
  if (!normalizedId) return null;
  const rawInput = value.in ?? value.input ?? value.inputPerM;
  const rawOutput = value.out ?? value.output ?? value.outputPerM;
  const rawCached = value.cached ?? value.cache ?? value.cachedPerM ?? null;
  const input = rate(rawInput, source), output = rate(rawOutput, source), cached = rawCached === null ? null : rate(rawCached, source);
  if (input === null && output === null || rawInput != null && input === null || rawOutput != null && output === null || rawCached !== null && cached === null) return null;
  const entry = { id: normalizedId, in: input ?? 0, out: output ?? 0, cached, src: typeof value.src === 'string' ? value.src : source, source: source === 'local' ? 'custom' : 'official', origin: source === 'local' ? 'custom' : source };
  if (value.peak && typeof value.peak === 'object') {
    entry.peak = {};
    for (const key of ['in', 'out', 'cached']) {
      const tier = value.peak[key];
      if (tier != null && rate(tier, source) === null) return null;
      entry.peak[key] = tier == null ? entry[key] : rate(tier, source);
    }
  }
  if (typeof value.note === 'string') entry.note = value.note;
  if (Object.hasOwn(value, 'image')) entry.image = value.image;
  if (source === 'remote') entry.remote = true;
  return entry;
}

export function normalizePrices(payload, source = 'remote') {
  let raw = payload;
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.prices !== undefined) raw = raw.prices;
  const entries = [];
  let dropped = 0;
  if (Array.isArray(raw)) {
    for (const value of raw) {
      const id = value?.id ?? value?.model;
      const entry = id == null ? null : normalizeEntry(id, value, source);
      if (entry) entries.push(entry); else dropped++;
    }
  } else if (raw && typeof raw === 'object') {
    for (const [id, value] of Object.entries(raw)) {
      if (META_KEYS.has(id)) continue;
      const entry = normalizeEntry(id, value, source);
      if (entry) entries.push(entry); else dropped++;
    }
  }
  return { entries, dropped };
}

export function parseModelsDevPrices(payload, fxRate = DEFAULT_USD_TO_CNY) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { entries: [], dropped: 0 };
  const map = new Map();
  let dropped = 0;
  for (const providerId of MODELS_DEV_PROVIDERS) {
    const models = payload?.[providerId]?.models;
    if (!models || typeof models !== 'object' || Array.isArray(models)) continue;
    for (const model of Object.values(models)) {
      const id = model?.id;
      const cost = model?.cost;
      if (!id || !cost || typeof cost !== 'object' || Array.isArray(cost)) {
        if (id) dropped++;
        continue;
      }
      const inUsd = cost.input == null ? NaN : Number(cost.input);
      const outUsd = cost.output == null ? NaN : Number(cost.output);
      if (!Number.isFinite(inUsd) || !Number.isFinite(outUsd) || inUsd < 0 || outUsd < 0 || (inUsd === 0 && outUsd === 0)) {
        dropped++;
        continue;
      }
      let cachedUsd = cost.cache_read != null ? Number(cost.cache_read) : null;
      if (cachedUsd !== null && (!Number.isFinite(cachedUsd) || cachedUsd < 0)) cachedUsd = null;
      const entry = normalizeEntry(id, {
        in: roundRate(inUsd * fxRate),
        out: roundRate(outUsd * fxRate),
        cached: cachedUsd === null ? null : roundRate(cachedUsd * fxRate),
        note: `来自 models.dev (${providerId})，按 1 USD = ${fxRate} CNY 折算`,
        src: 'official',
      }, 'remote');
      if (entry) map.set(entry.id, entry); else dropped++;
    }
  }
  return { entries: [...map.values()], dropped };
}

export function parseLiteLlmPrices(payload, fxRate = DEFAULT_USD_TO_CNY) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { entries: [], dropped: 0 };
  const directMap = new Map();
  const prefixedMap = new Map();
  let dropped = 0;
  for (const [rawKey, rawVal] of Object.entries(payload)) {
    if (rawKey === 'sample_spec' || META_KEYS.has(rawKey)) continue;
    if (!rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) { dropped++; continue; }
    const lowerKey = String(rawKey).trim().toLowerCase();
    if (!lowerKey || LITELLM_RESELLER_PREFIXES.some((prefix) => lowerKey.startsWith(prefix))) continue;

    let targetId = lowerKey;
    let isPrefixed = false;
    if (lowerKey.includes('/')) {
      const matchedPrefix = LITELLM_DIRECT_PREFIXES.find((prefix) => lowerKey.startsWith(prefix));
      if (!matchedPrefix) continue;
      targetId = lowerKey.slice(matchedPrefix.length);
      isPrefixed = true;
    }
    if (!targetId) { dropped++; continue; }

    const mode = rawVal.mode;
    if (mode && mode !== 'chat' && mode !== 'responses') continue;

    const inUsd = rawVal.input_cost_per_token != null ? Number(rawVal.input_cost_per_token) * 1_000_000 : NaN;
    const outUsd = rawVal.output_cost_per_token != null ? Number(rawVal.output_cost_per_token) * 1_000_000 : NaN;
    if (!Number.isFinite(inUsd) || !Number.isFinite(outUsd) || inUsd < 0 || outUsd < 0 || (inUsd === 0 && outUsd === 0)) {
      dropped++;
      continue;
    }
    let cachedUsd = rawVal.cache_read_input_token_cost != null ? Number(rawVal.cache_read_input_token_cost) * 1_000_000 : null;
    if (cachedUsd !== null && (!Number.isFinite(cachedUsd) || cachedUsd < 0)) cachedUsd = null;

    const entry = normalizeEntry(targetId, {
      in: roundRate(inUsd * fxRate),
      out: roundRate(outUsd * fxRate),
      cached: cachedUsd === null ? null : roundRate(cachedUsd * fxRate),
      note: `来自 LiteLLM (jsDelivr)，按 1 USD = ${fxRate} CNY 折算`,
      src: 'official',
    }, 'remote');
    if (!entry) { dropped++; continue; }
    if (isPrefixed) {
      if (!prefixedMap.has(entry.id)) prefixedMap.set(entry.id, entry);
    } else {
      directMap.set(entry.id, entry);
    }
  }
  const merged = new Map(directMap);
  for (const [id, entry] of prefixedMap) {
    if (!merged.has(id)) merged.set(id, entry);
  }
  return { entries: [...merged.values()], dropped };
}

function localEntries(value) {
  return normalizePrices(value, 'local').entries;
}

const builtinEntries = normalizePrices(BUILTIN_MODEL_PRICES, 'builtin').entries;

function mergeEntries(...tables) {
  const map = new Map();
  // Whole rows replace lower-priority rows: custom rates must not inherit official peak tiers.
  for (const table of tables) for (const entry of table) map.set(entry.id, { ...entry });
  return [...map.values()];
}

function mergeOfficialEntries(builtins, remotes) {
  const map = new Map();
  for (const entry of builtins) map.set(entry.id, { ...entry });
  for (const entry of remotes) {
    const prev = map.get(entry.id);
    const next = { ...entry };
    if (prev?.image && !Object.hasOwn(next, 'image')) next.image = prev.image;
    map.set(entry.id, next);
  }
  return [...map.values()];
}

function matchPrice(entries, model) {
  if (!model) return null;
  const name = String(model).trim().toLowerCase();
  const exact = entries.find((entry) => entry.id === name);
  if (exact) return { ...exact, matched: exact.id };
  const unprefixed = name.includes('/') ? name.slice(name.indexOf('/') + 1) : name;
  const prefixed = entries.find((entry) => entry.id === unprefixed);
  if (prefixed) return { ...prefixed, matched: prefixed.id };
  const candidates = entries.filter((entry) => [name, unprefixed].some(candidate => ['/', '-', '@', ':'].some((separator) => candidate.startsWith(`${entry.id}${separator}`))));
  candidates.sort((a, b) => b.id.length - a.id.length);
  return candidates[0] ? { ...candidates[0], matched: candidates[0].id } : null;
}

export function resolveCustomPrice(model, cfg) {
  return matchPrice(localEntries(cfg?.api?.modelPrices ?? {}), model);
}

export function manualModelPrice(cfg) {
  const api = cfg?.api ?? {};
  const input = rate(Number(api.priceInputPerM ?? 0), 'local') ?? 0;
  const output = rate(Number(api.priceOutputPerM ?? 0), 'local') ?? 0;
  // Global zero historically means "no separate cache rate", unlike a model
  // entry's explicit zero. Keep that conservative billing contract and expose
  // its effective rate to the UI as well as runtime cost calculation.
  const configuredCached = api.priceCachedPerM == null ? null : rate(Number(api.priceCachedPerM), 'local');
  const cached = configuredCached || input;
  return { in: input, out: output, cached, source: input || output || cached ? 'manual' : 'none', origin: 'manual', matched: null };
}

export function builtinModelPrice(model, cfg) {
  if (cfg?.api?.useOfficialPrice === false) return null;
  return matchPrice(builtinEntries, model);
}

function remoteStatus({
  source = 'builtin',
  sourceId = '',
  sourceName = '',
  url = PRICE_FEED_URL,
  fxRate = null,
  fxSource = '',
  fxDate = '',
  fetchedAt = 0,
  ok = true,
  count = 0,
  dropped = 0,
  error = '',
} = {}) {
  const status = {
    url,
    sourceId,
    sourceName,
    fxRate,
    fxSource,
    fxDate,
    enabled: Boolean(PRICE_FEED_URL),
    source,
    fetchedAt,
    ok,
    count,
    dropped,
    builtinCount: builtinEntries.length,
    builtinVersion: BUILTIN_PRICE_SNAPSHOT.version,
  };
  if (error) status.error = error;
  return status;
}

function readCache(dataDir) {
  if (!dataDir) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dataDir, 'price-feed-cache.json'), 'utf8'));
    if (parsed?.schema !== 2 && parsed?.url !== PRICE_FEED_URL) return null;
    const normalized = normalizePrices(parsed?.prices ?? parsed, 'remote');
    if (!normalized.entries.length) return null;
    const parsedFx = Number(parsed?.fxRate);
    return {
      prices: normalized.entries,
      fetchedAt: Number(parsed?.fetchedAt) || 0,
      dropped: Number(parsed?.dropped) || normalized.dropped,
      sourceId: String(parsed?.sourceId || ''),
      sourceName: String(parsed?.sourceName || ''),
      url: String(parsed?.url || PRICE_FEED_URL),
      fxRate: validFxRate(parsedFx) ? parsedFx : null,
      fxSource: String(parsed?.fxSource || ''),
      fxDate: String(parsed?.fxDate || ''),
    };
  } catch { return null; }
}

function writeCache(dataDir, meta, prices) {
  if (!dataDir) return;
  fs.mkdirSync(dataDir, { recursive: true });
  const target = path.join(dataDir, 'price-feed-cache.json');
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({
    schema: 2,
    sourceId: meta.sourceId,
    sourceName: meta.sourceName,
    url: meta.url,
    fxRate: meta.fxRate,
    fxSource: meta.fxSource,
    fxDate: meta.fxDate,
    fetchedAt: meta.fetchedAt,
    dropped: meta.dropped,
    prices: Object.fromEntries(prices.map((entry) => [entry.id, { ...entry, remote: undefined }])),
  }, null, 2), 'utf8');
  fs.renameSync(tmp, target);
}

async function fetchJson(url, fetchImpl, timeoutMs = FETCH_TIMEOUT_MS, extraHeaders = {}) {
  const impl = fetchImpl ?? globalThis.fetch;
  if (typeof impl !== 'function') throw new Error('网络请求不可用');
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`请求超时（${timeoutMs / 1000}s）`));
    }, timeoutMs);
  });
  try {
    const request = (async () => {
      const response = await impl(url, {
        method: 'GET',
        signal: controller.signal,
        cache: 'no-store',
        headers: { accept: 'application/json', 'user-agent': 'Glimmerisle/1.0.0', ...extraHeaders },
      });
      if (!response || !response.ok && !(Number(response.status) >= 200 && Number(response.status) < 300)) {
        const err = new Error(`HTTP ${response?.status ?? '未知'}`);
        if (response?.status != null) err.status = Number(response.status);
        throw err;
      }
      if (typeof response.json === 'function') return response.json();
      const body = typeof response.text === 'function' ? await response.text() : response.body;
      return JSON.parse(body);
    })();
    return await Promise.race([request, timeout]);
  } catch (err) {
    if (err?.name === 'AbortError') throw new Error(`请求超时（${timeoutMs / 1000}s）`);
    throw err;
  } finally { clearTimeout(timer); }
}

export function normalizeReleaseTag(raw) {
  const stripped = String(raw ?? '').trim().replace(/^v/i, '');
  return /^\d+(?:\.\d+){2,3}(?:[-+][A-Za-z0-9.-]+)?$/.test(stripped) ? stripped : '';
}

export async function fetchUsdToCny({ fetchImpl, cachedFx = null, timeoutMs = FX_TIMEOUT_MS } = {}) {
  for (const src of FX_SOURCES) {
    try {
      const payload = await fetchJson(src.url, fetchImpl, timeoutMs);
      const { rate: fx, date } = src.extract(payload);
      if (validFxRate(fx)) {
        return { rate: roundRate(fx), sourceId: src.id, sourceName: src.name, date: String(date || '') };
      }
    } catch {
      // try next FX source
    }
  }
  const cachedRate = Number(cachedFx?.fxRate);
  if (validFxRate(cachedRate)) {
    return { rate: roundRate(cachedRate), sourceId: 'cache', sourceName: '上次缓存汇率', date: String(cachedFx?.fxDate || '') };
  }
  return { rate: DEFAULT_USD_TO_CNY, sourceId: 'fallback', sourceName: '保底默认汇率', date: '' };
}

export function createPriceUpdateAdapters({ dataDir, config, version = '0.0.0', fetchImpl } = {}) {
  let cacheStamp = null, cacheSnapshot = null, officialEntries = builtinEntries;
  function currentCache() {
    let stamp = '';
    if (dataDir) {
      try {
        const stat = fs.statSync(path.join(dataDir, 'price-feed-cache.json'));
        stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
      } catch { /* cold offline startup uses the historical builtin snapshot */ }
    }
    if (stamp !== cacheStamp) {
      cacheSnapshot = stamp ? readCache(dataDir) : null;
      officialEntries = mergeOfficialEntries(builtinEntries, cacheSnapshot?.prices ?? []);
      cacheStamp = stamp;
    }
    return cacheSnapshot;
  }

  // Runtime billing lookup: custom prices always win; remote-cache prices are used
  // only while the official-price switch is enabled. The latter intentionally keeps
  // the same matching rules as the console price list (exact → unprefixed → longest
  // separator-delimited prefix).
  function resolve(model, currentCfg = config?.get?.()) {
    const api = currentCfg?.api ?? {};
    const target = model ?? api.model ?? '';
    const custom = resolveCustomPrice(target, currentCfg);
    if (custom) return { ...custom, source: 'custom', matched: custom.matched ?? custom.id };
    if (api.useOfficialPrice === false) return null;
    currentCache();
    return matchPrice(officialEntries, target);
  }

  function reference(model) {
    currentCache();
    const entry = matchPrice(officialEntries, model);
    if (!entry) return null;
    const { in: input, out, cached, matched, origin, peak } = entry;
    return { in: input, out, cached, matched, origin, ...(peak ? { peak: { ...peak } } : {}) };
  }

  function snapshot(model, options = {}) {
    const cfg = config?.get?.();
    const local = localEntries(cfg?.api?.modelPrices ?? {});
    const cache = currentCache();
    const prices = mergeEntries(officialEntries, local);
    const target = model ?? cfg?.api?.model ?? '';
    const resolveFor = options.resolveModelPrice ?? (typeof this?.resolve === 'function' ? this.resolve.bind(this) : resolve);
    const referenceFor = typeof this?.reference === 'function' ? this.reference.bind(this) : reference;
    const quote = model => ({ model, current: resolveFor(model, cfg) ?? { id: String(model), ...manualModelPrice(cfg) }, reference: referenceFor(model) });
    const currentQuote = quote(target);
    let models = options.models ?? [];
    if (typeof models === 'string') { try { models = JSON.parse(models); } catch { throw Object.assign(new Error('models 需为模型 ID 数组'), { status: 400, expose: true }); } }
    if (!Array.isArray(models) || models.length > 128 || models.some(id => typeof id !== 'string' || !id || id.length > 200)) throw Object.assign(new Error('每次最多查询128个模型 ID'), { status: 400, expose: true });
    const remote = cache
      ? remoteStatus({
          source: 'cache',
          sourceId: cache.sourceId,
          sourceName: cache.sourceName,
          url: cache.url,
          fxRate: cache.fxRate,
          fxSource: cache.fxSource,
          fxDate: cache.fxDate,
          fetchedAt: cache.fetchedAt,
          ok: true,
          count: cache.prices.length,
          dropped: cache.dropped,
        })
      : remoteStatus({ source: 'builtin', count: builtinEntries.length });
    return { prices, current: currentQuote.current, reference: currentQuote.reference, quotes: [...new Set(models)].map(quote), remote, builtin: { ...BUILTIN_PRICE_SNAPSHOT } };
  }

  async function refresh(model, options = {}) {
    const cache = currentCache();
    const fx = await fetchUsdToCny({ fetchImpl, cachedFx: cache });
    const errors = [];
    for (const src of PRICE_SOURCES) {
      try {
        const payload = await fetchJson(src.url, fetchImpl, FETCH_TIMEOUT_MS);
        const parsed = src.id === 'models.dev'
          ? parseModelsDevPrices(payload, fx.rate)
          : parseLiteLlmPrices(payload, fx.rate);
        if (!parsed.entries.length) throw new Error('远程价格表没有有效条目');
        const fetchedAt = Date.now();
        const meta = {
          sourceId: src.id,
          sourceName: src.name,
          url: src.url,
          fxRate: fx.rate,
          fxSource: fx.sourceName,
          fxDate: fx.date,
          fetchedAt,
          dropped: parsed.dropped,
        };
        writeCache(dataDir, meta, parsed.entries);
        const snapshotAfterSave = snapshot.call(this, model, options);
        return {
          ok: true,
          ...snapshotAfterSave,
          remote: remoteStatus({
            source: 'remote',
            ...meta,
            ok: true,
            count: parsed.entries.length,
          }),
        };
      } catch (err) {
        errors.push(`${src.name}: ${String(err?.message ?? err)}`);
      }
    }
    const fallback = snapshot.call(this, model, options);
    fallback.remote = remoteStatus({ ...fallback.remote, ok: false, error: errors.join('；') });
    return { ok: false, ...fallback };
  }

  async function updateCheck() {
    const current = String(version);
    if (!UPDATE_INFO_URL) {
      return { ok: true, current, latest: current, hasUpdate: false, url: '', notes: '已关闭远程版本检查' };
    }
    try {
      const info = await fetchJson(UPDATE_INFO_URL, fetchImpl, FETCH_TIMEOUT_MS, { accept: 'application/vnd.github+json' });
      const latest = normalizeReleaseTag(info?.tag_name || info?.version);
      if (!latest) throw new Error('GitHub Release 缺少有效版本号');
      const notes = String(info?.body || info?.notes || '').trim();
      const url = String(info?.html_url || info?.url || UPDATE_RELEASES_PAGE_URL);
      return {
        ok: true,
        current,
        latest,
        hasUpdate: compareSemver(latest, current) > 0,
        url,
        notes,
      };
    } catch (primaryErr) {
      if (primaryErr?.status === 404) {
        return { ok: true, current, latest: current, hasUpdate: false, url: UPDATE_RELEASES_PAGE_URL, notes: '仓库暂无正式 Release' };
      }
      if (UPDATE_WEB_LATEST_URL) {
        try {
          const webInfo = await fetchJson(UPDATE_WEB_LATEST_URL, fetchImpl, FETCH_TIMEOUT_MS, { accept: 'application/json' });
          const rawTag = String(webInfo?.tag_name || '').trim();
          const latest = normalizeReleaseTag(rawTag);
          if (latest) {
            return {
              ok: true,
              current,
              latest,
              hasUpdate: compareSemver(latest, current) > 0,
              url: `https://github.com/${GITHUB_REPO}/releases/tag/${encodeURIComponent(rawTag)}`,
              notes: '请前往 GitHub Releases 页面查看完整更新说明。',
            };
          }
        } catch {
          // fall through and report primary error below
        }
      }
      return { ok: false, current, error: String(primaryErr?.message ?? primaryErr) };
    }
  }

  return { snapshot, resolve, reference, refresh, updateCheck };
}

export function compareSemver(a, b) {
  const pa = String(a ?? '').split('.').slice(0, 3).map((value) => Number.parseInt(value, 10) || 0);
  const pb = String(b ?? '').split('.').slice(0, 3).map((value) => Number.parseInt(value, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0) ? 1 : -1;
  return 0;
}
