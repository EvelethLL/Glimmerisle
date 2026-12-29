import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DEFAULT_LIGHT_TOKENS = {
  bg: '#fcf7f9',
  surface: '#ffffff',
  surface2: '#f6ecf0',
  surface3: '#eedee5',
  text: '#241820',
  muted: '#6c5663',
  faint: '#9d8694',
  accent: '#be3d71',
  accent2: '#e27ca6',
  line: '#24182017',
  lineSoft: '#2418200c',
  good: '#228761',
  warn: '#c07f1e',
  bad: '#cf3e58',
  accentInk: '#ffffff',
};

const DEFAULT_DARK_TOKENS = {
  bg: '#161115',
  surface: '#1f181d',
  surface2: '#2a2027',
  surface3: '#362932',
  text: '#f7eff4',
  muted: '#b9a3b0',
  faint: '#826d7a',
  accent: '#f082ae',
  accent2: '#f5a8c8',
  line: '#f5dce81c',
  lineSoft: '#f5dce80f',
  good: '#4fc999',
  warn: '#efc068',
  bad: '#f47288',
  accentInk: '#210914',
};

const THEME_COLOR_KEYS = Object.keys(DEFAULT_LIGHT_TOKENS);

/**
 * 定位 Glimmerisle 数据目录（优先从 ctx.storage.dir 反推，绝不误读其它副本）。
 * @param {string} [storageDir]
 * @returns {string}
 */
export function resolveDataDir(storageDir = '') {
  const candidates = [];
  if (storageDir) {
    const abs = path.resolve(storageDir);
    candidates.push(path.resolve(abs, '..', '..'));
    candidates.push(path.resolve(abs, '..', '..', '..'));
  }
  const fromEnv = String(process.env?.GLIMMERISLE_DATA_DIR ?? '').trim();
  if (fromEnv) candidates.push(path.resolve(fromEnv));

  const suffix = /^\d+$/.test(String(process.env?.GLIMMERISLE_PROFILE ?? ''))
    ? `-${process.env.GLIMMERISLE_PROFILE}`
    : '';
  const here = import.meta.dirname;
  candidates.push(
    path.resolve(here, '..', '..', '..', `data${suffix}`),
    path.resolve(here, '..', '..', '..', 'data-v05'),
    path.resolve(here, '..', '..', '..', 'data'),
    path.resolve(here, '..', '..', `data${suffix}`),
    path.resolve(here, '..', '..', 'data-v05'),
    path.resolve(here, '..', '..', 'data'),
  );

  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, 'config.json'))) return dir;
    } catch {
      // try next candidate
    }
  }
  return candidates[0] || path.resolve(here, '..', '..', '..', 'data-v05');
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function isValidCssColor(value) {
  if (typeof value !== 'string') return false;
  const s = value.trim();
  if (!s || s.length > 64) return false;
  return /^#[0-9a-f]{3,8}$/i.test(s)
    || /^(?:rgb|hsl)a?\([\d\s.,%/-]+\)$/i.test(s);
}

/**
 * 仅从 config.json 提取 ui.theme 与 ui.uikit 配色，绝不接触任何密钥字段。
 * @param {string} dataDir
 * @param {'light'|'dark'|''} [overrideMode]
 * @returns {{ mode: 'light'|'dark', tokens: Record<string, string>, signature: string }}
 */
export function readGlimmerisleTheme(dataDir, overrideMode = '') {
  const cfg = readJsonSafe(path.join(dataDir, 'config.json'));
  const ui = cfg && typeof cfg === 'object' && cfg.ui && typeof cfg.ui === 'object' ? cfg.ui : {};
  const uikit = ui.uikit && typeof ui.uikit === 'object' ? ui.uikit : {};

  let mode = 'light';
  if (overrideMode === 'dark' || overrideMode === 'light') {
    mode = overrideMode;
  } else if (ui.theme === 'dark' || ui.theme === 'light') {
    mode = ui.theme;
  } else if (uikit.mode === 'dark' || uikit.mode === 'light') {
    mode = uikit.mode;
  }

  const defaults = mode === 'dark' ? DEFAULT_DARK_TOKENS : DEFAULT_LIGHT_TOKENS;
  const palette = uikit[mode] && typeof uikit[mode] === 'object' ? uikit[mode] : {};
  const custom = uikit.custom && typeof uikit.custom === 'object' ? uikit.custom : {};

  const tokens = {};
  for (const key of THEME_COLOR_KEYS) {
    const candidate = palette[key] ?? custom[key];
    tokens[key] = isValidCssColor(candidate) ? candidate.trim() : defaults[key];
  }

  const signature = crypto
    .createHash('sha256')
    .update(JSON.stringify({ mode, tokens }))
    .digest('hex')
    .slice(0, 16);

  return { mode, tokens, signature };
}

const WORD_CASE_MAP = {
  gpt: 'GPT',
  glm: 'GLM',
  deepseek: 'DeepSeek',
  minimax: 'MiniMax',
  mimo: 'MiMo',
  qwen: 'Qwen',
  kimi: 'Kimi',
  grok: 'Grok',
  claude: 'Claude',
  gemini: 'Gemini',
  openai: 'OpenAI',
  longcat: 'LongCat',
  swe: 'SWE',
};

/**
 * 将模型原始 ID / 显示名清洗为简洁优雅的展示名（去渠道前缀、去思考档位/日期/括号后缀、去连字符）。
 * 例：'gemini-helium-medium' -> 'Gemini Helium'
 *     'gpt-6.3-astra' -> 'GPT 6.3 Astra'
 *     '企业-gpt-6.3-astra' -> 'GPT 6.3 Astra'
 *     'Antigravity ACP-Gemini Helium (Medium)' -> 'Gemini Helium'
 */
export function formatCleanModelName(rawModel) {
  let s = String(rawModel ?? '').trim();
  if (!s) return '';

  // 去掉斜杠前的供应商/命名空间前缀（如 vendor/gpt-6.3-astra）
  if (s.includes('/')) {
    s = s.split('/').pop().trim();
  }
  // 去掉中文或常见渠道名前缀（如 企业-gpt-6.3-astra、Antigravity ACP-Gemini Helium）
  s = s.replace(/^(?:[\u4e00-\u9fa5A-Za-z0-9\s]+?)\s*-\s*(?=(?:gpt|gemini|claude|deepseek|glm|qwen|kimi|grok|minimax|doubao|mimo|o\d)\b)/i, '');
  // 去掉括号里的档位/说明后缀（如 (Medium)、(High)）
  s = s.replace(/\s*[（(][^）)]*[）)]\s*$/g, '').trim();

  // 按横杠/下划线/空白拆 token
  const rawTokens = s.split(/[-_\s]+/).filter(Boolean);
  const stripSuffix = /^(?:low|medium|high|xhigh|minimal|thinking|thought|reasoning|preview|latest|exp|beta|alpha|non|highspeed|\d{4,8})$/i;
  while (rawTokens.length > 1 && stripSuffix.test(rawTokens[rawTokens.length - 1])) {
    rawTokens.pop();
  }

  return rawTokens.map((tok) => {
    const lower = tok.toLowerCase();
    if (Object.hasOwn(WORD_CASE_MAP, lower)) return WORD_CASE_MAP[lower];
    if (/^v\d+(?:\.\d+)*$/i.test(tok)) return `V${tok.slice(1)}`;
    if (/^o\d+$/i.test(tok)) return lower;
    if (/^\d+(?:\.\d+)*$/.test(tok)) return tok;
    if (/^[a-z]/.test(tok)) return tok[0].toUpperCase() + tok.slice(1).toLowerCase();
    return tok;
  }).join(' ');
}

/**
 * 仅从 config.json 读取非敏感模型与渠道名称字段（绝不接触任何密钥），并解析插件独立模型覆盖。
 */
export function resolveModelSelection(dataDir, settings = {}) {
  const cfg = readJsonSafe(path.join(dataDir, 'config.json')) || {};
  const api = cfg.api && typeof cfg.api === 'object' ? cfg.api : {};
  const providers = Array.isArray(cfg.providers) ? cfg.providers : [];

  const findProvider = (query) => {
    const q = String(query ?? '').trim();
    if (!q) return null;
    const ql = q.toLowerCase();
    return providers.find((p) => {
      if (!p || typeof p !== 'object') return false;
      const id = String(p.id ?? '').trim();
      const disp = String(p.displayName ?? p.name ?? '').trim();
      return id === q || disp === q || id.toLowerCase() === ql || disp.toLowerCase() === ql;
    }) || null;
  };

  const mainModelRaw = String(api.model ?? '').trim();
  const mainModelDisplay = formatCleanModelName(mainModelRaw);

  const customProviderQuery = String(settings.modelProvider ?? '').trim();
  const customModelRaw = String(settings.modelName ?? '').trim();
  const hasOverride = Boolean(customProviderQuery || customModelRaw);

  if (hasOverride) {
    const fallbackProvId = String(api.backgroundProvider || api.provider || '').trim();
    const matched = customProviderQuery ? findProvider(customProviderQuery) : findProvider(fallbackProvId);
    const providerId = matched?.id ? String(matched.id).trim() : (customProviderQuery || fallbackProvId);
    const extProviderLabel = String(matched?.displayName || matched?.name || customProviderQuery || providerId).trim();
    const extModelRaw = customModelRaw || String(api.backgroundModel || api.model || '').trim();
    const overrides = {};
    if (providerId) overrides.provider = providerId;
    if (extModelRaw) overrides.model = extModelRaw;
    return {
      mainModelRaw,
      mainModelDisplay,
      extModelRaw,
      extModelDisplay: formatCleanModelName(extModelRaw),
      extProviderLabel,
      overrides: Object.keys(overrides).length > 0 ? overrides : null,
      source: 'plugin-override',
    };
  }

  const bgProviderId = String(api.backgroundProvider || api.provider || '').trim();
  const bgProvider = findProvider(bgProviderId);
  const extProviderLabel = String(bgProvider?.displayName || bgProvider?.name || bgProviderId).trim();
  const extModelRaw = String(api.backgroundModel || api.model || '').trim();
  return {
    mainModelRaw,
    mainModelDisplay,
    extModelRaw,
    extModelDisplay: formatCleanModelName(extModelRaw),
    extProviderLabel,
    overrides: null,
    source: 'host-background',
  };
}

export { DEFAULT_LIGHT_TOKENS, DEFAULT_DARK_TOKENS };
