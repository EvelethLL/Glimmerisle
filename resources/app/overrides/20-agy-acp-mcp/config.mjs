import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const DEFAULT_AGY_EXTRA_ARGS = Object.freeze([
  '--sandbox',
  '--disable-telemetry',
  '--include-default-customizations=false',
]);

export const DEFAULT_ACP_CONFIG = Object.freeze({
  agyPath: '',
  nodePath: '',
  acpMarkerUrl: '',
  acpProviderId: '',
  maxConcurrentSessions: 2,
  sessionIdleTimeoutMs: 25 * 60 * 1000,
  turnTimeoutMs: 180_000,
  maxWakeupsPerSession: 8,
  maxSessionContextTokens: 100_000,
  defaultThoughtLevel: 'medium',
  singleTurnThoughtLevel: 'medium',
  extraArgs: [...DEFAULT_AGY_EXTRA_ARGS],
});

const VALID_THOUGHT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh']);

function parseIntRange(value, fallback, min = 0, max = 1_000_000) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

function parseMs(value, fallback, min = 0) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
}

/**
 * Quote-aware CLI argument splitter.
 */
export function parseArgsString(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return [];
  const args = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) {
        quote = '';
      } else if (ch === '\\' && quote === '"' && i + 1 < text.length) {
        cur += text[i + 1];
        i += 1;
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        args.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) args.push(cur);
  return args;
}

export function formatArgsString(args) {
  if (!Array.isArray(args)) return '';
  return args
    .map((item) => {
      const s = String(item ?? '').trim();
      if (!s) return '';
      return /\s|"/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s;
    })
    .filter(Boolean)
    .join(' ');
}

/**
 * Lazy config loader: reads `dataDir/agy-acp-mcp.json` ONLY if it already exists.
 * Never auto-creates files on disk so non-ACP users remain completely unaffected.
 */
export function loadAcpConfig({ dataDir, env = process.env } = {}) {
  const resolvedDataDir = path.resolve(String(dataDir || '.'));
  const configPath = path.join(resolvedDataDir, 'agy-acp-mcp.json');

  let raw = {};
  if (fs.existsSync(configPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed;
    } catch {
      // Ignore malformed optional override file; use defaults cleanly.
    }
  }

  const normalized = {
    agyPath: typeof raw.agyPath === 'string' ? raw.agyPath.trim() : '',
    nodePath: typeof raw.nodePath === 'string' ? raw.nodePath.trim() : '',
    acpMarkerUrl: typeof raw.acpMarkerUrl === 'string' && raw.acpMarkerUrl.trim()
      ? raw.acpMarkerUrl.trim().replace(/\/+$/, '')
      : DEFAULT_ACP_CONFIG.acpMarkerUrl,
    acpProviderId: typeof raw.acpProviderId === 'string' && raw.acpProviderId.trim()
      ? raw.acpProviderId.trim()
      : DEFAULT_ACP_CONFIG.acpProviderId,
    maxConcurrentSessions: parseIntRange(raw.maxConcurrentSessions, DEFAULT_ACP_CONFIG.maxConcurrentSessions, 1, 16),
    sessionIdleTimeoutMs: parseMs(raw.sessionIdleTimeoutMs, DEFAULT_ACP_CONFIG.sessionIdleTimeoutMs, 10_000),
    turnTimeoutMs: parseMs(raw.turnTimeoutMs, DEFAULT_ACP_CONFIG.turnTimeoutMs, 10_000),
    maxWakeupsPerSession: parseIntRange(raw.maxWakeupsPerSession, DEFAULT_ACP_CONFIG.maxWakeupsPerSession, 1, 100),
    maxSessionContextTokens: parseIntRange(raw.maxSessionContextTokens, DEFAULT_ACP_CONFIG.maxSessionContextTokens, 10_000, 1_000_000),
    defaultThoughtLevel: VALID_THOUGHT_LEVELS.has(raw.defaultThoughtLevel) ? raw.defaultThoughtLevel : DEFAULT_ACP_CONFIG.defaultThoughtLevel,
    singleTurnThoughtLevel: VALID_THOUGHT_LEVELS.has(raw.singleTurnThoughtLevel) ? raw.singleTurnThoughtLevel : DEFAULT_ACP_CONFIG.singleTurnThoughtLevel,
    extraArgs: Array.isArray(raw.extraArgs) && raw.extraArgs.every((x) => typeof x === 'string')
      ? [...raw.extraArgs]
      : [...DEFAULT_ACP_CONFIG.extraArgs],
  };

  return {
    configPath,
    ...normalized,
    agyPath: (env.AGY_BIN || normalized.agyPath || '').trim(),
  };
}

function existingFile(candidate) {
  if (!candidate || typeof candidate !== 'string') return '';
  const trimmed = candidate.trim();
  if (!trimmed) return '';
  try {
    return fs.statSync(trimmed).isFile() ? trimmed : '';
  } catch {
    return '';
  }
}

function locateOnPath(cmdName) {
  const clean = String(cmdName ?? '').trim();
  if (!clean || /[/\\]/.test(clean)) return '';
  const isWin = process.platform === 'win32';
  const locator = isWin ? 'where.exe' : 'which';
  try {
    const out = execFileSync(locator, [clean], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const line of String(out || '').split(/\r?\n/)) {
      const hit = existingFile(line);
      if (hit) return hit;
    }
  } catch {
    // Fall through.
  }
  return '';
}

export function resolveAgyBinary(configuredPath = '', env = process.env) {
  const envBin = existingFile(env.AGY_BIN);
  if (envBin) return { found: true, path: envBin };

  const cfgBin = existingFile(configuredPath);
  if (cfgBin) return { found: true, path: cfgBin };

  const onPath = locateOnPath('agy');
  if (onPath) return { found: true, path: onPath };

  const isWin = process.platform === 'win32';
  const localAppData = env.LOCALAPPDATA || '';
  const userProfile = env.USERPROFILE || env.HOME || '';
  const fallbacks = isWin
    ? [
        localAppData ? path.join(localAppData, 'agy', 'bin', 'agy.exe') : '',
        userProfile ? path.join(userProfile, '.local', 'bin', 'agy.exe') : '',
        localAppData ? path.join(localAppData, 'Programs', 'Antigravity', 'bin', 'agy.exe') : '',
        localAppData ? path.join(localAppData, 'Programs', 'Antigravity', 'bin', 'agy.cmd') : '',
      ]
    : [
        userProfile ? path.join(userProfile, '.local', 'bin', 'agy') : '',
        '/usr/local/bin/agy',
      ];

  for (const candidate of fallbacks) {
    const hit = existingFile(candidate);
    if (hit) return { found: true, path: hit };
  }

  return { found: false, path: '', reason: '未找到 agy 可执行文件，请在渠道配置中指定 CLI 命令路径' };
}

/**
 * Resolve CLI binary for either Antigravity preset or an arbitrary local ACP CLI command.
 */
export function resolveCommandBinary(command = '', { preset = '', baseUrl = '', configuredAgyPath = '', env = process.env } = {}) {
  const cmd = String(command ?? '').trim();
  const urlLower = String(baseUrl ?? '').trim().toLowerCase();
  const isAntigravity = preset === 'antigravity' || urlLower === 'acp://antigravity';

  if (cmd) {
    const direct = existingFile(cmd);
    if (direct) return { found: true, path: direct };
    const located = locateOnPath(cmd);
    if (located) return { found: true, path: located };
    if (/^agy(\.exe|\.cmd)?$/i.test(cmd) || isAntigravity) {
      const agy = resolveAgyBinary(configuredAgyPath, env);
      if (agy.found) return agy;
    }
    return { found: false, path: '', reason: `未找到可执行命令：${cmd}` };
  }

  if (isAntigravity || !preset) {
    return resolveAgyBinary(configuredAgyPath, env);
  }

  return { found: false, path: '', reason: '请先填写本地 ACP CLI 命令路径' };
}

/**
 * Resolve Node.js executable for spawning the stdio MCP server cleanly even
 * when the host is packaged Electron (`process.versions.electron`).
 */
export function resolveNodeCommand(configuredPath = '', env = process.env) {
  const cfgNode = existingFile(configuredPath);
  if (cfgNode) return { command: cfgNode, extraEnv: [] };

  if (!process.versions?.electron) {
    return { command: process.execPath, extraEnv: [] };
  }

  const onPath = locateOnPath('node');
  if (onPath) return { command: onPath, extraEnv: [] };

  return {
    command: process.execPath,
    extraEnv: [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }],
  };
}

export function prepareWorkspaceDir(dataDir) {
  const dir = path.join(path.resolve(String(dataDir || '.')), 'agy-acp-workspace');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function isAcpUrl(value, acpCfg = null) {
  const trimmed = String(value ?? '').trim().replace(/\/+$/, '').toLowerCase();
  if (!trimmed) return false;
  if (trimmed.startsWith('acp://')) return true;
  const markerUrl = String(acpCfg?.acpMarkerUrl || '').trim().replace(/\/+$/, '').toLowerCase();
  return Boolean(markerUrl && trimmed === markerUrl);
}

export function isAcpProvider(provider, acpCfg = null) {
  if (!provider || typeof provider !== 'object') return false;
  if (provider.protocol === 'acp') return true;
  const baseUrl = provider.baseUrl ?? provider.baseURL ?? '';
  if (isAcpUrl(baseUrl, acpCfg)) return true;
  const cfgProviderId = String(acpCfg?.acpProviderId || '').trim();
  return Boolean(cfgProviderId && provider.id === cfgProviderId && (!baseUrl || isAcpUrl(baseUrl, acpCfg)));
}

export function resolveActiveAcpProvider(cfg = {}, acpCfg = null) {
  const apiUrl = String(cfg?.api?.baseUrl || '').trim();
  const apiProviderId = String(cfg?.api?.provider || '').trim();
  const providers = Array.isArray(cfg?.providers) ? cfg.providers : [];
  const matched = apiProviderId ? providers.find((p) => p?.id === apiProviderId) || null : null;

  if (matched) {
    if (isAcpProvider(matched, acpCfg)) return matched;
    // Direct URL override matches ACP even if provider record omitted protocol field
    if (isAcpUrl(apiUrl, acpCfg)) return matched;
    return null;
  }

  if (isAcpUrl(apiUrl, acpCfg)) {
    return {
      id: apiProviderId || 'acp-direct',
      displayName: '本地 ACP',
      protocol: 'acp',
      baseUrl: apiUrl,
      acp: {},
    };
  }

  const cfgProviderId = String(acpCfg?.acpProviderId || '').trim();
  if (cfgProviderId && apiProviderId === cfgProviderId) {
    return {
      id: apiProviderId,
      displayName: 'Antigravity ACP',
      protocol: 'acp',
      baseUrl: 'acp://antigravity',
      acp: { preset: 'antigravity' },
    };
  }

  return null;
}

export function isAcpTarget(cfg = {}, acpCfg = null) {
  return Boolean(resolveActiveAcpProvider(cfg, acpCfg));
}

export function resolveProviderAcpSpec(provider = null, acpCfg = null, env = process.env) {
  const baseCfg = acpCfg || DEFAULT_ACP_CONFIG;
  const acp = provider?.acp && typeof provider.acp === 'object' && !Array.isArray(provider.acp) ? provider.acp : {};
  const baseUrl = String(provider?.baseUrl ?? provider?.baseURL ?? '').trim();
  const urlLower = baseUrl.toLowerCase();
  const preset = typeof acp.preset === 'string' && acp.preset.trim()
    ? acp.preset.trim()
    : (urlLower === 'acp://antigravity' ? 'antigravity' : '');
  const command = typeof acp.command === 'string' ? acp.command.trim() : '';

  const binary = resolveCommandBinary(command, {
    preset,
    baseUrl,
    configuredAgyPath: baseCfg.agyPath || '',
    env,
  });

  let args;
  if (Array.isArray(acp.args) && acp.args.length > 0) {
    args = acp.args.map((s) => String(s)).filter(Boolean);
  } else if (preset === 'antigravity' || (!preset && !command)) {
    args = ['acp', ...(Array.isArray(baseCfg.extraArgs) && baseCfg.extraArgs.length ? baseCfg.extraArgs : DEFAULT_AGY_EXTRA_ARGS)];
  } else {
    args = ['acp'];
  }

  const defaultThoughtLevel = VALID_THOUGHT_LEVELS.has(String(acp.defaultThoughtLevel || '').toLowerCase())
    ? String(acp.defaultThoughtLevel).toLowerCase()
    : baseCfg.defaultThoughtLevel;

  const turnTimeoutMs = parseMs(acp.turnTimeoutMs, baseCfg.turnTimeoutMs, 10_000);
  const maxConcurrentSessions = parseIntRange(acp.maxConcurrentSessions, baseCfg.maxConcurrentSessions, 1, 16);
  const maxWakeupsPerSession = parseIntRange(acp.maxWakeupsPerSession, baseCfg.maxWakeupsPerSession, 1, 100);
  const maxSessionContextTokens = parseIntRange(acp.maxSessionContextTokens, baseCfg.maxSessionContextTokens, 10_000, 1_000_000);
  const signature = JSON.stringify({
    providerId: provider?.id || '',
    baseUrl: urlLower,
    bin: binary.path || command || preset || 'agy',
    args,
  });

  return {
    providerId: provider?.id || '',
    displayName: provider?.displayName || provider?.name || '本地 ACP',
    baseUrl,
    preset,
    command,
    binaryFound: binary.found,
    binaryPath: binary.path,
    binaryReason: binary.reason || '',
    args,
    defaultThoughtLevel,
    turnTimeoutMs,
    maxConcurrentSessions,
    maxWakeupsPerSession,
    maxSessionContextTokens,
    signature,
  };
}
