// ai-meme-lore 纯函数解析与匹配工具（无副作用，便于单测复用）

export const LORE_MARKER = '【圈内热梗速查】';

/**
 * 文本解码：优先 UTF-8 BOM / UTF-16LE BOM，其次严格 UTF-8，最后回退 GBK（记事本 ANSI）。
 */
export function decodeText(buf) {
  if (!buf || !buf.length) return '';
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.toString('utf8', 3);
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(buf.subarray(2));
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch { /* 回退 GBK */ }
  try {
    return new TextDecoder('gbk').decode(buf);
  } catch {
    return buf.toString('utf8');
  }
}

export function splitList(text) {
  return [...new Set(
    String(text ?? '')
      .split(/[,，;；、|\r\n]+/)
      .map((s) => s.trim())
      .filter(Boolean),
  )];
}

/**
 * 解析自定义词条文件 custom-memes.txt：
 * - 以空行或仅含 --- 的行分隔词条块
 * - 以 # 开头的行为注释，自动忽略
 * - 独立行「屏蔽：词1, 词2」或「mute: id1, trigger2」可屏蔽内置词条 ID 或触发词
 * - 字段支持中英文：标题/title、关键词/触发词/triggers/keywords、说明/释义/内容/content、优先级/priority、id
 */
export function parseCustomFile(rawText) {
  const text = String(rawText ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = text.split('\n');
  const entries = [];
  const muted = new Set();

  const blocks = [];
  let current = [];
  const flush = () => {
    if (current.length) {
      blocks.push(current);
      current = [];
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || /^-{3,}$/.test(line)) {
      flush();
      continue;
    }
    if (line.startsWith('#')) continue;
    const muteMatch = /^(?:屏蔽|mute)\s*[：:]\s*(.+)$/i.exec(line);
    if (muteMatch) {
      for (const item of splitList(muteMatch[1])) {
        muted.add(item.toLowerCase());
      }
      continue;
    }
    current.push(line);
  }
  flush();

  for (let idx = 0; idx < blocks.length; idx++) {
    const block = blocks[idx];
    let id = '';
    let title = '';
    let triggers = [];
    const contentParts = [];
    let priority = 90;
    let inContent = false;

    for (const line of block) {
      const kv = /^([A-Za-z\u4e00-\u9fff]+)\s*[：:]\s*(.*)$/.exec(line);
      if (kv) {
        const key = kv[1].toLowerCase();
        const val = kv[2].trim();
        if (key === 'id') {
          id = val;
          inContent = false;
          continue;
        }
        if (key === '标题' || key === 'title' || key === '名称' || key === 'name') {
          title = val;
          inContent = false;
          continue;
        }
        if (key === '关键词' || key === '触发词' || key === 'triggers' || key === 'keywords') {
          triggers = triggers.concat(splitList(val));
          inContent = false;
          continue;
        }
        if (key === '说明' || key === '释义' || key === '内容' || key === 'content') {
          if (val) contentParts.push(val);
          inContent = true;
          continue;
        }
        if (key === '优先级' || key === 'priority') {
          const n = Number(val);
          if (Number.isFinite(n)) priority = n;
          inContent = false;
          continue;
        }
      }
      if (inContent) {
        contentParts.push(line);
      }
    }

    const content = contentParts.join('\n').trim();
    const uniqueTriggers = [...new Set(triggers.map((t) => t.trim()).filter(Boolean))];
    if (!uniqueTriggers.length || !content) continue;
    const entryTitle = title || uniqueTriggers[0];
    const entryId = id || `custom-${idx + 1}-${entryTitle.replace(/\s+/g, '-')}`;
    entries.push({
      id: entryId,
      title: entryTitle,
      triggers: uniqueTriggers,
      content,
      priority,
      source: 'custom',
    });
  }

  return { entries, muted };
}

/**
 * 剥离聊天记录行前缀（记录索引、时间戳、#消息ID、发送者昵称与(QQ/TG:xxx)锚点），
 * 只保留真正说的话，避免群友或机器人昵称（如 Gemini猫猫）引发误触发。
 */
export function stripLinePrefix(line) {
  let s = String(line ?? '').trim();
  if (!s) return '';
  s = s.replace(/^记录:\S+\s+/, '');
  while (/^\[[^\]]*\]\s*/.test(s)) {
    s = s.replace(/^\[[^\]]*\]\s*/, '');
  }
  s = s.replace(/^#\d+\s+/, '');
  // 匹配 "昵称(QQ:123456)：" / "昵称(TG:123456)：" / "我：" / "昵称："
  s = s.replace(/^(?:[^：:()]*\([A-Za-z]+:[^)]*\)|[^：:]{1,60})[：:]\s*/, '');
  return s.trim();
}

function contentToText(userContent) {
  if (typeof userContent === 'string') return userContent;
  if (Array.isArray(userContent)) {
    return userContent
      .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n');
  }
  return '';
}

function extractSection(text, header) {
  const re = new RegExp(`(?:^|\\n)${header}\\n`);
  const match = re.exec(text);
  if (!match) return '';
  const start = match.index + match[0].length;
  const rest = text.slice(start);
  const nextHeader = /\n【[^】\n]+】/.exec(rest);
  return (nextHeader ? rest.slice(0, nextHeader.index) : rest).trim();
}

function clampLines(n) {
  const v = Math.round(Number(n));
  if (!Number.isFinite(v)) return 6;
  return Math.max(1, Math.min(20, v));
}

/**
 * 从宿主组装好的 user 消息中只提取「最近聊天正文」：
 * - Layout A（含【聊天记录】）：全部本轮未读行 + 最近 scanRecentLines 行，剥离前缀后合并；
 *   绝不扫描【可用表情包】、【记忆】、【新加入成员】和更早的历史记录。
 * - Layout B（旧版【未读信息】/【新已读信息】/【已读信息】）：全部未读行 + 最近 scanRecentLines 条已读行。
 * - Layout C（纯文本消息）：去首尾空白直接返回。
 */
export function extractScanText(userContent, scanRecentLines = 6) {
  const limit = clampLines(scanRecentLines);
  let text = contentToText(userContent);
  if (!text) return '';
  // 去掉已存在的速查块（防御性去重）
  text = text.replace(new RegExp(`\\n*${LORE_MARKER}[\\s\\S]*$`), '').trim();
  if (!text) return '';

  // Layout A: buildTranscriptPrompt
  if (/(?:^|\n)【聊天记录】\n/.test(text)) {
    const transcript = extractSection(text, '【聊天记录】');
    const unreadSection = extractSection(text, '【未读信息】');
    const unreadIds = new Set();
    if (unreadSection) {
      for (const m of unreadSection.matchAll(/记录:([^\s【】]+)/g)) {
        unreadIds.add(m[1]);
      }
    }
    const recordLines = transcript
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('记录:'));
    const recentStart = Math.max(0, recordLines.length - limit);
    const chosen = [];
    for (let i = 0; i < recordLines.length; i++) {
      const line = recordLines[i];
      const idMatch = /^记录:(\S+)/.exec(line);
      const id = idMatch ? idMatch[1] : '';
      if (i >= recentStart || (id && unreadIds.has(id))) {
        chosen.push(stripLinePrefix(line));
      }
    }
    return chosen.filter(Boolean).join('\n');
  }

  // Layout B: legacy buildUserPrompt
  const hasLegacy = /(?:^|\n)【(?:未读信息|已读信息|新已读信息)】\n/.test(text);
  if (hasLegacy) {
    const chosen = [];
    const past = extractSection(text, '【已读信息】');
    if (past && !past.includes('暂无历史记录')) {
      const lines = past.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('（'));
      chosen.push(...lines.slice(-limit).map(stripLinePrefix));
    }
    const extra = extractSection(text, '【新已读信息】');
    if (extra) {
      const lines = extra.split('\n').map((l) => l.trim()).filter(Boolean);
      chosen.push(...lines.slice(-limit).map(stripLinePrefix));
    }
    const unread = extractSection(text, '【未读信息】');
    if (unread) {
      const lines = unread.split('\n').map((l) => l.trim()).filter(Boolean);
      chosen.push(...lines.map(stripLinePrefix));
    }
    return chosen.filter(Boolean).join('\n');
  }

  // Layout C: plain text (preview tool / direct tests)
  return text;
}

/**
 * 大小写不敏感子串匹配，支持按词条 ID 或触发词屏蔽。
 * 排序规则：priority 降序 → 自定义词条优先 → 命中最长触发词优先。
 */
export function matchEntries(scanText, entries, { maxEntries = 4, muted = new Set() } = {}) {
  const hay = String(scanText ?? '').toLowerCase();
  if (!hay || !Array.isArray(entries) || !entries.length) return [];
  const cap = Math.max(1, Math.min(8, Math.round(Number(maxEntries) || 4)));
  const mutedSet = muted instanceof Set ? muted : new Set(splitList(muted).map((s) => s.toLowerCase()));

  const hits = [];
  for (const entry of entries) {
    if (!entry || !entry.content || !Array.isArray(entry.triggers)) continue;
    const idLower = String(entry.id || '').toLowerCase();
    if (idLower && mutedSet.has(idLower)) continue;

    let bestLen = 0;
    const matchedTriggers = [];
    for (const trig of entry.triggers) {
      const clean = String(trig ?? '').trim();
      if (!clean) continue;
      const lower = clean.toLowerCase();
      if (mutedSet.has(lower)) continue;
      if (hay.includes(lower)) {
        matchedTriggers.push(clean);
        if (lower.length > bestLen) bestLen = lower.length;
      }
    }
    if (matchedTriggers.length) {
      hits.push({
        ...entry,
        matchedTriggers,
        bestLen,
      });
    }
  }

  hits.sort((a, b) => {
    const pDiff = (Number(b.priority) || 0) - (Number(a.priority) || 0);
    if (pDiff !== 0) return pDiff;
    const sA = a.source === 'custom' ? 1 : 0;
    const sB = b.source === 'custom' ? 1 : 0;
    if (sB !== sA) return sB - sA;
    return b.bestLen - a.bestLen;
  });

  return hits.slice(0, cap);
}

export function buildLoreBlock(matched, { noSearchHint = true } = {}) {
  if (!Array.isArray(matched) || !matched.length) return '';
  const lead = noSearchHint
    ? '以下为本轮对话提到的圈内热梗/AI娘背景，请优先按此语境自然理解并接梗，不要去联网搜索字面意思（除非对方明确让你上网查最新资料）：'
    : '以下为本轮对话提到的圈内热梗/AI娘背景，供自然理解与接梗参考：';
  const bullets = matched.map((item) => `- ${item.title}：${item.content}`);
  return `${LORE_MARKER}\n${lead}\n${bullets.join('\n')}`;
}

export function inScope(chatKey, targets) {
  const list = splitList(targets);
  if (!list.length) return true;
  const key = String(chatKey ?? '').trim();
  if (!key) return false;
  const keyLower = key.toLowerCase();
  const tail = key.includes(':') ? key.slice(key.lastIndexOf(':') + 1) : key;
  const tailLower = tail.toLowerCase();
  return list.some((t) => {
    const tl = t.toLowerCase();
    return tl === keyLower || tl === tailLower;
  });
}
