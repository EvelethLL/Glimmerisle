const TRANSCRIPT_START_MARKER = '【聊天记录】\n记录索引只用于定位；工具使用的消息 ID 是 # 后的数字。\n';
const READ_STATE_BOUNDARY = '\n\n【已读信息】\n';
const RECORD_LINE_RE = /^记录:(\d+|位置\d+) \[\d{2}-\d{2} \d{2}:\d{2}\] /;
const ALWAYS_INCLUDE_SUFFIX_PREFIXES = [
  '【未读信息】',
  '【当前时间】',
  '【主动聊天判断】',
  '【新加入成员】',
];

function splitNonEmptyBlocks(text, re) {
  if (!text) return [];
  return text
    .split(re)
    .map((block) => block.trim())
    .filter(Boolean);
}

function parseTranscriptRecords(body) {
  if (body === '（暂无聊天记录）') return [];
  if (!body || !body.trim()) return null;

  const lines = body.split('\n');
  const records = [];
  let current = null;

  for (const line of lines) {
    const match = RECORD_LINE_RE.exec(line);
    if (match) {
      const rawId = match[1];
      if (!/^\d+$/.test(rawId)) {
        return null;
      }
      if (current) {
        records.push({
          id: current.id,
          numId: current.numId,
          raw: current.lines.join('\n'),
        });
      }
      current = {
        id: rawId,
        numId: Number(rawId),
        lines: [line],
      };
    } else if (current) {
      current.lines.push(line);
    } else {
      return null;
    }
  }

  if (current) {
    records.push({
      id: current.id,
      numId: current.numId,
      raw: current.lines.join('\n'),
    });
  }

  return records.length > 0 ? records : null;
}

/**
 * Parse a standard `buildTranscriptPrompt` userPrompt string into prefix blocks,
 * structured chat records, and suffix blocks. Returns `null` for non-standard
 * layouts so callers safely fall back to sending the full prompt.
 */
export function parseTranscriptUserPrompt(text) {
  if (typeof text !== 'string' || !text) return null;

  const startIdx = text.indexOf(TRANSCRIPT_START_MARKER);
  if (startIdx === -1) return null;
  if (startIdx > 0 && text[startIdx - 1] !== '\n') return null;

  const bodyStart = startIdx + TRANSCRIPT_START_MARKER.length;
  const boundaryIdx = text.indexOf(READ_STATE_BOUNDARY, bodyStart);
  if (boundaryIdx === -1) return null;

  const prefixText = text.slice(0, startIdx).trimEnd();
  const transcriptBody = text.slice(bodyStart, boundaryIdx);
  const suffixText = text.slice(boundaryIdx + 2);

  const records = parseTranscriptRecords(transcriptBody);
  if (records === null) return null;

  return {
    prefixBlocks: splitNonEmptyBlocks(prefixText, /\n{2,}(?=【)/),
    records,
    suffixBlocks: splitNonEmptyBlocks(suffixText, /\n{2,}/),
    fullChars: text.length,
  };
}

/**
 * Capture a baseline snapshot from a full transcript userPrompt.
 */
export function captureTranscriptSnapshot(text) {
  const parsed = parseTranscriptUserPrompt(text);
  if (!parsed) return null;

  return {
    seenRecords: new Map(parsed.records.map((r) => [r.id, r.raw])),
    lastWindowIds: parsed.records.map((r) => ({ id: r.id, numId: r.numId })),
    prevBlocks: new Set([...parsed.prefixBlocks, ...parsed.suffixBlocks]),
  };
}

/**
 * Build an incremental delta prompt against `prevSnapshot` when reusing an
 * active ACP session. Falls back cleanly to full text if parsing fails or no
 * prior snapshot exists.
 */
export function buildIncrementalUserPrompt(text, prevSnapshot) {
  const parsed = parseTranscriptUserPrompt(text);
  if (!prevSnapshot || !parsed) {
    return {
      applied: false,
      promptText: text,
      nextSnapshot: parsed ? captureTranscriptSnapshot(text) : null,
      stats: null,
    };
  }

  const currentIdSet = new Set(parsed.records.map((r) => r.id));
  const minCurrentNumId = parsed.records.length > 0
    ? Math.min(...parsed.records.map((r) => r.numId))
    : Infinity;

  const newRecords = [];
  for (const record of parsed.records) {
    if (!prevSnapshot.seenRecords.has(record.id) || prevSnapshot.seenRecords.get(record.id) !== record.raw) {
      newRecords.push(record);
    }
  }

  const recalledIds = [];
  if (parsed.records.length > 0) {
    for (const prev of prevSnapshot.lastWindowIds) {
      if (prev.numId >= minCurrentNumId && !currentIdSet.has(prev.id)) {
        recalledIds.push(prev.id);
      }
    }
  }

  const nextSeenRecords = new Map(prevSnapshot.seenRecords);
  for (const id of recalledIds) {
    nextSeenRecords.delete(id);
  }
  for (const record of parsed.records) {
    nextSeenRecords.set(record.id, record.raw);
  }

  const nextSnapshot = {
    seenRecords: nextSeenRecords,
    lastWindowIds: parsed.records.map((r) => ({ id: r.id, numId: r.numId })),
    prevBlocks: new Set([...parsed.prefixBlocks, ...parsed.suffixBlocks]),
  };

  const outParts = [];

  for (const block of parsed.prefixBlocks) {
    if (!prevSnapshot.prevBlocks.has(block)) {
      outParts.push(block);
    }
  }

  const deltaLines = [
    '【新增聊天记录】',
    '（延续本会话上下文：此前已提供的表情包清单、记忆和历史聊天记录仍在上方；以下仅列本次新增或变动内容。记录索引只用于定位；工具使用的消息 ID 是 # 后的数字。）',
  ];
  if (newRecords.length > 0) {
    deltaLines.push(...newRecords.map((r) => r.raw));
  } else {
    deltaLines.push('（自上次唤醒以来无新增聊天记录）');
  }
  if (recalledIds.length > 0) {
    deltaLines.push(`（以下历史记录已撤回或移除：${recalledIds.map((id) => `记录:${id}`).join('、')}）`);
  }
  outParts.push(deltaLines.join('\n'));

  for (const block of parsed.suffixBlocks) {
    if (block.startsWith('【已读信息】')) {
      if (!prevSnapshot.prevBlocks.has(block)) {
        outParts.push(block);
      }
      continue;
    }
    if (ALWAYS_INCLUDE_SUFFIX_PREFIXES.some((prefix) => block.startsWith(prefix))) {
      outParts.push(block);
      continue;
    }
    if (!prevSnapshot.prevBlocks.has(block)) {
      outParts.push(block);
    }
  }

  const promptText = outParts.join('\n\n');
  return {
    applied: true,
    promptText,
    nextSnapshot,
    stats: {
      applied: true,
      fullChars: text.length,
      sentChars: promptText.length,
      savedChars: Math.max(0, text.length - promptText.length),
      newRecords: newRecords.length,
      recalledRecords: recalledIds.length,
      totalRecords: parsed.records.length,
    },
  };
}
