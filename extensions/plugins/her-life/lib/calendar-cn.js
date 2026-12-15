// 中国节假日（含调休补班）、农历传统节日与二十四节气纯本地计算模块（北京时间 UTC+8）
import fs from 'node:fs';

const BJ_OFFSET_MS = 8 * 3600 * 1000;
const DAY_MS = 86400 * 1000;
const WEEKDAY_CN = ['日', '一', '二', '三', '四', '五', '六'];

const SOLAR_TERMS = [
  { name: '小寒', month: 1, c21: 5.4055, ex: { 2019: -1 } },
  { name: '大寒', month: 1, c21: 20.12, ex: { 2082: 1 } },
  { name: '立春', month: 2, c21: 3.87, ex: {} },
  { name: '雨水', month: 2, c21: 18.73, ex: { 2026: -1 } },
  { name: '惊蛰', month: 3, c21: 5.63, ex: {} },
  { name: '春分', month: 3, c21: 20.646, ex: { 2084: 1 } },
  { name: '清明', month: 4, c21: 4.81, ex: {} },
  { name: '谷雨', month: 4, c21: 20.1, ex: {} },
  { name: '立夏', month: 5, c21: 5.52, ex: { 2011: 1 } },
  { name: '小满', month: 5, c21: 21.04, ex: { 2008: 1 } },
  { name: '芒种', month: 6, c21: 5.678, ex: { 1902: 1 } },
  { name: '夏至', month: 6, c21: 21.37, ex: {} },
  { name: '小暑', month: 7, c21: 7.108, ex: { 2016: 1 } },
  { name: '大暑', month: 7, c21: 22.83, ex: {} },
  { name: '立秋', month: 8, c21: 7.5, ex: { 2002: 1 } },
  { name: '处暑', month: 8, c21: 23.13, ex: {} },
  { name: '白露', month: 9, c21: 7.646, ex: {} },
  { name: '秋分', month: 9, c21: 23.042, ex: {} },
  { name: '寒露', month: 10, c21: 8.318, ex: {} },
  { name: '霜降', month: 10, c21: 23.438, ex: {} },
  { name: '立冬', month: 11, c21: 7.438, ex: { 2089: 1 } },
  { name: '小雪', month: 11, c21: 22.36, ex: { 2078: 1 } },
  { name: '大雪', month: 12, c21: 7.18, ex: { 2054: 1 } },
  { name: '冬至', month: 12, c21: 21.94, ex: { 2021: -1 } },
];

const LUNAR_MONTH_MAP = {
  正月: 1, 一月: 1,
  二月: 2, 三月: 3, 四月: 4, 五月: 5, 六月: 6,
  七月: 7, 八月: 8, 九月: 9, 十月: 10,
  十一月: 11, 冬月: 11,
  十二月: 12, 腊月: 12,
};

const LUNAR_DAY_NAMES = [
  '', '初一', '初二', '初三', '初四', '初五', '初六', '初七', '初八', '初九', '初十',
  '十一', '十二', '十三', '十四', '十五', '十六', '十七', '十八', '十九', '二十',
  '廿一', '廿二', '廿三', '廿四', '廿五', '廿六', '廿七', '廿八', '廿九', '三十',
];

const GREGORIAN_FESTIVALS = {
  '01-01': '元旦',
  '02-14': '情人节',
  '05-01': '劳动节',
  '06-01': '儿童节',
  '10-01': '国庆节',
  '10-31': '万圣夜',
  '12-24': '平安夜',
  '12-25': '圣诞节',
};

const LUNAR_FESTIVALS = {
  '1-1': '春节',
  '1-15': '元宵节',
  '2-2': '龙抬头',
  '5-5': '端午节',
  '7-7': '七夕',
  '7-15': '中元节',
  '8-15': '中秋节',
  '9-9': '重阳节',
  '12-8': '腊八节',
  '12-23': '北方小年',
  '12-24': '南方小年',
};

const chineseCalendarFmt = (() => {
  try {
    return new Intl.DateTimeFormat('zh-CN-u-ca-chinese', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
    });
  } catch {
    return null;
  }
})();

let bundledTableCache = null;

function readJsonSafe(filePath) {
  try {
    if (!filePath) return null;
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 512 * 1024) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const clean = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    const parsed = JSON.parse(clean);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function loadHolidayTable(overridePath = '') {
  if (!bundledTableCache) {
    const loaded = readJsonSafe(new URL('./calendar-cn.json', import.meta.url));
    bundledTableCache = loaded || { holidays: {}, workdays: {} };
  }
  const baseH = bundledTableCache.holidays && typeof bundledTableCache.holidays === 'object' ? bundledTableCache.holidays : {};
  const baseW = bundledTableCache.workdays && typeof bundledTableCache.workdays === 'object' ? bundledTableCache.workdays : {};
  if (!overridePath) return { holidays: baseH, workdays: baseW };
  const ext = readJsonSafe(overridePath);
  if (!ext) return { holidays: baseH, workdays: baseW };
  return {
    holidays: { ...baseH, ...(ext.holidays && typeof ext.holidays === 'object' ? ext.holidays : {}) },
    workdays: { ...baseW, ...(ext.workdays && typeof ext.workdays === 'object' ? ext.workdays : {}) },
  };
}

function bjPartsOf(ts = Date.now()) {
  const d = new Date(Number(ts) + BJ_OFFSET_MS);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const weekday = d.getUTCDay();
  const dayKey = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const noonUtcMs = Date.UTC(year, month - 1, day, 4, 0, 0); // 北京时间 12:00
  return { year, month, day, weekday, weekdayCn: WEEKDAY_CN[weekday] || '', dayKey, noonUtcMs };
}

function addDaysKey(year, month, day, deltaDays) {
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays));
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1;
  const dd = d.getUTCDate();
  return `${y}-${String(m).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
}

function solarTermDayInYear(year, term) {
  if (year < 2000 || year > 2099) return Math.round(term.c21);
  const y = year % 100;
  const leap = term.month <= 2 ? Math.floor((y - 1) / 4) : Math.floor(y / 4);
  let day = Math.floor(y * 0.2422 + term.c21) - leap;
  if (term.ex && Object.prototype.hasOwnProperty.call(term.ex, year)) {
    day += Number(term.ex[year]) || 0;
  }
  return day;
}

/** 计算给定公历年月日（北京时间）当前所处节气与下一个节气。 */
export function solarTermInfo(year, month, day) {
  const targetMs = Date.UTC(year, month - 1, day);
  const list = [];
  for (const yr of [year - 1, year, year + 1]) {
    for (const t of SOLAR_TERMS) {
      const td = solarTermDayInYear(yr, t);
      list.push({ name: t.name, utcMs: Date.UTC(yr, t.month - 1, td) });
    }
  }
  list.sort((a, b) => a.utcMs - b.utcMs);
  let cur = list[0];
  let next = list[list.length - 1];
  for (let i = 0; i < list.length; i += 1) {
    if (list[i].utcMs <= targetMs) cur = list[i];
    if (list[i].utcMs > targetMs) {
      next = list[i];
      break;
    }
  }
  const daysSince = Math.max(0, Math.round((targetMs - cur.utcMs) / DAY_MS));
  const daysUntilNext = Math.max(1, Math.round((next.utcMs - targetMs) / DAY_MS));
  return {
    current: cur.name,
    isToday: daysSince === 0,
    daysSince,
    next: next.name,
    daysUntilNext,
  };
}

function rawLunarAtMs(utcMs) {
  if (!chineseCalendarFmt) return null;
  try {
    const parts = chineseCalendarFmt.formatToParts(new Date(utcMs));
    const mPart = parts.find((p) => p.type === 'month')?.value || '';
    const dPart = parts.find((p) => p.type === 'day')?.value || '';
    const isLeap = mPart.startsWith('闰');
    const cleanMonth = mPart.replace(/^闰/, '').trim();
    const monthNum = LUNAR_MONTH_MAP[cleanMonth] || Number(cleanMonth.replace(/[^0-9]/g, '')) || 0;
    const dayNum = Number(String(dPart).replace(/[^0-9]/g, '')) || 0;
    if (!monthNum || !dayNum) return null;
    const dayLabel = LUNAR_DAY_NAMES[dayNum] || `${dayNum}日`;
    return { monthName: mPart, monthNum, dayNum, isLeap, label: `农历${mPart}${dayLabel}` };
  } catch {
    return null;
  }
}

/** 计算给定公历年月日（北京时间）的农历月日与传统节日（不含个人纪念日）。 */
export function lunarInfoOf(year, month, day) {
  const noonUtcMs = Date.UTC(year, month - 1, day, 4, 0, 0);
  const cur = rawLunarAtMs(noonUtcMs);
  if (!cur) return { label: '', festival: '', isLeap: false, monthNum: 0, dayNum: 0 };
  const tomorrow = rawLunarAtMs(noonUtcMs + DAY_MS);
  let festival = '';
  if (tomorrow && !tomorrow.isLeap && tomorrow.monthNum === 1 && tomorrow.dayNum === 1) {
    festival = '除夕';
  } else if (!cur.isLeap) {
    festival = LUNAR_FESTIVALS[`${cur.monthNum}-${cur.dayNum}`] || '';
  }
  return {
    label: cur.label,
    festival,
    isLeap: cur.isLeap,
    monthNum: cur.monthNum,
    dayNum: cur.dayNum,
  };
}

/**
 * 综合描述指定时间戳（默认现在，严格按北京时间 UTC+8）的中国日期、节假日、调休、农历与节气。
 */
export function describeDay(ts = Date.now(), options = {}) {
  const bj = bjPartsOf(ts);
  const { holidays, workdays } = loadHolidayTable(options?.overridePath || '');
  const mmdd = `${String(bj.month).padStart(2, '0')}-${String(bj.day).padStart(2, '0')}`;
  const isWeekend = bj.weekday === 0 || bj.weekday === 6;

  const hEntry = holidays[bj.dayKey] || null;
  const wEntry = workdays[bj.dayKey] || null;
  const tomorrowKey = addDaysKey(bj.year, bj.month, bj.day, 1);
  const tomorrowH = holidays[tomorrowKey] || null;

  let dayType = isWeekend ? 'weekend' : 'workday';
  let holidayLabel = '';
  if (hEntry && hEntry.name) {
    dayType = 'holiday';
    const dIdx = Number(hEntry.dayIndex) || 0;
    const total = Number(hEntry.totalDays) || 0;
    holidayLabel = dIdx > 0 && total > 1
      ? `${hEntry.name}假期第${dIdx}天（共${total}天）`
      : `${hEntry.name}放假`;
  } else if (wEntry && wEntry.name) {
    dayType = 'workday-adjust';
    holidayLabel = `${wEntry.name}（周${bj.weekdayCn}上班）`;
  } else if (tomorrowH && Number(tomorrowH.dayIndex) === 1 && tomorrowH.name) {
    const total = Number(tomorrowH.totalDays) || 1;
    holidayLabel = total > 1 ? `明天开始${tomorrowH.name}放假（共${total}天）` : `明天是${tomorrowH.name}假期`;
  }

  const lunar = lunarInfoOf(bj.year, bj.month, bj.day);
  const solarTerm = solarTermInfo(bj.year, bj.month, bj.day);
  const gregFestival = GREGORIAN_FESTIVALS[mmdd] || '';

  const festivalCandidates = [];
  if (lunar.festival) festivalCandidates.push(lunar.festival);
  if (gregFestival && gregFestival !== lunar.festival) festivalCandidates.push(gregFestival);
  if (solarTerm.current === '清明' && solarTerm.isToday && !festivalCandidates.includes('清明节')) {
    festivalCandidates.push('清明节');
  }
  const festival = festivalCandidates.join(' / ');

  const termTag = solarTerm.isToday
    ? `今日节气·${solarTerm.current}`
    : solarTerm.daysUntilNext <= 2
      ? `${solarTerm.daysUntilNext === 1 ? '明天' : '后天'}${solarTerm.next}`
      : `${solarTerm.current}第${solarTerm.daysSince + 1}天`;

  const isSpecial = Boolean(
    dayType === 'holiday'
    || dayType === 'workday-adjust'
    || holidayLabel
    || solarTerm.isToday
    || festival
  );

  const shortParts = [];
  if (lunar.label) shortParts.push(lunar.label);
  if (holidayLabel) shortParts.push(holidayLabel);
  else if (festival) shortParts.push(festival);
  shortParts.push(termTag);
  const shortTag = shortParts.filter(Boolean).join(' · ');

  const promptParts = [];
  if (lunar.label) promptParts.push(lunar.label);
  if (holidayLabel) promptParts.push(holidayLabel);
  else if (festival) promptParts.push(festival);
  if (solarTerm.isToday) {
    promptParts.push(`今日节气「${solarTerm.current}」`);
  } else if (solarTerm.daysUntilNext === 1) {
    promptParts.push(`${solarTerm.current}期间，明天是${solarTerm.next}`);
  } else {
    promptParts.push(`${solarTerm.current}后第${solarTerm.daysSince}天`);
  }
  if (festival && holidayLabel && !holidayLabel.includes(festival)) {
    promptParts.push(festival);
  }
  const promptLine = promptParts.filter(Boolean).join('，');

  return {
    dayKey: bj.dayKey,
    weekdayCn: bj.weekdayCn,
    isWeekend,
    dayType,
    holidayLabel,
    festival,
    lunarLabel: lunar.label,
    solarTerm,
    isSpecial,
    shortTag,
    promptLine,
  };
}
