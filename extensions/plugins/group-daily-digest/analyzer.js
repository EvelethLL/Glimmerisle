const MBTI_REGEX = /\b(INTJ|INTP|ENTJ|ENTP|INFJ|INFP|ENFJ|ENFP|ISTJ|ISFJ|ESTJ|ESFJ|ISTP|ISFP|ESTP|ESFP)(?:-[AT])?\b/i;

function clip(text, maxLen = 120) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

function normalizeMbti(raw) {
  const m = MBTI_REGEX.exec(String(raw ?? ''));
  return m ? m[1].toUpperCase() : 'INFP';
}

function extractJsonObject(rawText) {
  let text = String(rawText ?? '').trim();
  if (!text) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fenced) text = fenced[1].trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  const slice = text.slice(start, end + 1);
  try {
    return JSON.parse(slice);
  } catch {
    // 尝试清理尾随逗号等常见小瑕疵
    try {
      return JSON.parse(slice.replace(/,\s*([}\]])/g, '$1'));
    } catch {
      return null;
    }
  }
}

/**
 * 构建提交给后台扩展模型（llm.client）的分析提示词。
 * 所有客观数据由代码事先算好，只让模型做擅长的：归纳话题、MBTI 趣味印象、挑金句并引用编号。
 */
export function buildAnalysisMessages({ groupName, dayKey, stats, transcript, settings = {} }) {
  const maxTopics = Math.max(2, Math.min(8, Math.round(Number(settings.maxTopics) || 5)));
  const maxQuotes = Math.max(2, Math.min(8, Math.round(Number(settings.maxQuotes) || 5)));
  const personaHint = String(settings.personaHint ?? '').trim();

  const memberRoster = stats.topMembers.map((m, idx) => (
    `${idx + 1}. userId="${m.userId}" 昵称="${m.displayName}" 发言=${m.msgCount}条(${m.share}%) 活跃峰=${String(m.peakHour).padStart(2, '0')}点`
  )).join('\n');

  const system = [
    '你是 Glimmerisle 群聊日报的编辑，负责把群友前一天的聊天整理成一份像「写给群里的一封小报」一样温暖、克制、幽默的结构化 JSON。',
    '语气要求：善意玩梗、轻快有画面感，绝不做刻薄攻击、隐私揣测或引战；如果群里有吵架或负面情绪，温和掠过或只聊轻松话题。',
    personaHint ? `额外语气参考：${personaHint}` : '',
    '绝对铁律：',
    '1. 只输出一个合法 JSON 对象，不要包含任何解释文字或 Markdown 代码块以外的内容。',
    '2. 金句（quotes）必须从下方对话稿里挑选真实发言，并严格填写对应编号 msgId（如 "M42"），绝不编造、绝不改写原话意思。',
    '3. members 列表必须覆盖下方提供的每一位活跃群友（原样保留 userId），不要遗漏，也不要编造不存在的人或修改条数。',
    '4. MBTI 只是基于昨天发言风格的趣味印象，请附上简短性格标签（2~4 字）和一句温柔好笑的观察。',
  ].filter(Boolean).join('\n');

  const user = [
    `群名：${groupName}`,
    `统计日期：${dayKey}`,
    `客观统计：共 ${stats.totalMessages} 条有效消息，${stats.activeMemberCount} 位群友参与，最热闹时段为 ${String(stats.peakHour).padStart(2, '0')}:00（${stats.peakHourCount} 条）。`,
    '',
    '【必须逐一分析的活跃群友（由代码精确统计）】',
    memberRoster,
    '',
    '【昨日对话稿（每行开头 [M# HH:MM] 为唯一引用编号）】',
    transcript || '（无足够文字消息）',
    '',
    '请严格按如下 JSON 结构返回：',
    '{',
    '  "lead": "用 1~2 句话写给群里的温情幽默总评导语（40~80字，点出昨日氛围与最热闹的事）",',
    `  "topics": [ // 3~${maxTopics} 个核心话题，按热闹程度排序`,
    '    {',
    '      "tag": "2~4字短标签，如 深夜夜宵 / 游戏开黑 / 工作吐槽 / 闲聊日常",',
    '      "title": "10~18字话题标题",',
    '      "summary": "35~75字总结，讲清大家聊了什么、有什么好玩转折或怎么收尾",',
    '      "participants": ["参与昵称1", "参与昵称2"]',
    '    }',
    '  ],',
    '  "members": [ // 严格对应上面的活跃群友列表，人数不能少',
    '    {',
    '      "userId": "原样填上面给出的 userId",',
    '      "mbti": "如 ENTP",',
    '      "mbtiTag": "如 脑洞辩手（2~5字）",',
    '      "title": "昨日趣味称号（3~6字，如 熬夜总指挥）",',
    '      "note": "一句善意好笑的风格印象（18~42字）"',
    '    }',
    '  ],',
    `  "quotes": [ // 3~${maxQuotes} 条最有趣/有共鸣/有画面感的原话金句`,
    '    {',
    '      "msgId": "对话稿中的编号，例如 M18",',
    '      "text": "尽量一字不差摘录原文（过长可截取完整一句）",',
    '      "comment": "一句像朋友在旁边憋笑吐槽的简短语境评语（12~34字）"',
    '    }',
    '  ]',
    '}',
  ].join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/**
 * 校验并清洗模型输出：
 * - 活跃人物强制对齐代码统计的 topMembers（精确保留昵称、发言数、占比、人数）
 * - 金句强制按 msgId 回查原始对话记录，纠正错标发言人与幻觉改写
 */
export function parseAndValidateAnalysis(rawText, { stats, msgById = {}, settings = {} }) {
  const parsed = extractJsonObject(rawText);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('后台模型返回的日报结果不是合法 JSON');
  }

  const maxTopics = Math.max(2, Math.min(8, Math.round(Number(settings.maxTopics) || 5)));
  const maxQuotes = Math.max(2, Math.min(8, Math.round(Number(settings.maxQuotes) || 5)));

  const lead = clip(parsed.lead, 120)
    || `昨天大家一共聊了 ${stats.totalMessages} 条消息，最热闹的时候是 ${String(stats.peakHour).padStart(2, '0')} 点左右，烟火气满满。`;

  const topics = (Array.isArray(parsed.topics) ? parsed.topics : [])
    .filter((t) => t && typeof t === 'object' && String(t.title || '').trim())
    .slice(0, maxTopics)
    .map((t) => ({
      tag: clip(t.tag || '日常', 10),
      title: clip(t.title, 36),
      summary: clip(t.summary, 140),
      participants: (Array.isArray(t.participants) ? t.participants : [])
        .map((p) => clip(p, 20))
        .filter(Boolean)
        .slice(0, 4),
    }));

  // 活跃人物：以代码统计的 stats.topMembers 为权威骨架
  const aiMembers = Array.isArray(parsed.members) ? parsed.members : [];
  const byUserId = new Map();
  for (const m of aiMembers) {
    if (m && typeof m === 'object' && m.userId != null) {
      byUserId.set(String(m.userId).trim(), m);
    }
  }

  const members = stats.topMembers.map((real, idx) => {
    const ai = byUserId.get(real.userId) || aiMembers[idx] || {};
    return {
      userId: real.userId,
      displayName: real.displayName,
      msgCount: real.msgCount,
      charCount: real.charCount,
      share: real.share,
      peakHour: real.peakHour,
      mbti: normalizeMbti(ai.mbti),
      mbtiTag: clip(ai.mbtiTag || '热心群友', 10),
      title: clip(ai.title || '今日气氛组', 12),
      note: clip(ai.note || `昨天冒泡了 ${real.msgCount} 次，把话题接得稳稳的。`, 64),
    };
  });

  // 金句防幻觉核验：必须命中 msgById 才保留，强制使用真实发言人与时间
  const usedMsgIds = new Set();
  const quotes = [];
  const rawQuotes = Array.isArray(parsed.quotes) ? parsed.quotes : [];

  for (const q of rawQuotes) {
    if (!q || typeof q !== 'object') continue;
    const normId = String(q.msgId ?? '').replace(/[\[\]\s]/g, '').toUpperCase();
    const matchKey = /^M\d+$/.test(normId) ? normId : (/^\d+$/.test(normId) ? `M${normId}` : '');
    if (!matchKey || usedMsgIds.has(matchKey)) continue;
    const src = msgById[matchKey];
    if (!src) continue;
    usedMsgIds.add(matchKey);

    const candidate = String(q.text ?? '').replace(/\s+/g, ' ').trim();
    const realText = String(src.text ?? '').replace(/\s+/g, ' ').trim();
    // 只有当模型截取的片段确实是原话的子串（>=4 字）时才采用截取版，否则强制回退原话
    const verifiedText = (candidate.length >= 4 && realText.includes(candidate))
      ? candidate
      : (realText.length > 96 ? `${realText.slice(0, 96)}…` : realText);

    quotes.push({
      msgId: matchKey,
      userId: src.userId,
      senderName: src.senderName,
      timeStr: src.timeStr,
      text: verifiedText,
      comment: clip(q.comment || '这一句放进昨日语录里刚刚好。', 56),
    });

    if (quotes.length >= maxQuotes) break;
  }

  return { lead, topics, members, quotes };
}
