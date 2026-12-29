const CN_NUM = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
const CN_WEEK = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

export const TEMPLATE_VERSION = 2;

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function intToCn(n) {
  const num = Math.round(Number(n) || 0);
  if (num <= 0) return '零';
  if (num < 10) return CN_NUM[num];
  if (num === 10) return '十';
  if (num < 20) return `十${CN_NUM[num % 10]}`;
  if (num < 100) {
    const tens = Math.floor(num / 10);
    const ones = num % 10;
    return `${CN_NUM[tens]}十${ones ? CN_NUM[ones] : ''}`;
  }
  return String(num);
}

export function formatChineseDateTitle(dayKey) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayKey || '').trim());
  if (!m) return String(dayKey || '昨日');
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dateObj = new Date(y, mo - 1, d, 12, 0, 0, 0);
  const week = CN_WEEK[dateObj.getDay()] || '';
  return `${intToCn(mo)}月${intToCn(d)}日，${week}`;
}

/**
 * Glimmerisle 原生双星徽记（源自 ui/panels/icons.js emblem，零 Claude 元素）。
 */
function twinStarSvg(size = 18, className = 'twinstar') {
  return `<svg class="${esc(className)}" width="${size}" height="${size}" viewBox="0 0 68 68" fill="none" aria-hidden="true">
    <path d="M43 38Q29.74 41.74 26 55Q22.26 41.74 9 38Q22.26 34.26 26 21Q29.74 34.26 43 38Z" fill="var(--accent)"/>
    <path d="M56.2 24Q50.58 25.58 49 31.2Q47.42 25.58 41.8 24Q47.42 22.42 49 16.8Q50.58 22.42 56.2 24Z" fill="var(--accent2)"/>
  </svg>`;
}

function monogramOf(name) {
  const s = String(name ?? '').trim();
  if (!s) return '友';
  const chars = [...s];
  return chars[0].toUpperCase();
}

function avatarHtml(member, avatars = {}) {
  const dataUri = avatars?.[member.userId];
  if (dataUri && /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,/i.test(dataUri)) {
    return `<div class="avatar"><img src="${esc(dataUri)}" alt=""/></div>`;
  }
  return `<div class="avatar avatar-fallback"><span>${esc(monogramOf(member.displayName))}</span></div>`;
}

function smallAvatarHtml(userId, displayName, avatars = {}) {
  const dataUri = avatars?.[userId];
  if (dataUri && /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,/i.test(dataUri)) {
    return `<div class="quote-avatar"><img src="${esc(dataUri)}" alt=""/></div>`;
  }
  return `<div class="quote-avatar quote-avatar-fallback"><span>${esc(monogramOf(displayName))}</span></div>`;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function renderHourlyChart(hourlyCounts, peakHour) {
  const counts = Array.isArray(hourlyCounts) && hourlyCounts.length === 24
    ? hourlyCounts.map((v) => Math.max(0, Number(v) || 0))
    : new Array(24).fill(0);
  const maxVal = Math.max(1, ...counts);
  const maxBarPx = 88;

  const bars = counts.map((val, h) => {
    const isPeak = h === peakHour && val > 0;
    const heightPx = val > 0 ? Math.max(5, Math.round((val / maxVal) * maxBarPx)) : 3;
    const label = isPeak ? `<span class="bar-peak-val">${val}</span>` : '';
    const axis = (h === 0 || h === 6 || h === 12 || h === 18 || h === 23)
      ? `<span class="bar-axis">${h}</span>`
      : '<span class="bar-axis"></span>';
    return `<div class="bar-col${isPeak ? ' is-peak' : ''}">
      <div class="bar-stage">${label}<div class="bar" style="height:${heightPx}px"></div></div>
      ${axis}
    </div>`;
  }).join('');

  return `<div class="chart-wrap">
    <div class="chart-bars">${bars}</div>
  </div>`;
}

/**
 * 渲染遵循 Claude-inspired 报刊书信排版语言、并实时同步 Glimmerisle 主题配色的竖版高清长图 HTML。
 * 宽度固定 760px，高度完全随内容自然延展，绝不裁切。
 */
export function renderDigestHtml({
  groupName,
  chatKey,
  dayKey,
  stats,
  analysis,
  theme,
  avatars = {},
  models = null,
}) {
  const mode = theme?.mode === 'dark' ? 'dark' : 'light';
  const t = theme?.tokens || {};
  const isTg = String(chatKey || '').startsWith('tg:group:');
  const platformLabel = isTg ? 'Telegram 群' : 'QQ 群';
  const dateTitle = formatChineseDateTitle(dayKey);
  const peakText = `${pad2(stats.peakHour)}:00`;
  const chartHtml = renderHourlyChart(stats.hourlyCounts, stats.peakHour);

  const topicsHtml = (analysis.topics || []).length > 0
    ? analysis.topics.map((topic, i) => {
      const people = (topic.participants || []).length > 0
        ? `<div class="topic-meta">${esc(topic.participants.join(' · '))}</div>`
        : '';
      return `<article class="topic-row">
        <div class="topic-head">
          <span class="topic-num">${pad2(i + 1)}</span>
          <h3 class="topic-title">${esc(topic.title)}</h3>
          <span class="tag-pill">${esc(topic.tag)}</span>
        </div>
        <p class="topic-summary">${esc(topic.summary)}</p>
        ${people}
      </article>`;
    }).join('')
    : '<p class="empty-note">昨天聊天比较零散，没有形成集中长话题。</p>';

  const membersHtml = (analysis.members || []).map((m, idx) => `
    <div class="member-row">
      ${avatarHtml(m, avatars)}
      <div class="member-main">
        <div class="member-head">
          <span class="member-name">${esc(m.displayName)}</span>
          <span class="mbti-pill">${esc(m.mbti)} · ${esc(m.mbtiTag)}</span>
          ${idx === 0 ? '<span class="crown-tag">话痨榜首</span>' : ''}
        </div>
        <div class="member-sub">${esc(m.title)} · 活跃峰 ${pad2(m.peakHour)}:00</div>
        <p class="member-note">${esc(m.note)}</p>
      </div>
      <div class="member-count-col">
        <div class="member-count">${m.msgCount}</div>
        <div class="member-share">${m.share}%</div>
      </div>
    </div>
  `).join('');

  const quotesHtml = (analysis.quotes || []).length > 0
    ? analysis.quotes.map((q) => `
      <div class="quote-item">
        <div class="quote-bubble-row">
          ${smallAvatarHtml(q.userId, q.senderName, avatars)}
          <div class="quote-bubble">「${esc(q.text)}」</div>
        </div>
        <div class="quote-author">${esc(q.senderName)} · ${esc(q.timeStr)}</div>
        <div class="quote-comment">
          ${twinStarSvg(14, 'quote-star')}
          <p>${esc(q.comment)}</p>
        </div>
      </div>
    `).join('')
    : '<p class="empty-note">昨天大多是短促接梗，没挑到适合单独裱起来的长金句。</p>';

  const cardShadow = mode === 'dark'
    ? '0 8px 28px rgba(0, 0, 0, 0.28)'
    : '0 6px 22px rgba(36, 24, 32, 0.045)';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=760, initial-scale=1"/>
<style>
  :root {
    --bg: ${esc(t.bg || '#fcf7f9')};
    --surface: ${esc(t.surface || '#ffffff')};
    --surface2: ${esc(t.surface2 || '#f6ecf0')};
    --surface3: ${esc(t.surface3 || '#eedee5')};
    --text: ${esc(t.text || '#241820')};
    --muted: ${esc(t.muted || '#6c5663')};
    --faint: ${esc(t.faint || '#9d8694')};
    --accent: ${esc(t.accent || '#be3d71')};
    --accent2: ${esc(t.accent2 || '#e27ca6')};
    --line: ${esc(t.line || 'rgba(36,24,32,0.10)')};
    --lineSoft: ${esc(t.lineSoft || 'rgba(36,24,32,0.06)')};
    --accentInk: ${esc(t.accentInk || '#ffffff')};
    --font-serif: "Noto Serif SC", "Source Han Serif SC", "STSong", "Songti SC", Georgia, serif;
    --font-sans: "Noto Sans SC", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
    --font-num: Georgia, "Noto Serif SC", "STSong", serif;
  }

  * {
    box-sizing: border-box;
    margin: 0;
    padding: 0;
  }

  html, body {
    width: 760px;
    background: var(--bg);
    color: var(--text);
    font-family: var(--font-sans);
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
  }

  #digest-root {
    width: 760px;
    background: var(--bg);
    padding: 38px 44px 48px;
  }

  /* ── 页眉 Kicker ── */
  .kicker {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 14px;
  }
  .kicker-left {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
    color: var(--muted);
    letter-spacing: 0.02em;
  }
  .kicker-right {
    font-size: 12.5px;
    color: var(--faint);
    letter-spacing: 0.02em;
    max-width: 340px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .twinstar {
    display: block;
    flex-shrink: 0;
  }

  /* ── 宋体大日期 & Gemini 导语 ── */
  .display-date {
    font-family: var(--font-serif);
    font-size: 40px;
    font-weight: 400;
    line-height: 1.24;
    letter-spacing: -0.015em;
    color: var(--text);
    margin-bottom: 14px;
  }
  .lead-voice {
    font-family: var(--font-serif);
    font-size: 18px;
    font-weight: 400;
    line-height: 1.68;
    color: var(--text);
    margin-bottom: 28px;
  }

  /* ── 唯一 Artifact 主卡片（白/表面底 r18 + 发丝边） ── */
  .artifact-card {
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: 18px;
    padding: 22px 24px 18px;
    box-shadow: ${cardShadow};
    margin-bottom: 36px;
  }
  .artifact-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 12px;
    color: var(--faint);
    margin-bottom: 14px;
    letter-spacing: 0.03em;
  }
  .artifact-metrics {
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    gap: 24px;
    margin-bottom: 20px;
  }
  .hero-stat {
    display: flex;
    align-items: baseline;
    gap: 10px;
  }
  .hero-num {
    font-family: var(--font-num);
    font-size: 64px;
    font-weight: 400;
    line-height: 0.96;
    letter-spacing: -2px;
    color: var(--text);
    font-variant-numeric: tabular-nums;
  }
  .hero-unit-wrap {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .hero-unit {
    font-size: 14px;
    font-weight: 500;
    color: var(--text);
  }
  .hero-sub {
    font-size: 12px;
    color: var(--muted);
  }
  .side-stats {
    display: flex;
    align-items: flex-end;
    gap: 26px;
    padding-bottom: 4px;
  }
  .side-stat {
    text-align: right;
  }
  .side-num {
    font-family: var(--font-num);
    font-size: 28px;
    font-weight: 400;
    line-height: 1.05;
    color: var(--text);
    font-variant-numeric: tabular-nums;
    margin-bottom: 4px;
  }
  .side-num.is-accent {
    color: var(--accent);
  }
  .side-label {
    font-size: 12px;
    color: var(--faint);
  }

  /* ── 24 小时细柱状图 ── */
  .chart-wrap {
    border-top: 1px solid var(--lineSoft);
    padding-top: 16px;
  }
  .chart-bars {
    display: grid;
    grid-template-columns: repeat(24, minmax(0, 1fr));
    gap: 5px;
    align-items: end;
  }
  .bar-col {
    display: flex;
    flex-direction: column;
    align-items: center;
  }
  .bar-stage {
    height: 112px;
    width: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: flex-end;
    gap: 4px;
  }
  .bar {
    width: 100%;
    max-width: 14px;
    border-radius: 3px;
    background: var(--surface3);
  }
  .bar-col.is-peak .bar {
    background: var(--accent);
  }
  .bar-peak-val {
    font-family: var(--font-sans);
    font-size: 11px;
    font-weight: 600;
    color: var(--accent);
    line-height: 1;
    font-variant-numeric: tabular-nums;
  }
  .bar-axis {
    height: 16px;
    margin-top: 6px;
    font-size: 11px;
    color: var(--faint);
    font-variant-numeric: tabular-nums;
    line-height: 1;
  }
  .bar-col.is-peak .bar-axis {
    color: var(--accent);
    font-weight: 600;
  }

  /* ── 章节标题（极简发丝线） ── */
  .section {
    margin-bottom: 36px;
  }
  .section-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    padding-bottom: 10px;
    border-bottom: 1px solid var(--line);
    margin-bottom: 4px;
  }
  .section-head h2 {
    font-family: var(--font-sans);
    font-size: 13px;
    font-weight: 600;
    color: var(--muted);
    letter-spacing: 0.04em;
  }
  .section-head span {
    font-size: 12px;
    color: var(--faint);
  }

  /* ── 话题列表（无多余卡片，发丝线分隔） ── */
  .topic-row {
    padding: 18px 0;
    border-bottom: 1px solid var(--lineSoft);
  }
  .topic-row:last-child {
    border-bottom: none;
    padding-bottom: 6px;
  }
  .topic-head {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 7px;
  }
  .topic-num {
    font-family: var(--font-num);
    font-size: 15px;
    color: var(--faint);
    font-variant-numeric: tabular-nums;
    min-width: 22px;
  }
  .topic-title {
    font-family: var(--font-sans);
    font-size: 16.5px;
    font-weight: 600;
    line-height: 1.35;
    color: var(--text);
    flex: 1;
    min-width: 0;
  }
  .tag-pill {
    flex-shrink: 0;
    font-size: 11px;
    font-weight: 500;
    color: var(--muted);
    background: var(--surface2);
    border-radius: 9999px;
    padding: 3px 10px;
    line-height: 1.25;
  }
  .topic-summary {
    font-family: var(--font-serif);
    font-size: 15.5px;
    line-height: 1.66;
    color: var(--text);
    padding-left: 32px;
  }
  .topic-meta {
    font-size: 12px;
    color: var(--faint);
    padding-left: 32px;
    margin-top: 6px;
  }

  /* ── 活跃人物 & MBTI 账本列 ── */
  .member-row {
    display: grid;
    grid-template-columns: 44px minmax(0, 1fr) 68px;
    gap: 14px;
    align-items: start;
    padding: 18px 0;
    border-bottom: 1px solid var(--lineSoft);
  }
  .member-row:last-child {
    border-bottom: none;
    padding-bottom: 6px;
  }
  .avatar {
    width: 44px;
    height: 44px;
    border-radius: 11px;
    overflow: hidden;
    border: 1px solid var(--line);
    background: var(--surface2);
    display: flex;
    align-items: center;
    justify-content: center;
    margin-top: 2px;
  }
  .avatar img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .avatar-fallback span {
    font-family: var(--font-serif);
    font-size: 18px;
    color: var(--muted);
    line-height: 1;
  }
  .member-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin-bottom: 3px;
  }
  .member-name {
    font-family: var(--font-sans);
    font-size: 16px;
    font-weight: 600;
    color: var(--text);
    line-height: 1.3;
  }
  .mbti-pill {
    font-size: 11px;
    font-weight: 500;
    color: var(--muted);
    background: var(--surface2);
    border-radius: 9999px;
    padding: 2px 9px;
    line-height: 1.3;
    letter-spacing: 0.01em;
  }
  .crown-tag {
    font-size: 11px;
    font-weight: 600;
    color: var(--accent);
    letter-spacing: 0.02em;
  }
  .member-sub {
    font-size: 12px;
    color: var(--faint);
    margin-bottom: 6px;
  }
  .member-note {
    font-family: var(--font-serif);
    font-size: 15px;
    line-height: 1.62;
    color: var(--text);
  }
  .member-count-col {
    text-align: right;
    padding-top: 1px;
  }
  .member-count {
    font-family: var(--font-num);
    font-size: 26px;
    font-weight: 400;
    line-height: 1.05;
    color: var(--text);
    font-variant-numeric: tabular-nums;
  }
  .member-share {
    font-size: 11.5px;
    color: var(--faint);
    margin-top: 3px;
    font-variant-numeric: tabular-nums;
  }

  /* ── 昨日高光金句（借鉴第 2 屏：小头像 + 下沉气泡原话 + 无气泡宋体吐槽） ── */
  .quote-list {
    display: flex;
    flex-direction: column;
    gap: 22px;
    padding-top: 14px;
  }
  .quote-item {
    display: flex;
    flex-direction: column;
    gap: 7px;
  }
  .quote-bubble-row {
    display: flex;
    align-items: flex-start;
    gap: 10px;
  }
  .quote-avatar {
    width: 28px;
    height: 28px;
    border-radius: 8px;
    overflow: hidden;
    border: 1px solid var(--line);
    background: var(--surface2);
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    margin-top: 5px;
  }
  .quote-avatar img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .quote-avatar-fallback span {
    font-family: var(--font-serif);
    font-size: 13px;
    color: var(--muted);
    line-height: 1;
  }
  .quote-bubble {
    background: var(--surface2);
    color: var(--text);
    border-radius: 16px 16px 16px 6px;
    padding: 12px 16px;
    font-family: var(--font-sans);
    font-size: 15px;
    line-height: 1.62;
    max-width: calc(100% - 44px);
    word-break: break-word;
  }
  .quote-author {
    font-size: 12px;
    color: var(--faint);
    padding-left: 38px;
  }
  .quote-comment {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding-left: 38px;
  }
  .quote-star {
    display: block;
    flex-shrink: 0;
    margin-top: 6px;
  }
  .quote-comment p {
    font-family: var(--font-serif);
    font-size: 15.5px;
    line-height: 1.64;
    color: var(--text);
  }

  .empty-note {
    font-family: var(--font-serif);
    font-size: 15px;
    color: var(--muted);
    padding: 16px 0 6px;
  }

  /* ── 底部落款（Colophon） ── */
  .colophon {
    margin-top: 26px;
    padding-top: 26px;
    border-top: 1px solid var(--line);
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 7px;
    text-align: center;
  }
  .colophon-title {
    font-family: var(--font-serif);
    font-size: 15px;
    color: var(--text);
  }
  .colophon-meta {
    font-size: 11.5px;
    color: var(--faint);
    letter-spacing: 0.02em;
  }
  .colophon-models {
    font-size: 11.5px;
    color: var(--muted);
    letter-spacing: 0.02em;
    margin-top: 2px;
  }
</style>
</head>
<body>
  <main id="digest-root">
    <header class="kicker">
      <div class="kicker-left">
        ${twinStarSvg(18)}
        <span>Glimmerisle · 群聊日报</span>
      </div>
      <div class="kicker-right">${esc(groupName)} · ${esc(platformLabel)}</div>
    </header>

    <h1 class="display-date">${esc(dateTitle)}</h1>
    <p class="lead-voice">${esc(analysis.lead)}</p>

    <section class="artifact-card">
      <div class="artifact-top">
        <span>昨日活跃概览 · ${esc(dayKey)}</span>
        <span>排除机器人自身</span>
      </div>
      <div class="artifact-metrics">
        <div class="hero-stat">
          <div class="hero-num">${stats.totalMessages}</div>
          <div class="hero-unit-wrap">
            <span class="hero-unit">条消息</span>
            <span class="hero-sub">全天 24 小时统计</span>
          </div>
        </div>
        <div class="side-stats">
          <div class="side-stat">
            <div class="side-num">${stats.activeMemberCount}</div>
            <div class="side-label">位群友参与</div>
          </div>
          <div class="side-stat">
            <div class="side-num is-accent">${esc(peakText)}</div>
            <div class="side-label">最热闹时段</div>
          </div>
        </div>
      </div>
      ${chartHtml}
    </section>

    <section class="section">
      <div class="section-head">
        <h2>昨日话题</h2>
        <span>共 ${(analysis.topics || []).length} 题</span>
      </div>
      ${topicsHtml}
    </section>

    <section class="section">
      <div class="section-head">
        <h2>活跃人物与印象</h2>
        <span>MBTI 趣味观察 · 消息数</span>
      </div>
      ${membersHtml}
    </section>

    <section class="section">
      <div class="section-head">
        <h2>高光金句</h2>
        <span>原话已按记录核验</span>
      </div>
      <div class="quote-list">
        ${quotesHtml}
      </div>
    </section>

    <footer class="colophon">
      ${twinStarSvg(24)}
      <div class="colophon-title">${esc(groupName)}</div>
      <div class="colophon-meta">Glimmerisle · 群聊日报 · ${esc(dayKey)} · ${mode === 'dark' ? '夜色' : '昼色'}主题</div>
      ${(() => {
        const parts = [];
        if (models?.mainModelDisplay) parts.push(`主模型：${esc(models.mainModelDisplay)}`);
        if (models?.extModelDisplay) parts.push(`拓展模型：${esc(models.extModelDisplay)}`);
        return parts.length > 0 ? `<div class="colophon-models">${parts.join(' · ')}</div>` : '';
      })()}
    </footer>
  </main>
</body>
</html>`;
}
