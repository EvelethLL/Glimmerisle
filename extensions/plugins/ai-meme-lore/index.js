/**
 * AI娘热梗词典（按需递小抄）—— Glimmerisle 原生插件
 *
 * 平时完全隐身：不注册 promptSections，不改 system 消息，零前缀缓存损耗。
 * 仅在最近聊天正文命中关键词时，把对应热梗释义悄悄附加到最后一条 user 消息末尾，
 * 让她秒懂「极其猫」及各家 AI 娘热梗，不跑去联网搜字面意思。
 */

import fs from 'node:fs';
import path from 'node:path';
import { BUILTIN_LORE } from './builtin-lore.js';
import {
  LORE_MARKER,
  buildLoreBlock,
  decodeText,
  extractScanText,
  inScope,
  matchEntries,
  parseCustomFile,
  splitList,
} from './parser.js';

const LOG_TAG = 'AI娘热梗词典';
const BUILD_TAG = 'v1.0.0';
const CUSTOM_FILE_NAME = 'custom-memes.txt';

const CUSTOM_TEMPLATE = [
  '# AI娘热梗词典 —— 自定义词条文件（记事本直接编辑，保存即生效，无需重启）',
  '#',
  '# 写法规则：',
  '#   - 每条词条之间用「空行」或「---」隔开',
  '#   - 以 # 开头的行是注释，会被忽略',
  '#   - 触发词尽量用具体叫法，避免用日常单字或容易撞车的词',
  '#   - 如果想屏蔽某条内置词条或某个触发词，写一行：屏蔽：词条ID或触发词（逗号分隔）',
  '#',
  '# ── 自定义词条示例（删掉行首 # 即可生效） ──',
  '# 标题：某群黑话',
  '# 关键词：示例热梗, 另一个叫法',
  '# 说明：这里写一句话解释，命中时会作为小抄递给她。',
  '# 优先级：95',
  '#',
  '# ── 屏蔽示例（删掉行首 # 即可生效） ──',
  '# 屏蔽：哈基米',
  '',
].join('\n');

let ctxRef = null;
let customFilePath = '';
let customCache = { key: '', entries: [], muted: new Set() };

const num = (v, d, min, max) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : d;
};

function settings() {
  let raw = {};
  try {
    raw = (ctxRef?.config && typeof ctxRef.config.all === 'function' ? ctxRef.config.all() : null) || {};
  } catch { raw = {}; }
  return {
    enabled: raw.enabled !== false,
    includeBuiltin: raw.includeBuiltin !== false,
    noSearchHint: raw.noSearchHint !== false,
    scanRecentLines: num(raw.scanRecentLines, 6, 1, 20),
    maxEntries: num(raw.maxEntries, 4, 1, 8),
    targets: String(raw.targets ?? ''),
    extraBlocklist: String(raw.extraBlocklist ?? ''),
  };
}

function logInfo(...args) {
  try { ctxRef?.log?.info?.(LOG_TAG, ...args); } catch { /* ignore */ }
}

function logWarn(...args) {
  try { ctxRef?.log?.warn?.(LOG_TAG, ...args); } catch { /* ignore */ }
}

function ensureCustomFile() {
  if (!customFilePath) return false;
  try {
    fs.mkdirSync(path.dirname(customFilePath), { recursive: true });
    if (!fs.existsSync(customFilePath)) {
      fs.writeFileSync(customFilePath, CUSTOM_TEMPLATE, 'utf8');
    }
    return true;
  } catch (e) {
    logWarn(`初始化自定义词条文件失败：${e?.message ?? e}`);
    return false;
  }
}

function loadCustom() {
  if (!customFilePath) return { entries: [], muted: new Set() };
  try {
    if (!fs.existsSync(customFilePath)) {
      customCache = { key: '', entries: [], muted: new Set() };
      return customCache;
    }
    const stat = fs.statSync(customFilePath);
    const key = `${stat.mtimeMs}:${stat.size}`;
    if (key === customCache.key) return customCache;
    const raw = decodeText(fs.readFileSync(customFilePath));
    const parsed = parseCustomFile(raw);
    customCache = { key, entries: parsed.entries, muted: parsed.muted };
    return customCache;
  } catch (e) {
    logWarn(`读取自定义词条失败，沿用上次内容：${e?.message ?? e}`);
    return customCache;
  }
}

function collectLore(s) {
  const custom = loadCustom();
  const entries = [
    ...custom.entries,
    ...(s.includeBuiltin ? BUILTIN_LORE.map((item) => ({ ...item, source: 'builtin' })) : []),
  ];
  const muted = new Set(custom.muted);
  for (const item of splitList(s.extraBlocklist)) {
    muted.add(item.toLowerCase());
  }
  return { entries, muted, customCount: custom.entries.length, builtinCount: s.includeBuiltin ? BUILTIN_LORE.length : 0 };
}

function hasMarker(content) {
  if (typeof content === 'string') return content.includes(LORE_MARKER);
  if (Array.isArray(content)) {
    return content.some((part) => part && part.type === 'text' && typeof part.text === 'string' && part.text.includes(LORE_MARKER));
  }
  return false;
}

export async function beforeLlmMessages(context = {}) {
  try {
    const s = settings();
    if (!s.enabled) return;
    const chatKey = String(context?.chatKey ?? '');
    if (!inScope(chatKey, s.targets)) return;
    const messages = context?.messages;
    if (!Array.isArray(messages) || !messages.length) return;

    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (!m || m.role !== 'user') continue;
      if (hasMarker(m.content)) return;

      const scanText = extractScanText(m.content, s.scanRecentLines);
      if (!scanText) return;

      const { entries, muted } = collectLore(s);
      const matched = matchEntries(scanText, entries, { maxEntries: s.maxEntries, muted });
      if (!matched.length) return;

      const block = buildLoreBlock(matched, { noSearchHint: s.noSearchHint });
      if (!block) return;

      if (typeof m.content === 'string') {
        m.content = `${m.content}\n\n${block}`;
      } else if (Array.isArray(m.content)) {
        m.content.push({ type: 'text', text: `\n\n${block}` });
      } else {
        return;
      }
      logInfo(`${chatKey || '(无chatKey)'}：命中热梗 [${matched.map((x) => x.title).join('、')}]（+${block.length} 字）`);
      return;
    }
  } catch (e) {
    logWarn(`热梗匹配注入失败（不影响本轮）：${e?.message ?? e}`);
  }
}

export default {
  setup(ctx) {
    ctxRef = ctx;
    const storageDir = ctx?.storage?.dir ? String(ctx.storage.dir) : '';
    customFilePath = storageDir ? path.join(storageDir, CUSTOM_FILE_NAME) : '';
    customCache = { key: '', entries: [], muted: new Set() };
    ensureCustomFile();

    ctx.hooks.on('before-llm-messages', beforeLlmMessages);

    ctx.registerTool({
      id: 'preview',
      name: '查看热梗词典命中',
      description: '预览 AI娘热梗词典在某段文字或当前设置下会命中哪些词条（只读，不修改任何数据）。',
      category: 'query',
      scopes: [],
      params: {
        type: 'object',
        properties: {
          text: { type: 'string', maxLength: 4000, description: '要测试匹配的文本；省略时返回词典概览与设置' },
          chatKey: { type: 'string', maxLength: 64, description: '可选，测试是否落在生效范围内，如 group:123456 或 tg:private:12345' },
        },
        required: [],
        additionalProperties: false,
      },
      async handler(args, execution) {
        execution?.signal?.throwIfAborted?.();
        const s = settings();
        const { entries, muted, customCount, builtinCount } = collectLore(s);
        const chatKey = String(args?.chatKey ?? '');
        const scoped = chatKey ? inScope(chatKey, s.targets) : true;
        const text = typeof args?.text === 'string' ? args.text : '';

        if (!text.trim()) {
          const lines = [
            `AI娘热梗词典（${BUILD_TAG}）：总开关 ${s.enabled ? '开' : '关'}｜内置词库 ${s.includeBuiltin ? '开' : '关'}（${builtinCount} 条）｜自定义 ${customCount} 条｜防乱搜提示 ${s.noSearchHint ? '开' : '关'}`,
            `扫描最近 ${s.scanRecentLines} 条消息正文｜单轮上限 ${s.maxEntries} 条｜范围：${s.targets ? s.targets : '全部私聊与群聊（QQ + Telegram）'}`,
            customFilePath ? `自定义词条文件：${customFilePath}` : '自定义词条文件：（当前环境未分配存储目录）',
            `已收录词条：${entries.map((e) => e.title).join('、') || '（空）'}`,
          ];
          return {
            content: lines.join('\n'),
            settings: s,
            inScope: scoped,
            totalEntries: entries.length,
            builtinCount,
            customCount,
            customFilePath,
            matchedCount: 0,
            matchedIds: [],
            matchedTitles: [],
            injectedText: '',
          };
        }

        if (!s.enabled || !scoped) {
          return {
            content: !s.enabled ? '总开关已关闭，本轮不会注入。' : `会话 ${chatKey} 不在生效范围内，本轮不会注入。`,
            settings: s,
            inScope: scoped,
            totalEntries: entries.length,
            customFilePath,
            matchedCount: 0,
            matchedIds: [],
            matchedTitles: [],
            injectedText: '',
          };
        }

        const scanText = extractScanText(text, s.scanRecentLines);
        const matched = matchEntries(scanText, entries, { maxEntries: s.maxEntries, muted });
        const injectedText = buildLoreBlock(matched, { noSearchHint: s.noSearchHint });
        const summary = matched.length
          ? `命中 ${matched.length} 条：${matched.map((x) => `${x.title}（${x.matchedTriggers.join('/')}）`).join('、')}\n\n${injectedText}`
          : '未命中任何热梗词条（正常聊天零注入、不占上下文）。';
        return {
          content: summary,
          settings: s,
          inScope: scoped,
          totalEntries: entries.length,
          customFilePath,
          matchedCount: matched.length,
          matchedIds: matched.map((x) => x.id),
          matchedTitles: matched.map((x) => x.title),
          injectedText,
        };
      },
    });

    const s = settings();
    const { customCount, builtinCount } = collectLore(s);
    logInfo(`已加载（${BUILD_TAG}）：内置 ${builtinCount} 条 + 自定义 ${customCount} 条｜默认范围 ${s.targets ? s.targets : '全部私聊/群聊'}｜热重载 custom-memes.txt`);
  },
};
