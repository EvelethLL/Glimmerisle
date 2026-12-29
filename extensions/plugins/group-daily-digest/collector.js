import fs from 'node:fs';
import path from 'node:path';

const pad2 = (n) => String(n).padStart(2, '0');

export function dayKeyOf(ms = Date.now()) {
  const d = new Date(Number(ms));
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function shiftDayKey(dayKey, deltaDays = -1) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayKey || '').trim());
  const base = m
    ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0, 0)
    : new Date();
  base.setDate(base.getDate() + deltaDays);
  return dayKeyOf(base.getTime());
}

export function localDayBounds(dayKey) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayKey || '').trim());
  if (!m) {
    const now = new Date();
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).getTime();
    const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 0).getTime();
    return { start, end };
  }
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const d = Number(m[3]);
  const start = new Date(y, mo, d, 0, 0, 0, 0).getTime();
  const end = new Date(y, mo, d + 1, 0, 0, 0, 0).getTime();
  return { start, end };
}

export function isGroupChatKey(chatKey) {
  const s = String(chatKey || '').trim();
  return /^group:\d+$/.test(s) || /^tg:group:\d+$/.test(s);
}

export function chatKeyToMessageFile(chatKey) {
  const s = String(chatKey || '').trim();
  if (/^group:\d+$/.test(s)) return `group_${s.slice('group:'.length)}.json`;
  if (/^tg:group:\d+$/.test(s)) return `tg_group_${s.slice('tg:group:'.length)}.json`;
  return null;
}

export function parseIdList(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x || '').trim()).filter(Boolean);
  }
  return String(raw)
    .split(/[\s,，;；]+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

export function matchesGroupSelector(chatKey, selectors) {
  if (!selectors || selectors.length === 0) return false;
  const ck = String(chatKey || '').trim();
  const bareId = ck.replace(/^(?:tg:)?group:/, '');
  return selectors.some((sel) => sel === ck || sel === bareId);
}

export function formatPlatformGroupLabel(chatKey, groupName = '') {
  const cleanName = String(groupName || '').trim();
  if (cleanName) return cleanName;
  if (String(chatKey).startsWith('tg:group:')) {
    return `Telegram 群 ${String(chatKey).slice('tg:group:'.length)}`;
  }
  return `QQ 群 ${String(chatKey).replace(/^group:/, '')}`;
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 发现 Glimmerisle 当前接入的全部群聊（QQ 群 + Telegram 群），绝不读未接入或私聊。
 * @param {string} dataDir
 * @param {Record<string, any>} settings
 * @returns {string[]}
 */
export function discoverConnectedGroups(dataDir, settings = {}) {
  const cfg = readJsonSafe(path.join(dataDir, 'config.json')) || {};
  const msgDir = path.join(dataDir, 'messages');
  const includeTelegram = settings.includeTelegram !== false;
  const onlyList = parseIdList(settings.onlyGroups);

  const allowQq = new Set(parseIdList(cfg.allow?.groups));
  const denyQq = new Set(parseIdList(cfg.deny?.groups));
  const allowAllQq = cfg.allowAllWhenEmpty === true && allowQq.size === 0;

  const tg = cfg.telegram && typeof cfg.telegram === 'object' ? cfg.telegram : {};
  const tgEnabled = includeTelegram && tg.enabled !== false;
  const allowTg = new Set(parseIdList(tg.allowGroups));
  const denyTg = new Set(parseIdList(tg.denyGroups));
  const allowAllTg = tg.allowAllGroups === true && allowTg.size === 0;

  const result = new Set();

  for (const id of allowQq) {
    if (/^\d+$/.test(id) && !denyQq.has(id)) result.add(`group:${id}`);
  }
  if (tgEnabled) {
    for (const id of allowTg) {
      if (/^\d+$/.test(id) && !denyTg.has(id)) result.add(`tg:group:${id}`);
    }
  }

  if (allowAllQq || (tgEnabled && allowAllTg)) {
    try {
      for (const file of fs.readdirSync(msgDir)) {
        const qqM = /^group_(\d+)\.json$/.exec(file);
        if (qqM && allowAllQq && !denyQq.has(qqM[1])) result.add(`group:${qqM[1]}`);
        const tgM = /^tg_group_(\d+)\.json$/.exec(file);
        if (tgM && tgEnabled && allowAllTg && !denyTg.has(tgM[1])) result.add(`tg:group:${tgM[1]}`);
      }
    } catch {
      // ignore missing messages dir
    }
  }

  const list = [...result].filter((ck) => {
    const file = chatKeyToMessageFile(ck);
    if (!file) return false;
    if (onlyList.length > 0 && !matchesGroupSelector(ck, onlyList)) return false;
    return fs.existsSync(path.join(msgDir, file));
  });

  return list.sort();
}

function normalizeMessageText(msg) {
  let text = String(msg?.text ?? '').replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();
  if (!text && Array.isArray(msg?.media) && msg.media.length > 0) {
    const types = [...new Set(msg.media.map((x) => {
      const t = String(x?.type || '').toLowerCase();
      if (t === 'image' || t === 'photo') return '图片';
      if (t === 'sticker' || t === 'face') return '表情';
      if (t === 'video') return '视频';
      if (t === 'record' || t === 'voice' || t === 'audio') return '语音';
      return '媒体';
    }))];
    text = `[${types.join('/')}]`;
  }
  return text;
}

function isPlaceholderOnly(text) {
  if (!text) return true;
  return /^(?:\[(?:图片|表情|动画表情|视频|语音|媒体|转发|文件)(?:\/[^\]]*)?\][\s,，]*)+$/.test(text.trim());
}

function hasSubstanceForQuote(text) {
  if (!text || isPlaceholderOnly(text)) return false;
  const stripped = text.replace(/\[(?:图片|表情|动画表情|视频|语音|媒体|回复[^\]]*)\]/g, '').trim();
  return stripped.length >= 4 && !/^@[^\s]+$/.test(stripped);
}

function formatHHMM(ts) {
  const d = new Date(Number(ts));
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * 采集某个群某一日的精确统计指标、对话稿与原话核验表。
 * 严格按群隔离、排除机器人自身与配置排除的账号。
 */
export function collectDayData({ dataDir, chatKey, dayKey, settings = {} }) {
  const fileName = chatKeyToMessageFile(chatKey);
  if (!fileName) {
    return { ok: false, error: `不支持的群聊标识：${chatKey}` };
  }
  const filePath = path.join(dataDir, 'messages', fileName);
  const raw = readJsonSafe(filePath);
  const allMessages = Array.isArray(raw?.messages) ? raw.messages : [];
  const { start, end } = localDayBounds(dayKey);
  const excludeSet = new Set(parseIdList(settings.excludeUserIds));
  const minMessages = Math.max(5, Math.round(Number(settings.minMessages) || 25));
  const maxMembers = Math.max(5, Math.min(8, Math.round(Number(settings.minActiveMembers) || 5)));

  const hourlyCounts = new Array(24).fill(0);
  const memberMap = new Map();
  const validMsgs = [];
  const candidateForTranscript = [];

  for (const m of allMessages) {
    if (!m || typeof m !== 'object') continue;
    const ts = Number(m.ts);
    if (!Number.isFinite(ts) || ts < start || ts >= end) continue;
    if (m.self === true) continue;
    const userId = String(m.senderId ?? '').trim();
    if (!userId || excludeSet.has(userId)) continue;
    if (m.isPoke === true && !String(m.text ?? '').trim()) continue;

    const text = normalizeMessageText(m);
    if (!text) continue;

    const hour = new Date(ts).getHours();
    hourlyCounts[hour] += 1;

    const senderName = String(m.senderName ?? '').trim() || `群友${userId.slice(-4)}`;
    let member = memberMap.get(userId);
    if (!member) {
      member = {
        userId,
        displayName: senderName,
        msgCount: 0,
        charCount: 0,
        hourly: new Array(24).fill(0),
        sampleLines: [],
      };
      memberMap.set(userId, member);
    } else if (senderName) {
      member.displayName = senderName;
    }

    member.msgCount += 1;
    const contentLen = isPlaceholderOnly(text) ? 0 : Math.min(200, text.length);
    member.charCount += contentLen;
    member.hourly[hour] += 1;
    if (hasSubstanceForQuote(text) && member.sampleLines.length < 5) {
      member.sampleLines.push(text.slice(0, 80));
    }

    const item = {
      mid: String(m.mid ?? m.id ?? ''),
      ts,
      hour,
      timeStr: formatHHMM(ts),
      userId,
      senderName: member.displayName,
      text,
      placeholder: isPlaceholderOnly(text),
    };
    validMsgs.push(item);
    if (!item.placeholder) candidateForTranscript.push(item);
  }

  validMsgs.sort((a, b) => a.ts - b.ts);
  candidateForTranscript.sort((a, b) => a.ts - b.ts);

  const totalMessages = validMsgs.length;
  const activeMemberCount = memberMap.size;

  let peakHour = 0;
  let peakHourCount = 0;
  for (let h = 0; h < 24; h++) {
    if (hourlyCounts[h] > peakHourCount) {
      peakHourCount = hourlyCounts[h];
      peakHour = h;
    }
  }

  const allMembers = [...memberMap.values()].sort((a, b) => {
    if (b.msgCount !== a.msgCount) return b.msgCount - a.msgCount;
    return b.charCount - a.charCount;
  });

  // 至少 5 人（实际不足 5 人则全部展示），最多 8 人
  const memberLimit = Math.min(Math.max(maxMembers, 5), Math.max(allMembers.length, 0), 8);
  const topMembers = allMembers.slice(0, memberLimit).map((m) => {
    let mp = 0;
    let mpc = 0;
    for (let h = 0; h < 24; h++) {
      if (m.hourly[h] > mpc) {
        mpc = m.hourly[h];
        mp = h;
      }
    }
    return {
      userId: m.userId,
      displayName: m.displayName,
      msgCount: m.msgCount,
      charCount: m.charCount,
      share: totalMessages > 0 ? Math.round((m.msgCount / totalMessages) * 100) : 0,
      peakHour: mp,
      sampleLines: m.sampleLines,
    };
  });

  const stats = {
    totalMessages,
    activeMemberCount,
    substantiveMessages: candidateForTranscript.length,
    hourlyCounts,
    peakHour,
    peakHourCount,
    topMembers,
    isQuiet: totalMessages < minMessages,
    minMessages,
  };

  // 构建带短编号 [M1]..[Mn] 的对话稿，超长时按小时均衡抽样，上限约 14000 字
  const MAX_TRANSCRIPT_CHARS = 14000;
  const deduped = [];
  for (const item of candidateForTranscript) {
    const prev = deduped[deduped.length - 1];
    if (prev && prev.userId === item.userId && prev.text === item.text && (item.ts - prev.ts) < 120000) {
      continue;
    }
    deduped.push(item);
  }

  let selected = deduped;
  const estimateLen = (arr) => arr.reduce((sum, x) => sum + x.senderName.length + x.text.length + 22, 0);
  if (estimateLen(selected) > MAX_TRANSCRIPT_CHARS) {
    const buckets = Array.from({ length: 24 }, () => []);
    for (const item of deduped) buckets[item.hour].push(item);
    const total = deduped.length;
    const targetCount = Math.max(120, Math.floor((MAX_TRANSCRIPT_CHARS / Math.max(1, estimateLen(deduped))) * total));
    const picked = [];
    for (let h = 0; h < 24; h++) {
      const b = buckets[h];
      if (!b.length) continue;
      const quota = Math.max(1, Math.round((b.length / total) * targetCount));
      if (b.length <= quota) {
        picked.push(...b);
      } else {
        const step = b.length / quota;
        for (let i = 0; i < quota; i++) picked.push(b[Math.floor(i * step)]);
      }
    }
    picked.sort((a, b) => a.ts - b.ts);
    selected = picked;
  }

  const msgById = {};
  const lines = [];
  let usedChars = 0;
  for (let i = 0; i < selected.length; i++) {
    const item = selected[i];
    const id = `M${i + 1}`;
    const safeText = item.text.length > 260 ? `${item.text.slice(0, 260)}…` : item.text;
    const line = `[${id} ${item.timeStr}] ${item.senderName}: ${safeText}`;
    if (usedChars + line.length > MAX_TRANSCRIPT_CHARS && lines.length >= 60) break;
    usedChars += line.length + 1;
    lines.push(line);
    msgById[id] = {
      id,
      mid: item.mid,
      ts: item.ts,
      timeStr: item.timeStr,
      userId: item.userId,
      senderName: item.senderName,
      text: item.text,
    };
  }

  return {
    ok: true,
    chatKey,
    dayKey,
    stats,
    transcript: lines.join('\n'),
    msgById,
    sourceFile: fileName,
  };
}
