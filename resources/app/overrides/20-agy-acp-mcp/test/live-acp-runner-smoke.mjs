import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAcpConfig, prepareWorkspaceDir, resolveAgyBinary } from '../config.mjs';
import { createMcpBridgeServer } from '../mcp-bridge-server.mjs';
import { createSessionPool } from '../session-pool.mjs';
import { createAcpAgentRunner } from '../runner.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(__dirname, '../../../../data-v05');

async function main() {
  const acpCfg = loadAcpConfig({ dataDir: DATA_DIR });
  const bin = resolveAgyBinary(acpCfg.agyPath);
  assert.equal(bin.found, true, 'agy.EXE not found');
  console.log('[smoke] Resolved agy binary:', bin.path);

  const workspaceDir = prepareWorkspaceDir(DATA_DIR);
  const mcpBridge = createMcpBridgeServer();
  await mcpBridge.start();
  const pool = createSessionPool({ config: acpCfg, workspaceDir });

  const controller = {
    getConfig: () => acpCfg,
    async start() {},
    getMcpBridge: () => mcpBridge,
    getSessionPool: () => pool,
  };

  const runner = createAcpAgentRunner(async () => {
    throw new Error('Should not hit HTTP fallback');
  }, { getController: () => controller });

  const session = { chatKey: 'smoke:10002', sent: [] };
  const toolLogs = [];

  try {
    const res = await runner({
      cfg: {
        api: { baseUrl: 'acp://antigravity', provider: 'provider_acp_test', model: 'gemini-4-hydrogen-medium' },
        providers: [
          {
            id: 'provider_acp_test',
            displayName: 'Antigravity ACP',
            protocol: 'acp',
            baseUrl: 'acp://antigravity',
            acp: { preset: 'antigravity', command: '', args: ['acp', ...acpCfg.extraArgs] },
          },
        ],
      },
      session,
      execContext: { chatKey: 'smoke:10002', session },
      systemPrompt: '你是「这边」，一个温柔自然的助手。',
      userPrompt: '请调用 her-life__status 查看你现在的状态，再用 send_message 回复我一句话，最后调用 finish 结束。',
      tools: [
        {
          type: 'function',
          function: {
            name: 'her-life__status',
            description: '查看你当前的独处生活状态',
            parameters: { type: 'object', properties: {} },
          },
        },
        {
          type: 'function',
          function: {
            name: 'send_message',
            description: '发送消息给当前聊天对象',
            parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
          },
        },
        {
          type: 'function',
          function: {
            name: 'finish',
            description: '结束本轮对话',
            parameters: { type: 'object', properties: { reason: { type: 'string' } } },
          },
        },
      ],
      invokeTool: async (name, args) => {
        toolLogs.push({ name, args });
        if (name === 'her-life__status') {
          return { ok: true, result: '正在窗边晒太阳，心情轻快（测试状态）' };
        }
        if (name === 'send_message') {
          session.sent.push({ text: String(args.text || '') });
          return { ok: true, result: { sent: true } };
        }
        if (name === 'finish') {
          return { ok: true, result: { finished: true } };
        }
        return { ok: false, error: `unknown tool ${name}` };
      },
    });

    console.log('[smoke] Tool calls executed:', JSON.stringify(toolLogs));
    console.log('[smoke] Sent messages:', JSON.stringify(res.sent));
    console.log('[smoke] Usage:', JSON.stringify(res.usage));
    console.log('[smoke] Finish reason:', res.finishReason);
    assert.equal(res.error, null, `Runner returned error: ${res.error?.message}`);
    assert.ok(res.sent.length >= 1, 'Expected at least 1 sent message');
    assert.ok(toolLogs.some((t) => t.name === 'her-life__status'), 'Expected her-life__status MCP call');
    console.log('[smoke] PASS: Full Glimmerisle core.agentRunner <-> agy acp <-> stdio MCP roundtrip succeeded.');
  } finally {
    await pool.close();
    await mcpBridge.close();
  }
}

main().catch((err) => {
  console.error('[smoke] FAIL:', err);
  process.exit(1);
});
