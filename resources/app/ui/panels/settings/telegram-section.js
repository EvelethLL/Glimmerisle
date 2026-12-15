import { createIcon } from '../icons.js';

const DIGITS_RE = /^[1-9]\d{0,18}$/;
const NEGATIVE_DIGITS_RE = /^-?[1-9]\d{0,18}$/;
const OWNER_ID_RE = /^[1-9]\d{4,18}$/;

export function parseTgIdList(raw) {
  return [...new Set(String(raw ?? '').split(/[，,\s]+/).map((item) => item.trim()).filter(Boolean))];
}

export function validateTgIdList(raw, { allowNegative = false } = {}) {
  const values = Array.isArray(raw)
    ? [...new Set(raw.map((v) => String(v ?? '').trim()).filter(Boolean))]
    : parseTgIdList(raw);
  const re = allowNegative ? NEGATIVE_DIGITS_RE : DIGITS_RE;
  const bad = values.find((item) => !re.test(item));
  if (bad) {
    return {
      ok: false,
      values,
      error: allowNegative
        ? `群 ID 格式无效：${bad}（应为数字或 -100... 群号）`
        : `ID 格式无效：${bad}（应为正整数 Telegram 数字 ID）`,
    };
  }
  return { ok: true, values, error: '' };
}

export function normalizeOwnerLinksDraft(rows) {
  if (!Array.isArray(rows)) return { ok: true, links: [], error: '' };
  const links = [];
  const seen = new Set();
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i] ?? {};
    const qqId = String(row.qqId ?? row.qq ?? '').trim();
    const tgId = String(row.tgId ?? row.tg ?? '').trim();
    if (!qqId && !tgId) continue;
    if (!OWNER_ID_RE.test(qqId) || !OWNER_ID_RE.test(tgId)) {
      return {
        ok: false,
        links,
        error: `第 ${i + 1} 行绑定需要填写有效的 QQ 号与 Telegram 数字 ID（5~19 位数字）`,
      };
    }
    const pairKey = `${qqId}:${tgId}`;
    if (seen.has(pairKey)) continue;
    seen.add(pairKey);
    links.push({ qqId, tgId });
  }
  return { ok: true, links, error: '' };
}

export function formatTelegramStatusSummary(tgStatus = null) {
  const s = tgStatus && typeof tgStatus === 'object' ? tgStatus : {};
  const enabled = s.enabled === true;
  const hasToken = s.hasToken === true;
  const connected = s.connected === true;
  const botTag = s.botUsername ? `@${s.botUsername}` : (s.botFirstName || 'Telegram Bot');
  const displayName = s.botFirstName && s.botUsername
    ? `${s.botFirstName} · @${s.botUsername}`
    : botTag;

  if (!enabled) {
    return {
      phase: 'idle',
      connected: false,
      title: 'Telegram 双平台已关闭',
      detail: '开启下方开关并填好 Bot Token 后，可与 QQ 同时在线。',
    };
  }
  if (!hasToken) {
    return {
      phase: 'idle',
      connected: false,
      title: '尚未配置 Bot Token',
      detail: '从 @BotFather 获取 Token 并填写后会自动连接。',
    };
  }
  if (s.error) {
    return {
      phase: 'error',
      connected: false,
      title: connected ? `${displayName}（有最近报错）` : 'Telegram 连接异常',
      detail: String(s.error),
    };
  }
  if (connected) {
    const extra = [];
    if (Number.isFinite(Number(s.knownChatsCount)) && Number(s.knownChatsCount) > 0) {
      extra.push(`已识别 ${Number(s.knownChatsCount)} 个会话`);
    }
    if (Number.isFinite(Number(s.ownerLinksCount)) && Number(s.ownerLinksCount) > 0) {
      extra.push(`${Number(s.ownerLinksCount)} 组跨软件绑定`);
    }
    return {
      phase: 'ready',
      connected: true,
      title: `${displayName} · 已连接`,
      detail: extra.length ? extra.join(' · ') : '长轮询在线中，与 QQ 双平台并行运行',
    };
  }
  return {
    phase: 'verifying',
    connected: false,
    title: '正在连接 Telegram…',
    detail: '若长时间未连上，请检查代理或点「测试连接」排查。',
  };
}

export function mountTelegramSection({ host, read, write, request, save, doc = host.ownerDocument }) {
  let disposed = false;
  let statusTicket = 0;
  let testing = false;
  let latestStatus = null;
  let draftRows = [];
  let dirtyDraft = false;

  const el = (tag, cls, textValue) => {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (textValue !== undefined) node.textContent = textValue;
    return node;
  };

  // Top status summary card (matches onebot's .settings-inline-summary)
  const summary = el('div', 'settings-inline-summary full tg-status-summary');
  summary.dataset.phase = 'loading';
  const summaryText = el('div', 'tg-status-text');
  const summaryTitle = el('strong', '', '读取 Telegram 状态…');
  const summaryDetail = el('small', '', '正在检查双平台连接状态');
  summaryText.append(summaryTitle, summaryDetail);

  const actions = el('div', 'tg-status-actions');
  const testBtn = el('button', 'tg-test-btn', '测试连接');
  testBtn.type = 'button';
  const refreshBtn = el('button', 'tg-refresh-btn');
  refreshBtn.type = 'button';
  refreshBtn.setAttribute('aria-label', '刷新 Telegram 状态');
  refreshBtn.title = '刷新 Telegram 状态';
  refreshBtn.append(createIcon('refresh', { size: 18 }));
  actions.append(testBtn, refreshBtn);
  summary.append(summaryText, actions);

  const testResult = el('p', 'muted tg-test-result full');
  testResult.setAttribute('role', 'status');
  testResult.setAttribute('aria-live', 'polite');
  testResult.hidden = true;

  function renderStatus(tgStatus) {
    latestStatus = tgStatus;
    const view = formatTelegramStatusSummary(tgStatus);
    summary.dataset.phase = view.phase;
    summary.dataset.connected = String(view.connected);
    summaryTitle.textContent = view.title;
    summaryDetail.textContent = view.detail;
  }

  async function refreshStatus() {
    const ticket = ++statusTicket;
    try {
      const payload = await request('GET', '/api/telegram/status');
      if (!disposed && ticket === statusTicket) renderStatus(payload);
    } catch {
      try {
        const fallback = await request('GET', '/api/status');
        if (!disposed && ticket === statusTicket) {
          if (fallback?.telegram) renderStatus(fallback.telegram);
          else renderStatus({
            enabled: read('telegram.enabled') === true,
            hasToken: read('telegram.hasToken') === true,
            connected: false,
            error: '当前运行版本尚未加载 Telegram 状态接口，重启 Glimmerisle.exe 后可查看完整状态',
          });
        }
      } catch (err) {
        if (!disposed && ticket === statusTicket) {
          summary.dataset.phase = 'error';
          summaryTitle.textContent = 'Telegram 状态读取失败';
          summaryDetail.textContent = String(err?.message || err);
        }
      }
    }
  }

  async function runTest() {
    if (testing || disposed) return;
    testing = true;
    testBtn.disabled = true;
    testBtn.textContent = '测试中…';
    testResult.hidden = false;
    testResult.className = 'muted tg-test-result full';
    testResult.textContent = '正在调用 Telegram getMe 探测连通性…';
    try {
      await save?.();
      const res = await request('POST', '/api/telegram/test', {
        apiBaseUrl: read('telegram.apiBaseUrl') || undefined,
        proxyUrl: read('telegram.proxyUrl') ?? '',
      });
      if (disposed) return;
      if (res?.ok) {
        testResult.className = 'tg-test-result tg-test-ok full';
        const name = res.botUsername ? `@${res.botUsername}` : (res.botFirstName || res.botId || 'Bot');
        testResult.textContent = `连接成功：${name}（Bot ID: ${res.botId || '未知'}）`;
        void refreshStatus();
      } else {
        testResult.className = 'field-error tg-test-result full';
        testResult.textContent = `测试失败：${res?.error || '未知错误'}`;
      }
    } catch (err) {
      if (disposed) return;
      const msg = String(err?.message || err);
      testResult.className = 'field-error tg-test-result full';
      testResult.textContent = /未授权的面板|403/.test(msg)
        ? '请重启一次 Glimmerisle.exe 以放行测试接口（其余设置修改已可直接保存生效）'
        : `测试失败：${msg}`;
    } finally {
      if (!disposed) {
        testing = false;
        testBtn.disabled = false;
        testBtn.textContent = '测试连接';
      }
    }
  }

  refreshBtn.addEventListener('click', () => { void refreshStatus(); });
  testBtn.addEventListener('click', () => { void runTest(); });

  // Owner links visual editor (QQ <-> TG)
  const linksBox = el('div', 'setting-field full tg-owner-links-box');
  const linksHead = el('div', 'tg-owner-links-head');
  const linksTitle = el('span', 'field-title', 'QQ ↔ Telegram 主人绑定（跨平台共享同一份印象、记忆与近况）');
  const addBtn = el('button', 'tg-owner-link-add', '+ 添加绑定');
  addBtn.type = 'button';
  linksHead.append(linksTitle, addBtn);

  const linksHint = el('small', 'field-hint tg-owner-links-hint', '把你的 QQ 号和 Telegram 数字 ID 绑成同一个人；私聊印象记忆会自动合并，切换软件时也能接上刚才的话题。');
  const linksList = el('div', 'tg-owner-links');
  const linksError = el('small', 'field-error tg-owner-links-error');
  linksError.setAttribute('role', 'status');
  linksError.setAttribute('aria-live', 'polite');
  linksError.hidden = true;
  linksBox.append(linksHead, linksHint, linksList, linksError);

  function syncDraftFromConfig() {
    if (dirtyDraft) return;
    const raw = read('telegram.ownerLinks');
    draftRows = Array.isArray(raw)
      ? raw.map((item) => ({ qqId: String(item?.qqId ?? item?.qq ?? ''), tgId: String(item?.tgId ?? item?.tg ?? '') }))
      : [];
  }

  function validateAndCommit() {
    const result = normalizeOwnerLinksDraft(draftRows);
    if (!result.ok) {
      linksError.textContent = result.error;
      linksError.hidden = false;
      for (const inp of linksList.querySelectorAll('input')) {
        const val = inp.value.trim();
        if (val && !OWNER_ID_RE.test(val)) inp.setAttribute('aria-invalid', 'true');
      }
      return false;
    }
    linksError.textContent = '';
    linksError.hidden = true;
    for (const inp of linksList.querySelectorAll('input')) inp.removeAttribute('aria-invalid');
    dirtyDraft = false;
    write('telegram.ownerLinks', result.links, true);
    return true;
  }

  function renderOwnerLinkRows() {
    linksList.replaceChildren();
    if (draftRows.length === 0) {
      const emptyNote = el('p', 'muted tg-owner-links-empty', '尚未添加绑定；点击右上角「+ 添加绑定」录入你的 QQ 号和 Telegram ID。');
      linksList.append(emptyNote);
      return;
    }
    draftRows.forEach((item, idx) => {
      const rowEl = el('div', 'tg-owner-link-row');
      const qqLabel = el('label', 'tg-owner-link-cell');
      const qqSpan = el('span', 'tg-owner-link-label', 'QQ 号');
      const qqInput = el('input');
      qqInput.type = 'text';
      qqInput.inputMode = 'numeric';
      qqInput.autocomplete = 'off';
      qqInput.spellcheck = false;
      qqInput.placeholder = '例如 10001';
      qqInput.value = item.qqId;
      qqLabel.append(qqSpan, qqInput);

      const arrow = el('span', 'tg-owner-link-sep', '↔');
      arrow.setAttribute('aria-hidden', 'true');

      const tgLabel = el('label', 'tg-owner-link-cell');
      const tgSpan = el('span', 'tg-owner-link-label', 'Telegram ID');
      const tgInput = el('input');
      tgInput.type = 'text';
      tgInput.inputMode = 'numeric';
      tgInput.autocomplete = 'off';
      tgInput.spellcheck = false;
      tgInput.placeholder = '向 @userinfobot 获取数字 ID';
      tgInput.value = item.tgId;
      tgLabel.append(tgSpan, tgInput);

      const removeBtn = el('button', 'tg-owner-link-remove', '删除');
      removeBtn.type = 'button';
      removeBtn.setAttribute('aria-label', `删除第 ${idx + 1} 条绑定`);

      const onInput = () => {
        dirtyDraft = true;
        draftRows[idx] = { qqId: qqInput.value, tgId: tgInput.value };
        qqInput.removeAttribute('aria-invalid');
        tgInput.removeAttribute('aria-invalid');
        linksError.hidden = true;
      };
      const onBlur = () => {
        const bothFilled = qqInput.value.trim() && tgInput.value.trim();
        const bothEmpty = !qqInput.value.trim() && !tgInput.value.trim();
        if (bothFilled || bothEmpty) validateAndCommit();
      };

      qqInput.addEventListener('input', onInput);
      tgInput.addEventListener('input', onInput);
      qqInput.addEventListener('blur', onBlur);
      tgInput.addEventListener('blur', onBlur);

      removeBtn.addEventListener('click', () => {
        draftRows.splice(idx, 1);
        dirtyDraft = false;
        validateAndCommit();
        renderOwnerLinkRows();
      });

      rowEl.append(qqLabel, arrow, tgLabel, removeBtn);
      linksList.append(rowEl);
    });
  }

  addBtn.addEventListener('click', () => {
    draftRows.push({ qqId: '', tgId: '' });
    dirtyDraft = true;
    renderOwnerLinkRows();
    const inputs = linksList.querySelectorAll('input');
    const target = inputs[inputs.length - 2];
    target?.focus?.();
  });

  function refresh() {
    if (disposed) return;
    if (!dirtyDraft) {
      syncDraftFromConfig();
      renderOwnerLinkRows();
    }
    if (!latestStatus) {
      renderStatus({
        enabled: read('telegram.enabled') === true,
        hasToken: read('telegram.hasToken') === true,
        connected: false,
      });
    }
  }

  function updateRuntime(payload) {
    if (disposed) return;
    if (payload?.telegram) renderStatus(payload.telegram);
  }

  syncDraftFromConfig();
  renderOwnerLinkRows();
  host.prepend(summary, testResult);
  void refreshStatus();

  return {
    ownerLinksElement: linksBox,
    refresh,
    updateRuntime,
    dispose() {
      disposed = true;
      ++statusTicket;
    },
  };
}
