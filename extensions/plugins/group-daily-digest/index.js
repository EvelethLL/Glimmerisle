// 群聊每日日报（group-daily-digest）—— Glimmerisle 原生插件。
//
// 设计要点：
// - 触发模式 A：每天凌晨（默认 00:15，带开机 45s 补跑与 30 分钟巡检）静默预生成各群昨日日报并缓存；
//   默认不打扰群聊，有人问起时 1 秒秒发长图；想给某群开定时早报可在设置里填 autoSendGroups。
// - 主题同步模式 A：读取 Glimmerisle 实时主题（ui.theme + ui.uikit[mode]）；切换主题后下次要图
//   仅从本地缓存 JSON 毫秒/1秒级重绘 PNG，零重复模型调用。
// - 后端模型：通过 ctx.capability('llm.client').complete({ messages, signal }) 自动走「后台扩展」槽位。
// - 双平台：QQ 群（group:*）与 Telegram 群（tg:group:*）各自独立统计、隔离缓存、独立出图。

import fs from 'node:fs';
import path from 'node:path';
import { resolveDataDir, readGlimmerisleTheme, resolveModelSelection } from './theme.js';
import {
  dayKeyOf,
  shiftDayKey,
  isGroupChatKey,
  parseIdList,
  matchesGroupSelector,
  formatPlatformGroupLabel,
  discoverConnectedGroups,
  collectDayData,
} from './collector.js';
import { buildAnalysisMessages, parseAndValidateAnalysis } from './analyzer.js';
import { renderDigestHtml, TEMPLATE_VERSION } from './template.js';
import { fetchAvatars, renderHtmlToPng } from './renderer.js';

const PLUGIN_ID = 'group-daily-digest';
const LOG_TAG = '群聊日报';

const DEFAULTS = {
  enabled: true,
  pregenHour: 0,
  pregenMinute: 15,
  catchUpEnabled: true,
  autoSendGroups: '',
  autoSendHour: 8,
  autoSendMinute: 30,
  minMessages: 25,
  maxTopics: 5,
  minActiveMembers: 5,
  maxQuotes: 5,
  excludeUserIds: '',
  onlyGroups: '',
  includeTelegram: true,
  forceRefreshCooldownMinutes: 10,
  keepDays: 30,
  browserPath: '',
  personaHint: '',
  modelProvider: '',
  modelName: '',
};

let TOOL_WAIT_MS = 20000;
export function _setToolWaitMsForTest(ms) {
  TOOL_WAIT_MS = Math.max(20, Number(ms) || 20000);
}

let ctxRef = null;
let log = () => {};
let warn = () => {};
let timers = [];
const inFlight = new Map();       // `${chatKey}|${dayKey}` -> Promise
const pendingAutoPush = new Set(); // `${chatKey}|${dayKey}` 防止多人重复追问时重复自动补发
const lastForceAt = new Map();    // `${chatKey}|${dayKey}` -> timestamp
const groupNameCache = new Map(); // chatKey -> { name, ts }
const autoSentDays = new Set();   // `${chatKey}|${dayKey}`

function settings() {
  let raw = {};
  try {
    raw = (ctxRef?.config && typeof ctxRef.config.all === 'function' ? ctxRef.config.all() : null) || {};
  } catch {
    raw = {};
  }
  return { ...DEFAULTS, ...raw };
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function safeKeyDir(chatKey) {
  return String(chatKey || '').replace(/[^A-Za-z0-9_-]/g, '_');
}

function storageRoot() {
  const dir = ctxRef?.storage?.dir ? String(ctxRef.storage.dir) : '';
  return dir ? path.join(dir, 'digests') : path.join(resolveDataDir(), 'plugins', PLUGIN_ID, 'digests');
}

function cachePaths(chatKey, dayKey) {
  const dir = path.join(storageRoot(), safeKeyDir(chatKey));
  return {
    dir,
    jsonPath: path.join(dir, `${dayKey}.json`),
    pngPath: path.join(dir, `${dayKey}.png`),
  };
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function pruneOldDigests(keepDays = 30) {
  const days = Math.max(3, Math.min(365, Math.round(Number(keepDays) || 30)));
  const cutoff = shiftDayKey(dayKeyOf(), -days);
  const root = storageRoot();
  if (!fs.existsSync(root)) return;
  try {
    for (const sub of fs.readdirSync(root)) {
      const subDir = path.join(root, sub);
      let stat;
      try { stat = fs.statSync(subDir); } catch { continue; }
      if (!stat.isDirectory()) continue;
      for (const file of fs.readdirSync(subDir)) {
        const m = /^(\d{4}-\d{2}-\d{2})\.(?:json|png)$/.exec(file);
        if (m && m[1] < cutoff) {
          try { fs.unlinkSync(path.join(subDir, file)); } catch { /* ignore */ }
        }
      }
    }
  } catch {
    // ignore cleanup failure
  }
}

async function resolveGroupName(chatKey) {
  const cached = groupNameCache.get(chatKey);
  if (cached && (Date.now() - cached.ts) < 6 * 3600000 && cached.name) {
    return cached.name;
  }
  let name = '';
  try {
    if (String(chatKey).startsWith('group:') && ctxRef?.hasCapability?.('transport.actions')) {
      const actions = await ctxRef.capability('transport.actions');
      if (actions?.getGroupName) {
        const res = await actions.getGroupName(String(chatKey).slice('group:'.length));
        if (typeof res === 'string') name = res.trim();
        else if (res && typeof res.name === 'string') name = res.name.trim();
      } else if (actions?.getChatInfo) {
        const info = await actions.getChatInfo(chatKey);
        if (typeof info?.name === 'string') name = info.name.trim();
        else if (typeof info?.group_name === 'string') name = info.group_name.trim();
      }
    } else if (String(chatKey).startsWith('tg:group:') && ctxRef?.hasCapability?.('transport.actions')) {
      const actions = await ctxRef.capability('transport.actions');
      if (actions?.getChatInfo) {
        const info = await actions.getChatInfo(chatKey);
        if (typeof info?.name === 'string') name = info.name.trim();
        else if (typeof info?.title === 'string') name = info.title.trim();
      }
    }
  } catch {
    // graceful fallback
  }
  const finalName = formatPlatformGroupLabel(chatKey, name);
  if (name) groupNameCache.set(chatKey, { name: finalName, ts: Date.now() });
  return finalName;
}

async function callBackendLlm(messages, signal, overrides = null) {
  if (!ctxRef?.hasCapability?.('llm.client')) {
    throw new Error('宿主模型能力不可用（llm.client）');
  }
  const llm = await ctxRef.capability('llm.client');
  // 默认不传 overrides：自动走 Glimmerisle「后台扩展」槽位；若插件设置了独立模型则显式覆盖。
  const payload = { messages, signal: signal || ctxRef.lifecycle?.signal };
  if (overrides && Object.keys(overrides).length > 0) payload.overrides = overrides;
  const res = await llm.complete(payload);
  const raw = res?.message?.content;
  return Array.isArray(raw) ? raw.map((x) => x?.text ?? '').join('') : String(raw ?? '');
}

async function renderRecordToPng({ record, theme, pngPath, browserPath, dataDir = '', signal }) {
  const httpFetch = ctxRef?.http?.fetch ? (url, opts) => ctxRef.http.fetch(url, opts) : null;
  const avatars = await fetchAvatars({
    members: record.analysis?.members || [],
    quotes: record.analysis?.quotes || [],
    chatKey: record.chatKey,
    httpFetch,
    dataDir,
    signal,
  });

  const html = renderDigestHtml({
    groupName: record.groupName,
    chatKey: record.chatKey,
    dayKey: record.dayKey,
    stats: record.stats,
    analysis: record.analysis,
    theme,
    avatars,
    models: record.models || null,
  });

  return renderHtmlToPng({
    html,
    outputPath: pngPath,
    browserPath,
    width: 760,
    preferredDpr: 2,
    signal,
  });
}

async function sendDigestImage(chatKey, pngPath, preferredSend = null, signal = null) {
  const dataUrl = `data:image/png;base64,${fs.readFileSync(pngPath).toString('base64')}`;
  if (preferredSend?.sendImage) {
    const receipt = await preferredSend.sendImage(chatKey, { file: pngPath, dataUrl }, { signal });
    const ok = receipt?.ok === true || (Array.isArray(receipt?.sent) && receipt.sent.length > 0);
    return { ok, error: ok ? '' : (receipt?.failed?.[0]?.error ?? '图片发送未确认') };
  }
  if (ctxRef?.hasCapability?.('core.send')) {
    const coreSend = await ctxRef.capability('core.send');
    if (coreSend?.sendImage) {
      const receipt = await coreSend.sendImage(chatKey, { file: pngPath, dataUrl }, { signal });
      const ok = receipt?.ok === true || (Array.isArray(receipt?.sent) && receipt.sent.length > 0);
      return { ok, error: ok ? '' : (receipt?.failed?.[0]?.error ?? '图片发送未确认') };
    }
  }
  if (typeof ctxRef?.send === 'function') {
    await ctxRef.send(chatKey, [{ type: 'image', file: pngPath, dataUrl }], { signal });
    return { ok: true, error: '' };
  }
  return { ok: false, error: '当前环境没有图片发送通道' };
}

async function sendDigestText(chatKey, text, signal = null) {
  try {
    if (ctxRef?.hasCapability?.('core.send')) {
      const coreSend = await ctxRef.capability('core.send');
      if (coreSend?.sendTextBatch) {
        await coreSend.sendTextBatch(chatKey, [text], { signal });
        return true;
      }
    }
    if (typeof ctxRef?.send === 'function') {
      await ctxRef.send(chatKey, [{ type: 'text', text }], { signal });
      return true;
    }
  } catch (err) {
    warn(`补发文字消息失败（${chatKey}）：${err?.message ?? err}`);
  }
  return false;
}

function normalizeTargetDay(rawDate) {
  const s = String(rawDate ?? '').trim().toLowerCase();
  const today = dayKeyOf();
  if (!s || s === 'yesterday' || s === '昨天' || s === '昨日') return shiftDayKey(today, -1);
  if (s === 'today' || s === '今天' || s === '今日') return today;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  return shiftDayKey(today, -1);
}

/**
 * 确保某群某日的日报就绪：
 * - 命中缓存且主题签名一致 → 0 耗时、0 模型调用直接返回 PNG。
 * - 命中缓存但用户切换了 Glimmerisle 主题（模式 A）→ 仅重绘 PNG（0 模型调用）。
 * - 昨日消息低于门槛 → 返回 status: 'quiet'，不出图。
 */
export async function ensureDigest({
  chatKey,
  dayKey,
  forceRefresh = false,
  reason = 'request',
  signal,
  overrideGroupName = '',
  overrideDataDir = '',
} = {}) {
  const targetChat = String(chatKey || '').trim();
  if (!isGroupChatKey(targetChat)) {
    return { ok: false, error: '群聊日报仅支持 QQ 群或 Telegram 群' };
  }
  const targetDay = normalizeTargetDay(dayKey);
  const flightKey = `${targetChat}|${targetDay}`;

  if (inFlight.has(flightKey)) {
    return inFlight.get(flightKey);
  }

  const job = (async () => {
    const s = settings();
    const dataDir = overrideDataDir || resolveDataDir(ctxRef?.storage?.dir || '');
    const theme = readGlimmerisleTheme(dataDir);
    const modelSel = resolveModelSelection(dataDir, s);
    const { jsonPath, pngPath } = cachePaths(targetChat, targetDay);
    const existing = readJsonSafe(jsonPath);

    // 1) 缓存命中（非强制刷新）
    if (!forceRefresh && existing && existing.chatKey === targetChat && existing.dayKey === targetDay) {
      if (existing.status === 'quiet') {
        return { ok: true, status: 'quiet', cached: true, reRendered: false, record: existing };
      }
      if (existing.status === 'ready' && existing.analysis && existing.stats) {
        const pngExists = fs.existsSync(pngPath);
        const needsModelBackfill = (!existing.models?.extModelDisplay && Boolean(modelSel.extModelDisplay))
          || (!existing.models?.mainModelDisplay && Boolean(modelSel.mainModelDisplay));
        const needsTemplateUpdate = existing.templateVersion !== TEMPLATE_VERSION;
        if (pngExists && existing.themeSignature === theme.signature && !needsModelBackfill && !needsTemplateUpdate) {
          return { ok: true, status: 'ready', cached: true, reRendered: false, pngPath, record: existing };
        }
        // 主题切换、模板升级或 PNG 丢失 → 零模型调用 instant 重绘
        existing.models = {
          mainModelDisplay: modelSel.mainModelDisplay || existing.models?.mainModelDisplay || '',
          extModelDisplay: existing.models?.extModelDisplay || modelSel.extModelDisplay || '',
        };
        existing.templateVersion = TEMPLATE_VERSION;
        log(`主题/模板更新或图片缺失，正在按当前「${theme.mode === 'dark' ? '夜色' : '昼色'}」主题重绘 ${targetChat} ${targetDay}`);
        const renderInfo = await renderRecordToPng({
          record: existing,
          theme,
          pngPath,
          browserPath: s.browserPath,
          dataDir,
          signal,
        });
        existing.themeSignature = theme.signature;
        existing.themeMode = theme.mode;
        existing.renderedAt = Date.now();
        existing.renderInfo = renderInfo;
        writeJsonAtomic(jsonPath, existing);
        return { ok: true, status: 'ready', cached: true, reRendered: true, pngPath, renderInfo, record: existing };
      }
    }

    // 2) 重新采集精确统计与对话稿
    const collected = collectDayData({ dataDir, chatKey: targetChat, dayKey: targetDay, settings: s });
    if (!collected.ok) {
      return { ok: false, error: collected.error };
    }

    const groupName = overrideGroupName || await resolveGroupName(targetChat);

    // 3) 安静日门槛判定
    if (collected.stats.isQuiet) {
      const quietRecord = {
        status: 'quiet',
        chatKey: targetChat,
        groupName,
        dayKey: targetDay,
        stats: {
          totalMessages: collected.stats.totalMessages,
          activeMemberCount: collected.stats.activeMemberCount,
          minMessages: collected.stats.minMessages,
        },
        generatedAt: Date.now(),
        reason,
      };
      // 仅对过去的完整日期缓存 quiet；当天（today）不永久写死 quiet
      if (targetDay !== dayKeyOf()) {
        writeJsonAtomic(jsonPath, quietRecord);
      }
      log(`${groupName}（${targetDay}）仅 ${collected.stats.totalMessages} 条有效消息，低于门槛 ${collected.stats.minMessages} 条，跳过出图`);
      return { ok: true, status: 'quiet', cached: false, reRendered: false, record: quietRecord };
    }

    // 4) 调用后台模型做结构化分析 + 严格核验金句与人数
    const messages = buildAnalysisMessages({
      groupName,
      dayKey: targetDay,
      stats: collected.stats,
      transcript: collected.transcript,
      settings: s,
    });
    const modeLabel = modelSel.source === 'plugin-override' ? '插件独立模型' : '后台扩展模型';
    log(`开始分析 ${groupName}（${targetDay}），使用${modeLabel}：${modelSel.extModelDisplay || modelSel.extModelRaw || '默认'}${modelSel.extProviderLabel ? `（渠道：${modelSel.extProviderLabel}）` : ''}`);
    const rawReply = await callBackendLlm(messages, signal, modelSel.overrides);
    const analysis = parseAndValidateAnalysis(rawReply, {
      stats: collected.stats,
      msgById: collected.msgById,
      settings: s,
    });

    const record = {
      status: 'ready',
      chatKey: targetChat,
      groupName,
      dayKey: targetDay,
      stats: collected.stats,
      analysis,
      models: {
        mainModelDisplay: modelSel.mainModelDisplay,
        extModelDisplay: modelSel.extModelDisplay,
      },
      modelSource: modelSel.source,
      templateVersion: TEMPLATE_VERSION,
      themeSignature: '',
      themeMode: theme.mode,
      generatedAt: Date.now(),
      renderedAt: 0,
      reason,
    };

    // 先落盘模型分析结果：即便后续无头渲染偶发失败，重试也能零模型调用直接补画 PNG。
    writeJsonAtomic(jsonPath, record);

    const renderInfo = await renderRecordToPng({
      record,
      theme,
      pngPath,
      browserPath: s.browserPath,
      dataDir,
      signal,
    });
    record.themeSignature = theme.signature;
    record.themeMode = theme.mode;
    record.renderedAt = Date.now();
    record.renderInfo = renderInfo;
    writeJsonAtomic(jsonPath, record);
    log(`已生成 ${groupName}（${targetDay}）日报：${renderInfo.pixelWidth}x${renderInfo.pixelHeight}px（${Math.round(renderInfo.bytes / 1024)}KB）｜拓展模型：${modelSel.extModelDisplay || modelSel.extModelRaw}`);

    return { ok: true, status: 'ready', cached: false, reRendered: false, pngPath, renderInfo, record };
  })();

  inFlight.set(flightKey, job);
  try {
    return await job;
  } finally {
    inFlight.delete(flightKey);
  }
}

async function runBatchPregen(reason = 'daily') {
  const s = settings();
  if (s.enabled === false) return;
  const dataDir = resolveDataDir(ctxRef?.storage?.dir || '');
  const yesterday = shiftDayKey(dayKeyOf(), -1);
  const groups = discoverConnectedGroups(dataDir, s);
  if (groups.length === 0) return;

  for (const chatKey of groups) {
    if (ctxRef?.lifecycle?.signal?.aborted) break;
    const { jsonPath, pngPath } = cachePaths(chatKey, yesterday);
    const cached = readJsonSafe(jsonPath);
    if (cached?.status === 'quiet') continue;
    if (cached?.status === 'ready' && fs.existsSync(pngPath)) continue;
    try {
      await ensureDigest({ chatKey, dayKey: yesterday, reason });
    } catch (err) {
      warn(`预生成失败（${chatKey} ${yesterday}，${reason}）：${err?.message ?? err}`);
    }
  }
  pruneOldDigests(s.keepDays);
}

async function runAutoSendTick() {
  const s = settings();
  if (s.enabled === false) return;
  const autoList = parseIdList(s.autoSendGroups);
  if (autoList.length === 0) return;

  const dataDir = resolveDataDir(ctxRef?.storage?.dir || '');
  const yesterday = shiftDayKey(dayKeyOf(), -1);
  const groups = discoverConnectedGroups(dataDir, s).filter((ck) => matchesGroupSelector(ck, autoList));

  for (const chatKey of groups) {
    if (ctxRef?.lifecycle?.signal?.aborted) break;
    const sentKey = `${chatKey}|${yesterday}`;
    if (autoSentDays.has(sentKey)) continue;
    try {
      const result = await ensureDigest({ chatKey, dayKey: yesterday, reason: 'auto-send' });
      if (!result.ok || result.status !== 'ready') {
        autoSentDays.add(sentKey);
        continue;
      }
      const dataUrl = `data:image/png;base64,${fs.readFileSync(result.pngPath).toString('base64')}`;
      if (typeof ctxRef?.send === 'function') {
        await ctxRef.send(chatKey, [
          { type: 'text', text: `早安呀，昨日（${yesterday}）的群聊日报整理好啦：` },
          { type: 'image', file: result.pngPath, dataUrl },
        ], { signal: ctxRef.lifecycle?.signal });
      }
      autoSentDays.add(sentKey);
      log(`已定时发送早报：${chatKey} ${yesterday}`);
    } catch (err) {
      warn(`自动发送早报失败（${chatKey} ${yesterday}）：${err?.message ?? err}`);
    }
  }
}

function stopTimers() {
  for (const t of timers) {
    try { t?.stop?.(); } catch { /* ignore */ }
  }
  timers = [];
}

function scheduleAll() {
  stopTimers();
  const s = settings();
  if (s.enabled === false) {
    log('群聊每日日报已关闭，不排定时任务');
    return;
  }
  if (!ctxRef?.scheduler) return;

  const ph = Math.min(23, Math.max(0, Math.round(Number(s.pregenHour) || 0)));
  const pm = Math.min(59, Math.max(0, Math.round(Number(s.pregenMinute) || 0)));
  try {
    timers.push(ctxRef.scheduler.at(`${pad2(ph)}:${pad2(pm)}`, () => runBatchPregen('daily'), { name: 'group-daily-digest-pregen' }));
    log(`已安排每天 ${pad2(ph)}:${pad2(pm)} 静默预生成昨日各群日报`);
  } catch (err) {
    warn(`预生成定时器注册失败：${err?.message ?? err}`);
  }

  if (s.catchUpEnabled !== false) {
    try {
      timers.push(ctxRef.scheduler.at(new Date(Date.now() + 45000), () => runBatchPregen('startup'), { name: 'group-daily-digest-startup' }));
      timers.push(ctxRef.scheduler.every(30 * 60000, () => runBatchPregen('watch'), { name: 'group-daily-digest-watch' }));
    } catch (err) {
      warn(`补跑巡检注册失败：${err?.message ?? err}`);
    }
  }

  if (parseIdList(s.autoSendGroups).length > 0) {
    const ah = Math.min(23, Math.max(0, Math.round(Number(s.autoSendHour) || 8)));
    const am = Math.min(59, Math.max(0, Math.round(Number(s.autoSendMinute) || 30)));
    try {
      timers.push(ctxRef.scheduler.at(`${pad2(ah)}:${pad2(am)}`, () => runAutoSendTick(), { name: 'group-daily-digest-autosend' }));
      log(`已为指定群安排每天 ${pad2(ah)}:${pad2(am)} 自动发送早报`);
    } catch (err) {
      warn(`自动早报定时器注册失败：${err?.message ?? err}`);
    }
  }
}

const TOOL_DAILY_DIGEST = {
  id: 'daily_digest',
  name: '群聊每日日报',
  description: '获取并发送当前群聊（QQ群或Telegram群）的每日聊天总结长图海报，包含24小时活跃柱状图、核心话题、5+位活跃群友的MBTI趣味印象及核验过的原话金句。默认发送昨日已预生成的缓存长图（切换主题后自动毫秒/1秒级重绘新配色）。',
  category: 'query',
  icon: '📰',
  params: {
    type: 'object',
    properties: {
      date: {
        type: 'string',
        description: '可选。默认 "yesterday"（昨日）；也可填 "today" 或 "YYYY-MM-DD"。',
      },
      forceRefresh: {
        type: 'boolean',
        description: '可选。仅在用户明确要求「重新总结/刷新日报」时设为 true，有冷却时间防重复消耗。',
      },
    },
    additionalProperties: false,
  },
  async execute(args = {}, execution = {}) {
    execution?.signal?.throwIfAborted?.();
    const s = settings();
    if (s.enabled === false) {
      return { sent: false, disabled: true, note: '群聊每日日报功能目前未开启。' };
    }
    const chatKey = String(execution?.chatKey ?? '').trim();
    if (!isGroupChatKey(chatKey)) {
      return { sent: false, note: '群聊日报只能在 QQ 群或 Telegram 群里查看哦，每个群独立统计。' };
    }

    const dayKey = normalizeTargetDay(args.date);
    let forceRefresh = args.forceRefresh === true;
    const coolMin = Math.max(0, Number(s.forceRefreshCooldownMinutes) || 0);
    const coolKey = `${chatKey}|${dayKey}`;
    if (forceRefresh && coolMin > 0) {
      const last = lastForceAt.get(coolKey) || 0;
      if (Date.now() - last < coolMin * 60000) {
        forceRefresh = false;
      } else {
        lastForceAt.set(coolKey, Date.now());
      }
    }

    // 使用宿主生命周期 signal，而不是 execution.signal，防止工具 20s 提前返回后取消后台生成！
    const bgSignal = ctxRef?.lifecycle?.signal;
    const digestPromise = ensureDigest({
      chatKey,
      dayKey,
      forceRefresh,
      reason: 'tool',
      signal: bgSignal,
    });

    const PENDING_MARKER = Symbol('digest-pending');
    let waitTimer = null;
    let raced;
    try {
      raced = await Promise.race([
        digestPromise,
        new Promise((resolve) => {
          waitTimer = setTimeout(() => resolve(PENDING_MARKER), TOOL_WAIT_MS);
        }),
      ]);
    } catch (err) {
      if (waitTimer) clearTimeout(waitTimer);
      return {
        sent: false,
        error: String(err?.message ?? err),
        note: '生成群聊日报时出了点小状况，请用自然的话轻轻告诉群友稍后再试。',
      };
    }
    if (waitTimer) clearTimeout(waitTimer);

    // 超过 TOOL_WAIT_MS（默认 20s）仍未画完 → 避免撞上内核 30s 工具硬超时，先轻快回执，后台画完自动补发！
    if (raced === PENDING_MARKER) {
      const pushKey = `${chatKey}|${dayKey}`;
      if (!pendingAutoPush.has(pushKey)) {
        pendingAutoPush.add(pushKey);
        digestPromise.then(async (done) => {
          try {
            if (done?.ok && done.status === 'ready' && done.pngPath) {
              const pushRes = await sendDigestImage(chatKey, done.pngPath, null, bgSignal);
              if (pushRes.ok) {
                log(`后台完成并已自动补发日报：${chatKey} ${dayKey}`);
              } else {
                warn(`后台日报已完成，但自动补发失败（${chatKey} ${dayKey}）：${pushRes.error}`);
              }
            } else if (done?.ok && done.status === 'quiet') {
              await sendDigestText(chatKey, '昨天群里静悄悄的~', bgSignal);
            } else if (done && !done.ok) {
              warn(`后台日报生成失败（${chatKey} ${dayKey}）：${done.error}`);
            }
          } catch (err) {
            warn(`后台补发日报异常（${chatKey} ${dayKey}）：${err?.message ?? err}`);
          } finally {
            pendingAutoPush.delete(pushKey);
          }
        }).catch((err) => {
          pendingAutoPush.delete(pushKey);
          warn(`后台生成日报失败（${chatKey} ${dayKey}）：${err?.message ?? err}`);
        });
      }
      return {
        sent: false,
        pending: true,
        dayKey,
        note: '昨日小报正在后台整理和画图中，大概再等十几秒画好后会自动发到群里。请先用自然轻快的一句话告诉群友稍等一下~',
      };
    }

    const result = raced;
    if (!result.ok) {
      return { sent: false, error: result.error };
    }
    if (result.status === 'quiet') {
      return {
        sent: false,
        quiet: true,
        dayKey,
        totalMessages: result.record?.stats?.totalMessages ?? 0,
        note: '昨天群里静悄悄的~（消息少于门槛，未生成日报长图；请用自然温柔的语气回一句就好，别提技术细节。）',
      };
    }

    // 直接通过宿主发送通道把高清 PNG 长图发到当前群
    let sent = false;
    let sendError = '';
    try {
      const sendRes = await sendDigestImage(chatKey, result.pngPath, execution?.send, execution?.signal);
      sent = sendRes.ok;
      sendError = sendRes.error;
    } catch (err) {
      sendError = String(err?.message ?? err);
    }

    if (!sent) {
      return {
        sent: false,
        error: sendError,
        dayKey,
        note: '日报长图已经生成好了，但发图失败，请简短告知群友稍后重试。',
      };
    }

    const modeNote = result.reRendered
      ? '已按当前新主题重新绘好并发送'
      : (result.cached ? '已秒发昨日预生成日报' : '已现算生成并发送');
    return {
      sent: true,
      dayKey,
      cached: result.cached,
      reRendered: result.reRendered,
      totalMessages: result.record?.stats?.totalMessages ?? 0,
      note: `${modeNote}（${dayKey}，${result.record?.stats?.totalMessages ?? 0} 条消息）。配一句符合你人设的简短轻快话带过就好，不要长篇复述图片内容。`,
    };
  },
};

export default {
  setup(c) {
    ctxRef = c;
    log = (...a) => { try { c.log?.info?.(LOG_TAG, ...a); } catch { /* ignore */ } };
    warn = (...a) => { try { c.log?.warn?.(LOG_TAG, ...a); } catch { /* ignore */ } };

    try {
      c.registerTool(TOOL_DAILY_DIGEST);
    } catch (err) {
      warn(`注册工具失败：${err?.message ?? err}`);
    }

    try {
      c.prompt.add({
        priority: 50,
        content: [
          '【群聊每日日报】当群友在群里问「昨天聊了啥」「昨日总结」「发一下昨天的日报」「群聊日报」「今日总结」「重新生成日报」等时，调用 group-daily-digest__daily_digest 工具。',
          '· 默认不要传 forceRefresh（秒发缓存长图）；只有群友明确要求「重新总结/刷新」时才传 forceRefresh: true。',
          '· 若返回 pending: true，说明小报还在后台画图，画好后会自动发进群里；先轻松说一句「正在画啦，稍等一下就好~」。',
          '· 若返回 quiet: true，请轻松自然地回一句「昨天群里静悄悄的~」或类似口吻，别解释门槛数字。',
          '· 若返回 sent: true，图片已直接发到群里，你最多用一句符合人设的短话自然带过，不要把图片内容重新抄一遍。',
        ].join('\n'),
      });
    } catch (err) {
      warn(`注册提示词片段失败：${err?.message ?? err}`);
    }

    scheduleAll();
    c.config?.onChange?.(() => scheduleAll());
    c.lifecycle?.onStop?.(() => stopTimers());
  },
  dispose() {
    stopTimers();
  },
};
