const DYNAMIC_SPEAKER_LINE_RE = /^- 现在(?:不是)?[^\n]{1,24}在跟你说话[^\n]*$/;
const TAIL_HEADING = '【本轮对话对象】';

export function moveDynamicSpeakerHintToTail(systemPrompt) {
  if (typeof systemPrompt !== 'string' || !systemPrompt) return systemPrompt;
  if (systemPrompt.includes(`\n${TAIL_HEADING}\n`) || systemPrompt.startsWith(`${TAIL_HEADING}\n`)) {
    return systemPrompt;
  }

  const lines = systemPrompt.split('\n');
  const extracted = [];
  const kept = [];

  for (const line of lines) {
    if (DYNAMIC_SPEAKER_LINE_RE.test(line.trim())) {
      extracted.push(line.trim());
    } else {
      kept.push(line);
    }
  }

  if (extracted.length === 0) return systemPrompt;

  const base = kept.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
  return `${base}\n\n${TAIL_HEADING}\n${extracted.join('\n')}`;
}

export function splitTrailingDynamicHint(systemText) {
  const normalized = moveDynamicSpeakerHintToTail(String(systemText ?? ''));
  const marker = `\n\n${TAIL_HEADING}\n`;
  const idx = normalized.lastIndexOf(marker);
  if (idx === -1) {
    return { stableSystemText: normalized, dynamicHint: '' };
  }
  return {
    stableSystemText: normalized.slice(0, idx),
    dynamicHint: normalized.slice(idx + 2).trim(),
  };
}
