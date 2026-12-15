// glimmerisle-room：Glimmerisle · 小屋（只读聚合生活/日记/认证/书架/守夜/表情，并持久保存小屋轻量布置）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LAYOUT_KEY = 'roomLayout';
const VALID_LIGHTINGS = new Set(['auto', 'day', 'dusk', 'starlight']);
const VALID_PALETTES = new Set(['washitsu', 'glimmer', 'warmwood']);
const VALID_WEATHERS = new Set(['auto', 'sunny', 'cloudy', 'rain', 'heavy_rain', 'snow']);
const MOVABLE_IDS = new Set([
  'main_desk',
  'bookshelf',
  'projector',
  'calendar',
  'gaming_desk',
  'wardrobe',
  'ergo_chair',
  'chabudai',
  'futon',
  'easel',
  'veranda_plants',
]);

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};
const VALID_IMAGE_EXTS = Object.keys(MIME_BY_EXT);

const BACKUP_LABELS = {
  config: '主配置（config.json）',
  plugins_her_life_kv: '她的生活存档',
  'plugins_her-life_kv': '她的生活存档',
  'plugins_memory-book_kv': '记忆簿与日记存档',
  plugins_soulmate_kv: '身份认证存档',
  'plugins_sticker-collector_kv': '表情收藏家存档',
  'plugins_voice-note_kv': '语音条存档',
};

function readJsonFileSafe(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const clean = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    return JSON.parse(clean);
  } catch {
    return null;
  }
}

function isInsideDir(rootDir, targetPath) {
  const rel = path.relative(rootDir, targetPath);
  return Boolean(rel && rel !== '.' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function dayKeyOf(ms = Date.now()) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function hhmmOf(ms) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function weekdayCnOf(ms) {
  return ['日', '一', '二', '三', '四', '五', '六'][new Date(ms).getDay()] || '';
}

function timeOfDayOf(ms) {
  const h = new Date(ms).getHours();
  if (h < 5) return '深夜';
  if (h < 9) return '清晨';
  if (h < 12) return '上午';
  if (h < 14) return '中午';
  if (h < 18) return '下午';
  if (h < 22) return '晚上';
  return '夜里';
}

function agoLabel(ts, now) {
  const diff = Math.max(0, Math.floor((now - ts) / 60000));
  if (diff < 1) return '刚刚';
  if (diff < 60) return `${diff} 分钟前`;
  const h = Math.floor(diff / 60);
  if (h < 24) return `${h} 小时前`;
  return `${Math.floor(h / 24)} 天前`;
}

function isPastTime(hhmmStr, now) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmmStr || '').trim());
  if (!m) return false;
  const d = new Date(now);
  const cur = d.getHours() * 60 + d.getMinutes();
  const target = Number(m[1]) * 60 + Number(m[2]);
  return Number.isFinite(target) && target <= cur;
}

function cap(text, maxLen = 200) {
  const s = String(text ?? '').trim();
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

function readHostConfigSafe(dataDir) {
  const cfg = readJsonFileSafe(path.join(dataDir, 'config.json'));
  return cfg && typeof cfg === 'object' ? cfg : {};
}

function classifyWeatherCondition(wRaw) {
  if (!wRaw) return { condition: 'sunny', rawText: '', hasThunder: false };
  const nowTxt = String(wRaw.now?.text || '').trim();
  const dayTxt = String(wRaw.today?.textDay || '').trim();
  const text = nowTxt || dayTxt;
  const hay = `${nowTxt} ${dayTxt} ${(Array.isArray(wRaw.warnings) ? wRaw.warnings.map((x) => `${x?.typeName || ''} ${x?.title || ''}`).join(' ') : '')}`;
  const hasThunder = /雷/.test(hay);
  let condition = 'sunny';
  if (/(雪|雨夹雪|冻雨|冰雹)/.test(hay)) condition = 'snow';
  else if (/(暴雨|大暴雨|特大暴雨|大雨|强降水|雷阵雨)/.test(hay)) condition = 'heavy_rain';
  else if (/(雨|阵雨|毛毛雨)/.test(hay)) condition = 'rain';
  else if (/(雾|霾)/.test(hay)) condition = 'fog';
  else if (/(大风|狂风|台风)/.test(hay)) condition = 'wind';
  else if (/(云|阴)/.test(hay)) condition = 'cloudy';
  return { condition, rawText: text, hasThunder };
}

function readLifeSnapshot(dataDir, cfg, now) {
  const kv = readJsonFileSafe(path.join(dataDir, 'plugins', 'her-life', 'kv.json'));
  const state = kv?.state && typeof kv.state === 'object' ? kv.state : null;
  const settings = cfg?.skills?.['her-life']?.settings && typeof cfg.skills['her-life'].settings === 'object'
    ? cfg.skills['her-life'].settings
    : {};
  const enabled = cfg?.skills?.['her-life']?.enabled !== false && settings.enabled !== false;

  if (!state) {
    return {
      available: false,
      enabled,
      dayKey: dayKeyOf(now),
      nowLabel: `${dayKeyOf(now).slice(5)} 星期${weekdayCnOf(now)} ${hhmmOf(now)}（${timeOfDayOf(now)}）`,
      asleep: false,
      awake: false,
      sleepText: '尚未生成生活记录',
      mood: '',
      ongoing: [],
      events: [],
      thought: '',
      thoughtAgo: '',
      lastProactive: null,
      recentLifeLog: [],
      ambient: null,
    };
  }

  const z = state.sleep && typeof state.sleep === 'object' ? state.sleep : {};
  const asleep = settings.sleepEnabled !== false && z.asleep === true;
  const awakeUntil = Number(z.awakeUntil) || 0;
  const wakeAt = Number(z.wakeAt) || 0;
  const awake = asleep && awakeUntil > now;
  const wakeRemainMin = asleep && wakeAt > now ? Math.ceil((wakeAt - now) / 60000) : 0;
  const awakeRemainMin = awakeUntil > now ? Math.ceil((awakeUntil - now) / 60000) : 0;
  const goodnightAt = Number(z.goodnightAt) || 0;
  const goodnightDelayMin = Math.max(0, Number(settings.goodnightDelayMin) || 10);

  let sleepText = '清醒中';
  if (settings.sleepEnabled === false) {
    sleepText = '睡眠状态机未启用';
  } else if (!asleep) {
    if (goodnightAt > 0 && now - goodnightAt < 3 * 3600 * 1000) {
      const rem = Math.max(0, Math.ceil((goodnightAt + goodnightDelayMin * 60000 - now) / 60000));
      sleepText = rem > 0 ? `醒着（已互道晚安，约 ${rem} 分钟后去睡）` : '醒着（准备睡啦）';
    } else {
      sleepText = '清醒在线';
    }
  } else if (awake) {
    sleepText = `半夜醒了一下（${awakeRemainMin} 分钟后接着睡）`;
  } else {
    sleepText = `睡着中（${hhmmOf(Number(z.since) || now)} 入睡 → 预计 ${hhmmOf(wakeAt || now)} 醒，约剩 ${wakeRemainMin} 分钟）`;
  }

  const todayKey = dayKeyOf(now);
  const plan = state.plan && state.plan.dayKey === todayKey ? state.plan : null;
  const events = Array.isArray(plan?.events)
    ? plan.events.map((ev) => ({
      time: String(ev?.time || ''),
      what: String(ev?.what || ''),
      detail: String(ev?.detail || ''),
      done: isPastTime(ev?.time, now),
    }))
    : [];

  const recentLifeLog = (Array.isArray(state.lifeLog) ? state.lifeLog : [])
    .slice(-6)
    .reverse()
    .map((item) => {
      if (typeof item === 'string') return item;
      const t = item?.at ? `${dayKeyOf(item.at).slice(5)} ${hhmmOf(item.at)} ` : (item?.dayKey ? `${String(item.dayKey).slice(5)} ` : '');
      return `${t}${item?.summary || item?.text || item?.what || ''}`.trim();
    })
    .filter(Boolean);

  const sent = state.sent && typeof state.sent === 'object' ? state.sent : {};
  const lastProactive = sent.lastProactiveAt
    ? {
      at: Number(sent.lastProactiveAt) || 0,
      ago: agoLabel(Number(sent.lastProactiveAt) || now, now),
      text: cap(sent.lastText || '', 80),
      dayCount: Number(sent.dayCount) || 0,
    }
    : null;

  let ambient = null;
  const cal = state.calendar && state.calendar.dayKey === todayKey ? state.calendar : null;
  const wRaw = state.weather && state.weather.ok === true
    && now - (Number(state.weather.fetchedAt) || 0) <= 12 * 3600 * 1000
    ? state.weather
    : null;
  if (cal || wRaw) {
    const cityWeather = wRaw
      ? [wRaw.cityName, wRaw.now?.text || wRaw.today?.textDay, wRaw.now?.temp !== '' && wRaw.now?.temp !== undefined ? `${wRaw.now.temp}°C` : '']
        .filter(Boolean).join(' · ')
      : '';
    const tempRange = wRaw && wRaw.today?.tempMin !== '' && wRaw.today?.tempMax !== ''
      ? `今日 ${wRaw.today.tempMin}~${wRaw.today.tempMax}°C${wRaw.tempDeltaText ? `（${wRaw.tempDeltaText}）` : ''}`
      : (wRaw?.tempDeltaText || '');
    const warnings = Array.isArray(wRaw?.warnings)
      ? wRaw.warnings.slice(0, 2).map((x) => (x?.typeName && x?.level ? `${x.typeName}${x.level}预警` : (x?.title || x?.typeName || ''))).filter(Boolean).join('、')
      : '';
    const wBrief = wRaw
      ? [wRaw.now?.text || wRaw.today?.textDay, wRaw.now?.temp !== '' && wRaw.now?.temp !== undefined ? `${wRaw.now.temp}°C` : '']
        .filter(Boolean).join(' ')
      : '';
    const wc = classifyWeatherCondition(wRaw);
    ambient = {
      calendarTag: cal ? String(cal.shortTag || cal.promptLine || '') : '',
      holidayLabel: cal ? String(cal.holidayLabel || '') : '',
      festival: cal ? String(cal.festival || '') : '',
      solarTerm: cal?.solarTerm?.current ? (cal.solarTerm.isToday ? `今日节气·${cal.solarTerm.current}` : `${cal.solarTerm.current}后第${cal.solarTerm.daysSince}天`) : '',
      weatherLine: cityWeather,
      weatherBrief: wBrief,
      weatherCondition: wc.condition,
      rawWeatherText: wc.rawText,
      hasThunder: wc.hasThunder,
      tempRange,
      warningText: warnings,
      updatedAgo: wRaw?.fetchedAt ? agoLabel(Number(wRaw.fetchedAt), now) : '',
    };
  }

  return {
    available: true,
    enabled,
    dayKey: todayKey,
    nowLabel: `${todayKey.slice(5)} 星期${weekdayCnOf(now)} ${hhmmOf(now)}（${timeOfDayOf(now)}）`,
    asleep,
    awake,
    sleepText,
    mood: String(plan?.mood || ''),
    ongoing: Array.isArray(plan?.ongoing) ? plan.ongoing.map((s) => String(s || '')).filter(Boolean) : [],
    events,
    thought: state.inner?.thought ? cap(state.inner.thought, 260) : '',
    thoughtAgo: state.inner?.at ? agoLabel(Number(state.inner.at), now) : '',
    lastProactive,
    recentLifeLog,
    ambient,
  };
}

function parseCertDateMs(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(str || '').trim());
  if (!m) return 0;
  const ts = new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00`).getTime();
  return Number.isFinite(ts) ? ts : 0;
}

function readCertSnapshot(dataDir, cfg, now) {
  const pluginEnabled = cfg?.skills?.soulmate?.enabled !== false;
  const settings = cfg?.skills?.soulmate?.settings && typeof cfg.skills.soulmate.settings === 'object'
    ? cfg.skills.soulmate.settings
    : {};
  const kv = readJsonFileSafe(path.join(dataDir, 'plugins', 'soulmate', 'kv.json'));
  const cert = kv?.cert && typeof kv.cert === 'object' ? kv.cert : null;
  const privacy = String(settings.statusPrivacy || 'no-vow');
  const hidden = privacy === 'hidden';

  if (!cert || !cert.partnerQq) {
    return {
      pluginActive: pluginEnabled,
      certified: false,
      hidden,
      privacy,
      title: '',
      since: 0,
      sinceDate: String(settings.certDate || ''),
      daysTogether: 0,
      vow: '',
    };
  }

  const since = Number(cert.certifiedAt) || parseCertDateMs(settings.certDate);
  const daysTogether = since > 0 ? Math.max(1, Math.floor((now - since) / 86400000) + 1) : 0;
  return {
    pluginActive: pluginEnabled,
    certified: true,
    hidden,
    privacy,
    title: hidden ? '' : String(cert.title || settings.defaultTitle || ''),
    since: hidden ? 0 : since,
    sinceDate: hidden || !since ? '' : dayKeyOf(since),
    daysTogether: hidden ? 0 : daysTogether,
    vow: hidden || privacy !== 'full' ? '' : String(cert.vow || ''),
  };
}

function readDiaryAndMemories(dataDir, cfg = null) {
  const mb = readJsonFileSafe(path.join(dataDir, 'plugins', 'memory-book', 'kv.json'));
  if (!mb || typeof mb !== 'object') {
    return {
      diary: { available: false, total: 0, latestDate: '', items: [] },
      memories: { available: false, totalStars: 0, stars: [], archivedCount: 0, archivedStars: [], starPolicy: {}, knowledgeCount: 0, knowledge: [] },
    };
  }

  const mbSet = cfg?.skills?.['memory-book']?.settings && typeof cfg.skills['memory-book'].settings === 'object'
    ? cfg.skills['memory-book'].settings : {};
  const decayEnabled = mbSet.starDecayEnabled !== false;
  const recentDays = Math.min(365, Math.max(1, Math.round(Number(mbSet.starDecayRecentDays) || 10)));
  const otherDays = Math.min(365, Math.max(1, Math.round(Number(mbSet.starDecayOtherDays) || 30)));
  const nowMs = Date.now();

  const chats = mb.db?.people?.chats && typeof mb.db.people.chats === 'object' ? mb.db.people.chats : {};
  const rawDiary = [];
  const rawStars = [];
  const rawArchivedStars = [];

  for (const [chatKey, chatObj] of Object.entries(chats)) {
    const members = chatObj?.members && typeof chatObj.members === 'object' ? chatObj.members : {};
    const isSelf = chatKey === '*self*';
    const chatType = isSelf ? '独白' : (chatKey.startsWith('private:') ? '私聊' : '群聊');
    for (const [memberKey, member] of Object.entries(members)) {
      const memberId = String(member?.id || memberKey || '');
      const who = String(member?.name || memberId || '未命名');
      const events = Array.isArray(member?.events) ? member.events : [];
      for (let i = 0; i < events.length; i += 1) {
        const e = events[i];
        if (!e || typeof e.text !== 'string' || !e.text.trim()) continue;
        if (isSelf && e.kind === '日记') {
          rawDiary.push(e);
        } else if (e.kind !== '日记' && (e.star === true || e.wasStar === true)) {
          const ts = Number(e.ts) || 0;
          const lastActiveTs = Number(e.lastActiveTs) || 0;
          const starLocked = Boolean(e.starLocked);
          const kind = String(e.kind || '记忆');
          let daysLeft = null;
          if (e.star === true && decayEnabled && !starLocked && kind !== '答应') {
            const limitDays = kind === '近况' ? recentDays : otherDays;
            const activeTs = Math.max(lastActiveTs, ts) || nowMs;
            daysLeft = Math.max(0, Math.ceil((activeTs + limitDays * 86400000 - nowMs) / 86400000));
          }
          const rec = {
            key: e.id ? String(e.id) : `${chatKey}|${memberKey}|${ts}|${i}`,
            id: String(e.id || ''),
            chatKey,
            memberId,
            ts,
            dateKey: ts > 0 ? dayKeyOf(ts) : '未知日期',
            lastActiveTs,
            who,
            chatType,
            kind,
            text: e.text.trim(),
            star: Boolean(e.star),
            starLocked,
            wasStar: Boolean(e.wasStar),
            demotedAt: Number(e.demotedAt) || 0,
            demoteReason: String(e.demoteReason || ''),
            daysLeft,
          };
          if (e.star === true) rawStars.push(rec);
          else rawArchivedStars.push(rec);
        }
      }
    }
  }

  rawDiary.sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0));
  const diaryItems = rawDiary.map((e, idx) => {
    const ts = Number(e.ts) || 0;
    const text = e.text.trim();
    const dateKey = ts > 0 ? dayKeyOf(ts) : '未知日期';
    const weekday = ts > 0 ? `星期${weekdayCnOf(ts)}` : '';
    return {
      id: `d_${ts}_${idx}`,
      ts,
      dateKey,
      dateLabel: ts > 0 ? `${dateKey.slice(5)} ${weekday}` : '未知日期',
      fullDate: ts > 0 ? `${dateKey} ${hhmmOf(ts)}` : '未知时间',
      text,
      preview: (text.split(/\r?\n/)[0] || text).slice(0, 56),
      chars: text.length,
      star: Boolean(e.star),
    };
  });

  rawStars.sort((a, b) => (Number(b.starLocked) - Number(a.starLocked))
    || (Math.max(b.lastActiveTs, b.ts) - Math.max(a.lastActiveTs, a.ts))
    || (b.ts - a.ts));
  rawArchivedStars.sort((a, b) => (Math.max(b.demotedAt, b.ts) - Math.max(a.demotedAt, a.ts)));

  const rawKnowledge = Array.isArray(mb.db?.knowledge?.items) ? mb.db.knowledge.items : [];
  const knowledge = [...rawKnowledge]
    .sort((a, b) => (Number(b?.ts) || 0) - (Number(a?.ts) || 0))
    .map((item) => ({
      id: String(item?.id || ''),
      question: String(item?.question || ''),
      answer: String(item?.answer || '').trim(),
      sources: Array.isArray(item?.sources) ? item.sources.filter((u) => typeof u === 'string' && u.trim()) : [],
      star: Boolean(item?.star),
      ts: Number(item?.ts) || 0,
      dateKey: Number(item?.ts) > 0 ? dayKeyOf(Number(item.ts)) : '',
    }));

  return {
    diary: {
      available: true,
      total: diaryItems.length,
      latestDate: diaryItems[0]?.dateKey || '',
      items: diaryItems,
    },
    memories: {
      available: true,
      totalStars: rawStars.length,
      stars: rawStars.slice(0, 80),
      archivedCount: rawArchivedStars.length,
      archivedStars: rawArchivedStars.slice(0, 80),
      starPolicy: {
        decayEnabled,
        recentDays,
        otherDays,
        lastTidyAt: Number(mb.db?.state?.lastStarTidyAt) || 0,
      },
      knowledgeCount: rawKnowledge.length,
      knowledge,
    },
  };
}

function classifyBook(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  if (ext === '.md') return 'Markdown 笔记';
  if (ext === '.txt') return '文本文档';
  if (ext === '.csv' || ext === '.xlsx' || ext === '.xls') return '表格资料';
  return '其他资料';
}

function readBooksSnapshot(dataDir) {
  const filesDir = path.join(dataDir, 'plugins', 'kb-library', 'files');
  try {
    const dirStat = fs.lstatSync(filesDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      return { available: false, total: 0, categories: [], items: [] };
    }
    const items = [];
    for (const fn of fs.readdirSync(filesDir).sort((a, b) => a.localeCompare(b, 'zh-CN'))) {
      if (fn.startsWith('.') || fn.startsWith('_把资料文件')) continue;
      const fp = path.join(filesDir, fn);
      let st;
      try { st = fs.lstatSync(fp); } catch { continue; }
      if (!st.isFile() || st.isSymbolicLink()) continue;
      const ext = path.extname(fn).toLowerCase();
      const title = ext ? fn.slice(0, -ext.length) : fn;
      items.push({
        name: fn,
        title,
        ext: ext.replace(/^\./, '').toUpperCase() || 'FILE',
        size: st.size,
        mtime: st.mtimeMs,
        category: classifyBook(fn),
      });
    }
    const catMap = new Map();
    for (const item of items) {
      catMap.set(item.category, (catMap.get(item.category) || 0) + 1);
    }
    const categories = [...catMap.entries()].map(([name, count]) => ({ name, count }));
    return { available: true, total: items.length, categories, items };
  } catch {
    return { available: false, total: 0, categories: [], items: [] };
  }
}

function readKeeperSnapshot(dataDir) {
  const keeperDir = path.join(dataDir, 'plugins', 'keeper');
  const kv = readJsonFileSafe(path.join(keeperDir, 'kv.json'));
  const st = kv?.state && typeof kv.state === 'object' ? kv.state : null;

  const pending = [];
  if (st?.pending && typeof st.pending === 'object') {
    for (const [sig, entry] of Object.entries(st.pending)) {
      if (!entry || typeof entry !== 'object') continue;
      pending.push({
        level: String(entry.level || 'warn'),
        src: String(entry.src || 'app'),
        count: Number(entry.count) || 1,
        firstAt: Number(entry.firstAt) || 0,
        lastAt: Number(entry.lastAt) || 0,
        sample: String(entry.sample || sig || '').slice(0, 240),
      });
    }
    pending.sort((a, b) => (b.lastAt - a.lastAt) || (b.count - a.count));
  }

  const backupGroups = [];
  let totalBackupFiles = 0;
  let totalBackupBytes = 0;
  const backupsRoot = path.join(keeperDir, 'backups');
  try {
    if (fs.existsSync(backupsRoot) && fs.lstatSync(backupsRoot).isDirectory()) {
      for (const name of fs.readdirSync(backupsRoot)) {
        const subPath = path.join(backupsRoot, name);
        let subStat;
        try { subStat = fs.lstatSync(subPath); } catch { continue; }
        if (!subStat.isDirectory() || subStat.isSymbolicLink()) continue;
        const files = [];
        let groupBytes = 0;
        for (const fn of fs.readdirSync(subPath)) {
          if (fn.startsWith('.')) continue;
          const fp = path.join(subPath, fn);
          let fst;
          try { fst = fs.lstatSync(fp); } catch { continue; }
          if (!fst.isFile() || fst.isSymbolicLink()) continue;
          groupBytes += fst.size;
          files.push({ name: fn, size: fst.size, mtime: fst.mtimeMs });
        }
        files.sort((a, b) => b.mtime - a.mtime);
        totalBackupFiles += files.length;
        totalBackupBytes += groupBytes;
        backupGroups.push({
          dir: name,
          label: BACKUP_LABELS[name] || name,
          count: files.length,
          totalBytes: groupBytes,
          latestName: files[0]?.name || '',
          latestAt: files[0]?.mtime || 0,
        });
      }
      backupGroups.sort((a, b) => (b.latestAt - a.latestAt) || a.dir.localeCompare(b.dir));
    }
  } catch { /* ignore */ }

  return {
    available: Boolean(st || backupGroups.length > 0),
    lastCheckAt: Number(st?.lastCheckAt) || 0,
    lastCheckResult: String(st?.lastCheckResult || ''),
    lastAlertAt: Number(st?.lastAlertAt) || 0,
    lastBackupAt: Number(st?.lastBackupAt) || 0,
    pending: pending.slice(0, 20),
    backupGroups,
    totalBackupFiles,
    totalBackupBytes,
  };
}

function isAiSticker(entry) {
  return Boolean(entry && typeof entry === 'object' && entry.id && entry.source === 'ai' && !entry.emojiId);
}

function resolveStickerFilePath(entry, imagesDir) {
  if (!entry || !imagesDir) return null;
  const candidates = [];
  if (typeof entry.localFile === 'string' && entry.localFile.trim()) {
    const raw = entry.localFile.trim();
    if (/^file:/i.test(raw)) {
      try {
        const p = fileURLToPath(raw);
        candidates.push(p, path.join(imagesDir, path.basename(p)));
      } catch { /* ignore */ }
    } else {
      candidates.push(raw, path.join(imagesDir, path.basename(raw)));
    }
  }
  const safeId = String(entry.id ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (safeId) {
    for (const ext of VALID_IMAGE_EXTS) candidates.push(path.join(imagesDir, `${safeId}${ext}`));
  }
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (!isInsideDir(imagesDir, resolved)) continue;
    try {
      const stat = fs.lstatSync(resolved);
      if (stat.isFile() && !stat.isSymbolicLink()) return resolved;
    } catch { /* next */ }
  }
  return null;
}

function readStickersMeta(dataDir, maxCount = 48) {
  const list = readJsonFileSafe(path.join(dataDir, 'stickers.json'));
  const entries = Array.isArray(list) ? list.filter(isAiSticker) : [];
  const collectorKv = readJsonFileSafe(path.join(dataDir, 'plugins', 'sticker-collector', 'kv.json'));
  const pinnedList = Array.isArray(collectorKv?.pinnedIds) ? collectorKv.pinnedIds.map((x) => String(x)) : [];
  const pinnedSet = new Set(pinnedList);
  const imagesDir = path.join(dataDir, 'sticker-images');

  const byId = new Map(entries.map((e) => [String(e.id), e]));
  const ordered = [];
  for (const pid of pinnedList) {
    if (byId.has(pid)) ordered.push(byId.get(pid));
  }
  for (const e of entries) {
    if (!pinnedSet.has(String(e.id))) ordered.push(e);
  }

  const limit = Math.max(4, Math.min(200, Number(maxCount) || 48));
  const items = ordered.slice(0, limit).map((e) => ({
    id: String(e.id),
    desc: String(e.desc || e.id),
    localNote: String(e.localNote || ''),
    useCount: Number(e.useCount) || 0,
    pinned: pinnedSet.has(String(e.id)),
    hasFile: Boolean(resolveStickerFilePath(e, imagesDir)),
  }));

  return {
    available: entries.length > 0,
    total: entries.length,
    pinnedCount: pinnedList.filter((id) => byId.has(id)).length,
    items,
  };
}

function readStickerImages(dataDir, ids) {
  const list = readJsonFileSafe(path.join(dataDir, 'stickers.json'));
  const entries = Array.isArray(list) ? list.filter(isAiSticker) : [];
  const byId = new Map(entries.map((e) => [String(e.id), e]));
  const imagesDir = path.join(dataDir, 'sticker-images');
  const wantIds = [...new Set((Array.isArray(ids) ? ids : []).map((x) => String(x || '').trim()).filter((id) => /^[a-zA-Z0-9_-]{1,64}$/.test(id)))].slice(0, 12);

  const images = [];
  let totalBytes = 0;
  let truncated = false;
  for (const id of wantIds) {
    const entry = byId.get(id);
    if (!entry) continue;
    const fp = resolveStickerFilePath(entry, imagesDir);
    if (!fp) continue;
    try {
      const buf = fs.readFileSync(fp);
      if (buf.length > 10 * 1024 * 1024) continue;
      if (images.length > 0 && totalBytes + buf.length > 10 * 1024 * 1024) {
        truncated = true;
        break;
      }
      totalBytes += buf.length;
      const ext = path.extname(fp).toLowerCase();
      const mime = MIME_BY_EXT[ext] || 'image/png';
      images.push({
        id,
        mime,
        bytes: buf.length,
        dataUrl: `data:${mime};base64,${buf.toString('base64')}`,
      });
    } catch { /* ignore unreadable file */ }
  }
  return { images, truncated };
}

function snapGrid(val, step = 0.25) {
  return Math.round(val / step) * step;
}

function clampCoord(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-4.96, Math.min(4.8, Math.round(n * 100) / 100));
}

function normalizeRotY(deg) {
  const n = Number(deg);
  if (!Number.isFinite(n)) return 0;
  const mod = ((Math.round(n / 90) * 90) % 360 + 360) % 360;
  return mod;
}

function sanitizeLayout(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  if (typeof raw.lighting === 'string' && VALID_LIGHTINGS.has(raw.lighting)) {
    out.lighting = raw.lighting;
  }
  if (typeof raw.palette === 'string' && VALID_PALETTES.has(raw.palette)) {
    out.palette = raw.palette;
  }
  if (typeof raw.weather === 'string' && VALID_WEATHERS.has(raw.weather)) {
    out.weather = raw.weather;
  }
  if (raw.items && typeof raw.items === 'object' && !Array.isArray(raw.items)) {
    const items = {};
    for (const [id, spec] of Object.entries(raw.items)) {
      if (!MOVABLE_IDS.has(id) || !spec || typeof spec !== 'object' || Array.isArray(spec)) continue;
      const clean = {};
      if (spec.x !== undefined) clean.x = clampCoord(spec.x);
      if (spec.z !== undefined) clean.z = clampCoord(spec.z);
      if (spec.rotY !== undefined) clean.rotY = normalizeRotY(spec.rotY);
      if (typeof spec.visible === 'boolean') clean.visible = spec.visible;
      if (Object.keys(clean).length > 0) items[id] = clean;
    }
    out.items = items;
  }
  if (Object.keys(out).length === 0) return null;
  out.updatedAt = Date.now();
  return out;
}

export default {
  async setup(ctx) {
    const log = (...a) => { try { ctx.log?.info?.('[glimmerisle-room]', ...a); } catch { /* ignore */ } };
    const warn = (...a) => { try { ctx.log?.warn?.('[glimmerisle-room]', ...a); } catch { /* ignore */ } };

    const resolveDataDir = () => {
      const ownDir = String(ctx.storage?.dir || '').trim();
      if (!ownDir) throw new Error('插件存储目录尚未就绪');
      return path.resolve(ownDir, '..', '..');
    };

    const getSettings = () => ({
      defaultLighting: VALID_LIGHTINGS.has(ctx.config.get('defaultLighting')) ? ctx.config.get('defaultLighting') : 'auto',
      defaultPalette: VALID_PALETTES.has(ctx.config.get('defaultPalette')) ? ctx.config.get('defaultPalette') : 'washitsu',
      maxStickersPreview: Math.max(4, Math.min(200, Number(ctx.config.get('maxStickersPreview')) || 48)),
    });

    ctx.registerTool({
      id: 'room',
      name: '小屋面板数据',
      category: 'utility',
      description: '供左侧 Glimmerisle 3D 小屋面板只读读取各模块状态、读写本地房间布置及管理笔记词条（聊天无需调用）。',
      scopes: ['fs.outsideNamespace'],
      params: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'snapshot', 'stickerImages', 'saveLayout', 'resetLayout',
              'updateKnowledge', 'deleteKnowledge',
              'starLock', 'starToggle', 'starUpdate', 'starDelete', 'starTidy',
            ],
            description: '动作类型',
          },
          ids: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 12,
            description: '需要加载图片预览的表情 id 列表',
          },
          layout: {
            type: 'object',
            description: '待保存的房间布置对象',
          },
          id: {
            type: 'string',
            maxLength: 64,
            description: '笔记词条或长期精华 id',
          },
          key: {
            type: 'string',
            maxLength: 120,
            description: '长期精华稳定定位键',
          },
          chatKey: {
            type: 'string',
            maxLength: 80,
            description: '长期精华所属会话键',
          },
          memberId: {
            type: 'string',
            maxLength: 64,
            description: '长期精华所属成员 id',
          },
          ts: {
            type: 'number',
            description: '长期精华原始时间戳',
          },
          kind: {
            type: 'string',
            maxLength: 16,
            description: '长期精华类型',
          },
          text: {
            type: 'string',
            maxLength: 300,
            description: '长期精华正文内容',
          },
          star: {
            type: 'boolean',
            description: '是否置顶为 ★ 精华',
          },
          question: {
            type: 'string',
            maxLength: 200,
            description: '笔记词条标题/问题',
          },
          answer: {
            type: 'string',
            maxLength: 400,
            description: '笔记词条结论正文',
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
      handler: async (args, execution) => {
        try {
          if (execution?.chatKey) {
            return { ok: false, isError: true, error: '本机小屋面板专用接口，不能在聊天中调用' };
          }
          execution?.signal?.throwIfAborted?.();
          const dataDir = resolveDataDir();
          const action = String(args?.action || 'snapshot');

          if (action === 'snapshot') {
            const now = Date.now();
            const cfg = readHostConfigSafe(dataDir);
            const settings = getSettings();
            const { diary, memories } = readDiaryAndMemories(dataDir, cfg);
            const savedLayout = ctx.storage.get(LAYOUT_KEY);
            return {
              ok: true,
              generatedAt: now,
              settings,
              layout: savedLayout && typeof savedLayout === 'object' ? savedLayout : null,
              life: readLifeSnapshot(dataDir, cfg, now),
              cert: readCertSnapshot(dataDir, cfg, now),
              diary,
              memories,
              books: readBooksSnapshot(dataDir),
              keeper: readKeeperSnapshot(dataDir),
              stickers: readStickersMeta(dataDir, settings.maxStickersPreview),
            };
          }

          if (action === 'stickerImages') {
            const { images, truncated } = readStickerImages(dataDir, args?.ids);
            return { ok: true, images, truncated };
          }

          if (action === 'saveLayout') {
            const clean = sanitizeLayout(args?.layout);
            if (!clean) {
              return { ok: false, isError: true, error: '布置参数无效或没有有效改动' };
            }
            ctx.storage.set(LAYOUT_KEY, clean);
            return { ok: true, layout: clean };
          }

          if (action === 'resetLayout') {
            ctx.storage.set(LAYOUT_KEY, null);
            return { ok: true, layout: null };
          }

          if (action === 'updateKnowledge') {
            const id = String(args?.id || '').trim();
            const question = String(args?.question ?? '').trim().slice(0, 200);
            const answer = String(args?.answer ?? '').trim().slice(0, 400);
            if (!id) return { ok: false, isError: true, error: '缺少词条 id' };
            if (!question) return { ok: false, isError: true, error: '词条标题不能为空' };
            if (!answer) return { ok: false, isError: true, error: '词条正文不能为空' };
            if (!ctx.hasCapability?.('memory-book.knowledge')) {
              return { ok: false, isError: true, error: '记忆簿未启用或未就绪，暂时无法编辑笔记词条' };
            }
            const res = await Promise.resolve(ctx.capability('memory-book.knowledge', {
              action: 'update',
              id,
              question,
              answer,
            }));
            if (!res?.ok || !res.item) {
              return { ok: false, isError: true, error: res?.error || '未找到对应的笔记词条（可能已被删除）' };
            }
            const ts = Number(res.item.ts) || 0;
            return {
              ok: true,
              item: {
                ...res.item,
                dateKey: ts > 0 ? dayKeyOf(ts) : '',
              },
              memories: readDiaryAndMemories(dataDir).memories,
            };
          }

          if (action === 'deleteKnowledge') {
            const id = String(args?.id || '').trim();
            if (!id) return { ok: false, isError: true, error: '缺少词条 id' };
            if (!ctx.hasCapability?.('memory-book.knowledge')) {
              return { ok: false, isError: true, error: '记忆簿未启用或未就绪，暂时无法删除笔记词条' };
            }
            const res = await Promise.resolve(ctx.capability('memory-book.knowledge', {
              action: 'delete',
              id,
            }));
            if (!res?.ok) {
              return { ok: false, isError: true, error: res?.error || '未找到对应的笔记词条（可能已被删除）' };
            }
            return {
              ok: true,
              deletedId: id,
              memories: readDiaryAndMemories(dataDir, readHostConfigSafe(dataDir)).memories,
            };
          }

          if (action === 'starLock' || action === 'starToggle' || action === 'starUpdate' || action === 'starDelete' || action === 'starTidy') {
            if (!ctx.hasCapability?.('memory-book.stars')) {
              return { ok: false, isError: true, error: '记忆簿尚未启用或版本过旧，暂时无法管理长期精华' };
            }
            const capActionMap = {
              starLock: 'toggleLock',
              starToggle: 'toggleStar',
              starUpdate: 'update',
              starDelete: 'delete',
              starTidy: 'tidy',
            };
            const res = await Promise.resolve(ctx.capability('memory-book.stars', {
              action: capActionMap[action],
              id: String(args?.id || '').trim(),
              key: String(args?.key || '').trim(),
              chatKey: String(args?.chatKey || '').trim(),
              memberId: String(args?.memberId || '').trim(),
              ts: Number(args?.ts) || 0,
              kind: args?.kind !== undefined ? String(args.kind) : undefined,
              text: args?.text !== undefined ? String(args.text) : undefined,
              star: typeof args?.star === 'boolean' ? args.star : undefined,
            }));
            if (!res?.ok) {
              return { ok: false, isError: true, error: res?.error || '长期精华操作失败' };
            }
            return {
              ok: true,
              ...(res.message ? { message: res.message } : {}),
              ...(res.changed !== undefined ? { changed: res.changed, merged: res.merged, demoted: res.demoted } : {}),
              memories: readDiaryAndMemories(dataDir, readHostConfigSafe(dataDir)).memories,
            };
          }

          return { ok: false, isError: true, error: `不支持的动作：${action}` };
        } catch (err) {
          if (execution?.signal?.aborted || ctx.lifecycle?.signal?.aborted) throw err;
          warn('处理小屋请求失败', err?.message ?? err);
          return { ok: false, isError: true, error: `读取小屋数据失败：${err?.message ?? err}` };
        }
      },
    });

    try {
      await ctx.ui.panel.register({ id: 'glimmerisle', title: 'Glimmerisle', entry: 'index.html' });
      log('已注册左侧「Glimmerisle」3D 小屋面板');
    } catch (err) {
      warn(`面板注册跳过（${err?.message ?? err}）`);
    }
  },
};
