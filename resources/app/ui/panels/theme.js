// 控制台主题引擎（shell 与所有面板共享）
// ---------------------------------------------------------------------------
// 为什么单独一个文件：面板运行在 iframe 里，与 shell 是不同文档，
// 但两边都通过 /panels/ 加载同一份 JS，主题逻辑只写一遍。
//
// ⚠️ 关键约束（踩过的坑）：面板 iframe 是 sandbox='allow-scripts'（无 allow-same-origin）
// → opaque origin，读不到宿主存储，shell 也拿不到它的 contentDocument。
// 所以分发只能走：config.json（真源）→ shell 应用 → RPC/事件推给 iframe。
//
// 方案模型（用户定稿）：
//   亮色基准 / 暗色基准 = 出厂默认项，不可被"覆盖式保存"污染，随时能回到；
//   在任一基准上改动了任何一项 → 进入"已修改态"（仍属于该基准的编辑中状态）；
//   把编辑中的方案"另存为" → 得到一个**独立于亮/暗基准之外**的自定义方案（可多个）。
//   自定义方案是完整方案：配色 + 圆角 + 密度 + 侧栏 + 按钮排布 + 背景。
//
// 契约不变：只写 CSS 变量与少量布局 data 属性，不新增组件样式。

import {accountStorageKey,accountResourceUrl} from './account-scope.js';
import {isVideoBackground,syncBackgroundVideo} from './background-media.js';
import {normalizeVisual,applyVisualStyles} from './visual-style.js';
import {applyIconOverrides} from './icons.js';
import {normalizeIconOverrides} from './icon-customization.js';
const KEY = accountStorageKey('glimmerisle.theme.v1');

const colorTransitionGates = new WeakMap();
const COLOR_DURATION = '--theme-color-duration';

/** Hold only color transitions for one render; never animate or obscure the document. */
export function holdThemeColorTransitions(doc) {
  const view = doc?.defaultView, style = doc?.documentElement?.style;
  if (!view?.requestAnimationFrame || !style?.getPropertyValue || !style?.removeProperty) return;
  const media = view.matchMedia?.('(prefers-reduced-motion: reduce)');
  if (doc.visibilityState === 'hidden' || media?.matches) { colorTransitionGates.get(doc)?.finish(); return; }
  let gate = colorTransitionGates.get(doc);
  if (!gate) {
    const previous = style.getPropertyValue(COLOR_DURATION), priority = style.getPropertyPriority(COLOR_DURATION);
    gate = { frame: 0 };
    gate.finish = () => {
      view.cancelAnimationFrame(gate.frame);
      if (previous) style.setProperty(COLOR_DURATION, previous, priority);
      else style.removeProperty(COLOR_DURATION);
      doc.removeEventListener('visibilitychange', visibility);
      view.removeEventListener('pagehide', gate.finish);
      media?.removeEventListener?.('change', preference);
      colorTransitionGates.delete(doc);
    };
    const visibility = () => { if (doc.visibilityState === 'hidden') gate.finish(); };
    const preference = () => { if (media.matches) gate.finish(); };
    doc.addEventListener('visibilitychange', visibility);
    view.addEventListener('pagehide', gate.finish, { once: true });
    media?.addEventListener?.('change', preference);
    colorTransitionGates.set(doc, gate);
  }
  view.cancelAnimationFrame(gate.frame);
  style.setProperty(COLOR_DURATION, '0ms');
  gate.frame = view.requestAnimationFrame(() => {
    gate.frame = view.requestAnimationFrame(gate.finish);
  });
}

/** 系统浅/深色检测（Node 或无 matchMedia 时安全回落为浅色）。 */
export function systemPrefersDark() {
  try {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : false;
  } catch {
    return false;
  }
}

/** 间距基准（4 的倍数），密度倍率在其上缩放。 */
const SPACING = { 1: 4, 2: 8, 3: 12, 4: 16, 5: 20, 6: 24, 8: 32 };

/** 项目亮色基准（星穹蓝紫 · 白昼）：干净冷白画布、纯白卡片与矢车菊蓝紫。 */
export const LIGHT_BASE = {
  bg: '#f5f7fc', surface: '#ffffff', surface2: '#eef1f8', surface3: '#e3e8f4',
  text: '#171b2b', muted: '#57607a', faint: '#8891ab',
  accent: '#4f63e7', accent2: '#9a5cf6', gradient: false,
  line: '#171b2b18', lineSoft: '#171b2b0d',
  good: '#1f8a62', warn: '#c2831d', bad: '#d6455d',
  accentInk: '#ffffff',
  bgImage: '', bgOpacity: 0.08, bgBlur: 0, bgFit: 'cover',
  bgRotate: 0, bgZoom: 1, bgOffsetX: 0, bgOffsetY: 0,
};

/**
 * 项目暗色基准（星穹蓝紫 · 夜间）：星夜深蓝、星云蓝紫与高可读浅星白字。
 */
export const DARK_BASE = {
  bg: '#0f121e', surface: '#161a2b', surface2: '#1f243a', surface3: '#29304d',
  text: '#f2f4fc', muted: '#a2aac8', faint: '#6c7596',
  accent: '#8295ff', accent2: '#cf8aff', gradient: false,
  line: '#dce3ff1f', lineSoft: '#dce3ff10',
  good: '#4cc994', warn: '#f0c469', bad: '#f07184',
  accentInk: '#0c1022',
  bgImage: '', bgOpacity: 0.12, bgBlur: 0, bgFit: 'cover',
  bgRotate: 0, bgZoom: 1, bgOffsetX: 0, bgOffsetY: 0,
};

/** 外观模式白名单；保留既有配置标识以兼容历史配置。 */
export const STYLE_MODES = new Set(['astral', 'endfield', 'classic', 'signal', 'flux']);

/** Shared settings contract. The editor, validator and CSS painter use one vocabulary. */
export const PERSONALIZATION_GROUPS = Object.freeze([
  { id: 'typography', label: '文字' }, { id: 'shapes', label: '轮廓与阴影' },
  { id: 'controls', label: '按钮与输入' }, { id: 'navigation', label: '导航与布局' },
  { id: 'data', label: '卡片与列表' }, { id: 'dialogs', label: '弹窗' },
  { id: 'interaction', label: '交互状态' }, { id: 'ripple', label: '按压波纹' },
  { id: 'brand', label: '左上角图标' }, { id: 'motion', label: '图标与动效' },
]);
const range = (key, group, label, value, min, max, step = 1, unit = 'px', extra = {}) =>
  ({ key, group, label, type: 'range', default: value, min, max, step, unit, ...extra });
const choice = (key, group, label, value, options) => ({ key, group, label, type: 'select', default: value, options });
export const PERSONALIZATION_FIELDS = Object.freeze([
  choice('fontFamily', 'typography', '字体', 'system', [{value:'system',label:'系统默认'},{value:'humanist',label:'圆润无衬线'},{value:'serif',label:'衬线'},{value:'mono',label:'等宽'}]),
  ...[['bodyFont','正文字体'],['titleFont','标题字体'],['codeFont','代码字体']].map(([key,label])=>({key,label,group:'typography',type:'font',default:''})),
  range('fontSize', 'typography', '正文字号', 13, 11, 18),
  range('fontWeight', 'typography', '正文字重', 400, 300, 700, 100, ''),
  range('headingWeight', 'typography', '标题字重', 600, 400, 800, 100, ''),
  range('headingScale', 'typography', '标题比例', 1, .85, 1.35, .05, '×'),
  range('lineHeight', 'typography', '文字行距', 1.65, 1.25, 2.1, .05, '×'),
  range('letterSpacing', 'typography', '字间距', 0, -.3, 1.5, .1),
  range('codeFontSize', 'typography', '代码字号', 11, 10, 18),
  ...[['radiusButton','按钮圆角'],['radiusInput','输入框圆角'],['radiusCard','卡片圆角'],['radiusDialog','弹窗圆角']].map(([key,label]) => range(key,'shapes',label,-1,-1,40,1,'px',{autoValue:-1,autoLabel:'跟随圆角基准'})),
  choice('buttonShape', 'shapes', '主按钮轮廓', 'theme', [{value:'theme',label:'跟随主题'},{value:'round',label:'圆角'},{value:'square',label:'直角'}]),
  range('borderWidth', 'shapes', '边框粗细', 1, 0, 3, .5),
  range('shadowStrength', 'shapes', '阴影深度', 1, 0, 2, .1, '×'),
  range('shadowBlur', 'shapes', '阴影柔化', 32, 0, 64),
  range('controlHeight', 'controls', '控件最小高度', 36, 28, 56),
  range('controlFontSize', 'controls', '按钮字号', 12, 11, 18),
  range('controlFontWeight', 'controls', '按钮字重', 600, 400, 800, 100, ''),
  range('inputFontSize', 'controls', '输入框字号', 13, 11, 18),
  range('choiceSize', 'controls', '勾选框与单选框大小', 15, 12, 24),
  range('rangeHeight', 'controls', '滑条点击高度', 20, 16, 36),
  range('buttonPaddingX', 'controls', '按钮左右留白', 12, 6, 30),
  range('buttonPaddingY', 'controls', '按钮上下留白', 7, 4, 18),
  range('inputPaddingX', 'controls', '输入框左右留白', 12, 6, 28),
  range('inputPaddingY', 'controls', '输入框上下留白', 7, 4, 18),
  range('sidebarWidth', 'navigation', '主导航宽度', 224, 180, 340),
  {key:'rail',group:'navigation',label:'主导航底色',type:'color',default:'',automatic:true,autoLabel:'跟随页面底色'},
  range('settingsSidebarWidth', 'navigation', '设置导航宽度', 170, 140, 280),
  range('navigationFontSize', 'navigation', '导航字号', 13, 11, 18),
  range('navigationHeight', 'navigation', '导航项高度', 46, 36, 68),
  range('navigationIconScale', 'navigation', '导航图标比例', 1, .8, 1.35, .05, '×'),
  range('navigationGap', 'navigation', '导航项间距', 4, 2, 16),
  range('topbarHeight', 'navigation', '顶栏高度', 44, 36, 72),
  range('pagePadding', 'navigation', '页面留白', 16, 8, 36),
  range('cardPadding', 'data', '卡片留白', 16, 8, 36),
  range('listGap', 'data', '列表间距', 12, 2, 24),
  range('tablePaddingX', 'data', '表格左右留白', 12, 4, 28),
  range('tablePaddingY', 'data', '表格上下留白', 12, 4, 24),
  range('tableFontSize', 'data', '表格字号', 12, 11, 18),
  range('scrollbarWidth', 'data', '滚动条宽度', 5, 3, 12),
  range('dialogWidth', 'dialogs', '弹窗基准宽度', 560, 400, 1200, 20),
  range('dialogPadding', 'dialogs', '弹窗留白', 24, 12, 40),
  range('overlayOpacity', 'dialogs', '遮罩深度', .5, 0, .9, .05, '%', {displayScale:100}),
  range('backdropBlur', 'dialogs', '遮罩模糊', 0, 0, 16),
  ...[['hoverColor','悬停颜色'],['selectedColor','选中颜色'],['focusColor','聚焦颜色']].map(([key,label])=>({key,group:'interaction',label,type:'color',default:'',automatic:true,autoLabel:'跟随强调色'})),
  range('hoverTint', 'interaction', '悬停底色浓度', 8, 0, 30, 1, '%'),
  range('selectedTint', 'interaction', '选中底色浓度', 10, 0, 40, 1, '%'),
  range('focusWidth', 'interaction', '聚焦轮廓粗细', 2, 1, 4, .5),
  range('hoverLift', 'interaction', '按钮悬停浮起', 1, 0, 4, .5),
  range('disabledOpacity', 'interaction', '禁用控件可见度', .45, .25, .8, .05, '%',{displayScale:100}),
  {key:'rippleEnabled',group:'ripple',label:'按压波纹',type:'boolean',default:true},
  {key:'rippleColor',group:'ripple',label:'波纹颜色',type:'color',default:'',automatic:true,autoLabel:'跟随主题'},
  range('rippleSpread', 'ripple', '扩散范围', 8, 0, 32),
  range('rippleSpeed', 'ripple', '波纹速度', 1, .25, 3, .05, '×'),
  range('brandIconSize', 'brand', '左上角图标大小', 36, 20, 64),
  range('brandMotionSpeed', 'brand', '左上角图标速度', 1, .25, 2, .05, '×', {hint:'1× · 每秒 8 次'}),
  range('iconSize', 'motion', '图标基准大小', 20, 14, 36),
  range('iconStroke', 'motion', '图标线条粗细', 1.8, .8, 3, .1),
  range('iconMotionScale', 'motion', '图标动作幅度', 1, 0, 1.8, .1, '×'),
  range('iconMotionSpeed', 'motion', '图标播放速度', 1, .5, 2, .1, '×'),
  {key:'iconMotionEnabled',group:'motion',label:'图标动效',type:'boolean',default:true},
  range('motionDuration', 'motion', '界面过渡时长', 1, .4, 2, .1, '×'),
  range('motionScale', 'motion', '界面动作幅度', 1, 0, 2, .1, '×'),
  {key:'interfaceMotionEnabled',group:'motion',label:'界面动效',type:'boolean',default:true},
].map(Object.freeze));
const PERSONALIZATION_DEFAULTS = Object.fromEntries(PERSONALIZATION_FIELDS.map(field => [field.key, field.default]));
const FONT_FAMILIES = Object.freeze({
  system: "'Segoe UI', 'Microsoft YaHei UI', 'PingFang SC', system-ui, sans-serif",
  humanist: "'Aptos', 'Trebuchet MS', 'Microsoft YaHei UI', 'PingFang SC', sans-serif",
  serif: "'Noto Serif SC', 'Source Han Serif SC', 'Songti SC', 'SimSun', Georgia, serif",
  mono: "'Cascadia Mono', 'SFMono-Regular', Consolas, 'Microsoft YaHei UI', monospace",
});

/** Accept only bounded numbers, named font stacks, booleans and hex paints. */
export function normalizePersonalization(input = {}) {
  const out = {};
  for (const field of PERSONALIZATION_FIELDS) {
    const value = input?.[field.key];
    if (field.type === 'range') {
      const number = value === '' || value == null || typeof value === 'boolean' ? NaN : Number(value);
      out[field.key] = Number.isFinite(number) ? Math.min(field.max, Math.max(field.min, number)) : field.default;
    } else if (field.type === 'boolean') out[field.key] = typeof value === 'boolean' ? value : field.default;
    else if (field.type === 'select') out[field.key] = field.options.some(option => option.value === value) ? value : field.default;
    else if (field.type === 'font') out[field.key] = typeof value==='string'&&value.length<=160&&!/[\x00-\x1f\x7f;{}<>\\]/.test(value)?value.trim():'';
    else out[field.key] = typeof value === 'string' && /^#(?:[\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})$/i.test(value) ? value : field.default;
  }
  return out;
}

/** 成型风格预设：八大系列明暗 16 套配色（兼容历史 preset 键名）。 */
export const PRESETS = {
  geminiLight: {
    label: '星穹蓝紫 · 白昼',
    note: '星穹蓝紫 · 白昼冷白',
    tokens: {
      bg: '#f5f7fc', surface: '#ffffff', surface2: '#eef1f8', surface3: '#e3e8f4',
      text: '#171b2b', muted: '#57607a', faint: '#8891ab',
      accent: '#4f63e7', accent2: '#9a5cf6', gradient: false,
      line: '#171b2b18', lineSoft: '#171b2b0d',
      good: '#1f8a62', warn: '#c2831d', bad: '#d6455d',
      accentInk: '#ffffff',
      styleMode: 'astral',
    },
  },
  geminiDark: {
    label: '星穹蓝紫 · 夜间',
    note: '星穹蓝紫 · 星夜深蓝',
    tokens: {
      bg: '#0f121e', surface: '#161a2b', surface2: '#1f243a', surface3: '#29304d',
      text: '#f2f4fc', muted: '#a2aac8', faint: '#6c7596',
      accent: '#8295ff', accent2: '#cf8aff', gradient: false,
      line: '#dce3ff1f', lineSoft: '#dce3ff10',
      good: '#4cc994', warn: '#f0c469', bad: '#f07184',
      accentInk: '#0c1022',
      styleMode: 'astral',
    },
  },
  gptLight: {
    label: '翡翠青绿 · 白昼',
    note: '翡翠青绿 · 清净白昼',
    tokens: {
      bg: '#f6f8f7', surface: '#ffffff', surface2: '#edf1ef', surface3: '#e1e8e5',
      text: '#16201d', muted: '#52625d', faint: '#859690',
      accent: '#0f8366', accent2: '#1b9e96', gradient: false,
      line: '#16201d18', lineSoft: '#16201d0d',
      good: '#0f8366', warn: '#c0821d', bad: '#d1495b',
      accentInk: '#ffffff',
      styleMode: 'astral',
    },
  },
  gptDark: {
    label: '翡翠青绿 · 夜间',
    note: '翡翠青绿 · 石墨青夜',
    tokens: {
      bg: '#111415', surface: '#181d1e', surface2: '#21282a', surface3: '#2c3538',
      text: '#eef3f2', muted: '#9ba9a5', faint: '#687773',
      accent: '#28c39b', accent2: '#4cd3c7', gradient: false,
      line: '#d8ece71c', lineSoft: '#d8ece70f',
      good: '#3dd0a5', warn: '#ebb960', bad: '#ef7280',
      accentInk: '#071b15',
      styleMode: 'astral',
    },
  },
  claudeLight: {
    label: '暖珀赤橙 · 白昼',
    note: '暖珀赤橙 · 柔润奶白',
    tokens: {
      bg: '#faf8f5', surface: '#ffffff', surface2: '#f2eee9', surface3: '#e8e2da',
      text: '#1f1b18', muted: '#655c55', faint: '#968c84',
      accent: '#c2552d', accent2: '#de8348', gradient: false,
      line: '#1f1b1817', lineSoft: '#1f1b180c',
      good: '#2a855e', warn: '#b8761c', bad: '#c8424a',
      accentInk: '#ffffff',
      styleMode: 'astral',
    },
  },
  claudeDark: {
    label: '暖珀赤橙 · 夜间',
    note: '暖珀赤橙 · 暖炭赤陶',
    tokens: {
      bg: '#141211', surface: '#1c1917', surface2: '#26221f', surface3: '#322d29',
      text: '#f5f1ec', muted: '#b3a9a0', faint: '#7c736b',
      accent: '#e8835c', accent2: '#f2ad72', gradient: false,
      line: '#f2e8df1c', lineSoft: '#f2e8df0f',
      good: '#52c291', warn: '#edb65e', bad: '#ef6f76',
      accentInk: '#1d0e08',
      styleMode: 'astral',
    },
  },
  crimsonLight: {
    label: '素影绯红 · 白昼',
    note: '素影绯红 · 净白极简',
    tokens: {
      bg: '#f7f7f9', surface: '#ffffff', surface2: '#efeff3', surface3: '#e4e5eb',
      text: '#1b1a22', muted: '#5e5d6b', faint: '#8f8f9e',
      accent: '#c93448', accent2: '#8c56e8', gradient: false,
      line: '#1b1a2217', lineSoft: '#1b1a220c',
      good: '#27875f', warn: '#bd7c1e', bad: '#c93448',
      accentInk: '#ffffff',
      styleMode: 'astral',
    },
  },
  crimsonDark: {
    label: '素影绯红 · 夜间',
    note: '素影绯红 · 暗夜绯红',
    tokens: {
      bg: '#121216', surface: '#19191f', surface2: '#23232b', surface3: '#2e2e38',
      text: '#f3f3f7', muted: '#a7a7b5', faint: '#727282',
      accent: '#ef596c', accent2: '#b38aff', gradient: false,
      line: '#ececf81c', lineSoft: '#ececf80f',
      good: '#53c292', warn: '#ecb55b', bad: '#f16c7b',
      accentInk: '#1f070c',
      styleMode: 'astral',
    },
  },
  sakuraLight: {
    label: '樱雾粉岚 · 白昼',
    note: '樱雾粉岚 · 淡樱粉白',
    tokens: {
      bg: '#fcf7f9', surface: '#ffffff', surface2: '#f6ecf0', surface3: '#eedee5',
      text: '#241820', muted: '#6c5663', faint: '#9d8694',
      accent: '#be3d71', accent2: '#e27ca6', gradient: false,
      line: '#24182017', lineSoft: '#2418200c',
      good: '#228761', warn: '#c07f1e', bad: '#cf3e58',
      accentInk: '#ffffff',
      styleMode: 'astral',
    },
  },
  sakuraDark: {
    label: '樱雾粉岚 · 夜间',
    note: '樱雾粉岚 · 暮紫樱夜',
    tokens: {
      bg: '#161115', surface: '#1f181d', surface2: '#2a2027', surface3: '#362932',
      text: '#f7eff4', muted: '#b9a3b0', faint: '#826d7a',
      accent: '#f082ae', accent2: '#f5a8c8', gradient: false,
      line: '#f5dce81c', lineSoft: '#f5dce80f',
      good: '#4fc999', warn: '#efc068', bad: '#f47288',
      accentInk: '#210914',
      styleMode: 'astral',
    },
  },
  oceanLight: {
    label: '晴海天青 · 白昼',
    note: '晴海天青 · 晴空蔚蓝',
    tokens: {
      bg: '#f4f8fb', surface: '#ffffff', surface2: '#e9f1f7', surface3: '#dce8f2',
      text: '#13202b', muted: '#4d6275', faint: '#8095a8',
      accent: '#0d74b8', accent2: '#239cd4', gradient: false,
      line: '#13202b17', lineSoft: '#13202b0c',
      good: '#1c8867', warn: '#bd801b', bad: '#cf4459',
      accentInk: '#ffffff',
      styleMode: 'astral',
    },
  },
  oceanDark: {
    label: '晴海天青 · 夜间',
    note: '晴海天青 · 深海幽蓝',
    tokens: {
      bg: '#0d141c', surface: '#131d28', surface2: '#1b2836', surface3: '#243446',
      text: '#eef5fb', muted: '#9ab0c4', faint: '#667d92',
      accent: '#4cb5f5', accent2: '#6ad2f5', gradient: false,
      line: '#d8ecff1c', lineSoft: '#d8ecff0f',
      good: '#48ca9d', warn: '#eebc62', bad: '#f17083',
      accentInk: '#061826',
      styleMode: 'astral',
    },
  },
  amberLight: {
    label: '琥珀流金 · 白昼',
    note: '琥珀流金 · 暖阳米金',
    tokens: {
      bg: '#fbf9f3', surface: '#ffffff', surface2: '#f4efe3', surface3: '#eae2d0',
      text: '#231e14', muted: '#695f4c', faint: '#998e79',
      accent: '#9e6208', accent2: '#d89b2b', gradient: false,
      line: '#231e1417', lineSoft: '#231e140c',
      good: '#27865e', warn: '#9e6208', bad: '#cc444b',
      accentInk: '#ffffff',
      styleMode: 'astral',
    },
  },
  amberDark: {
    label: '琥珀流金 · 夜间',
    note: '琥珀流金 · 焦糖黑金',
    tokens: {
      bg: '#14120d', surface: '#1c1912', surface2: '#272219', surface3: '#342d21',
      text: '#f7f3e8', muted: '#b8ae99', faint: '#817764',
      accent: '#eab043', accent2: '#f5cc72', gradient: false,
      line: '#f5ebd31c', lineSoft: '#f5ebd30f',
      good: '#50c492', warn: '#eab043', bad: '#ef7178',
      accentInk: '#1f1504',
      styleMode: 'astral',
    },
  },
  inkLight: {
    label: '墨韵极简 · 白昼',
    note: '墨韵极简 · 宣纸素白',
    tokens: {
      bg: '#f6f6f6', surface: '#ffffff', surface2: '#ededed', surface3: '#e2e2e2',
      text: '#161618', muted: '#5c5c63', faint: '#8c8c94',
      accent: '#2b2d36', accent2: '#55596a', gradient: false,
      line: '#16161818', lineSoft: '#1616180d',
      good: '#1f875f', warn: '#b87d1a', bad: '#c9404f',
      accentInk: '#ffffff',
      styleMode: 'astral',
    },
  },
  inkDark: {
    label: '墨韵极简 · 夜间',
    note: '墨韵极简 · 砚台纯黑',
    tokens: {
      bg: '#101012', surface: '#17171a', surface2: '#212126', surface3: '#2c2c33',
      text: '#f3f3f5', muted: '#a3a3ad', faint: '#6f6f7a',
      accent: '#d6d9e4', accent2: '#9fa6ba', gradient: false,
      line: '#ffffff1c', lineSoft: '#ffffff0f',
      good: '#4bc794', warn: '#ebb95f', bad: '#ef6e7c',
      accentInk: '#111217',
      styleMode: 'astral',
    },
  },
};

/** 历史预设键名兼容映射。 */
const LEGACY_PRESET_MAP = Object.freeze({
  kaedeLight: 'crimsonLight',
  kaedeDark: 'crimsonDark',
  aquaLight: 'geminiLight',
  aquaDark: 'geminiDark',
});

/** 八套明暗成对主题（设置面板点击时同步更新昼夜两套槽位）。 */
export const THEME_PAIRS = Object.freeze([
  {
    id: 'gemini',
    label: '星穹蓝紫',
    note: '白昼冷白 · 星夜深蓝',
    lightKey: 'geminiLight',
    darkKey: 'geminiDark',
    light: PRESETS.geminiLight.tokens,
    dark: PRESETS.geminiDark.tokens,
  },
  {
    id: 'gpt',
    label: '翡翠青绿',
    note: '清净白昼 · 石墨青夜',
    lightKey: 'gptLight',
    darkKey: 'gptDark',
    light: PRESETS.gptLight.tokens,
    dark: PRESETS.gptDark.tokens,
  },
  {
    id: 'claude',
    label: '暖珀赤橙',
    note: '柔润奶白 · 暖炭赤陶',
    lightKey: 'claudeLight',
    darkKey: 'claudeDark',
    light: PRESETS.claudeLight.tokens,
    dark: PRESETS.claudeDark.tokens,
  },
  {
    id: 'crimson',
    label: '素影绯红',
    note: '净白极简 · 暗夜绯红',
    lightKey: 'crimsonLight',
    darkKey: 'crimsonDark',
    light: PRESETS.crimsonLight.tokens,
    dark: PRESETS.crimsonDark.tokens,
  },
  {
    id: 'sakura',
    label: '樱雾粉岚',
    note: '淡樱粉白 · 暮紫樱夜',
    lightKey: 'sakuraLight',
    darkKey: 'sakuraDark',
    light: PRESETS.sakuraLight.tokens,
    dark: PRESETS.sakuraDark.tokens,
  },
  {
    id: 'ocean',
    label: '晴海天青',
    note: '晴空蔚蓝 · 深海幽蓝',
    lightKey: 'oceanLight',
    darkKey: 'oceanDark',
    light: PRESETS.oceanLight.tokens,
    dark: PRESETS.oceanDark.tokens,
  },
  {
    id: 'amber',
    label: '琥珀流金',
    note: '暖阳米金 · 焦糖黑金',
    lightKey: 'amberLight',
    darkKey: 'amberDark',
    light: PRESETS.amberLight.tokens,
    dark: PRESETS.amberDark.tokens,
  },
  {
    id: 'ink',
    label: '墨韵极简',
    note: '宣纸素白 · 砚台纯黑',
    lightKey: 'inkLight',
    darkKey: 'inkDark',
    light: PRESETS.inkLight.tokens,
    dark: PRESETS.inkDark.tokens,
  },
].map(Object.freeze));

/** 出厂默认值（预设未覆盖时的兜底：默认按系统浅/深偏好起始）。 */
export const DEFAULT_THEME = {
  preset: 'geminiLight',
  ...LIGHT_BASE,
  ...PERSONALIZATION_DEFAULTS,
  radius: 12,
  density: 1,       // 间距倍率：0.85 紧凑 / 1 标准 / 1.25 宽松
  sidebar: 'left',  // left | right | hidden
  btnAlign: 'left', // left | center | right
  styleMode: 'astral',
};

/** 参与方案的配色/背景键。 */
const SCHEMA_KEYS = ['bg', 'surface', 'surface2', 'surface3', 'text', 'muted', 'faint', 'accent', 'accent2', 'good', 'warn', 'bad', 'line', 'lineSoft', 'accentInk', 'bgImage', 'bgOpacity', 'bgBlur', 'bgFit', 'bgRotate', 'bgZoom', 'bgOffsetX', 'bgOffsetY'];
/** 形状/布局键（也属于一套完整方案）。 */
const LAYOUT_KEYS = ['radius', 'density', 'sidebar', 'btnAlign', 'styleMode', 'visual', 'icons', ...PERSONALIZATION_FIELDS.map(field => field.key)];

/** bgZoom is a normalized selection in the current viewport's media plane. */
export function normalizeBackgroundCrop(input = {}) {
  const zoom = Number(input.bgZoom);
  const scale = Number.isFinite(zoom) && zoom > 0 ? Math.min(1, Math.max(0.2, zoom)) : 1;
  const limit = (1 - scale) * 50;
  const offset = (value) => Number.isFinite(Number(value)) ? Math.min(limit, Math.max(-limit, Number(value))) : 0;
  const angle = Number(input.bgRotate);
  return { scale, offsetX: offset(input.bgOffsetX), offsetY: offset(input.bgOffsetY),
    rotate: Number.isFinite(angle) ? ((angle % 360) + 360) % 360 : 0 };
}

/** Shared paint in the viewport-shaped plane; tiles scale with that plane. */
export function backgroundPaint(fit) {
  if (fit === 'repeat') return { size: '50% auto', repeat: 'repeat', position: '0% 0%' };
  return { size: fit === 'contain' ? 'contain' : 'cover', repeat: 'no-repeat', position: '50% 50%' };
}

/** 合并出厂默认 + 用户覆盖，保证缺字段也有值。 */
export function normalizeTheme(input) {
  const t = { ...DEFAULT_THEME, ...(input ?? {}) };
  Object.assign(t, normalizePersonalization(t));
  t.visual = normalizeVisual(t.visual);
  t.icons = normalizeIconOverrides(t.icons);
  if (t.gradient === undefined || t.gradient === null) t.gradient = false;
  return t;
}

/** 从"方案对象"里抽出完整方案（配色+背景+布局），缺失回落给定基准。 */
export function normalizeScheme(input, base = DEFAULT_THEME) {
  const out = { ...base };
  for (const k of [...SCHEMA_KEYS, ...LAYOUT_KEYS, 'gradient']) {
    const v = input?.[k];
    if (v !== undefined && v !== null && (v !== '' || PERSONALIZATION_FIELDS.some(field => field.key === k && field.automatic))) out[k] = v;
  }
  if (typeof input?.gradient === 'boolean') out.gradient = input.gradient;
  Object.assign(out, normalizePersonalization(out));
  out.visual = normalizeVisual(out.visual);
  out.icons = normalizeIconOverrides(out.icons);
  return out;
}

/* ---------------------------------------------------------------- 方案存储 */

/**
 * 旧结构（扁平 ui.uikit.*）→ 新结构（mode + light/dark/custom）。
 * 老配置里那套配色一律归到"暗色基准的编辑态"，用户的既有外观不丢。
 */
export function migrateUikit(raw) {
  const u = raw && typeof raw === 'object' ? raw : {};
  // custom 用「id → 方案」的映射而不是数组：设置表单的路径是 ui.uikit.custom.<id>.tokens.bg，
  // 数组下标路径在 form 的 setPath 里会退化成对象，导致结构损坏。
  const asMap = (v) => {
    if (Array.isArray(v)) return Object.fromEntries(v.filter(Boolean).map((c) => [c.id, { name: c.name, tokens: c.tokens }]));
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    return {};
  };
  // 旧扁平键（配色/背景/布局）先捞出来：只认方案词汇表内的键，
  // 下游 normalizeScheme 也只读这些，过滤后写回更干净。
  const flat = {};
  for (const k of [...SCHEMA_KEYS, ...LAYOUT_KEYS]) if (u[k] !== undefined) flat[k] = u[k];
  if (typeof u.gradient === 'boolean') flat.gradient = u.gradient;
  const hasAppearance = Object.keys(flat).length > 0;
  // mode 存在即视为新结构（哪怕还没有任何颜色编辑）——否则 {mode:'light'}
  // 会被误判成旧扁平结构，mode 被强制回 'dark'，亮色预设永远选不中。
  if (u.mode !== undefined || u.custom || u.light || u.dark) {
    // ⚠️ 新结构字段与旧扁平键可以并存：旧配置首次编辑只 POST 子路径（ui.uikit.dark.x），
    // 服务端深合并后就是「旧根键 + 新 dark 子键」的中间态。这里必须把旧键折叠进
    // 暗色编辑态（低优先级，新结构值覆盖），否则遗留配色会被静默丢弃、
    // 界面当场回落默认（实测：改一次强调色后旧底色全丢）。
    // 语义与下方纯扁平分支一致：老外观一律归到暗色编辑态。
    const mergedDark = u.dark && typeof u.dark === 'object' ? { ...flat, ...u.dark } : (hasAppearance ? flat : null);
    return {
      mode: typeof u.mode === 'string' && u.mode ? u.mode : 'system',
      light: u.light && typeof u.light === 'object' ? u.light : null,
      dark: mergedDark,
      custom: asMap(u.custom),
    };
  }
  // 全新默认：跟随系统浅/深色；若存在旧扁平键，保留进 dark 槽
  return { mode: 'system', light: null, dark: hasAppearance ? flat : null, custom: {} };
}

/** 按 mode 取出当前生效的方案（含布局与背景）；system 模式实时跟随系统浅/深色。 */
export function resolveScheme(uikit, { systemDark } = {}) {
  const store = migrateUikit(uikit);
  const darkFallback = { ...DEFAULT_THEME, ...DARK_BASE, preset: 'geminiDark' };
  const lightFallback = { ...DEFAULT_THEME, ...LIGHT_BASE, preset: 'geminiLight' };
  const useDark = typeof systemDark === 'boolean' ? systemDark : systemPrefersDark();
  if (store.mode === 'system') {
    return useDark
      ? normalizeScheme(store.dark, darkFallback)
      : normalizeScheme(store.light, lightFallback);
  }
  if (store.mode === 'light') return normalizeScheme(store.light, lightFallback);
  if (store.mode === 'dark') return normalizeScheme(store.dark, darkFallback);
  if (store.mode.startsWith('custom:')) {
    const id = store.mode.slice(7);
    const found = store.custom[id];
    if (found) return normalizeScheme(found.tokens, useDark ? darkFallback : lightFallback);
  }
  return useDark ? normalizeScheme(null, darkFallback) : normalizeScheme(null, lightFallback);
}

/** 生成一个自定义方案 id。 */
export function newSchemeId() {
  return `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** 把当前编辑态另存为独立自定义方案（与亮/暗基准互不干扰）。 */
export function saveCustom(uikit, name, scheme) {
  const store = migrateUikit(uikit);
  const id = newSchemeId();
  const entry = { name: String(name || '未命名方案').slice(0, 40), tokens: normalizeScheme(scheme) };
  store.custom = { ...store.custom, [id]: entry };
  store.mode = `custom:${id}`;
  return { store, entry, id };
}

/** 删除自定义方案；若正在使用则回落到跟随系统。 */
export function deleteCustom(uikit, id) {
  const store = migrateUikit(uikit);
  const next = { ...store.custom };
  delete next[id];
  store.custom = next;
  if (store.mode === `custom:${id}`) store.mode = 'system';
  return store;
}

/** 重命名自定义方案。 */
export function renameCustom(uikit, id, name) {
  const store = migrateUikit(uikit);
  const hit = store.custom[id];
  if (!hit) return store;
  store.custom = { ...store.custom, [id]: { ...hit, name: String(name || hit.name).slice(0, 40) } };
  return store;
}

/** 把某个基准（light/dark）的编辑态写回存储。 */
export function putSlot(uikit, slot, scheme) {
  const store = migrateUikit(uikit);
  if (slot === 'light' || slot === 'dark') store[slot] = normalizeScheme(scheme);
  store.mode = slot;
  return store;
}

/** 清掉某个基准的编辑态（恢复出厂）。 */
export function resetSlot(uikit, slot) {
  const store = migrateUikit(uikit);
  if (slot === 'light' || slot === 'dark') store[slot] = null;
  store.mode = slot;
  return store;
}

/* ------------------------------------------------------------------ 应用 */

/**
 * 背景图地址消毒：只允许 http(s) 绝对地址或站内 /api/ 路径，
 * 且不含引号/分号/反斜杠/括号等能跳出 CSS 值的字符（防 CSS 注入）。
 * 另：把历史遗留的 /api/uikit/background/xxx 迁移到静态别名 /ui/backgrounds/xxx
 * —— <img> 无法带 token 头，走 API 会401 裂图（详见 routes.js 上传路由注释）。
 */
export function safeBgUrl(raw) {
  const v = String(raw ?? '').trim();
  if (!v) return '';
  if (/["'\\;()<>[\]{}]/.test(v)) return '';
  if (/^\/api\/uikit\/background\/[A-Za-z0-9._-]+$/.test(v)) {
    return accountResourceUrl(v);
  }
  if (/^\/(?:accounts\/[a-f0-9-]{36}\/)?ui\/backgrounds\/[A-Za-z0-9._-]+$/i.test(v)) return accountResourceUrl(v);
  if (/^(https?:\/\/|\/api\/)/i.test(v)) return accountResourceUrl(v);
  return '';
}

/** Keep a chosen accent label when readable; otherwise derive ink for the paint only. */
export function readableAccentInk(accent, preferred, accent2 = accent) {
  const luminance = value => {
    let hex = String(value ?? '').replace(/^#/, '');
    if (/^[0-9a-f]{3}$/i.test(hex)) hex = [...hex].map(char => char + char).join('');
    if (!/^[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(hex)) return null;
    const rgb = [0, 2, 4].map(at => parseInt(hex.slice(at, at + 2), 16) / 255)
      .map(channel => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
    return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
  };
  const backgrounds = [luminance(accent), luminance(accent2)].filter(value => value !== null);
  if (!backgrounds.length) return preferred || DEFAULT_THEME.accentInk;
  const score = value => {
    const ink = luminance(value);
    if (ink === null) return 0;
    return Math.min(...backgrounds.map(background => (Math.max(ink, background) + 0.05) / (Math.min(ink, background) + 0.05)));
  };
  if (score(preferred) >= 4.5) return preferred;
  return score('#000000') >= score('#ffffff') ? '#000000' : '#ffffff';
}

/** Explicit paint DTO for an untrusted iframe. Never forward a full config/theme object. */
export function publicPanelTheme(input) {
  const theme = normalizeTheme(input), out = {};
  const colors = ['bg', 'surface', 'surface2', 'surface3', 'text', 'muted', 'faint', 'accent', 'accent2', 'line', 'lineSoft', 'good', 'warn', 'bad', 'accentInk'];
  const hexColor = /^#(?:[\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})$/i;
  for (const key of colors) out[key] = typeof theme[key] === 'string' && hexColor.test(theme[key]) ? theme[key] : DEFAULT_THEME[key];
  const bounded = (value, fallback, min, max) => Number.isFinite(Number(value)) ? Math.min(max, Math.max(min, Number(value))) : fallback;
  out.radius = bounded(theme.radius, DEFAULT_THEME.radius, 0, 16);
  out.density = bounded(theme.density, DEFAULT_THEME.density, 0.7, 1.4);
  out.sidebar = ['left', 'right', 'hidden'].includes(theme.sidebar) ? theme.sidebar : DEFAULT_THEME.sidebar;
  out.btnAlign = ['left', 'center', 'right'].includes(theme.btnAlign) ? theme.btnAlign : DEFAULT_THEME.btnAlign;
  out.styleMode = STYLE_MODES.has(theme.styleMode) ? theme.styleMode : DEFAULT_THEME.styleMode;
  out.gradient = theme.gradient === true;
  const mappedPreset = LEGACY_PRESET_MAP[theme.preset] ?? theme.preset;
  out.preset = Object.hasOwn(PRESETS, mappedPreset) ? mappedPreset : DEFAULT_THEME.preset;
  Object.assign(out, normalizePersonalization(theme));
  out.visual = normalizeVisual(theme.visual);
  out.icons = normalizeIconOverrides(theme.icons);
  return out;
}

/**
 * 把主题写进 CSS 变量与布局属性。
 * 无 DOM 时（Node 侧 import 本模块做纯逻辑使用）只更新内存态、跳过样式写入——
 * 必须这样：panel-registry.js 会被 Node 测试 import，链式加载本模块时不能崩。
 */
export function applyTheme(t) {
  const theme = normalizeTheme(t);
  const s = typeof document !== 'undefined' ? document.documentElement?.style : null;
  if (!s) return theme;
  applyVisualStyles(document,theme.visual);
  applyIconOverrides(document,theme.icons);
  holdThemeColorTransitions(document);

  const light = theme.preset === 'light' || (() => {
    const hex = String(theme.bg ?? '').replace(/^#/, '');
    if (!/^[0-9a-f]{6}$/i.test(hex)) return false;
    const rgb = [0, 2, 4].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255);
    return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722 > 0.55;
  })();
  s.setProperty('--overlay', theme.bg);
  s.setProperty('--line-strong', `color-mix(in srgb, ${theme.line} 70%, ${theme.text})`);
  s.setProperty('--focus', theme.accent);
  s.setProperty('--bevel', 'none');
  s.setProperty('--press', 'none');

  s.setProperty('--bg', theme.bg);
  s.setProperty('--surface', theme.surface);
  s.setProperty('--surface-2', theme.surface2);
  s.setProperty('--surface-3', theme.surface3);
  s.setProperty('--text', theme.text);
  s.setProperty('--muted', theme.muted);
  s.setProperty('--faint', theme.faint);
  s.setProperty('--accent', theme.accent);
  s.setProperty('--accent-2', theme.accent2);
  s.setProperty('--good', theme.good);
  s.setProperty('--warn', theme.warn);
  s.setProperty('--bad', theme.bad);
  s.setProperty('--line', theme.line);
  s.setProperty('--line-soft', theme.lineSoft);

  // shell 与 panels 历史上是两套变量名（同名但有个别名差异）。
  // 这里把别名一并写掉，一套 token 覆盖两边，避免"面板换了皮肤、外壳没换"。
  s.setProperty('--canvas', theme.bg);
  s.setProperty('--rail', theme.rail || theme.bg);        // 侧栏默认与主背景同色
  s.setProperty('--surface-raised', theme.surface3);
  s.setProperty('--surface2', theme.surface2);
  s.setProperty('--ink', theme.text);
  s.setProperty('--accent-ink', readableAccentInk(theme.accent, theme.accentInk, theme.gradient ? theme.accent2 : theme.accent));
  s.setProperty('--danger', theme.bad);
  s.setProperty('--cyan', theme.accent);
  s.setProperty('--secondary', theme.accent2 || theme.accent);
  s.setProperty('--warm', theme.warn);
  if (light) {
    s.setProperty(
      '--backdrop-glow',
      `radial-gradient(880px 520px at 12% -6%, color-mix(in srgb, ${theme.accent2 || theme.accent} 4.5%, transparent), transparent 65%), radial-gradient(740px 480px at 90% 104%, color-mix(in srgb, ${theme.accent} 3.5%, transparent), transparent 65%)`
    );
  } else {
    s.setProperty(
      '--backdrop-glow',
      `radial-gradient(840px 480px at 14% -8%, color-mix(in srgb, ${theme.accent} 10%, transparent), transparent 65%), radial-gradient(720px 460px at 88% 106%, color-mix(in srgb, ${theme.accent2 || theme.accent} 8%, transparent), transparent 65%)`
    );
  }

  // 圆角：由基准推导一族，保持组件间比例
  const rawRadius = Number(theme.radius);
  const r = Number.isFinite(rawRadius) ? Math.max(0, Math.min(16, rawRadius)) : DEFAULT_THEME.radius;
  s.setProperty('--r-sm', `${r === 0 ? 0 : Math.max(2, Math.round(r * 0.7))}px`);
  s.setProperty('--r-md', `${r}px`);
  s.setProperty('--r-2', `${r}px`);
  s.setProperty('--r-lg', `${Math.round(r * 1.4)}px`);
  s.setProperty('--r-pill', '999px');

  // 间距：按密度倍率缩放（不用 calc，直接算成具体值，避免嵌套变量）
  const d = Number.isFinite(Number(theme.density)) ? Math.min(1.4,Math.max(.7,Number(theme.density))) : 1;
  for (const [k, base] of Object.entries(SPACING)) {
    s.setProperty(`--sp-${k}`, `${Math.round(base * d)}px`);
  }

  // All editable component tokens are painted in both documents. Keep numeric
  // values bounded before interpolation; free-form CSS never crosses the RPC.
  const p = normalizePersonalization(theme);
  const put = (name, value, unit = '') => s.setProperty(name, `${value}${unit}`);
  put('--density', d);
  s.setProperty('--font-sans', p.bodyFont ? `${JSON.stringify(p.bodyFont)}, ${FONT_FAMILIES[p.fontFamily]}` : FONT_FAMILIES[p.fontFamily]);
  s.setProperty('--font-serif', "'Source Han Serif SC', 'Noto Serif SC', 'Songti SC', 'STSong', Georgia, serif");
  s.setProperty('--font-display', p.titleFont ? `${JSON.stringify(p.titleFont)}, var(--font-sans)` : p.fontFamily === 'system' ? "'Bahnschrift', 'Aptos Narrow', 'Arial Narrow', var(--font-sans)" : FONT_FAMILIES[p.fontFamily]);
  s.setProperty('--font-mono', p.codeFont ? `${JSON.stringify(p.codeFont)}, monospace` : FONT_FAMILIES.mono);
  s.setProperty('--font-heading',p.titleFont?`${JSON.stringify(p.titleFont)}, var(--font-sans)`:'var(--font-sans)');
  for (const [name,key,unit] of [
    ['--font-size','fontSize','px'], ['--font-weight','fontWeight',''], ['--heading-weight','headingWeight',''],
    ['--heading-scale','headingScale',''], ['--line-height','lineHeight',''], ['--letter-spacing','letterSpacing','px'], ['--code-font-size','codeFontSize','px'],
    ['--border-width','borderWidth','px'], ['--control-height','controlHeight','px'], ['--control-font-size','controlFontSize','px'], ['--control-font-weight','controlFontWeight',''], ['--input-font-size','inputFontSize','px'], ['--choice-size','choiceSize','px'], ['--range-height','rangeHeight','px'],
    ['--button-padding-x','buttonPaddingX','px'], ['--button-padding-y','buttonPaddingY','px'], ['--input-padding-x','inputPaddingX','px'], ['--input-padding-y','inputPaddingY','px'],
    ['--sidebar-width','sidebarWidth','px'], ['--settings-sidebar-width','settingsSidebarWidth','px'], ['--navigation-font-size','navigationFontSize','px'],
    ['--navigation-height','navigationHeight','px'], ['--navigation-icon-scale','navigationIconScale',''], ['--navigation-gap','navigationGap','px'],
    ['--topbar-height','topbarHeight','px'], ['--page-padding','pagePadding','px'], ['--card-padding','cardPadding','px'], ['--list-gap','listGap','px'],
    ['--table-padding-x','tablePaddingX','px'], ['--table-padding-y','tablePaddingY','px'], ['--table-font-size','tableFontSize','px'], ['--scrollbar-width','scrollbarWidth','px'],
    ['--dialog-width','dialogWidth','px'], ['--dialog-padding','dialogPadding','px'], ['--overlay-opacity','overlayOpacity',''], ['--backdrop-blur','backdropBlur','px'],
    ['--focus-width','focusWidth','px'], ['--disabled-opacity','disabledOpacity',''],
    ['--icon-size','iconSize','px'], ['--theme-icon-size','iconSize','px'], ['--icon-stroke','iconStroke',''],
    ['--icon-motion-scale','iconMotionScale',''], ['--icon-motion-speed','iconMotionSpeed',''],
    ['--brand-icon-size','brandIconSize','px'], ['--brand-motion-speed','brandMotionSpeed',''],
    ['--ripple-spread','rippleSpread','px'], ['--ripple-speed','rippleSpeed',''],
  ]) put(name, p[key], unit);
  s.setProperty('--ripple-color', p.rippleColor);
  put('--type-scale', p.fontSize / 13);
  put('--navigation-icon-slot', Math.max(28, p.iconSize * 1.4 * p.navigationIconScale), 'px');
  put('--brand-icon-slot', Math.max(45, p.brandIconSize + 9), 'px');
  const smallRadius = r === 0 ? 0 : Math.max(2, Math.round(r * .7));
  const radii = { button:p.radiusButton, input:p.radiusInput, card:p.radiusCard, dialog:p.radiusDialog };
  for (const [kind,value] of Object.entries(radii)) put(`--radius-${kind}`, value < 0 ? (kind === 'button' || kind === 'input' ? smallRadius : r) : value, 'px');
  const cutButton = p.buttonShape === 'theme' && theme.styleMode === 'endfield';
  s.setProperty('--button-primary-radius', p.buttonShape === 'square' || cutButton ? '0px' : 'var(--radius-button)');
  s.setProperty('--button-clip-path', cutButton ? 'polygon(0 0, calc(100% - 7px) 0, 100% 7px, 100% 100%, 7px 100%, 0 calc(100% - 7px))' : 'none');
  s.setProperty('--shadow-lift', light
    ? `0 12px ${p.shadowBlur}px rgb(15 23 42 / ${Math.min(.28, .08 * p.shadowStrength)})`
    : `0 12px ${p.shadowBlur}px rgb(4 6 16 / ${Math.min(.5, .14 * p.shadowStrength)})`);
  const hover = p.hoverColor || theme.accent, selected = p.selectedColor || theme.accent;
  s.setProperty('--hover-color', hover);
  s.setProperty('--selected-color', selected);
  s.setProperty('--focus', p.focusColor || theme.accent);
  s.setProperty('--hover-soft', `color-mix(in srgb, ${hover} ${p.hoverTint}%, transparent)`);
  s.setProperty('--hover-surface', `color-mix(in srgb, ${hover} ${p.hoverTint}%, var(--surface-2))`);
  s.setProperty('--accent-soft', `color-mix(in srgb, ${selected} ${p.selectedTint}%, transparent)`);
  s.setProperty('--selected-surface', `color-mix(in srgb, ${selected} ${p.selectedTint}%, var(--surface))`);
  s.setProperty('--accent-line', `color-mix(in srgb, ${selected} 50%, var(--line))`);
  const motionFactor = p.interfaceMotionEnabled ? p.motionDuration : 0;
  const motionScale = p.interfaceMotionEnabled ? p.motionScale : 0;
  put('--motion-duration-factor', motionFactor);
  put('--motion-scale', motionScale);
  for (const [name,value] of [['--motion-fast',120],['--motion-base',220],['--motion-slow',380],['--rail-motion-duration',320]]) put(name, value * motionFactor, 'ms');
  put('--hover-lift', p.hoverLift * motionScale, 'px');
  put('--press-scale', 1 - .015 * motionScale);

  // 渐变开关：关闭时 accent2 回落到 accent，避免半途变色
  s.setProperty('--accent-grad', theme.gradient
    ? `linear-gradient(90deg, ${theme.accent}, ${theme.accent2})`
    : theme.accent);

  // 背景图（可选）：地址先消毒，非法值一律当"没设"
  const bgUrl = safeBgUrl(theme.bgImage);
  const bgVideo=isVideoBackground(bgUrl);
  s.setProperty('--bg-image', bgUrl&&!bgVideo ? `url("${bgUrl}")` : 'none');
  s.setProperty('--bg-video-fit',theme.bgFit==='contain'?'contain':'cover');
  syncBackgroundVideo(document,bgVideo?bgUrl:'');
  const op = Number(theme.bgOpacity);
  s.setProperty('--bg-opacity', String(Number.isFinite(op) ? Math.min(1, Math.max(0, op)) : 0.12));
  const blur = Number(theme.bgBlur);
  s.setProperty('--bg-blur', `${Number.isFinite(blur) ? Math.min(40, Math.max(0, blur)) : 0}px`);
  const paint = backgroundPaint(theme.bgFit);
  s.setProperty('--bg-fit', paint.size);
  s.setProperty('--bg-repeat', paint.repeat);
  s.setProperty('--bg-position', paint.position);

  // 与编辑器共用选区定义。宿主先旋转原图，再把选区移到中心并按倒数
  // 放大：57% 是取原图57%的范围，而不是把整张图缩到57%。
  const crop = normalizeBackgroundCrop(theme);
  s.setProperty('--bg-rotate', `${crop.rotate}deg`);
  s.setProperty('--bg-zoom', String(crop.scale));
  s.setProperty('--bg-offset-x', `${crop.offsetX}%`);
  s.setProperty('--bg-offset-y', `${crop.offsetY}%`);
  s.setProperty('--bg-crop-scale', String(1 / crop.scale));
  s.setProperty('--bg-shift-x', `${-crop.offsetX / crop.scale}%`);
  s.setProperty('--bg-shift-y', `${-crop.offsetY / crop.scale}%`);

  // 布局偏好用 data 属性，由 common.css / shell 的属性选择器消费
  const body = typeof document !== 'undefined' ? document.body : null;
  if (body) {
    document.documentElement.classList?.toggle('theme-light', light);
    document.documentElement.dataset.theme = light ? 'light' : 'dark';
    body.classList?.toggle('theme-light', light);
    s.setProperty('color-scheme', light ? 'light' : 'dark');
    body.dataset.sidebar = theme.sidebar;
    body.dataset.btnAlign = theme.btnAlign;
    // 模式标识用于形状与质感；显示名称使用配色描述。
    // 未知值回落到出厂默认模式。
    body.dataset.styleMode = STYLE_MODES.has(String(theme.styleMode)) ? String(theme.styleMode) : 'astral';
    body.dataset.gradient = theme.gradient ? 'on' : 'off';
    body.dataset.bgImage = bgUrl ? 'on' : 'off';
    body.dataset.bgMedia = bgVideo?'video':bgUrl?'image':'none';
    // 面板侧不画背景图（只有 shell 画），否则 shell + 每个 iframe 各一层会叠成两层。
    // panels/common.css 消费这个属性把 body::before 关掉。
    body.dataset.bgOwner = 'shell';
    body.dataset.iconMotion = p.iconMotionEnabled ? 'on' : 'off';
    body.dataset.rippleMotion = p.rippleEnabled ? 'on' : 'off';
    body.dataset.interfaceMotion = p.interfaceMotionEnabled ? 'on' : 'off';
    // Page-specific compact controls keep their established defaults. Only an
    // explicit user adjustment overrides a page's local size or shape rule.
    const overrides = {
      buttonSize:['controlFontSize'], buttonWeight:['controlFontWeight'], inputSize:['inputFontSize'], controlHeight:['controlHeight'],
      buttonPadding:['buttonPaddingX','buttonPaddingY'], inputPadding:['inputPaddingX','inputPaddingY'],
      buttonRadius:['radiusButton','buttonShape'], inputRadius:['radiusInput'], cardRadius:['radiusCard'], dialogRadius:['radiusDialog'],
      borders:['borderWidth'], cardPadding:['cardPadding'], listGap:['listGap'], tableSize:['tableFontSize'], tablePadding:['tablePaddingX','tablePaddingY'],
      dialogWidth:['dialogWidth'], dialogPadding:['dialogPadding'], choiceSize:['choiceSize'], rangeHeight:['rangeHeight'],
      codeSize:['codeFontSize'], scrollbarWidth:['scrollbarWidth'], disabledOpacity:['disabledOpacity'],
      statePaint:['hoverColor','selectedColor','hoverTint','selectedTint'],
    };
    for(const [name,keys] of Object.entries(overrides))body.dataset[`custom${name[0].toUpperCase()+name.slice(1)}`]=keys.some(key=>p[key]!==PERSONALIZATION_DEFAULTS[key])?'on':'off';
  }
  return theme;
}

/** 读当前主题：优先内存态，其次宿主存储（仅 shell 能读到），兜底按系统浅/深偏好生成。 */
let memoryTheme = null;
export function getCurrentTheme() {
  if (memoryTheme) return normalizeTheme(memoryTheme);
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return normalizeTheme(JSON.parse(raw));
  } catch { /* opaque origin（面板 iframe）读不到，正常 */ }
  return resolveScheme({ mode: 'system' });
}

/** 写主题（shell 侧：内存 + 可选宿主存储镜像）。 */
export function writeTheme(theme, { persist = true } = {}) {
  const t = normalizeTheme(theme);
  memoryTheme = t;
  if (persist) {
    try { localStorage.setItem(KEY, JSON.stringify(t)); } catch { /* 面板侧读不到宿主存储，忽略 */ }
  }
  applyTheme(t);
  return t;
}

/** During point-editing, change one stylesheet instead of repainting every token. */
export function writeVisualTheme(visual) {
  const t={...getCurrentTheme(),visual:normalizeVisual(visual)};memoryTheme=t;
  if(typeof document!=='undefined')applyVisualStyles(document,t.visual);
  return t;
}

/** 应用某个预设（保留用户的圆角/密度/布局等非颜色偏好）。 */
export function applyPreset(name, base = getCurrentTheme()) {
  const resolved = LEGACY_PRESET_MAP[name] ?? name;
  const preset = PRESETS[resolved];
  if (!preset) return base;
  return writeTheme({ ...base, preset: resolved, ...preset.tokens });
}

/** 出厂重置（回到跟随系统默认方案）。 */
export function resetTheme() {
  memoryTheme = null;
  try { localStorage.removeItem(KEY); } catch { /* 忽略 */ }
  const t = resolveScheme({ mode: 'system' });
  applyTheme(t);
  return t;
}

// 自执行：有 DOM 时才应用。能读到（shell）就用读到的，读不到（面板 iframe）
// 就先用出厂默认，等 shell 通过 RPC 推送真正主题。
// 无 DOM（Node 侧 import 本模块）时完全跳过 —— 见 applyTheme 的注释。
if (typeof document !== 'undefined') applyTheme(getCurrentTheme());

// 面板侧：接收 shell 推送的主题（面板自身读不到宿主存储，只能靠这条通道）。
// persist=false —— 面板是 opaque origin，写宿主存储会抛异常。
if (typeof window !== 'undefined') {
  window.addEventListener('qq-theme', (e) => {
    if (e?.detail) writeTheme(e.detail, { persist: false });
  });
  window.addEventListener('qq-visual-style',e=>writeVisualTheme(e.detail));
}
