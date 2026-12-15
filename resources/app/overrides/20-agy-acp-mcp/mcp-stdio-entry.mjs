import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);

export async function handleMcpJsonRpc(msg, env = process.env, fetchImpl = fetch) {
  if (!msg || typeof msg !== 'object') return null;
  const { id, method, params } = msg;

  // Notifications expect no JSON-RPC response.
  if (id === undefined || id === null) {
    return null;
  }

  const baseUrl = String(env.GLIMMERISLE_MCP_CALLBACK_URL || '').replace(/\/+$/, '');
  const token = String(env.GLIMMERISLE_MCP_TOKEN || '');
  const chatKey = String(env.GLIMMERISLE_CHAT_KEY || 'default');

  try {
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'glimmerisle', version: '1.0.0' },
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      if (!baseUrl || !token) {
        return { jsonrpc: '2.0', id, result: { tools: [] } };
      }
      const resp = await fetchImpl(`${baseUrl}/tools?chatKey=${encodeURIComponent(chatKey)}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      if (!resp.ok) {
        throw new Error(`工具列表获取失败（HTTP ${resp.status}）`);
      }
      const data = await resp.json();
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: Array.isArray(data?.tools) ? data.tools : [] },
      };
    }

    if (method === 'tools/call') {
      const name = String(params?.name ?? '').trim();
      const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      if (!baseUrl || !token) {
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: '错误：MCP 回调通道未配置' }], isError: true },
        };
      }
      const resp = await fetchImpl(`${baseUrl}/call`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ chatKey, name, arguments: args }),
      });
      const data = await resp.json().catch(() => ({}));
      const content = [{ type: 'text', text: String(data?.text ?? `HTTP ${resp.status}`) }];
      if (Array.isArray(data?.images)) {
        for (const img of data.images) {
          if (img?.type === 'image' && img?.data && img?.mimeType) {
            content.push({ type: 'image', data: img.data, mimeType: img.mimeType });
          }
        }
      }
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content,
          isError: Boolean(data?.isError || !resp.ok),
        },
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  } catch (err) {
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: String(err?.message ?? err) },
    };
  }
}

function startStdio() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = String(line ?? '').trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      process.stdout.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      })}\n`);
      return;
    }
    const response = await handleMcpJsonRpc(msg, process.env);
    if (response) {
      process.stdout.write(`${JSON.stringify(response)}\n`);
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  startStdio();
}
