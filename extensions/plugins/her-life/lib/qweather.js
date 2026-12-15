// 和风天气（QWeather）客户端：优先 JWT（Ed25519 / EdDSA）鉴权，兼容 API KEY，只通过宿主 ctx.http.fetch 联网
import crypto from 'node:crypto';
import fs from 'node:fs';

const HTTP_TIMEOUT_MS = 5000;
const HTTP_MAX_BYTES = 128 * 1024;
const PRECIP_RE = /(雨|雪|冰雹|雷阵雨|暴雨|冻雨)/;

function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().trim();
  if (!h) return true;
  if (/^(localhost|.*\.local|.*\.localhost|.*\.internal|.*\.lan|.*\.home\.arpa)$/.test(h)) return true;
  if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|172\.(1[6-9]|2\d|3[01])\.|198\.1[89]\.)/.test(h)) return true;
  if (h.includes(':') || /^\d+\.\d+\.\d+\.\d+$/.test(h)) return true; // 拒绝字面 IP，和风专属 Host 必须是域名
  return false;
}

/** 规范化和风专属 API Host：允许填域名或带 https://，强制转为 https://host，拒绝无效或私网地址。 */
export function normalizeHost(rawHost) {
  let s = String(rawHost ?? '').trim();
  if (!s) return '';
  if (/^http:\/\//i.test(s)) return ''; // 不允许明文 http
  if (!/^https:\/\//i.test(s)) s = `https://${s}`;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' || !u.hostname || !u.hostname.includes('.') || isPrivateHost(u.hostname)) {
      return '';
    }
    return `https://${u.host}`;
  } catch {
    return '';
  }
}

/** 从 PEM 原文或本地文件路径加载 Ed25519 私钥（错误消息绝不带出私钥原文）。 */
export function loadEd25519PrivateKey(input) {
  const raw = String(input ?? '').trim();
  if (!raw) throw new Error('未提供 Ed25519 私钥');

  let pem = '';
  if (raw.includes('BEGIN PRIVATE KEY') || raw.includes('BEGIN EC PRIVATE KEY')) {
    pem = raw.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').trim();
  } else {
    let stat;
    try {
      stat = fs.lstatSync(raw);
    } catch {
      throw new Error('Ed25519 私钥文件不存在或无法读取');
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8192) {
      throw new Error('Ed25519 私钥路径无效或文件大小异常');
    }
    try {
      pem = fs.readFileSync(raw, 'utf8').trim();
    } catch {
      throw new Error('读取 Ed25519 私钥文件失败');
    }
  }

  try {
    return crypto.createPrivateKey(pem);
  } catch {
    throw new Error('Ed25519 私钥格式无效（请确认是 PKCS#8 PEM 私钥，而非公钥）');
  }
}

/** 按和风天气规范生成 EdDSA（Ed25519）JWT。 */
export function signQWeatherJwt({ developerId, projectId, keyId, privateKeyInput, nowSec = Math.floor(Date.now() / 1000) }) {
  const iss = String(developerId ?? '').trim();
  const pid = String(projectId ?? '').trim();
  const kid = String(keyId ?? '').trim();
  if (!pid || !kid) throw new Error('缺少和风项目 ID 或凭据 ID');
  const keyObj = loadEd25519PrivateKey(privateKeyInput);
  const headerB64 = Buffer.from(JSON.stringify({ alg: 'EdDSA', kid })).toString('base64url');
  const payload = {
    ...(iss ? { iss } : {}),
    sub: pid,
    iat: Math.floor(nowSec) - 30,
    exp: Math.floor(nowSec) + 900,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signingInput = `${headerB64}.${payloadB64}`;
  const sigB64 = crypto.sign(null, Buffer.from(signingInput, 'utf8'), keyObj).toString('base64url');
  return `${signingInput}.${sigB64}`;
}

/** 构造请求认证头：三项 JWT 配置齐全时优先 JWT；否则回退到 API KEY；都不全返回 null。 */
export function buildAuthHeaders(cfg = {}, nowSec = Math.floor(Date.now() / 1000)) {
  const developerId = String(cfg.developerId ?? cfg.weatherDeveloperId ?? '').trim();
  const projectId = String(cfg.projectId ?? cfg.weatherProjectId ?? '').trim();
  const keyId = String(cfg.keyId ?? cfg.weatherKeyId ?? '').trim();
  const privateKeyInput = String(cfg.privateKey ?? cfg.weatherPrivateKey ?? '').trim();
  const apiKey = String(cfg.apiKey ?? cfg.weatherApiKey ?? '').trim();

  if (projectId && keyId && privateKeyInput) {
    const token = signQWeatherJwt({ developerId, projectId, keyId, privateKeyInput, nowSec });
    return { authMode: 'jwt', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } };
  }
  if (apiKey) {
    return { authMode: 'apikey', headers: { 'X-QW-Api-Key': apiKey, Accept: 'application/json' } };
  }
  return null;
}

async function fetchJsonSafe(httpFetch, url, headers, signal) {
  const res = await httpFetch(url, {
    method: 'GET',
    headers,
    signal,
    timeoutMs: HTTP_TIMEOUT_MS,
    maxBytes: HTTP_MAX_BYTES,
  });
  if (!res || !res.ok || res.truncated) {
    throw new Error(`HTTP ${res?.status || '异常'}`);
  }
  const data = await res.json();
  if (!data || typeof data !== 'object') throw new Error('天气接口返回非 JSON');
  return data;
}

function isDirectLocation(loc) {
  const s = String(loc || '').trim();
  return /^\d{6,12}$/.test(s) || /^-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?$/.test(s);
}

function cleanNumStr(v) {
  if (v === undefined || v === null || v === '') return '';
  const n = Number(v);
  return Number.isFinite(n) ? String(n) : '';
}

function computeTempDelta(today, dailyHistory, todayKey) {
  const hist = Array.isArray(dailyHistory) ? dailyHistory : [];
  const prev = hist.find((d) => d && d.dayKey && d.dayKey < todayKey);
  if (!prev || !today) return { delta: null, text: '' };
  const tMax = Number(today.tempMax);
  const pMax = Number(prev.tempMax);
  const tMin = Number(today.tempMin);
  const pMin = Number(prev.tempMin);
  const maxDiff = Number.isFinite(tMax) && Number.isFinite(pMax) ? Math.round(tMax - pMax) : null;
  const minDiff = Number.isFinite(tMin) && Number.isFinite(pMin) ? Math.round(tMin - pMin) : null;

  let chosen = maxDiff;
  if (chosen === null || (Math.abs(chosen) < 4 && minDiff !== null && Math.abs(minDiff) >= 5)) {
    chosen = minDiff;
  }
  if (chosen === null) return { delta: null, text: '' };
  if (chosen <= -4) return { delta: chosen, text: `比昨天降温约 ${Math.abs(chosen)}°C` };
  if (chosen >= 5) return { delta: chosen, text: `比昨天升温约 ${chosen}°C` };
  return { delta: chosen, text: '' };
}

/**
 * 拉取和风天气实况 + 3天预报 + 灾害预警，返回不含任何密钥/Host 的脱敏缓存快照。
 */
export async function fetchWeatherBundle({ cfg = {}, prevCache = null, httpFetch, signal, now = Date.now(), dayKey = '' }) {
  if (typeof httpFetch !== 'function') throw new Error('缺少 httpFetch 实现');
  const hostBase = normalizeHost(cfg.host ?? cfg.weatherHost);
  if (!hostBase) throw new Error('和风天气专属 API Host 未填写或格式无效');

  const locationQuery = String(cfg.location ?? cfg.weatherLocation ?? '').trim();
  if (!locationQuery) throw new Error('未填写天气查询城市或位置');

  const auth = buildAuthHeaders(cfg, Math.floor(now / 1000));
  if (!auth) throw new Error('未配置和风天气鉴权信息（JWT 三项或 API KEY）');

  let locationId = '';
  let cityName = '';
  if (isDirectLocation(locationQuery)) {
    locationId = locationQuery;
    cityName = String(prevCache?.locationQuery === locationQuery ? prevCache?.cityName : '') || '';
  } else if (prevCache?.locationQuery === locationQuery && prevCache?.locationId) {
    locationId = String(prevCache.locationId);
    cityName = String(prevCache.cityName || locationQuery);
  } else {
    const geoUrl = `${hostBase}/geo/v2/city/lookup?location=${encodeURIComponent(locationQuery)}&number=1&lang=zh`;
    const geo = await fetchJsonSafe(httpFetch, geoUrl, auth.headers, signal);
    if (String(geo?.code) !== '200' || !Array.isArray(geo?.location) || !geo.location[0]?.id) {
      throw new Error(`城市解析失败（code=${geo?.code || 'unknown'}）`);
    }
    locationId = String(geo.location[0].id);
    const adm2 = String(geo.location[0].adm2 || '').trim();
    const nm = String(geo.location[0].name || locationQuery).trim();
    cityName = adm2 && adm2 !== nm && !nm.includes(adm2) ? `${adm2}${nm}` : nm;
  }

  const qs = `location=${encodeURIComponent(locationId)}&lang=zh`;
  const [nowRes, dailyRes, warnRes] = await Promise.allSettled([
    fetchJsonSafe(httpFetch, `${hostBase}/v7/weather/now?${qs}`, auth.headers, signal),
    fetchJsonSafe(httpFetch, `${hostBase}/v7/weather/3d?${qs}`, auth.headers, signal),
    fetchJsonSafe(httpFetch, `${hostBase}/v7/warning/now?${qs}`, auth.headers, signal),
  ]);

  const nowData = nowRes.status === 'fulfilled' && String(nowRes.value?.code) === '200' ? nowRes.value : null;
  const dailyData = dailyRes.status === 'fulfilled' && String(dailyRes.value?.code) === '200' ? dailyRes.value : null;
  const warnData = warnRes.status === 'fulfilled' && String(warnRes.value?.code) === '200' ? warnRes.value : null;

  if (!nowData && !dailyData) {
    const firstErr = nowRes.status === 'rejected' ? nowRes.reason : (dailyRes.status === 'rejected' ? dailyRes.reason : null);
    throw new Error(firstErr?.message || `天气数据请求失败（now=${nowRes.value?.code || 'err'}, 3d=${dailyRes.value?.code || 'err'}）`);
  }

  const nowRaw = nowData?.now && typeof nowData.now === 'object' ? nowData.now : {};
  const dailyList = Array.isArray(dailyData?.daily) ? dailyData.daily : [];
  const todayRaw = dailyList[0] && typeof dailyList[0] === 'object' ? dailyList[0] : {};
  const tomorrowRaw = dailyList[1] && typeof dailyList[1] === 'object' ? dailyList[1] : {};

  const nowInfo = {
    temp: cleanNumStr(nowRaw.temp),
    feelsLike: cleanNumStr(nowRaw.feelsLike),
    text: String(nowRaw.text || '').trim(),
    windDir: String(nowRaw.windDir || '').trim(),
    windScale: String(nowRaw.windScale || '').trim(),
    humidity: cleanNumStr(nowRaw.humidity),
    obsTime: String(nowData?.updateTime || nowRaw.obsTime || '').trim(),
  };

  const todayInfo = {
    tempMin: cleanNumStr(todayRaw.tempMin),
    tempMax: cleanNumStr(todayRaw.tempMax),
    textDay: String(todayRaw.textDay || '').trim(),
    textNight: String(todayRaw.textNight || '').trim(),
    precip: cleanNumStr(todayRaw.precip),
  };

  const tomorrowInfo = tomorrowRaw.textDay
    ? {
      tempMin: cleanNumStr(tomorrowRaw.tempMin),
      tempMax: cleanNumStr(tomorrowRaw.tempMax),
      textDay: String(tomorrowRaw.textDay || '').trim(),
    }
    : null;

  const warnings = Array.isArray(warnData?.warning)
    ? warnData.warning
      .filter((w) => w && (w.title || w.typeName))
      .slice(0, 5)
      .map((w) => ({
        id: String(w.id || `${w.type || ''}_${w.level || ''}`),
        title: String(w.title || '').trim(),
        typeName: String(w.typeName || '').trim(),
        severity: String(w.severity || w.severityColor || '').trim(),
        level: String(w.level || '').trim(),
        text: String(w.text || '').trim().slice(0, 180),
      }))
    : [];

  const effDayKey = dayKey || String(todayRaw.fxDate || '').slice(0, 10);
  const prevHistory = Array.isArray(prevCache?.dailyHistory) ? prevCache.dailyHistory : [];
  const nextHistory = [
    ...prevHistory.filter((d) => d && d.dayKey && d.dayKey !== effDayKey),
    ...(effDayKey && (todayInfo.tempMax !== '' || todayInfo.tempMin !== '')
      ? [{ dayKey: effDayKey, tempMin: todayInfo.tempMin, tempMax: todayInfo.tempMax, textDay: todayInfo.textDay }]
      : []),
  ]
    .sort((a, b) => String(a.dayKey).localeCompare(String(b.dayKey)))
    .slice(-3);

  const deltaInfo = computeTempDelta(todayInfo, nextHistory, effDayKey);

  return {
    ok: true,
    fetchedAt: now,
    dayKey: effDayKey,
    locationQuery,
    locationId,
    cityName: cityName || (prevCache?.cityName || ''),
    authMode: auth.authMode,
    now: nowInfo,
    today: todayInfo,
    tomorrow: tomorrowInfo,
    warnings,
    tempDelta: deltaInfo.delta,
    tempDeltaText: deltaInfo.text,
    dailyHistory: nextHistory,
  };
}

export function isPrecipWeather(w) {
  if (!w) return false;
  const hay = `${w.now?.text || ''} ${w.today?.textDay || ''} ${w.today?.textNight || ''}`;
  return PRECIP_RE.test(hay);
}

/** 计算天气体征签名与关键字段，用于判断主聊天冷却期内是否出现天气突变。 */
export function weatherSignature(w) {
  if (!w) return { key: '', temp: null, rainFlag: false, warningIds: [] };
  const temp = Number.isFinite(Number(w.now?.temp)) && w.now?.temp !== '' ? Number(w.now.temp) : null;
  const rainFlag = isPrecipWeather(w);
  const warningIds = (Array.isArray(w.warnings) ? w.warnings : []).map((x) => String(x?.id || x?.typeName || '')).filter(Boolean).sort();
  const bucket = temp === null ? '' : Math.round(temp / 4);
  const key = `${w.now?.text || w.today?.textDay || ''}|${rainFlag ? 1 : 0}|${bucket}|${warningIds.join(',')}`;
  return { key, temp, rainFlag, warningIds };
}

/** 判断自上次聊天注入后，是否发生了值得提前刷新背景的天气突变（新预警 / 由晴干转雨雪 / 气温骤变 >=6°C）。 */
export function hasWeatherShift(prevInjected, weather) {
  if (!prevInjected || !weather) return { shifted: false, reason: '' };
  const sig = weatherSignature(weather);
  const prevIds = new Set(Array.isArray(prevInjected.warningIds) ? prevInjected.warningIds : []);
  const hasNewWarn = sig.warningIds.some((id) => !prevIds.has(id));
  if (hasNewWarn) return { shifted: true, reason: 'new-warning' };

  if (prevInjected.rainFlag === false && sig.rainFlag === true) {
    return { shifted: true, reason: 'rain-started' };
  }
  const prevTemp = Number(prevInjected.temp);
  if (sig.temp !== null && Number.isFinite(prevTemp) && Math.abs(sig.temp - prevTemp) >= 6) {
    return { shifted: true, reason: 'temp-swing' };
  }
  return { shifted: false, reason: '' };
}

function warningShortLabel(warnings) {
  if (!Array.isArray(warnings) || !warnings.length) return '';
  const labels = warnings
    .slice(0, 2)
    .map((w) => {
      if (w.typeName && w.level) return `${w.typeName}${w.level}预警`;
      return w.title || w.typeName || '气象预警';
    })
    .filter(Boolean);
  return labels.join('、');
}

/** 给 `her-life` 日程与主动私聊提示词用的精简天气一行。 */
export function formatWeatherForLife(w) {
  if (!w || !w.ok) return '';
  const parts = [];
  const cityPrefix = w.cityName ? `${w.cityName}：` : '';
  const nowCond = w.now?.text || w.today?.textDay || '';
  const nowTemp = w.now?.temp !== '' && w.now?.temp !== undefined ? `${w.now.temp}°C` : '';
  if (nowCond || nowTemp) parts.push(`${cityPrefix}${[nowCond, nowTemp].filter(Boolean).join(' ')}`);
  if (w.today?.tempMin !== '' && w.today?.tempMax !== '') {
    const dayTxt = w.today.textDay && w.today.textDay !== nowCond ? `${w.today.textDay}，` : '';
    parts.push(`今日 ${dayTxt}${w.today.tempMin}~${w.today.tempMax}°C`);
  }
  if (w.tempDeltaText) parts.push(w.tempDeltaText);
  const warnText = warningShortLabel(w.warnings);
  if (warnText) parts.push(`预警：${warnText}`);
  return parts.join('，');
}

/** 给主聊天「方案 B」尾部背景备忘用的克制摘要。 */
export function formatWeatherForChat(w) {
  if (!w || !w.ok) return '';
  const parts = [];
  const cond = w.now?.text || w.today?.textDay || '';
  const nowTemp = w.now?.temp !== '' && w.now?.temp !== undefined ? `${w.now.temp}°C` : '';
  const head = [w.cityName ? `${w.cityName}${cond}` : cond, nowTemp].filter(Boolean).join(' ').trim();
  if (head) parts.push(head);
  if (w.today?.tempMin !== '' && w.today?.tempMax !== '') {
    parts.push(`今日 ${w.today.tempMin}~${w.today.tempMax}°C`);
  }
  if (w.tempDeltaText) parts.push(w.tempDeltaText);
  const warnText = warningShortLabel(w.warnings);
  if (warnText) parts.push(`有${warnText}`);
  return parts.join('，');
}

/** 给主聊天「按需天气回答」及 `her-life__status` 用的完整实况与预报摘要。 */
export function formatWeatherForChatDetail(w) {
  if (!w || !w.ok) return '';
  const parts = [];
  const nowCond = w.now?.text || w.today?.textDay || '';
  const nowTemp = w.now?.temp !== '' && w.now?.temp !== undefined ? `${w.now.temp}°C` : '';
  const nowTempNum = w.now?.temp !== '' && w.now?.temp !== undefined ? Number(w.now.temp) : NaN;
  const feelsNum = w.now?.feelsLike !== '' && w.now?.feelsLike !== undefined ? Number(w.now.feelsLike) : NaN;
  const feelsSeg = Number.isFinite(nowTempNum) && Number.isFinite(feelsNum) && Math.abs(feelsNum - nowTempNum) >= 2
    ? `（体感 ${w.now.feelsLike}°C）`
    : '';
  const condAndTemp = [nowCond, nowTemp ? `${nowTemp}${feelsSeg}` : ''].filter(Boolean).join(' ').trim();
  if (condAndTemp) {
    parts.push(w.cityName ? `${w.cityName}现在${condAndTemp}` : condAndTemp);
  } else if (w.cityName) {
    parts.push(w.cityName);
  }
  const wind = w.now?.windDir ? `${w.now.windDir}${w.now.windScale ? `${w.now.windScale}级` : ''}` : '';
  if (wind) parts.push(wind);
  if (w.today?.tempMin !== '' && w.today?.tempMax !== '') {
    const dayTxt = w.today.textDay && w.today.textDay !== nowCond ? `${w.today.textDay} ` : '';
    parts.push(`今日 ${dayTxt}${w.today.tempMin}~${w.today.tempMax}°C`);
  }
  if (w.tempDeltaText) parts.push(w.tempDeltaText);
  if (w.tomorrow && (w.tomorrow.textDay || (w.tomorrow.tempMin !== '' && w.tomorrow.tempMax !== ''))) {
    const tomCond = w.tomorrow.textDay ? `${w.tomorrow.textDay} ` : '';
    const tomRange = w.tomorrow.tempMin !== '' && w.tomorrow.tempMax !== '' ? `${w.tomorrow.tempMin}~${w.tomorrow.tempMax}°C` : '';
    parts.push(`明天 ${tomCond}${tomRange}`.trim());
  }
  const warnText = warningShortLabel(w.warnings);
  if (warnText) parts.push(`有${warnText}`);
  return parts.join('，');
}

/** 给「认证·生活」总览与 3D 小屋挂历展示用的结构化文案。 */
export function formatWeatherForUi(w) {
  if (!w || !w.ok) return { summary: '', detail: '', warningText: '' };
  const head = [w.cityName, w.now?.text || w.today?.textDay, w.now?.temp !== '' ? `${w.now.temp}°C` : ''].filter(Boolean).join(' · ');
  const range = (w.today?.tempMin !== '' && w.today?.tempMax !== '') ? `今日 ${w.today.tempMin}~${w.today.tempMax}°C` : '';
  const wind = w.now?.windDir ? `${w.now.windDir}${w.now.windScale ? `${w.now.windScale}级` : ''}` : '';
  const detail = [range, w.tempDeltaText, wind].filter(Boolean).join(' · ');
  const warningText = warningShortLabel(w.warnings);
  return {
    summary: [head, range, w.tempDeltaText].filter(Boolean).join(' · '),
    detail,
    warningText,
  };
}
