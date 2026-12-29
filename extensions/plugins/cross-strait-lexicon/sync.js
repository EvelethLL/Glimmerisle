// OpenCC 开源词库同步器：通过宿主传入的 httpFetch（ctx.http.fetch）拉取，
// 不直接调用全局 fetch，自动遵守 net.outbound 权限与宿主代理/TUN 安全规则。
import { parseOpenCcTWPhrases } from './matcher.js';

export const OPENCC_SOURCES = [
  {
    name: 'github-raw',
    baseUrl: 'https://raw.githubusercontent.com/BYVoid/OpenCC/master/data/dictionary/',
  },
  {
    name: 'jsdelivr',
    baseUrl: 'https://cdn.jsdelivr.net/gh/BYVoid/OpenCC@master/data/dictionary/',
  },
];

const FILES = ['TWPhrases.txt', 'TSCharacters.txt', 'TWVariants.txt'];

/**
 * 依次尝试主源与备用镜像拉取单个字典文件。
 */
export async function fetchWithFallback(httpFetch, filename, { timeoutMs = 15000, signal, sources = OPENCC_SOURCES } = {}) {
  if (typeof httpFetch !== 'function') {
    throw new Error('缺少受控 httpFetch 实现');
  }
  const errors = [];
  for (const src of sources) {
    const url = `${src.baseUrl}${filename}`;
    try {
      const res = await httpFetch(url, { method: 'GET', timeoutMs, signal });
      if (!res || !res.ok) {
        errors.push(`${src.name}: HTTP ${res?.status ?? 'ERR'}`);
        continue;
      }
      const text = await res.text();
      if (!text || !text.trim()) {
        errors.push(`${src.name}: 内容为空`);
        continue;
      }
      return { text, source: src.name, url };
    } catch (err) {
      if (signal?.aborted) throw err;
      errors.push(`${src.name}: ${err?.message ?? err}`);
    }
  }
  throw new Error(`拉取 ${filename} 失败（${errors.join('；')}）`);
}

/**
 * 同步 OpenCC 台湾用语词库与配套繁简/异体字表，并返回清洗后的紧凑缓存对象。
 */
export async function syncOpenCcDictionary({ httpFetch, signal, log = null, sources = OPENCC_SOURCES, timeoutMs = 15000 } = {}) {
  const [twPhrasesRes, tsCharsRes, twVariantsRes] = await Promise.all([
    fetchWithFallback(httpFetch, FILES[0], { timeoutMs, signal, sources }),
    fetchWithFallback(httpFetch, FILES[1], { timeoutMs, signal, sources }),
    fetchWithFallback(httpFetch, FILES[2], { timeoutMs, signal, sources }),
  ]);

  const { pairs, extraT2S } = parseOpenCcTWPhrases(
    twPhrasesRes.text,
    tsCharsRes.text,
    twVariantsRes.text,
  );
  const syncedAt = Date.now();
  const source = twPhrasesRes.source;

  log?.info?.(`[cross-strait-lexicon] OpenCC 同步成功（${source}）：有效词条 ${pairs.length} 条`);
  return {
    ok: true,
    syncedAt,
    source,
    count: pairs.length,
    pairs,
    extraT2S,
  };
}
