// 纯函数层：繁简转换、OpenCC 词典解析清洗、消息文本净化、双向匹配与最佳命中筛选。
import { BUILTIN_T2S_MAP, OPENCC_NOISE_TERMS } from './curated-lexicon.js';

/** 明显偏学术/化学/医学/生物名词的正则，过滤掉 OpenCC 里不适合群聊玩梗的词条。 */
export const OPENCC_JARGON_RE =
  /(?:氨酸|胺酸|肝炎|綜合徵|症候群|综合征|他汀|噁英|戴奧辛|戴奥辛|酸鹽|酸盐|烯酸|醇類|醇类|素類|素类|桿菌|杆菌|球菌|病毒株|乙肝|丙肝|丁肝|甲肝|戊肝|二極體|二极管|三極體|三极管|受體|受体|酵素|激素|核苷|核酸|基因組|基因组|染色體|染色体|細胞株|细胞株|蛋白質|蛋白质|化合物|聚合物|離子|离子|電極|电极|電容|电容|電阻|电阻|電感|电感|半衰期|神經元|神经元|甲狀腺|甲状腺|前列腺|糖尿病|高血壓|高血压|綜合症|综合症|白血病|淋巴癌|肝硬化|腎衰竭|肾衰竭|室顫|室颤|房撲|房扑|房顫|房颤|心梗|心肌梗塞|黃體素|黄体素|孕酮|彩超|PN結|PN结)/;

const PURE_ASCII_OR_SYMBOL_RE = /^[\x00-\x7f\s\p{P}\p{S}]+$/u;
const FOREIGN_DOT_RE = /[·・‧]/;
const ASCII_ALNUM_RE = /[a-z0-9]/i;

/** 全角 ASCII 转半角，保留其他字符原样。 */
function normalizeFullWidth(str) {
  let out = '';
  for (const ch of String(str ?? '')) {
    const code = ch.charCodeAt(0);
    if (code >= 0xff01 && code <= 0xff5e) out += String.fromCharCode(code - 0xfee0);
    else if (code === 0x3000) out += ' ';
    else out += ch;
  }
  return out;
}

/** 解析 OpenCC 字符表（TSCharacters.txt / TWVariants.txt），格式：`key\tval1 val2...` */
export function parseCharTable(rawText) {
  const map = new Map();
  if (!rawText || typeof rawText !== 'string') return map;
  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const tab = line.indexOf('\t');
    if (tab <= 0) continue;
    const key = line.slice(0, tab).trim();
    const values = line.slice(tab + 1).trim().split(/\s+/).filter(Boolean);
    if (!key || !values.length) continue;
    if (!map.has(key)) map.set(key, values[0]);
  }
  return map;
}

/**
 * 构建繁→简映射表与台湾异体字映射表。
 * 优先级：OpenCC TSCharacters > 反转 TWVariants > BUILTIN_T2S_MAP / extraT2S。
 */
export function buildCharMap(tsCharRaw = '', twVariantsRaw = '', extraT2S = null) {
  const toSimplifiedMap = new Map(Object.entries(BUILTIN_T2S_MAP));
  if (extraT2S && typeof extraT2S === 'object') {
    const entries = extraT2S instanceof Map ? extraT2S.entries() : Object.entries(extraT2S);
    for (const [k, v] of entries) {
      if (k && v && k !== v) toSimplifiedMap.set(k, v);
    }
  }

  const toTwVariantMap = new Map();
  if (twVariantsRaw) {
    const twVar = parseCharTable(twVariantsRaw);
    for (const [k, v] of twVar.entries()) {
      toTwVariantMap.set(k, v);
      // 台湾异体字反查回基础字（之后再经 TSCharacters 转简体）
      if (!toSimplifiedMap.has(v)) toSimplifiedMap.set(v, k);
    }
  }

  if (tsCharRaw) {
    const tsMap = parseCharTable(tsCharRaw);
    for (const [k, v] of tsMap.entries()) {
      toSimplifiedMap.set(k, v);
    }
    // 补充「TW异体字 -> 标准繁体 -> 简体」的两跳映射
    for (const [stdTrad, twTrad] of toTwVariantMap.entries()) {
      if (tsMap.has(stdTrad)) toSimplifiedMap.set(twTrad, tsMap.get(stdTrad));
    }
  }

  return { toSimplifiedMap, toTwVariantMap };
}

/** 将文本按字符映射转为简体，并做全角 ASCII 归一化。 */
export function toSimplified(text, toSimplifiedMap = null) {
  const src = normalizeFullWidth(text);
  const hasMap = toSimplifiedMap instanceof Map;
  let out = '';
  for (const ch of src) {
    if (hasMap) out += toSimplifiedMap.get(ch) ?? ch;
    else out += BUILTIN_T2S_MAP[ch] ?? ch;
  }
  return out;
}

/** 将文本里的正体字形按 TWVariants 规范为台湾正体。 */
export function toTaiwanVariant(text, toTwVariantMap = null) {
  if (!(toTwVariantMap instanceof Map) || toTwVariantMap.size === 0) return String(text ?? '');
  let out = '';
  for (const ch of String(text ?? '')) out += toTwVariantMap.get(ch) ?? ch;
  return out;
}

/** 提取 synced 词条中用到但 BUILTIN_T2S_MAP 尚未覆盖的繁→简字对，控制存储体积。 */
export function buildExtraT2S(pairs, toSimplifiedMap) {
  const extra = {};
  if (!Array.isArray(pairs) || !(toSimplifiedMap instanceof Map)) return extra;
  for (const p of pairs) {
    for (const str of [p?.cn, p?.tw]) {
      for (const ch of String(str ?? '')) {
        const mapped = toSimplifiedMap.get(ch);
        if (mapped && mapped !== ch && BUILTIN_T2S_MAP[ch] !== mapped) {
          extra[ch] = mapped;
        }
      }
    }
  }
  return extra;
}

/**
 * 解析并清洗 OpenCC `TWPhrases.txt`。
 * 自动剔除纯字形差异、单字/过长词、音译人名、化学医学术语、纯 ASCII 与高频泛词。
 */
export function parseOpenCcTWPhrases(rawTWPhrases, rawTSChars = '', rawTWVariants = '') {
  const { toSimplifiedMap, toTwVariantMap } = buildCharMap(rawTSChars, rawTWVariants);
  const noiseSet = new Set();
  for (const t of OPENCC_NOISE_TERMS) {
    noiseSet.add(toSimplified(t, toSimplifiedMap).trim().toLowerCase());
  }

  const pairs = [];
  const seenCn = new Set();
  const seenTw = new Set();
  if (!rawTWPhrases || typeof rawTWPhrases !== 'string') {
    return { pairs, extraT2S: {} };
  }

  for (const rawLine of rawTWPhrases.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const tab = line.indexOf('\t');
    if (tab <= 0) continue;

    const rawKey = line.slice(0, tab).trim();
    const candidates = line.slice(tab + 1).trim().split(/\s+/).filter(Boolean);
    if (!rawKey || !candidates.length) continue;

    const cn = toSimplified(rawKey, toSimplifiedMap).trim();
    const normCn = cn.toLowerCase();
    if (!cn || normCn.length < 2 || normCn.length > 12) continue;
    if (FOREIGN_DOT_RE.test(cn) || PURE_ASCII_OR_SYMBOL_RE.test(cn) || OPENCC_JARGON_RE.test(cn)) continue;
    if (/(?:州|群岛)$/.test(cn)) continue;
    if (noiseSet.has(normCn)) continue;

    // 选第一个简体化后确实与大陆词不同的台湾词
    let chosenTw = '';
    for (const cand of candidates) {
      const twVar = toTaiwanVariant(cand, toTwVariantMap).trim();
      if (!twVar) continue;
      const normCand = toSimplified(twVar, toSimplifiedMap).trim().toLowerCase();
      if (!normCand || normCand === normCn) continue;
      if (normCand.length < 2 || normCand.length > 12) continue;
      if (FOREIGN_DOT_RE.test(twVar) || PURE_ASCII_OR_SYMBOL_RE.test(twVar) || OPENCC_JARGON_RE.test(twVar)) continue;
      if (noiseSet.has(normCand)) continue;
      chosenTw = twVar;
      break;
    }
    if (!chosenTw) continue;

    const normTw = toSimplified(chosenTw, toSimplifiedMap).trim().toLowerCase();
    if (normCn === normTw) continue;
    if (seenCn.has(normCn) || seenTw.has(normTw)) continue;
    seenCn.add(normCn);
    seenTw.add(normTw);

    const rarity = Math.max(cn.length, chosenTw.length) >= 4 ? 3 : 2;
    pairs.push({ cn, tw: chosenTw, rarity, source: 'opencc' });
  }

  return { pairs, extraT2S: buildExtraT2S(pairs, toSimplifiedMap) };
}

/** 解析用户自定义词条：`大陆词=台湾繁体词`（也支持 `->`、`：`、`\t`）。 */
export function parseCustomPairs(rawText) {
  const out = [];
  if (!rawText || typeof rawText !== 'string') return out;
  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    let sep = '';
    if (line.includes('=')) sep = '=';
    else if (line.includes('->')) sep = '->';
    else if (line.includes('\t')) sep = '\t';
    else if (line.includes('：')) sep = '：';
    if (!sep) continue;
    const idx = line.indexOf(sep);
    const cn = line.slice(0, idx).trim();
    const tw = line.slice(idx + sep.length).trim();
    if (!cn || !tw || cn === tw) continue;
    out.push({ cn, tw, rarity: 3, source: 'custom' });
  }
  return out;
}

/** 解析屏蔽词列表（逗号/中文逗号/分号/空白/换行分隔），输出规范化简体小写集合。 */
export function parseIgnoreTerms(rawText, toSimplifiedMap = null) {
  const set = new Set();
  if (!rawText || typeof rawText !== 'string') return set;
  for (const token of rawText.split(/[,，;；\r\n\t]+/)) {
    const cleaned = toSimplified(token.trim(), toSimplifiedMap).toLowerCase();
    if (cleaned) set.add(cleaned);
  }
  return set;
}

/** 按括号平衡剥离行首 `[引用 ...]` / `[引用消息]` 摘要（与内核 store.js 保持一致）。 */
function stripLeadingReply(value) {
  let text = String(value ?? '');
  while (true) {
    const candidate = text.trimStart();
    if (!candidate.startsWith('[引用 ') && !candidate.startsWith('[引用消息]')) return text;
    let depth = 0;
    let end = -1;
    for (let i = 0; i < candidate.length; i++) {
      if (candidate[i] === '[') depth++;
      else if (candidate[i] === ']' && --depth === 0) {
        end = i + 1;
        break;
      }
    }
    if (end < 0) return '';
    text = candidate.slice(end).trimStart();
  }
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 净化群消息文本：
 * - 剥离行首引用块 `[引用 ...]` 与常见媒体/系统占位符
 * - 剥离代码块与行内代码
 * - 剥离 URL 链接（http/https/ftp/www/带路径域名）
 * - 剥离 `@名字`（优先精确匹配 entry.atNames，再用兜底正则）
 * - 若包含本插件自身的回复模板则直接返回空串防回环
 */
export function cleanMessageText(entry) {
  let text = String(typeof entry === 'string' ? entry : entry?.text ?? '');
  if (!text) return '';

  // 先做自回复防回环检测（含引用或转述自己刚发的话）
  if (text.includes('在大陆，我们不说') || text.includes('在台湾，我们不说')) {
    return '';
  }

  // 1) 行首引用摘要
  text = stripLeadingReply(text);

  // 2) 代码块与行内代码
  text = text.replace(/```[\s\S]*?```/g, ' ');
  text = text.replace(/`[^`\r\n]*`/g, ' ');

  // 3) 媒体、引用、CQ 等方括号占位符
  text = text.replace(
    /\[(?:图片|视频|语音(?:\s*转文字)?|表情[^\]]*|文件[^\]]*|卡片消息|合并转发聊天记录|转发消息|拍一拍|引用[^\]]*|CQ:[^\]]*)\]/gi,
    ' ',
  );

  // 4) URL 链接
  text = text.replace(/\b(?:https?|ftp):\/\/[^\s<>()（）"']+/gi, ' ');
  text = text.replace(/\bwww\.[^\s<>()（）"']+/gi, ' ');
  text = text.replace(/(?:^|[\s(（])(?:[a-z0-9-]+\.)+[a-z]{2,}\/[^\s<>()（）"']*/gi, ' ');

  // 5) @ 提及（优先精确匹配可能含空格的群名片）
  const atNames = Array.isArray(entry?.atNames) ? entry.atNames : [];
  if (atNames.length > 0) {
    const sorted = [...new Set(atNames.filter((x) => typeof x === 'string' && x.trim()))]
      .sort((a, b) => b.length - a.length);
    for (const label of sorted) {
      const normalized = label.startsWith('@') ? label : `@${label}`;
      text = text.replace(new RegExp(escapeRegExp(normalized), 'g'), ' ');
    }
  }
  text = text.replace(/@[^\s@，。！？、；：（）()\[\]]+/g, ' ');

  // 6) 再次防回环并折叠空白
  text = text.replace(/\s+/g, ' ').trim();
  if (!text || text.includes('在大陆，我们不说') || text.includes('在台湾，我们不说')) {
    return '';
  }
  return text;
}

const SOURCE_RANK = { custom: 3, curated: 2, opencc: 1 };

/**
 * 构建双向匹配索引。
 * 优先级：custom > curated > opencc；忽略词与纯字形差异词条会被剔除。
 * 使用前 2 字符分桶加速扫描。
 */
export function buildLexiconIndex({
  curated = [],
  synced = [],
  customPairsText = '',
  ignoreTermsText = '',
  toSimplifiedMap = null,
} = {}) {
  const map = toSimplifiedMap instanceof Map ? toSimplifiedMap : new Map(Object.entries(BUILTIN_T2S_MAP));
  const ignoreSet = parseIgnoreTerms(ignoreTermsText, map);
  const custom = parseCustomPairs(customPairsText);

  const ordered = [
    ...custom.map((p) => ({ ...p, source: 'custom' })),
    ...curated.map((p) => ({ ...p, source: 'curated' })),
    ...synced.map((p) => ({ ...p, source: 'opencc' })),
  ];

  const entries = [];
  const usedCn = new Set();
  const usedTw = new Set();

  for (const raw of ordered) {
    const cn = String(raw?.cn ?? '').trim();
    const tw = String(raw?.tw ?? '').trim();
    if (!cn || !tw) continue;

    const normCn = toSimplified(cn, map).trim().toLowerCase();
    const normTw = toSimplified(tw, map).trim().toLowerCase();
    if (!normCn || !normTw || normCn === normTw) continue;
    if (ignoreSet.has(normCn) || ignoreSet.has(normTw)) continue;
    if (usedCn.has(normCn) || usedTw.has(normTw)) continue;

    const cnNeedles = new Set([normCn]);
    for (const alias of raw.aliasesCn ?? []) {
      const a = toSimplified(String(alias).trim(), map).toLowerCase();
      if (a && a !== normTw && !ignoreSet.has(a)) cnNeedles.add(a);
    }

    const twNeedles = new Set([normTw]);
    for (const alias of raw.aliasesTw ?? []) {
      const a = toSimplified(String(alias).trim(), map).toLowerCase();
      if (a && a !== normCn && !ignoreSet.has(a)) twNeedles.add(a);
    }

    usedCn.add(normCn);
    usedTw.add(normTw);

    const entry = {
      id: `${normCn}=>${normTw}`,
      cn,
      tw,
      normCn,
      normTw,
      cnNeedles: [...cnNeedles],
      twNeedles: [...twNeedles],
      rarity: Number.isFinite(Number(raw.rarity)) ? Number(raw.rarity) : 2,
      source: raw.source || 'curated',
      sourceRank: SOURCE_RANK[raw.source] ?? 1,
    };
    entries.push(entry);
  }

  // 检测同一个 needle 同时出现在不同词条的 cn 侧和 tw 侧的歧义冲突，若冲突则跳过该 needle
  const sideFlags = new Map(); // needle -> Set<'cn'|'tw'>
  for (const entry of entries) {
    for (const n of entry.cnNeedles) {
      if (!sideFlags.has(n)) sideFlags.set(n, new Set());
      sideFlags.get(n).add('cn');
    }
    for (const n of entry.twNeedles) {
      if (!sideFlags.has(n)) sideFlags.set(n, new Set());
      sideFlags.get(n).add('tw');
    }
  }

  const buckets = new Map(); // prefix2 -> Array<{ needle, len, side, entry }>
  const addNeedle = (needle, side, entry) => {
    if (!needle || needle.length < 2) return;
    if (sideFlags.get(needle)?.size > 1) return; // 歧义守卫：两岸同词不同义冲突
    const prefix = needle.slice(0, 2);
    if (!buckets.has(prefix)) buckets.set(prefix, []);
    buckets.get(prefix).push({ needle, len: needle.length, side, entry });
  };

  for (const entry of entries) {
    for (const n of entry.cnNeedles) addNeedle(n, 'cn', entry);
    for (const n of entry.twNeedles) addNeedle(n, 'tw', entry);
  }

  // 桶内长词优先，便于调试阅读
  for (const list of buckets.values()) {
    list.sort((a, b) => b.len - a.len);
  }

  return {
    toSimplifiedMap: map,
    entries,
    buckets,
    stats: {
      totalPairs: entries.length,
      customCount: entries.filter((e) => e.source === 'custom').length,
      curatedCount: entries.filter((e) => e.source === 'curated').length,
      openccCount: entries.filter((e) => e.source === 'opencc').length,
    },
  };
}

function hasValidAsciiBoundary(haystack, start, end) {
  if (ASCII_ALNUM_RE.test(haystack[start])) {
    if (start > 0 && ASCII_ALNUM_RE.test(haystack[start - 1])) return false;
  }
  if (ASCII_ALNUM_RE.test(haystack[end - 1])) {
    if (end < haystack.length && ASCII_ALNUM_RE.test(haystack[end])) return false;
  }
  return true;
}

/**
 * 判断命中的某侧 needle 是否实际被包含在同词条另一侧更长的命中片段里（防子串误判）。
 */
function isInsideOppositeSpan(haystack, start, end, oppositeNeedles) {
  for (const opp of oppositeNeedles) {
    if (!opp || opp.length <= end - start) continue;
    let idx = haystack.indexOf(opp);
    while (idx !== -1) {
      if (idx <= start && idx + opp.length >= end) return true;
      idx = haystack.indexOf(opp, idx + 1);
    }
  }
  return false;
}

/**
 * 在净化后的文本中查找最佳匹配项。
 * 多命中排序：custom 优先 > 稀有度 rarity 降序 > 词长降序 > 出现位置升序。
 */
export function findBestMatch(
  cleanedText,
  index,
  {
    enableCnToTw = true,
    enableTwToCn = true,
    isTermOnCooldown = () => false,
  } = {},
) {
  if (!cleanedText || !index?.buckets?.size) return null;
  if (!enableCnToTw && !enableTwToCn) return null;

  const haystack = toSimplified(cleanedText, index.toSimplifiedMap).toLowerCase();
  if (haystack.length < 2) return null;

  const candidates = [];
  const limit = haystack.length - 1;
  for (let i = 0; i < limit; i++) {
    const bucket = index.buckets.get(haystack.slice(i, i + 2));
    if (!bucket) continue;
    for (const item of bucket) {
      const end = i + item.len;
      if (end > haystack.length) continue;
      if (haystack.slice(i, end) !== item.needle) continue;
      if (!hasValidAsciiBoundary(haystack, i, end)) continue;

      if (item.side === 'cn' && !enableCnToTw) continue;
      if (item.side === 'tw' && !enableTwToCn) continue;
      if (isTermOnCooldown(item.entry.id)) continue;

      const oppNeedles = item.side === 'cn' ? item.entry.twNeedles : item.entry.cnNeedles;
      if (isInsideOppositeSpan(haystack, i, end, oppNeedles)) continue;

      candidates.push({
        entry: item.entry,
        direction: item.side === 'cn' ? 'cn_to_tw' : 'tw_to_cn',
        matchedText: item.needle,
        matchedLength: item.len,
        position: i,
        customRank: item.entry.source === 'custom' ? 1 : 0,
        rarity: item.entry.rarity,
      });
    }
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    if (b.customRank !== a.customRank) return b.customRank - a.customRank;
    if (b.rarity !== a.rarity) return b.rarity - a.rarity;
    if (b.matchedLength !== a.matchedLength) return b.matchedLength - a.matchedLength;
    return a.position - b.position;
  });

  const best = candidates[0];
  const replyText = best.direction === 'cn_to_tw'
    ? `在台湾，我们不说${best.entry.cn}，说${best.entry.tw}。`
    : `在大陆，我们不说${best.entry.tw}，说${best.entry.cn}。`;

  return {
    entry: best.entry,
    direction: best.direction,
    matchedText: best.matchedText,
    replyText,
  };
}
