// The catalogue is presentation metadata, not the set of models an endpoint may run.
export const ACP_COMPLIANCE_WARNING =
  '使用提醒：本地 ACP 通道会调用您本机已登录的 CLI / 客户端（通常绑定个人订阅额度）。多数服务商条款禁止将个人订阅额度共享给多人使用；若用于多人公开群聊，可能触发上游限流、风控或封号风险。建议仅限个人私聊或仅含本人的小范围场景使用；多人公开群场景建议使用按量计费的官方 API，因违规使用产生的风险由使用者自行承担。';

export const ACP_GROUP_ACTIVE_WARNING =
  '风险提醒：当前主模型使用「本地 ACP」且已允许响应群聊。若该群包含其他成员，可能触犯上游服务商的个人订阅共享条款，存在限流或封号风险；多人公开群请改用官方按量 API。';

export const ACP_MEMORY_GROUP_WARNING =
  '提示：当前「记忆整理」也使用本地 ACP 且已允许响应群聊。群友记忆整理按成员逐条调用，大群场景建议为「记忆整理」单独指定普通 HTTP 模型。';

export const modelId = value => typeof value === 'string' ? value.trim() : String(value?.id ?? value?.model ?? '').trim();

export function isAcpEndpoint(value) {
  return String(value ?? '').trim().toLowerCase().startsWith('acp://');
}

export function isAcpProvider(provider) {
  if (!provider || typeof provider !== 'object') return false;
  return provider.protocol === 'acp' || isAcpEndpoint(provider.baseURL ?? provider.baseUrl);
}

export function providerEndpointIdentity(value) {
  try {
    const url = new URL(String(value ?? '').trim());
    if (url.username || url.password) return '';
    if (url.protocol === 'acp:') {
      if (url.search || url.hash) return '';
      const slug = (url.hostname || url.pathname.replace(/^\/+/, '')).trim();
      if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(slug)) return '';
      return `acp://${slug.toLowerCase()}`;
    }
    if (!['http:', 'https:'].includes(url.protocol)) return '';
    url.pathname = url.pathname.replace(/\/+$/, '') || '/';
    url.hash = '';
    return url.href;
  } catch { return ''; }
}

export function parseCliArgs(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return [];
  const args = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = '';
      else if (ch === '\\' && quote === '"' && i + 1 < text.length) {
        cur += text[i + 1];
        i += 1;
      } else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        args.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) args.push(cur);
  return args;
}

export function formatCliArgs(args) {
  if (!Array.isArray(args)) return '';
  return args.map((item) => {
    const s = String(item ?? '').trim();
    if (!s) return '';
    return /\s|"/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s;
  }).filter(Boolean).join(' ');
}

export function modelLabel(provider, value) {
  const id = modelId(value), names = provider?.modelNames;
  const named = names && !Array.isArray(names) && Object.hasOwn(names, id) ? names[id] : '';
  return String(named || (typeof value === 'object' && (value?.name || value?.displayName)) || id);
}
export function modelChoiceLabel(providers, {provider, model}) {
  if (!model) return '选择模型';
  const source = providers.find(item => item.id === provider);
  const entry = (Array.isArray(source?.models) ? source.models.find(item => modelId(item) === model) : null) ?? model;
  return `${source?.displayName || source?.name || (provider?'未配置渠道':'直接接入')}-${modelLabel(source, entry)}`;
}
export function retainModelMetadata(previous, ids) {
  const prior = new Map((previous || []).map(item => [modelId(item), item]));
  return [...new Set(ids.map(modelId).filter(Boolean))].map(id => structuredClone(prior.get(id) ?? id));
}
export function retainModelNames(names, ids) {
  const retained = new Set(ids.map(modelId));
  return Object.fromEntries(Object.entries(names && !Array.isArray(names) ? names : {}).filter(([id]) => retained.has(id)));
}
