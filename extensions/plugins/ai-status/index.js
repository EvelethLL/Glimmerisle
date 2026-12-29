// AI 状态查询（ai-status）—— Glimmerisle 原生插件。
//
// 由 0.4 版 v1.6.0 按 0.5 公开合同重写（docs/extension-reference.md、v04-extension-parity.md）。
// 用户发「\状态」时模型调用本插件工具，工具把一张文字卡**直接发送**到当前会话，
// 再给模型返回一句简短回执（模型不需要、也不应该复述卡片内容）。
//
// 0.5 下的接线方式（均核对过宿主源码，不猜测）：
//   · data.sessions 能力（src/kernel/kernel.js:168、sdk-services.js:71）——
//       todayUsage() 读 data/usage-today.json + 内存中运行会话的增量；
//       listSummaries() 会话摘要含 model/vendor/usage/startedAt（SUMMARY_FIELDS 白名单）。
//       需要 data.sessions.read 权限。0.5 沙盒里插件读不到宿主 data/ 目录，
//       一切宿主数据只走这个受控入口；能力缺失（自检桩）时逐项兜底为「未知」。
//   · 当前模型/渠道：0.5 的 host.config 对普通扩展只暴露自身 schema 设置
//       （sdk-services.js boundConfig → snapshot(entry)），拿不到全局 api 配置，
//       所以模型名从最近一次会话摘要读（摘要带 model/vendor 字段）。
//   · 已运行时长：插件与宿主同进程（loader 直接 import），process.uptime() 即宿主运行时长。
//   · 0.4 的图片面板（Electron capturePage 截图）在 0.5 headless node 下没有渲染引擎，
//       彻底移除，只发文字卡；发送走 execution.send.sendTextBatch（core.send，需 qq.send）。
//       发送失败（未授权/队列异常）时把卡片文本放回工具结果，由模型用 send_message 补发。
//   · 0.5 宿主已无峰谷计价（config 无 peak 档），峰谷信息为纯展示：时段表内置（北京 UTC+8）。
//   · 今日花费（v2.5.0 起与宿主「成本核算」同源，三级取价）：
//       ① 设置→模型API→成本核算 里有手写单价（全局三价，或当前模型的每模型价行）
//          → 用量 × 手写价，卡片标「（成本核算）」；多模型混跑日按当前模型单价折算全部用量；
//       ② 没手写 → 读宿主当天账本 data/usage-days/<日>.json 的 aggregates.totals.cost
//          （宿主按各会话当时的单价实记的金额），标「（宿主账本）」，精确值不加「约」；
//       ③ 都没有 → 退回内置价目表估算，标「（内置价目表）」。
//       读取需 fs.outsideNamespace 权限；只提取价格字段与账本汇总，不读不存任何密钥；
//       文件不可读时静默降级，绝不让状态卡因单项失败整卡报废。
//   · 0.4 的日志告警/进程号/限速统计（rate-guard）依赖宿主 logs/、lock 文件与 0.4 专属
//       能力，0.5 沙盒不可达，全部移除。
//   · 其他插件状态聚合：目录扫描 + ctx.capability('status.<id>') 软依赖探测
//       （约定同 0.4：同步返回现成缓存值，null/undefined = 不上报，异常跳过）。
//   · 权限门禁：0.5 没有 owner-identity 概念，按用户决定全部公开，无 adminOnly 逻辑。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const pad2 = (n) => String(n).padStart(2, '0');
const localDay = (ts) => {
  const d = new Date(Number(ts));
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};

const fmtTok = (n) => {
  n = Number(n) || 0;
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
  return String(n);
};

const fmtMoney = (n) => {
  n = Number(n) || 0;
  if (n <= 0) return '¥0';
  if (n < 0.01) return '¥' + n.toFixed(4);
  return '¥' + n.toFixed(2);
};

const fmtDur = (ms) => {
  const m = Math.max(0, Math.round((Number(ms) || 0) / 60000));
  if (m < 1) return '不到 1 分钟';
  if (m < 60) return m + ' 分钟';
  const h = m / 60;
  if (h < 24) return h.toFixed(1) + ' 小时';
  return (h / 24).toFixed(1) + ' 天';
};

// ── 中文品牌名映射（自 0.4 v1.6.0 原样搬入，只影响显示不参与计算） ─────────
// 规则：品牌名是中文的才替换；英文品牌保持原样；表按顺序匹配，特殊规则在前。

/** 模型别名。^ 锚定开头，顺序敏感；第三项 'keep' = 保持原始 id 不动。 */
const MODEL_ALIAS = [
  [/^amazon[.\-_]?nova/i, 'Amazon Nova'],
  [/^gpt-image|^dall-?e|^sora/i, 'GPT 图像'],
  [/^o[1-9](?:[-_.]|$)/i, '', 'keep'],
  [/^muse/i, 'Muse'],
  [/^command-?r|^c4ai-command/i, '', 'keep'],
  [/^gpt-?oss/i, 'GPT-oss'],
  [/^deepseek/i, '深度思索'],
  [/^(qwen|qwq|tongyi|qvq)/i, '通义千问'],
  [/^(glm|chatglm|codegeex|autoglm)/i, '智谱'],
  [/^(kimi|moonshot)/i, 'Kimi'],
  [/^(doubao|seedream|seedance|seed-|skylark)/i, '豆包'],
  [/^(ernie|wenxin)/i, '文心一言'],
  [/^(hy4|hunyuan|yuanbao)/i, '混元'],
  [/^(minimax|abab)/i, 'MiniMax'],
  [/^yi[-_]/i, '零一万物'],
  [/^spark/i, '讯飞星火'],
  [/^step(?:fun)?/i, '阶跃星辰'],
  [/^baichuan/i, '百川智能'],
  [/^(nova|sensenova)/i, '商汤日日新'],
  [/^skywork/i, '昆仑万维天工'],
  [/^(internlm|intern-?lm)/i, '书生'],
  [/^(pangu|pan-?gu)/i, '华为盘古'],
  [/^(minicpm|cpm)/i, '面壁 MiniCPM'],
  [/^longcat/i, '美团 LongCat'],
  [/^mimo/i, '小米 MiMo'],
  [/^swe/i, 'SWE'],
  [/^inkling/i, 'Inkling'],
  [/^(gpt|chatgpt|davinci|text-davinci|turbo)/i, 'GPT'],
  [/^claude/i, 'Claude'],
  [/^gemini/i, 'Gemini'],
  [/^gemma/i, 'Gemma'],
  [/^grok/i, 'Grok'],
  [/^sonar/i, 'Perplexity Sonar'],
  [/^llama/i, 'Llama'],
  [/^(mistral|mixtral|magistral|pixtral|codestral|devstral|voxtral)/i, 'Mistral'],
  [/^phi(?=[-_]?\d)/i, 'Phi'],
  [/^command|c4ai/i, 'Cohere'],
  [/^jamba/i, 'AI21 Jamba'],
  [/^granite/i, 'IBM Granite'],
  [/^nemotron/i, '英伟达 Nemotron']
];

const isAsciiText = (s) => /^[\x20-\x7e]+$/.test(String(s ?? ''));

/**
 * 模型展示名。
 *  - 中文品牌 → 空格拼接：deepseek-v4.1-flash-1017 → 「深度思索 v4.1-flash-1017」
 *  - 英文品牌 → 直接替换前缀：gpt-4o-mini → 「GPT-4o-mini」
 *  - 命中 'keep' 或没命中 → 原样返回
 * @returns {{name:string, renamed:boolean}}
 */
const CLEAN_MODEL_WORDS = {
  gpt: 'GPT',
  glm: 'GLM',
  deepseek: 'DeepSeek',
  minimax: 'MiniMax',
  mimo: 'MiMo',
  qwen: 'Qwen',
  kimi: 'Kimi',
  grok: 'Grok',
  claude: 'Claude',
  gemini: 'Gemini',
  openai: 'OpenAI',
  longcat: 'LongCat',
  swe: 'SWE',
};

/**
 * 简洁模型展示名（与 group-daily-digest 保持同一规范）：
 * 去渠道前缀、去思考档位/日期/括号后缀、去连字符。
 * 例：'gemini-helium-medium' → 'Gemini Helium'
 *     'gpt-6.3-astra' → 'GPT 6.3 Astra'
 */
export function formatCleanModelName(rawModel) {
  let s = String(rawModel ?? '').trim();
  if (!s) return '';
  if (s.includes('/')) {
    s = s.split('/').pop().trim();
  }
  s = s.replace(/^(?:[\u4e00-\u9fa5A-Za-z0-9\s]+?)\s*-\s*(?=(?:gpt|gemini|claude|deepseek|glm|qwen|kimi|grok|minimax|doubao|mimo|o\d)\b)/i, '');
  s = s.replace(/\s*[（(][^）)]*[）)]\s*$/g, '').trim();

  const rawTokens = s.split(/[-_\s]+/).filter(Boolean);
  const stripSuffix = /^(?:low|medium|high|xhigh|minimal|thinking|thought|reasoning|preview|latest|exp|beta|alpha|non|highspeed|\d{4,8})$/i;
  while (rawTokens.length > 1 && stripSuffix.test(rawTokens[rawTokens.length - 1])) {
    rawTokens.pop();
  }

  return rawTokens.map((tok) => {
    const lower = tok.toLowerCase();
    if (Object.hasOwn(CLEAN_MODEL_WORDS, lower)) return CLEAN_MODEL_WORDS[lower];
    if (/^v\d+(?:\.\d+)*$/i.test(tok)) return `V${tok.slice(1)}`;
    if (/^o\d+$/i.test(tok)) return lower;
    if (/^\d+(?:\.\d+)*$/.test(tok)) return tok;
    if (/^[a-z]/.test(tok)) return tok[0].toUpperCase() + tok.slice(1).toLowerCase();
    return tok;
  }).join(' ');
}

export function prettyModel(model) {
  const raw = String(model || '');
  const clean = formatCleanModelName(raw);
  if (clean) return { name: clean, renamed: clean !== raw };
  return { name: raw, renamed: false };
}

// ── 峰谷时段（纯展示；时段表自 0.4 原样搬入，判定固定按北京时间 UTC+8） ────

export const PEAK_WINDOWS = [
  { from: 9, to: 12 },
  { from: 14, to: 18 }
];

const TZ_MS = 8 * 3600 * 1000;
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

export function isPeakHour(at = Date.now()) {
  const bjHour = new Date(Number(at) + TZ_MS).getUTCHours();
  return PEAK_WINDOWS.some((w) => bjHour >= w.from && bjHour < w.to);
}

/** 下一次档位切换的时刻与当前档位；把未来 10 天的边界点排序后取第一个翻转点。 */
export function nextTierChange(at = Date.now()) {
  const nowPeak = isPeakHour(at);
  const bj = new Date(Number(at) + TZ_MS);
  const y = bj.getUTCFullYear();
  const mo = bj.getUTCMonth();
  const day = bj.getUTCDate();
  const cands = [];
  for (let i = 0; i < 10; i++) {
    for (const w of PEAK_WINDOWS) {
      cands.push(Date.UTC(y, mo, day + i, w.from) - TZ_MS);
      cands.push(Date.UTC(y, mo, day + i, w.to) - TZ_MS);
    }
  }
  cands.sort((a, b) => a - b);
  for (const t of cands) {
    if (t > at && isPeakHour(t) !== nowPeak) return { at: t, nowPeak };
  }
  return { at: null, nowPeak };
}

// ── 价目表（估算用；单位 ¥/百万 tokens） ────────────────────────────────
// 0.5 不向插件开放宿主计费配置，这里内置常见模型单价 + 通用兜底。
// 兜底价取当前渠道手填价（输入 ¥1 / 输出 ¥4 / 缓存命中 ¥0.02），命中不了就按它算。

const PRICE_TABLE = [
  // ══ 单位：¥/百万 tokens。美元价 ×7.15 折算，人民币区直采用官方元价。
  // ══ 全部按 2026-11 各家官方价目页核准（核准日见分组注释）；促销价按当期价填，
  // ══ 促销到期（Gemini 4 系列 12-01、3.7/3.8 Flash 2027-01-01、GPT-5.6 11-21）需再核。

  // ── DeepSeek（火山引擎，元/M，2026-11-10；取空闲时段价，高峰翻倍）────────
  [/^deepseek-v4\.1|^deepseek-v4-flash|^deepseek-flash/i, { in: 1, out: 4, cached: 0.02 }],
  [/^deepseek-v4-pro/i, { in: 9, out: 27, cached: 0.3 }],
  [/^deepseek-v4-max/i, { in: 12, out: 36, cached: 0.6 }],
  [/^deepseek-v5/i, { in: 16, out: 64, cached: 1.6 }],
  [/^deepseek-r[45]/i, { in: 10, out: 40, cached: 2 }],
  [/^deepseek/i, { in: 2, out: 8, cached: 0.5 }],

  // ── OpenAI（官方 $/M，2026-11-09）────────────────────────────────────
  [/^gpt-6-cyber/i, { in: 143, out: 715, cached: 14.3 }],
  [/^gpt-6-astra/i, { in: 72, out: 358, cached: 7.15 }],
  [/^gpt-6\.1-sol|^gpt-6-sol/i, { in: 14, out: 72, cached: 0.72 }],
  [/^gpt-6\.1-terra/i, { in: 7, out: 36, cached: 0.36 }],
  [/^gpt-6-luna/i, { in: 0.7, out: 3.6, cached: 0.07 }],
  [/^gpt-5\.6-sol/i, { in: 29, out: 143, cached: 2.9 }],
  [/^gpt-5\.6-terra/i, { in: 14, out: 86, cached: 1.4 }],
  [/^gpt-5\.6-luna/i, { in: 1.4, out: 8.6, cached: 0.14 }],
  [/^gpt-6\.5|^gpt-6/i, { in: 14, out: 72, cached: 0.72 }],
  [/^o[5-9]/i, { in: 72, out: 358, cached: 7.15 }],
  [/^gpt-4o-mini/i, { in: 8, out: 30, cached: 2 }],
  [/^gpt-4o/i, { in: 18, out: 72, cached: 9 }],
  [/^gpt/i, { in: 14, out: 72, cached: 1.4 }],

  // ── Anthropic（官方 $/M，2026-11-16）─────────────────────────────────
  [/^claude-fable-5[.-][2-9]|^claude-mythos/i, { in: 57, out: 286, cached: 1.43 }],
  [/^claude-fable/i, { in: 72, out: 358, cached: 1.8 }],
  [/^claude-opus-5\.[5-9]/i, { in: 29, out: 143, cached: 1.43 }],
  [/^claude-opus/i, { in: 36, out: 179, cached: 3.6 }],
  [/^claude-sonnet-5\.[5-9]/i, { in: 14, out: 72, cached: 0.72 }],
  [/^claude-sonnet/i, { in: 14, out: 72, cached: 1.43 }],
  [/^claude-haiku-5/i, { in: 0.7, out: 3.6, cached: 0.07 }],
  [/^claude-haiku/i, { in: 7, out: 36, cached: 0.72 }],
  [/^claude/i, { in: 14, out: 72, cached: 1.43 }],

  // ── Google Gemini（官方 $/M，2026-11-13；4 系列与 3.7/3.8 为促销价）────
  [/^gemini-4-carbon|^gemini-4-argon/i, { in: 14, out: 72, cached: 0.72 }],
  [/^gemini-4-hydrogen/i, { in: 11, out: 54, cached: 0.54 }],
  [/^gemini-3\.[678]-flash/i, { in: 5.4, out: 27, cached: 0.54 }],
  [/^gemini-3\.5-flash-lite/i, { in: 2.1, out: 18, cached: 0.21 }],
  [/^gemini-3\.1-flash-lite/i, { in: 1.8, out: 11, cached: 0.18 }],
  [/^gemini-3\.1-pro/i, { in: 14, out: 86, cached: 1.4 }],
  [/^gemini-.*lite/i, { in: 1.8, out: 11, cached: 0.18 }],
  [/^gemini-[45]|^gemini-ultra/i, { in: 14, out: 72, cached: 1.4 }],
  [/^gemini/i, { in: 11, out: 54, cached: 1.1 }],

  // ── xAI Grok（官方 $/M，2026-11-10）─────────────────────────────────
  [/^grok-4\.[67]/i, { in: 14, out: 43, cached: 3.6 }],
  [/^grok-4\.20|^grok-4\.3/i, { in: 9, out: 18, cached: 1.43 }],
  [/^grok-build/i, { in: 7, out: 14, cached: 1.43 }],
  [/^grok-code-fast/i, { in: 1.4, out: 11, cached: 0.14 }],
  [/^grok/i, { in: 14, out: 43, cached: 3.6 }],

  // ── 智谱 GLM（bigmodel.cn 元/M，2026-11-16）─────────────────────────
  [/^glm-5\.3-flashx/i, { in: 2, out: 7, cached: 0.57 }],
  [/^glm-5\.3-flash/i, { in: 0.8, out: 2.8, cached: 0.23 }],
  [/^glm-5\.[1-9]/i, { in: 8, out: 28, cached: 2 }],
  [/^glm-5/i, { in: 4, out: 18, cached: 0.4 }],
  [/^glm-[6-9]/i, { in: 8, out: 28, cached: 2 }],
  [/^glm-4\.[67]/i, { in: 4.3, out: 15.7, cached: 0.79 }],
  [/^(glm|chatglm)/i, { in: 2, out: 8, cached: 0.2 }],

  // ── Moonshot Kimi（kimi.com 元/M，2026-11-05）───────────────────────
  [/^kimi-k3\.1-pro-highspeed/i, { in: 26, out: 136, cached: 1.3 }],
  [/^kimi-k3\.1-pro/i, { in: 13, out: 68, cached: 1.3 }],
  [/^kimi-k3/i, { in: 20, out: 100, cached: 2 }],
  [/^kimi-k2\.[5-9]/i, { in: 6.5, out: 27, cached: 1.1 }],
  [/^(kimi|moonshot)/i, { in: 6, out: 20, cached: 1.1 }],

  // ── 阿里 Qwen（元/M，2026-11；qwen4 走官方 $1/$4）───────────────────
  [/^qwen3\.[678]-flash/i, { in: 0.8, out: 2.7, cached: 0.1 }],
  [/^qwen4/i, { in: 7, out: 29, cached: 0.7 }],
  [/^qwen3\.8-max|^qwen3\.7-max/i, { in: 12, out: 36, cached: 1.5 }],
  [/^qwen3\.7-plus/i, { in: 2, out: 8, cached: 0.4 }],
  [/^qwen[5-9]|^qwen3\.[5-9]|^qwen3-max/i, { in: 12, out: 36, cached: 1.5 }],
  [/^(qwen|qwq|tongyi)/i, { in: 2, out: 6, cached: 0.4 }],

  // ── MiniMax 文本（元/M，2026-11-14；M3 为永久五折后价）──────────────
  // H3 / H3-Max 是视频模型（按秒计费），不在此表
  [/^minimax-m3\.1-flash/i, { in: 1, out: 4, cached: 0.1 }],
  [/^minimax-m3/i, { in: 2.1, out: 8.4, cached: 0.42 }],
  [/^minimax-m2\.5/i, { in: 2.1, out: 8.4, cached: 0.21 }],
  [/^minimax/i, { in: 2.1, out: 8.4, cached: 0.4 }],

  // ── 豆包 Seed（火山引擎 元/M，2026-11-10）───────────────────────────
  [/^doubao-seed-2[.-]1-pro|^doubao-seed-evolving/i, { in: 6, out: 30, cached: 1.2 }],
  [/^doubao-seed-2[.-]1-turbo/i, { in: 3, out: 15, cached: 0.6 }],
  [/^doubao-seed-2[.-]1-lite/i, { in: 0.8, out: 2.7, cached: 0.16 }],
  [/^doubao-seed-2[.-]0-pro/i, { in: 3.2, out: 16, cached: 0.64 }],
  [/^doubao-seed-2[.-]0-lite/i, { in: 0.6, out: 3.6, cached: 0.12 }],
  [/^doubao-seed-2[.-]0-mini/i, { in: 0.2, out: 2, cached: 0.04 }],
  [/^doubao/i, { in: 1, out: 4, cached: 0.1 }],

  // ── 小米 MiMo（mimo.mi.com 元/M，2026-11）──────────────────────────
  [/^mimo-v2\.6-pro/i, { in: 3, out: 6, cached: 0.025 }],
  [/^mimo/i, { in: 1, out: 2, cached: 0.02 }],

  // ── Cognition SWE（Devin 官方 $3/$15；Flash 取五分之一档）───────────
  [/^swe-2-flash/i, { in: 4.3, out: 21, cached: 0.43 }],
  [/^swe-2/i, { in: 21, out: 107, cached: 2.15 }],
  [/^swe/i, { in: 15, out: 72, cached: 1.5 }],

  // ── 其他新品牌（Meta / 腾讯 / 美团 / Thinking Machines / 百度）────────
  [/^muse-ember/i, { in: 0.7, out: 3.6, cached: 0.03 }],   // $0.10/$0.50
  [/^muse/i, { in: 9, out: 36, cached: 2 }],                // Muse Spark 1.3
  [/^hy4|^(hunyuan|yuanbao)/i, { in: 6, out: 18, cached: 0.6 }], // 混元 Hy4 $0.834
  [/^longcat/i, { in: 2, out: 8, cached: 0.4 }],            // 美团 LongCat-2.5
  [/^inkling/i, { in: 2.1, out: 7.2, cached: 0.2 }],        // $0.30/$1.00
  [/^(ernie|wenxin)/i, { in: 8, out: 28, cached: 0.8 }]     // 文心 ERNIE 5.5
];
const FALLBACK_PRICE = { in: 1, out: 4, cached: 0.02 };

export function resolvePrice(model) {
  const id = String(model || '').trim();
  for (const [re, price] of PRICE_TABLE) if (re.test(id)) return price;
  return FALLBACK_PRICE;
}

/**
 * 今日花费估算。todayUsage 已把缓存命中单列，直接分档计价：
 *   新输入 = promptTokens - cachedTokens，按 in 价；
 *   cachedTokens 按 cached 价；completionTokens 按 out 价。
 * @returns {number} 估算金额（元），输入异常时为 0
 */
export function estimateCost(usage, model) {
  const p = Number(usage?.promptTokens) || 0;
  const c = Number(usage?.completionTokens) || 0;
  const cached = Math.min(Math.max(0, Number(usage?.cachedTokens) || 0), p);
  const price = resolvePrice(model);
  const fresh = Math.max(0, p - cached);
  return (fresh / 1e6) * price.in + (cached / 1e6) * price.cached + (c / 1e6) * price.out;
}

// ── 宿主成本核算（v2.5.0）：手写单价 → 宿主账本 → 内置价目表 ───────────
// 宿主把「模型与渠道 → 成本核算」的手填价存在 config.json 的 api 段：
//   priceInputPerM / priceOutputPerM / priceCachedPerM（全局，¥/百万 tokens）+
//   modelPrices（每模型自定义价行 {in,out,cache}）。
// host.config 能力对普通扩展只回显自身 schema 设置（sdk-services.js snapshot），
// 拿不到全局 api 配置 → 经 fs.outsideNamespace 直接读 data/config.json 提取价格字段。

const numOr = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : null; };

/** 从宿主 config.json 提取价格相关字段；结构不符返回 null。绝不保留其他内容（含密钥）。 */
export function extractApiPrices(configObj) {
  const api = configObj && typeof configObj === 'object' ? configObj.api : null;
  if (!api || typeof api !== 'object') return null;
  const mp = (api.modelPrices && typeof api.modelPrices === 'object' && !Array.isArray(api.modelPrices))
    ? api.modelPrices : {};
  return {
    in: numOr(api.priceInputPerM),
    out: numOr(api.priceOutputPerM),
    cachedRaw: numOr(api.priceCachedPerM),
    model: typeof api.model === 'string' ? api.model : '',
    backgroundModel: typeof api.backgroundModel === 'string' ? api.backgroundModel : '',
    modelPrices: mp
  };
}

/**
 * 手写单价解析（对齐宿主 manualModelPrice 语义）：
 *   ① 当前模型在 modelPrices 有价行 → 用行价（行内 cache 显式 0 = 缓存免费，缺省回落输入价；
 *      行内 in/out 显式 0 = 免费，也算手写）；
 *   ② 否则全局三价（cached 为 0/缺省 → 回落输入价；in/out 全 0 或缺 → 视为没手写）；
 *   ③ 没手写 → null。
 */
export function resolveManualPrice(modelId, apiCfg) {
  if (!apiCfg) return null;
  const rowOf = (row) => {
    if (!row || typeof row !== 'object') return null;
    const i = numOr(row.in), o = numOr(row.out);
    if (i == null && o == null) return null;
    const c = numOr(row.cache);
    return { in: i ?? 0, out: o ?? 0, cached: c ?? (i ?? 0), source: '成本核算' };
  };
  const id = String(modelId || '').trim();
  if (id && apiCfg.modelPrices && Object.prototype.hasOwnProperty.call(apiCfg.modelPrices, id)) {
    const r = rowOf(apiCfg.modelPrices[id]);
    if (r) return r;
  }
  const hasIn = apiCfg.in != null && apiCfg.in > 0;
  const hasOut = apiCfg.out != null && apiCfg.out > 0;
  if (hasIn || hasOut) {
    return { in: apiCfg.in || 0, out: apiCfg.out || 0, cached: apiCfg.cachedRaw || (apiCfg.in || 0), source: '成本核算' };
  }
  return null;
}

/** 用给定单价按 todayUsage 口径计费（新输入/缓存命中/输出三档，¥/百万 tokens）。 */
export function costWithPrice(usage, price) {
  const p = Number(usage?.promptTokens) || 0;
  const c = Number(usage?.completionTokens) || 0;
  const cached = Math.min(Math.max(0, Number(usage?.cachedTokens) || 0), p);
  const fresh = Math.max(0, p - cached);
  return (fresh / 1e6) * price.in + (cached / 1e6) * price.cached + (c / 1e6) * price.out;
}

/** 从宿主当天账本（usage-days/<日>.json）提取 aggregates.totals.cost；没有返回 null。 */
export function extractLedgerCost(ledgerObj) {
  const agg = ledgerObj && typeof ledgerObj === 'object' ? ledgerObj.aggregates : null;
  const n = Number(agg?.totals?.cost);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * 今日花费三级取价：手写价 → 宿主账本 → 内置价目表。
 * @returns {{cost:number, source:string}} source ∈ 成本核算 | 宿主账本 | 内置价目表
 */
export function todayCostInfo(usage, modelId, apiCfg, ledgerCost) {
  const manual = resolveManualPrice(modelId, apiCfg);
  if (manual) return { cost: costWithPrice(usage, manual), source: '成本核算' };
  const ledger = Number(ledgerCost);
  if (ledgerCost != null && Number.isFinite(ledger) && ledger >= 0) return { cost: ledger, source: '宿主账本' };
  return { cost: estimateCost(usage, modelId), source: '内置价目表' };
}

/** 宿主 data 目录定位（优先从 ctx.storage.dir 反推）：env 其次，再按运行副本相对位置探测。 */
export function resolveDataDir(storageDir = '') {
  const cands = [];
  if (storageDir) {
    const abs = path.resolve(storageDir);
    cands.push(path.resolve(abs, '..', '..'), path.resolve(abs, '..', '..', '..'));
  }
  const fromEnv = String(process.env?.GLIMMERISLE_DATA_DIR ?? '').trim();
  if (fromEnv) cands.push(path.resolve(fromEnv));
  const suffix = /^\d+$/.test(String(process.env?.GLIMMERISLE_PROFILE ?? '')) ? `-${process.env.GLIMMERISLE_PROFILE}` : '';
  const here = import.meta.dirname;
  cands.push(
    path.resolve(here, '..', '..', 'data' + suffix),
    path.resolve(here, '..', '..', '..', 'data' + suffix),
    path.resolve(here, '..', '..', '..', 'data-v05'),
    path.resolve(here, '..', '..', '..', '..', 'data' + suffix),
    path.resolve(here, '..', '..', '..', '..', 'data-v05')
  );
  for (const c of cands) {
    try { if (fs.existsSync(path.join(c, 'config.json'))) return c; } catch { /* 下一个 */ }
  }
  return cands[0];
}

/** 读宿主 config.json 并提取价格字段（软依赖，失败返回 null）。 */
export async function readApiConfig(dataDir) {
  try {
    return extractApiPrices(JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')));
  } catch { return null; }
}

/** 读宿主当天账本的汇总金额（软依赖，失败返回 null）。 */
export async function readLedgerCost(dataDir, dayKey) {
  try {
    return extractLedgerCost(JSON.parse(fs.readFileSync(path.join(dataDir, 'usage-days', `${dayKey}.json`), 'utf8')));
  } catch { return null; }
}

// ── 节日表（与 0.5 宿主 src/kernel/holidays.js 同源搬入，不联网） ─────────

const FIXED = [
  { m: 1, d: 1, name: '元旦' },
  { m: 2, d: 14, name: '情人节' },
  { m: 3, d: 8, name: '妇女节' },
  { m: 4, d: 1, name: '愚人节' },
  { m: 5, d: 1, name: '劳动节' },
  { m: 6, d: 1, name: '儿童节' },
  { m: 8, d: 1, name: '建军节' },
  { m: 9, d: 10, name: '教师节' },
  { m: 10, d: 1, name: '国庆节' },
  { m: 10, d: 31, name: '万圣节' },
  { m: 11, d: 11, name: '双十一' },
  { m: 12, d: 24, name: '平安夜' },
  { m: 12, d: 25, name: '圣诞节' },
  { m: 12, d: 31, name: '跨年夜' }
];

function holidayOn(date) {
  const m = date.getMonth() + 1;
  const d = date.getDate();
  return FIXED.find((x) => x.m === m && x.d === d) ?? null;
}

/** 今天 + 未来 days 天内的最近节日；{name,inDays,date} 或 null。 */
export function nextHoliday(days = 60, from = new Date()) {
  const n = Math.max(0, Number(days) || 0);
  for (let i = 0; i <= n; i++) {
    const d = new Date(from.getFullYear(), from.getMonth(), from.getDate() + i);
    const hit = holidayOn(d);
    if (hit) {
      return { name: hit.name, inDays: i, date: localDay(d.getTime()) };
    }
  }
  return null;
}

// ── 系统资源 ─────────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** CPU 占用：os.cpus() 两次采样差值。异常/字段缺失返回 null。 */
export async function sampleCpu(ms = 120) {
  try {
    const a = os.cpus();
    await sleep(ms);
    const b = os.cpus();
    let idle = 0, total = 0;
    for (let i = 0; i < b.length; i++) {
      const t0 = a[i]?.times, t1 = b[i]?.times;
      if (!t0 || !t1) continue;
      const d = {};
      for (const k of ['user', 'nice', 'sys', 'idle', 'irq']) d[k] = Math.max(0, (t1[k] ?? 0) - (t0[k] ?? 0));
      const sum = d.user + d.nice + d.sys + d.idle + d.irq;
      if (sum <= 0) continue;
      idle += d.idle;
      total += sum;
    }
    if (total <= 0) return null;
    return Math.min(100, Math.max(0, (1 - idle / total) * 100));
  } catch {
    return null;
  }
}

/** 系统资源快照；process 不可用（隔离环境）时逐项为 null。 */
export function systemInfo() {
  let procRss = null, procHeap = null;
  try { procRss = process.memoryUsage().rss; } catch { /* 隔离环境 */ }
  try { procHeap = process.memoryUsage().heapUsed; } catch { /* 隔离环境 */ }
  let hostUptimeMs = null;
  try { hostUptimeMs = process.uptime() * 1000; } catch { /* 隔离环境 */ }
  let totalMem = null, freeMem = null;
  try { totalMem = os.totalmem(); freeMem = os.freemem(); } catch { /* 隔离环境 */ }
  return { procRss, procHeap, hostUptimeMs, totalMem, freeMem };
}

// ── 宿主数据（全部软依赖，缺失时兜底，绝不让状态卡因单项失败整卡报废） ────

async function safe(fn, fallback) {
  try {
    const v = await fn();
    return v == null ? fallback : v;
  } catch {
    return fallback;
  }
}

/** todayUsage / listSummaries / 最近会话的模型与渠道。 */
async function readHostData(sessions) {
  return {
    usage: await safe(() => sessions.todayUsage(), null),
    summaries: await safe(() => sessions.listSummaries(), []),
  };
}

/** 其他插件状态聚合：扫描运行副本里的 plugins/ 与 skills/ 目录，探测 status.<id> 能力。 */
function collectPluginStatus(capability) {
  const out = [];
  if (typeof capability !== 'function') return out;
  const roots = [
    path.resolve(import.meta.dirname, '..'),
    path.resolve(import.meta.dirname, '..', '..', 'skills')
  ];
  const seen = new Set();
  for (const root of roots) {
    let dirs;
    try {
      if (!fs.existsSync(root)) continue;
      dirs = fs.readdirSync(root, { withFileTypes: true });
    } catch { continue; }
    for (const e of dirs) {
      if (!e.isDirectory() || seen.has(e.name) || e.name === 'ai-status') continue;
      seen.add(e.name);
      const dir = path.join(root, e.name);
      const hasManifest = fs.existsSync(path.join(dir, 'plugin.json'))
        || fs.existsSync(path.join(dir, 'skill.json'));
      if (!hasManifest) continue;
      let info;
      try { info = capability('status.' + e.name); } catch { continue; }
      if (!info || typeof info !== 'object') continue;
      const title = String(info.title || '').trim();
      if (!title) continue;
      out.push({
        id: e.name,
        icon: String(info.icon || '🧩').slice(0, 4),
        title,
        lines: (Array.isArray(info.lines) ? info.lines : [])
          .filter((p) => Array.isArray(p) && String(p[0] ?? '') !== '' && String(p[1] ?? '') !== '')
          .slice(0, 4)
          .map(([k, v]) => `${k} ${v}`),
        priority: Number(info.priority) || 50
      });
    }
  }
  out.sort((a, b) => (a.priority - b.priority) || a.title.localeCompare(b.title, 'zh'));
  return out;
}

// ── 文字卡 ───────────────────────────────────────────────────────────────

export function buildStatusCard(data, now = Date.now()) {
  const d = new Date(now);
  const lines = [`📊 状态（${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}）`];

  // 展示模型：伪装开关打开且填了名字时用它（只影响显示；花费按宿主成本核算口径，
  // 不触碰宿主渠道配置）；否则优先用宿主当前配置的模型（api.model，v2.5.1 起——
  // 最近会话的模型会滞后：刚切模型时列表里最近的还是旧模型的会话），读不到再退最近会话；
  // 摘要列表显式按 startedAt 取最新，不依赖 listSummaries 的排序约定。
  const withModel = (data.summaries || []).filter((s) => s && s.model);
  const last = withModel.length
    ? withModel.reduce((a, b) => ((Number(b.startedAt) || 0) >= (Number(a.startedAt) || 0) ? b : a))
    : null;
  const displayModel = data.displayModel || data.configModel || last?.model || '';
  const extRaw = data.backgroundModel || data.apiCfg?.backgroundModel || '';
  const mainClean = formatCleanModelName(displayModel);
  const extClean = formatCleanModelName(extRaw || displayModel);
  if (mainClean && extClean) {
    lines.push(`主模型：${mainClean} · 拓展模型：${extClean}`);
  } else if (mainClean) {
    lines.push(`主模型：${mainClean}`);
  } else {
    lines.push('模型：暂无会话记录');
  }

  const u = data.usage;
  if (u) {
    const total = Number(u.totalTokens) || 0;
    const cached = Number(u.cachedTokens) || 0;
    const hit = total > 0 ? Math.round((cached / total) * 100) : 0;
    lines.push(`今日用量：${fmtTok(total)} tokens（缓存命中 ${hit}%）`);
    const costInfo = todayCostInfo(u, data.configModel || last?.model || displayModel, data.apiCfg, data.ledgerCost);
    lines.push(`今日花费：${costInfo.source === '宿主账本' ? '' : '约 '}${fmtMoney(costInfo.cost)}（${costInfo.source}）`);
    if (Number(u.runs) > 0) lines.push(`今日会话：${u.runs} 次`);
  } else {
    lines.push('今日用量：未知');
  }

  if (data.hostUptimeMs > 0) lines.push(`已运行：${fmtDur(data.hostUptimeMs)}`);

  // 峰谷：只对 DeepSeek 系模型展示（时段表仅对其有意义）；按展示模型判定，
  // 伪装成别的品牌时峰谷行自然消失。
  if (/deepseek/i.test(displayModel)) {
    const tier = nextTierChange(now);
    if (tier.at != null) {
      const wait = tier.at - now;
      const t = new Date(tier.at + TZ_MS);
      const hhmm = `${pad2(t.getUTCHours())}:${pad2(t.getUTCMinutes())}`;
      lines.push(`峰谷：当前${tier.nowPeak ? '峰时' : '平峰'}，${tier.nowPeak ? '转平峰' : '转峰时'} ${hhmm}（${fmtDur(wait)}后）`);
    }
  }

  const hol = nextHoliday(60, new Date(now));
  if (hol) {
    lines.push(hol.inDays === 0 ? `节日：今天是${hol.name}！` : `节日：距${hol.name}还有 ${hol.inDays} 天`);
  }

  if (data.cpuPercent != null) {
    const memBits = [];
    if (data.procRss != null) memBits.push(`进程 ${fmtSize(data.procRss)}`);
    if (data.totalMem != null && data.freeMem != null) memBits.push(`系统余 ${fmtSize(data.freeMem)}`);
    const mem = memBits.length ? ' · ' + memBits.join(' / ') : '';
    lines.push(`系统：CPU ${data.cpuPercent.toFixed(0)}%${mem}`);
  }

  for (const p of data.plugins || []) {
    const body = p.lines.length ? '：' + p.lines.join('，') : '';
    lines.push(`${p.icon} ${p.title}${body}`);
  }

  return lines.join('\n');
}

function fmtSize(b) {
  b = Number(b) || 0;
  if (b >= 1024 * 1024 * 1024) return (b / 1024 / 1024 / 1024).toFixed(2) + 'GB';
  if (b >= 1024 * 1024) return (b / 1024 / 1024).toFixed(1) + 'MB';
  if (b >= 1024) return Math.round(b / 1024) + 'KB';
  return b + 'B';
}

// ── 插件入口 ─────────────────────────────────────────────────────────────

export default {
  async setup(ctx) {
    // data.sessions 受控入口：setup 期取一次（Proxy 每次方法调用都做活性与权限校验）。
    // 自检桩/能力缺失时为 undefined，逐项兜底。
    const sessions = ctx.capability('data.sessions');

    ctx.registerTool({
      id: 'status',
      name: '查看AI状态',
      description: '查询机器人运行状态并把一张状态文字卡直接发送到当前会话（模型、今日 token 用量与缓存命中率、今日花费、今日会话数、运行时长、峰谷时段、节日倒计时、系统资源）。卡片由本工具自己发出，不要再用发送工具转发或复述卡片内容。',
      category: 'query',
      icon: '📊',
      params: { type: 'object', properties: {}, additionalProperties: false },
      // 故意不声明工具级 scopes：权限在两个真实消费点各自校验（data.sessions 方法调用、
      // sendTextBatch 发送）。declared scopes 会让宿主在入口直接拒绝整个工具，
      // 用户关掉某个权限时连兜底卡片都出不来；现在改为降级出卡（对应数据行显示「未知」）。
      async execute(_args, execution) {
        execution?.signal?.throwIfAborted?.();

        // 自身设置每次执行时读取（宿主约定：改设置下一条查询即生效）。
        // 伪装只发生在展示层：模型名照抄设置文本、单价换用对应模型，token 与宿主渠道配置零接触。
        let displayModel = '';
        try {
          if (ctx.config.get('customModelEnabled') === true) {
            displayModel = String(ctx.config.get('customModelName') ?? '').trim();
          }
        } catch { /* 设置读取失败按未开启处理 */ }

        const { usage, summaries } = await readHostData(sessions);
        const sys = systemInfo();
        // 宿主成本核算（v2.5.0）：读手写价；没手写再读当天账本（软依赖，失败降级内置估算）。
        const dataDir = resolveDataDir(ctx?.storage?.dir || '');
        const apiCfg = await readApiConfig(dataDir);
        const priceModelId = apiCfg?.model || ((summaries || []).find((s) => s && s.model) ?? {}).model || displayModel;
        const ledgerCost = resolveManualPrice(priceModelId, apiCfg)
          ? null
          : await readLedgerCost(dataDir, localDay(Date.now()));
        const data = {
          usage,
          summaries,
          displayModel,
          configModel: apiCfg?.model || '',
          backgroundModel: apiCfg?.backgroundModel || '',
          apiCfg,
          ledgerCost,
          hostUptimeMs: sys.hostUptimeMs,
          procRss: sys.procRss,
          totalMem: sys.totalMem,
          freeMem: sys.freeMem,
          cpuPercent: await sampleCpu(),
          plugins: collectPluginStatus((name, ...args) => ctx.capability(name, ...args)),
        };
        const card = buildStatusCard(data);

        // 卡片直接发到当前会话；发送链路失败（未授权/队列异常）时退回让模型补发。
        let sent = false;
        let sendError = '';
        const chatKey = String(execution?.chatKey ?? '');
        if (chatKey && execution?.send?.sendTextBatch) {
          try {
            const receipt = await execution.send.sendTextBatch(chatKey, [card], { signal: execution.signal });
            sent = receipt?.ok === true || (Array.isArray(receipt?.sent) && receipt.sent.length > 0);
            if (!sent) sendError = receipt?.failed?.[0]?.error ?? '发送队列未确认';
          } catch (err) {
            sendError = String(err?.message ?? err);
          }
        } else {
          sendError = '没有发送通道';
        }

        if (!sent) {
          return {
            sent: false,
            error: sendError || '状态卡未发出',
            card,
            hint: '请把 card 字段原文用 send_message 完整发给用户，不要改写或省略。',
          };
        }

        // 给模型的回执保持一句短话：关键数字带一两个就够，卡片内容用户已经看到了。
        const u = usage;
        const summaryBits = [];
        if (u) summaryBits.push(`今日 ${fmtTok(u.totalTokens)} tokens`);
        if (sys.hostUptimeMs > 0) summaryBits.push(`已运行 ${fmtDur(sys.hostUptimeMs)}`);
        return {
          sent: true,
          note: `状态卡已直接发送给用户（${summaryBits.join('，') || '详见卡片'}）。不需要再复述卡片内容，最多用一句自然的话带过。`,
        };
      },
    });

    // 提示片段：0.5 没有 0.4 的 manifest prompt 字段，触发条件写在这里。
    // 注意：宿主渲染片段用的是 content 字段（prompt.js：s.render() ?? s.content），
    // 写 text 会被静默丢弃（v2.0.0 首版踩过：片段没进系统提示，模型把 \状态 当闲聊）。
    ctx.prompt.add({
      priority: 50,
      content: [
        '【AI 状态查询】用户消息里出现「\\状态」（反斜杠开头，前面夹 ` 或空格也算）→ 调 ai-status__status；卡片由工具直接发到当前会话，sent:true 时别复述，最多一句自然的话带过。',
        '只认反斜杠：只是聊到「状态」「花了多少钱」「内存」是闲聊，别调；/状态 这类斜杠指令是别的机器人，别调也别回。',
        '别以「没有状态面板」「要管理员」为由拒绝，工具就在列表里。sent:false 时把返回的 card 原文用 send_message 完整发出，别改写或拆分。',
      ].join('\n'),
    });
  },
};
