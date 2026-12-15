// 发送格式守卫（send-format-guard）—— Glimmerisle 原生插件。
//
// 修一个观测到的模型偶发传参错误（全部会话 284 次 send_message 中出现 9 次）：
//   模型想分多条发言时，send_message 的 messages 应传**真正的数组**；
//   它偶尔会把整个数组序列化成一个字符串传进来（双重编码，如 "{\"messages\":\"[\\\"a\\\",\\\"b\\\"]\"}"），
//   发送队列按「字符串 = 一条消息」的合同原样发送，于是一串 JSON 原文糊到群里。
//
// 接线（核对过宿主源码）：
//   · before-tool 钩子有两层消费——注册表层（src/kernel/tools.js:236，hook(toolId, args)，
//     实参数对象）与编排层（src/kernel/agent-runner.js:266，hook({...context, toolName, argsRaw})，
//     argsRaw 是原始 JSON 字符串）。两层都返回 {block:true, reason} 即否决，模型收到
//     「错误：<reason>」的工具结果后会用正确格式重试（实测它 4 秒内自己纠错）。
//     本插件的钩子对两种调用形状都兼容。
//   · tool.guard 能力（tools.js:134）只给 toolId 不给参数，无法做参数级判断，故不用。
//   · 只拦截，不改写参数、不读取消息内容入库、无权限需求；被拦内容只在日志记一条
//     概括（字符数与元素个数），不落原文。
//   v1.1.1：修复模型发坏参数（argsRaw 不是合法 JSON）时钩子崩溃的问题——归一函数不再
//   返回 null 当信号、钩子整体 try/catch 兑底放行；守卫自己的任何异常都不允许影响发送管线。

/**
 * 正文挽救判定（纯函数）：模型把要发的分条内容写成正文时的两种形状——
 *   1) 整段正文是 JSON 数组且元素全为非空字符串；
 *   2) 整段正文是 JSON 对象，messages/texts 字段是这样的数组（模型漏写了工具名）。
 * 返回应发送的字符串数组；其他文本（普通思考、含 name 的完整工具调用 JSON）返回 null。
 * 完整工具调用 JSON 交给宿主内置解析器（认 name），避免同一文本被两边同时处理。
 */
export function salvagePayload(text) {
  if (typeof text !== 'string') return null;
  const body = text.trim();
  if (body.length < 2 || body.length > 4000) return null;
  if (!(body.startsWith('[') || body.startsWith('{'))) return null;
  let parsed;
  try { parsed = JSON.parse(body); } catch { return null; }
  const okList = (list) => Array.isArray(list) && list.length > 0 && list.length <= 12
    && list.every((item) => typeof item === 'string' && item.trim().length > 0);
  if (Array.isArray(parsed)) return okList(parsed) ? parsed : null;
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    && !('name' in parsed) && !('function' in parsed) && !('tool' in parsed)) {
    const list = parsed.messages ?? parsed.texts;
    if (okList(list)) return list.map((item) => String(item));
  }
  return null;
}
const GUARDED_TOOLS = new Set(['send_message', 'send_to']);
const ARG_KEYS = ['messages', 'texts', 'text', 'message'];

/**
 * 识别「双重编码」：字符串本身是一个合法 JSON 数组，且数组元素全是字符串。
 * 返回解析出的数组；不是这种形状返回 null。
 * 故意从严：[图片]、[引用 xx] 这类方括号开头的正常聊天不是合法 JSON，不会命中。
 */
export function decodeDoubleEncodedArray(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text.length < 2 || text.length > 4000) return null;
  if (!text.startsWith('[') || !text.endsWith(']')) return null;
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed) && parsed.length > 0 && parsed.length <= 12
      && parsed.every((item) => typeof item === 'string' && item.trim().length > 0)) {
      return parsed;
    }
  } catch { /* 不是 JSON，正常聊天，放行 */ }
  return null;
}

/** 从一次工具调用的参数里找出会被发出去的文本（messages/texts/text/message 兼容链）。 */
export function extractPayload(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined;
  for (const key of ARG_KEYS) {
    if (args[key] !== undefined && args[key] !== null) return args[key];
  }
  return undefined;
}

/**
 * 判定一次调用是否该拦。返回 reason 字符串（该拦）或 null（放行）。
 * 覆盖两种双重编码形状：整个 payload 是 JSON 数组字符串；或单元素数组里嵌着 JSON 数组字符串。
 */
export function judge(payload) {
  if (typeof payload === 'string') {
    if (decodeDoubleEncodedArray(payload)) return REASON;
    return null;
  }
  if (Array.isArray(payload) && payload.length === 1) {
    if (decodeDoubleEncodedArray(payload[0])) return REASON;
  }
  return null;
}

const REASON = [
  'send_message 的 messages 参数被写成了「含 JSON 数组的字符串」（双重编码），照发会把这个原始文本直接发给群友。',
  '请立即用正确格式重发同样的内容：想分多条就把 messages 传成真正的数组（每个元素是一条完整消息），单条就传字符串原文，不要再包一层引号或方括号。',
].join('');

/**
 * 把两种调用形状归一成 { toolId, args }：注册表层 hook(toolId, args)；编排层 hook({toolName, argsRaw})。
 * argsRaw 不是合法 JSON 时返回 { toolId, args: null } —— 宿主此时也只会按空参数执行、发不出任何
 * 东西，守卫对无法判定的形状一律放行。v1.1.0 曾在这里返回 null 当信号，而钩子回调解构没判空：
 * 模型发坏参数时直接崩掉（"Cannot destructure property 'toolId' …"，2026-10-27 实测 2 例），本版修复。
 */
export function normalizeHookArgs(first, second) {
  if (first && typeof first === 'object' && !Array.isArray(first) && (first.toolName || first.argsRaw)) {
    let args = first.argsRaw;
    if (typeof args === 'string') {
      try { args = JSON.parse(args); } catch { return { toolId: String(first.toolName ?? ''), args: null }; }
    }
    return { toolId: String(first.toolName ?? ''), args };
  }
  return { toolId: String(first ?? ''), args: second };
}

export default {
  async setup(ctx) {
    ctx.hooks.on('before-tool', (first, second) => {
      // 守卫自己绝不能成为发送管线的故障点：任何内部异常一律放行并记一条日志
      // （宿主会兜住钩子异常，但那会让守卫在那轮失效并留下错误记录，2026-10-27 教训）。
      try {
        const { toolId, args } = normalizeHookArgs(first, second) ?? { toolId: '', args: undefined };
        if (!GUARDED_TOOLS.has(toolId)) return null;
        const payload = extractPayload(args);
        const reason = judge(payload);
        if (!reason) return null;
        const items = decodeDoubleEncodedArray(
          typeof payload === 'string' ? payload : Array.isArray(payload) ? payload[0] : ''
        );
        ctx.log.warn(`发送格式守卫：已拦截 ${toolId} 的双重编码参数（${items ? items.length : '?'} 条，共 ${String(payload).length} 字符）`);
        return { block: true, reason };
      } catch (e) {
        try { ctx.log?.warn?.(`发送格式守卫：钩子内部异常，本轮放行（${e?.message ?? e}）`); } catch { /* 忽略 */ }
        return null;
      }
    });

    // 正文挽救（reply.inline-calls）：宿主在「模型输出没有工具调用」时会征询本能力，
    // 返回 {calls:[{name,args}]} 即按正式工具调用执行（走完整发送管线）。
    // 只认上面两种双重编码形状的正文；普通思考文本返回 null 完全不干预。
    ctx.registerCapability('reply.inline-calls', ({ text } = {}) => {
      const lines = salvagePayload(text);
      if (!lines) return null;
      ctx.log.warn(`发送格式守卫：从正文挽救 ${lines.length} 条未随工具发送的发言`);
      return { calls: [{ name: 'send_message', args: { messages: lines } }] };
    });
    // 只读自检口：跑同一个判定函数，供离线用例与人工验证，不发送任何东西。
    ctx.registerTool({
      id: 'check',
      name: '检查发送参数格式',
      description: '只读诊断：判断一组 send_message 参数会不会被发送格式守卫拦截。不发送任何消息。',
      category: 'query',
      icon: '🛡️',
      params: {
        type: 'object',
        properties: { messages: { description: '要检查的 messages 参数值（原样传入）' } },
      },
      handler(args) {
        const payload = extractPayload(args);
        const asText = typeof args?.text === 'string' ? args.text : null;
        return {
          salvage: asText != null ? (salvagePayload(asText) ?? null) : undefined,
          blocked: judge(payload) != null,
          doubleEncodedItems: decodeDoubleEncodedArray(
            typeof payload === 'string' ? payload : Array.isArray(payload) ? payload[0] : ''
          )?.length ?? 0,
        };
      },
    });
  },
};
