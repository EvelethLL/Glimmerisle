import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  isAcpTarget,
  loadAcpConfig,
  parseArgsString,
  formatArgsString,
  resolveProviderAcpSpec,
} from '../config.mjs';
import { evaluateToolPermission, isBuiltInWebSearchTool, resolveTurnContextTokens } from '../acp-client.mjs';
import { createMcpBridgeServer } from '../mcp-bridge-server.mjs';
import { handleMcpJsonRpc } from '../mcp-stdio-entry.mjs';
import { createAcpAgentRunner, mapAcpUsageToOpenAI } from '../runner.mjs';
import {
  parseTranscriptUserPrompt,
  captureTranscriptSnapshot,
  buildIncrementalUserPrompt,
} from '../delta-prompt.mjs';
import {
  createSingleTurnExecutor,
  messagesToAcpSingleTurn,
  resolveSingleTurnAcpTarget,
} from '../single-turn.mjs';
import { createSessionPool } from '../session-pool.mjs';
import { wrapConsoleRoutes, wrapKernel, wrapLlmComplete } from '../index.mjs';
import { registerController, unregisterController } from '../registry.mjs';
import { registerStatusRoute } from '../status-route.mjs';
import { providerEditPatch, providerModelEditPatch } from '../../../src/console/provider-edit.js';
import { registerComposedConsoleRoutes } from '../../../src/console/routes.js';
import { createHttpServer } from '../../../src/kernel/http.js';
import { addUsage, emptyUsage, cacheHitRate, resolveBackgroundModelTarget, selectPrimaryModelTarget } from '../../../src/kernel/llm.js';
import { createToolRegistry, buildToolAvailabilityContext } from '../../../src/kernel/tools.js';
import { buildSystemPrompt } from '../../../src/kernel/prompt.js';
import { buildNativeSearchParams, looksLikeNativeSearchRejection, stripNativeSearchParams } from '../../../bundled/llm-dialects/dialects.js';
import {
  providerEndpointIdentity,
  isAcpProvider,
  parseCliArgs,
  formatCliArgs,
} from '../../../ui/panels/settings/model-catalog-data.js';
import { chooseStartupTarget } from '../../../ui/shell/startup-navigation.js';

function createFakeChild(onWrite) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.pid = 99999;
  child.kill = () => {
    child.exitCode = 0;
    child.emit('exit', 0, null);
  };
  let buf = '';
  child.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) onWrite(JSON.parse(line), child);
    }
  });
  return child;
}

test('isAcpTarget identifies acp:// URL, protocol:acp provider, and legacy marker cleanly', () => {
  const acpCfg = { acpMarkerUrl: 'http://127.0.0.1:18799/acp', acpProviderId: 'provider_acp_test' };
  assert.equal(isAcpTarget({ api: { baseUrl: 'acp://antigravity' } }, acpCfg), true);
  assert.equal(isAcpTarget({ api: { baseUrl: 'acp://custom-cli' } }, {}), true);
  assert.equal(isAcpTarget({
    api: { provider: 'p_acp', baseUrl: '' },
    providers: [{ id: 'p_acp', protocol: 'acp', baseUrl: 'acp://my-cli' }],
  }, {}), true);
  assert.equal(isAcpTarget({ api: { baseUrl: 'http://127.0.0.1:18799/acp' } }, acpCfg), true);
  assert.equal(isAcpTarget({ api: { provider: 'other', baseUrl: 'https://api.example.com/v1' } }, {}), false);
});

test('providerEditPatch accepts acp:// + changes.acp while preserving ordinary HTTP providers', () => {
  const cfg = {
    api: { provider: 'p1', baseUrl: 'acp://antigravity' },
    providers: [
      { id: 'p1', displayName: 'Antigravity ACP', protocol: 'acp', baseUrl: 'acp://antigravity', acp: { preset: 'antigravity', command: '', args: ['acp'] }, models: ['m1'] },
      { id: 'p2', displayName: 'OpenAI', baseUrl: 'https://api.openai.com/v1', models: ['gpt-4o'] },
    ],
  };

  const patch = providerEditPatch(cfg, {
    providerId: 'p1',
    expected: {
      displayName: 'Antigravity ACP',
      baseUrl: 'acp://antigravity',
      acp: { preset: 'antigravity', command: '', args: ['acp'] },
    },
    changes: {
      displayName: 'My ACP CLI',
      acp: { preset: 'antigravity', command: 'C:\\tools\\agy.exe', args: ['acp', '--sandbox'], defaultThoughtLevel: 'high' },
    },
  });
  assert.equal(patch.providers[0].displayName, 'My ACP CLI');
  assert.equal(patch.providers[0].protocol, 'acp');
  assert.equal(patch.providers[0].acp.command, 'C:\\tools\\agy.exe');
  assert.deepEqual(patch.providers[0].acp.args, ['acp', '--sandbox']);
  assert.equal(patch.providers[0].acp.defaultThoughtLevel, 'high');
  assert.equal(patch.providers[1].baseUrl, 'https://api.openai.com/v1');

  assert.throws(() => providerEditPatch(cfg, {
    providerId: 'p1',
    expected: { displayName: 'Antigravity ACP', baseUrl: 'acp://antigravity' },
    changes: { acp: { unknownField: 123 } },
  }), /不支持的字段/);

  const httpPatch = providerEditPatch(cfg, {
    providerId: 'p2',
    expected: { displayName: 'OpenAI', baseUrl: 'https://api.openai.com/v1' },
    changes: { displayName: 'OpenAI Official' },
  });
  assert.equal(httpPatch.providers[1].displayName, 'OpenAI Official');
});

test('UI helpers & shell startup-navigation handle acp:// providers cleanly', () => {
  assert.equal(providerEndpointIdentity('acp://AntiGravity/'), 'acp://antigravity');
  assert.equal(providerEndpointIdentity('https://api.openai.com/v1/'), 'https://api.openai.com/v1');
  assert.equal(isAcpProvider({ protocol: 'acp', baseUrl: 'acp://local' }), true);
  assert.equal(isAcpProvider({ baseUrl: 'https://api.openai.com/v1' }), false);

  const parsed = parseCliArgs('acp --flag "hello world"');
  assert.deepEqual(parsed, ['acp', '--flag', 'hello world']);
  assert.equal(formatCliArgs(parsed), 'acp --flag "hello world"');
  assert.deepEqual(parseArgsString('acp --a "b c"'), ['acp', '--a', 'b c']);
  assert.equal(formatArgsString(['acp', '--a', 'b c']), 'acp --a "b c"');

  const panels = [
    { id: 'chats', kind: 'bundled', navigation: { source: 'defaults', home: true } },
    { id: 'settings', kind: 'bundled', navigation: { role: 'configuration', sections: ['models', 'access'] } },
  ];
  const targetReady = chooseStartupTarget({
    panels,
    config: { api: { baseUrl: 'acp://antigravity', model: 'gemini-4-hydrogen-medium' }, allow: { private: ['10002'], groups: [] } },
  });
  assert.equal(targetReady, null);

  const targetNeedModel = chooseStartupTarget({
    panels,
    config: { api: { baseUrl: 'invalid-url', model: '' }, allow: { private: ['10002'], groups: [] } },
  });
  assert.equal(targetNeedModel?.section, 'models');
});

test('settings panel manifest authorizes POST /api/acp/detect, GET /api/acp/status, and POST /api/search/test-native', () => {
  const manifestPath = path.resolve(import.meta.dirname, '../../../ui/panels/manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const settingsPanel = (manifest.panels || []).find((p) => p?.id === 'settings');
  assert.ok(settingsPanel, 'settings panel must exist in manifest');
  assert.ok(settingsPanel.api.some((r) => r.method === 'POST' && r.path === '/api/acp/detect'));
  assert.ok(settingsPanel.api.some((r) => r.method === 'GET' && r.path === '/api/acp/status'));
  assert.ok(settingsPanel.api.some((r) => r.method === 'POST' && r.path === '/api/search/test-native'));
});

test('selectPrimaryModelTarget accepts acp:// specialized media providers', () => {
  const cfg = {
    api: { visionModel: 'gemini-4-hydrogen-medium', visionProvider: 'p_acp' },
    providers: [{ id: 'p_acp', protocol: 'acp', baseUrl: 'acp://antigravity' }],
  };
  const target = selectPrimaryModelTarget({
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] }],
    cfg,
  });
  assert.equal(target.provider, 'p_acp');
  assert.equal(target.baseUrl, 'acp://antigravity');
  assert.equal(target.model, 'gemini-4-hydrogen-medium');
});

test('lazy kernel start creates zero ACP files/dirs when ACP is unused', async () => {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmerisle-acp-lazy-'));
  try {
    const acpCfg = loadAcpConfig({ dataDir: tmpDataDir });
    assert.equal(fs.existsSync(path.join(tmpDataDir, 'agy-acp-mcp.json')), false);
    assert.equal(acpCfg.singleTurnThoughtLevel, 'medium');

    const kernelFactory = wrapKernel(() => ({
      async start() { return 3210; },
      async stop() {},
      log: { info() {}, warn() {} },
    }));
    const kernel = kernelFactory({ env: { GLIMMERISLE_DATA_DIR: tmpDataDir } });
    const port = await kernel.start();
    assert.equal(port, 3210);
    assert.equal(fs.existsSync(path.join(tmpDataDir, 'agy-acp-mcp.json')), false);
    assert.equal(fs.existsSync(path.join(tmpDataDir, 'agy-acp-workspace')), false);
    await kernel.stop();
  } finally {
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
});

test('session-pool isolates workers by providerSignature across ACP providers', async () => {
  const spawnedArgs = [];
  const pool = createSessionPool({
    config: {
      maxConcurrentSessions: 1,
      sessionIdleTimeoutMs: 60_000,
      turnTimeoutMs: 10_000,
      maxWakeupsPerSession: 8,
      maxSessionContextTokens: 100_000,
      extraArgs: [],
    },
    workspaceDir: os.tmpdir(),
    spawnFactory({ args }) {
      spawnedArgs.push(args);
      return createFakeChild((msg, child) => {
        if (msg.method === 'initialize') {
          child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })}\n`);
        } else if (msg.method === 'session/new') {
          child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `s_${spawnedArgs.length}` } })}\n`);
        } else if (msg.method === 'session/close') {
          child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
        }
      });
    },
  });

  try {
    const specA = resolveProviderAcpSpec({
      id: 'p_a',
      protocol: 'acp',
      baseUrl: 'acp://alpha',
      acp: { command: 'alpha-cli', args: ['acp', '--a'] },
    });
    specA.binaryFound = true;
    specA.binaryPath = 'alpha-cli';

    const specB = resolveProviderAcpSpec({
      id: 'p_b',
      protocol: 'acp',
      baseUrl: 'acp://beta',
      acp: { command: 'beta-cli', args: ['acp', '--b'] },
    });
    specB.binaryFound = true;
    specB.binaryPath = 'beta-cli';

    const a1 = await pool.acquireWorker({ systemKey: 'k1', chatScope: 'private:1', providerSpec: specA });
    await a1.worker.newSession({ systemKey: 'k1', chatScope: 'private:1' });
    a1.worker.wakeupCount = 1;
    pool.releaseWorker(a1.worker);

    // Same provider reuses session
    const a2 = await pool.acquireWorker({ systemKey: 'k1', chatScope: 'private:1', providerSpec: specA });
    assert.equal(a2.reused, true);
    pool.releaseWorker(a2.worker);

    // Different provider evicts worker A and spawns worker B with specB args
    const b1 = await pool.acquireWorker({ systemKey: 'k1', chatScope: 'private:1', providerSpec: specB });
    assert.equal(b1.reused, false);
    await b1.worker.newSession({ systemKey: 'k1', chatScope: 'private:1' });
    pool.releaseWorker(b1.worker);

    assert.deepEqual(spawnedArgs, [['acp', '--a'], ['acp', '--b']]);
  } finally {
    await pool.close();
  }
});

test('evaluateToolPermission approves glimmerisle MCP tools and rejects built-in tools', () => {
  const allowedTools = ['send_message', 'finish', 'memory-book__recall', 'her-life__status'];

  const mcp1 = evaluateToolPermission({
    toolCall: { title: 'Run mcp_glimmerisle_her-life__status' },
    options: [{ optionId: 'allow_once', kind: 'allow_once' }],
  }, allowedTools);
  assert.equal(mcp1.allowed, true);
  assert.deepEqual(mcp1.outcome, { outcome: 'selected', optionId: 'allow_once' });

  const mcp2 = evaluateToolPermission({
    toolCall: { title: 'send_message' },
    options: [{ optionId: 'allow_once', kind: 'allow_once' }],
  }, allowedTools);
  assert.equal(mcp2.allowed, true);

  const builtIn = evaluateToolPermission({
    toolCall: { title: 'run_command', kind: 'execute' },
    options: [{ optionId: 'allow_once', kind: 'allow_once' }],
  }, allowedTools);
  assert.equal(builtIn.allowed, false);
  assert.deepEqual(builtIn.outcome, { outcome: 'cancelled' });

  const rejectedAll = evaluateToolPermission({
    toolCall: { title: 'Run mcp_glimmerisle_send_message' },
    options: [{ optionId: 'allow_once', kind: 'allow_once' }],
  }, allowedTools, { rejectAll: true });
  assert.equal(rejectedAll.allowed, false);
  assert.deepEqual(rejectedAll.outcome, { outcome: 'cancelled' });
});

test('mcp-bridge-server + mcp-stdio-entry handle tools/list, tools/call, and hooks end-to-end', async () => {
  const bridge = createMcpBridgeServer();
  const baseUrl = await bridge.start();
  const events = [];

  try {
    bridge.registerTurn('private:10002', {
      tools: [
        {
          type: 'function',
          function: {
            name: 'her-life__status',
            description: '查看生活状态',
            parameters: { type: 'object', properties: {} },
          },
        },
        {
          type: 'function',
          function: {
            name: 'send_message',
            description: '发消息',
            parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
          },
        },
      ],
      execContext: { session: { sent: [] } },
      hookContext: { chatKey: 'private:10002' },
      hooksOf: (hookName) => [{ ownerId: 'test', fn: () => events.push(`hook:${hookName}`) }],
      invokeTool: async (name, args) => {
        if (name === 'her-life__status') return { ok: true, result: '正在晒太阳' };
        if (name === 'send_message') return { ok: true, result: { sent: true, text: args.text } };
        return { ok: false, error: 'unknown' };
      },
      onToolEvent: (ev) => events.push(`event:${ev.name}:${ev.ok}`),
    });

    const env = {
      GLIMMERISLE_MCP_CALLBACK_URL: baseUrl,
      GLIMMERISLE_MCP_TOKEN: bridge.token,
      GLIMMERISLE_CHAT_KEY: 'private:10002',
    };

    const listRes = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, env);
    assert.equal(listRes.result.tools.length, 2);
    assert.equal(listRes.result.tools[0].name, 'her-life__status');

    const callRes = await handleMcpJsonRpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'her-life__status', arguments: {} },
    }, env);
    assert.equal(callRes.result.isError, false);
    assert.equal(callRes.result.content[0].text, '正在晒太阳');
    assert.deepEqual(events, ['hook:before-tool', 'hook:after-tool', 'event:her-life__status:true']);
  } finally {
    await bridge.close();
  }
});

test('mcp-bridge-server unwraps registry-wrapped tool results, extracts mediaParts as MCP image blocks, and surfaces inner failures', async () => {
  const bridge = createMcpBridgeServer();
  const baseUrl = await bridge.start();
  const toolEvents = [];

  try {
    bridge.registerTurn('group:10001', {
      tools: [
        {
          type: 'function',
          function: {
            name: 'get_message_images',
            description: '看图',
            parameters: { type: 'object', properties: { messageId: { type: 'string' } } },
          },
        },
        {
          type: 'function',
          function: {
            name: 'get_message_images_fail',
            description: '看图失败',
            parameters: { type: 'object', properties: {} },
          },
        },
        {
          type: 'function',
          function: {
            name: 'get_message_images_direct',
            description: '直接返回图片',
            parameters: { type: 'object', properties: {} },
          },
        },
      ],
      execContext: { session: { sent: [] } },
      hookContext: { chatKey: 'group:10001' },
      hooksOf: () => [],
      invokeTool: async (name) => {
        if (name === 'get_message_images') {
          return {
            ok: true,
            result: {
              ok: true,
              result: '共 1 张图',
              mediaParts: [{ type: 'image_url', image_url: { url: ' data:image/png;base64,iVBORw0KGgo= ' } }],
            },
          };
        }
        if (name === 'get_message_images_fail') {
          return {
            ok: true,
            result: {
              ok: false,
              error: '图片获取失败：地址已失效',
            },
          };
        }
        if (name === 'get_message_images_direct') {
          return {
            ok: true,
            result: '共 1 张图',
            mediaParts: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }],
          };
        }
        return { ok: false, error: 'unknown' };
      },
      onToolEvent: (ev) => toolEvents.push({ name: ev.name, ok: ev.ok, resultText: ev.resultText }),
    });

    const env = {
      GLIMMERISLE_MCP_CALLBACK_URL: baseUrl,
      GLIMMERISLE_MCP_TOKEN: bridge.token,
      GLIMMERISLE_CHAT_KEY: 'group:10001',
    };

    // 1. 注册表双层包裹 + mediaParts
    const wrappedRes = await handleMcpJsonRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_message_images', arguments: { messageId: '1863019699' } },
    }, env);
    assert.equal(wrappedRes.result.isError, false);
    assert.equal(wrappedRes.result.content.length, 2);
    assert.deepEqual(wrappedRes.result.content[0], { type: 'text', text: '共 1 张图' });
    assert.deepEqual(wrappedRes.result.content[1], { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' });

    // 2. 注册表双层包裹 + 业务失败
    const failRes = await handleMcpJsonRpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'get_message_images_fail', arguments: {} },
    }, env);
    assert.equal(failRes.result.isError, true);
    assert.equal(failRes.result.content[0].text, '错误：图片获取失败：地址已失效');

    // 3. 直接返回（未包裹）+ mediaParts
    const directRes = await handleMcpJsonRpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'get_message_images_direct', arguments: {} },
    }, env);
    assert.equal(directRes.result.isError, false);
    assert.equal(directRes.result.content.length, 2);
    assert.deepEqual(directRes.result.content[0], { type: 'text', text: '共 1 张图' });
    assert.deepEqual(directRes.result.content[1], { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' });

    assert.deepEqual(toolEvents, [
      { name: 'get_message_images', ok: true, resultText: '共 1 张图' },
      { name: 'get_message_images_fail', ok: false, resultText: '错误：图片获取失败：地址已失效' },
      { name: 'get_message_images_direct', ok: true, resultText: '共 1 张图' },
    ]);
  } finally {
    await bridge.close();
  }
});

test('createAcpAgentRunner falls back to previousRunAgent for non-ACP providers and applies reply safety net cleanly', async () => {
  let fallbackCalled = false;
  const previousRunAgent = async () => {
    fallbackCalled = true;
    return { sent: [], rounds: 1, usage: {}, finishReason: 'fallback', messages: [], error: null };
  };

  const fakeSession = { sent: [] };
  const bridge = createMcpBridgeServer();
  await bridge.start();
  let mockPromptResult = { text: '早安呀', thought: '', stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 } };
  let didCallFinish = false;

  const mockWorker = {
    alive: true,
    sessionId: 'sess-1',
    wakeupCount: 0,
    currentModel: 'gemini-4-hydrogen-medium',
    currentThoughtLevel: 'medium',
    allowedTools: [],
    async newSession({ allowedTools }) {
      this.allowedTools = allowedTools;
      return { sessionId: 'sess-1' };
    },
    async setConfigOption() {},
    async prompt() {
      if (didCallFinish) {
        await handleMcpJsonRpc({
          jsonrpc: '2.0',
          id: 9,
          method: 'tools/call',
          params: { name: 'finish', arguments: { reason: 'noreply' } },
        }, {
          GLIMMERISLE_MCP_CALLBACK_URL: bridge.baseUrl,
          GLIMMERISLE_MCP_TOKEN: bridge.token,
          GLIMMERISLE_CHAT_KEY: 'group:123',
        });
      }
      return mockPromptResult;
    },
  };

  const controller = {
    getConfig: () => ({ turnTimeoutMs: 10000, extraArgs: [] }),
    async ensureStarted() {},
    getMcpBridge: () => bridge,
    getSessionPool: () => ({
      async acquireWorker() { return { worker: mockWorker, reused: false }; },
      releaseWorker() {},
    }),
  };

  const runner = createAcpAgentRunner(previousRunAgent, { getController: () => controller });

  try {
    // 1. Non-ACP provider falls back
    const fb = await runner({ cfg: { api: { baseUrl: 'https://api.example.com/v1', provider: 'other' } } });
    assert.equal(fallbackCalled, true);
    assert.equal(fb.finishReason, 'fallback');

    // 2. ACP provider with plain text reply triggers send_message safety net
    const sentTexts = [];
    const res1 = await runner({
      cfg: { api: { baseUrl: 'acp://antigravity', model: 'gemini-4-hydrogen-medium' } },
      session: { chatKey: 'private:10002', sent: [] },
      execContext: { chatKey: 'private:10002', session: fakeSession },
      systemPrompt: '你是这边。',
      userPrompt: '早安',
      tools: [
        { type: 'function', function: { name: 'send_message', parameters: { type: 'object', properties: { text: { type: 'string' } } } } },
        { type: 'function', function: { name: 'finish', parameters: { type: 'object', properties: { reason: { type: 'string' } } } } },
      ],
      invokeTool: async (name, args) => {
        if (name === 'send_message') {
          sentTexts.push(args.text);
          fakeSession.sent.push({ text: args.text });
          return { ok: true, result: { sent: true } };
        }
        return { ok: true, result: {} };
      },
    });
    assert.equal(res1.error, null);
    assert.deepEqual(sentTexts, ['早安呀']);

    // 3. ACP provider calling `finish` without send_message respects intentional noreply
    didCallFinish = true;
    const groupSession = { sent: [] };
    const res2 = await runner({
      cfg: { api: { baseUrl: 'acp://antigravity', model: 'gemini-4-hydrogen-medium' } },
      session: { chatKey: 'group:123', sent: [] },
      execContext: { chatKey: 'group:123', session: groupSession },
      systemPrompt: '你是这边。',
      userPrompt: '路人聊天',
      tools: [
        { type: 'function', function: { name: 'send_message', parameters: { type: 'object', properties: { text: { type: 'string' } } } } },
        { type: 'function', function: { name: 'finish', parameters: { type: 'object', properties: { reason: { type: 'string' } } } } },
      ],
      invokeTool: async (name) => {
        if (name === 'send_message') throw new Error('Should not auto-send after explicit finish');
        return { ok: true, result: {} };
      },
    });
    assert.equal(res2.error, null);
    assert.equal(groupSession.sent.length, 0);
  } finally {
    await bridge.close();
  }
});

test('resolveBackgroundModelTarget and providerModelEditPatch handle explicit background slots cleanly', () => {
  const cfg = {
    api: {
      provider: 'p_acp',
      baseUrl: 'acp://antigravity',
      model: 'gemini-4-hydrogen-medium',
      backgroundProvider: 'p_dsh',
      backgroundModel: 'gpt-6.1-sol',
      backgroundThinkingEffort: 'low',
      timeoutMs: 90_000,
    },
    providers: [
      { id: 'p_acp', displayName: 'Antigravity ACP', protocol: 'acp', baseUrl: 'acp://antigravity', models: ['gemini-4-hydrogen-medium'] },
      { id: 'p_dsh', displayName: 'DSH 后台副轨', baseUrl: 'http://127.0.0.1:18791/v1', apiKey: 'k_dsh', models: ['gpt-6.1-sol'] },
    ],
  };

  // Empty backgroundModel follows main -> null
  assert.equal(resolveBackgroundModelTarget({ ...cfg, api: { ...cfg.api, backgroundModel: '' } }), null);

  // Explicit HTTP background slot
  const httpBg = resolveBackgroundModelTarget(cfg);
  assert.equal(httpBg.provider, 'p_dsh');
  assert.equal(httpBg.baseUrl, 'http://127.0.0.1:18791/v1');
  assert.equal(httpBg.model, 'gpt-6.1-sol');
  assert.equal(httpBg.apiKey, 'k_dsh');
  assert.equal(httpBg.thinkingEffort, 'low');
  assert.equal(httpBg.thinkingMode, 'on');

  // Explicit ACP background slot when primary is HTTP
  const acpBg = resolveBackgroundModelTarget({
    ...cfg,
    api: {
      provider: 'p_dsh',
      baseUrl: 'http://127.0.0.1:18791/v1',
      model: 'gpt-6.1-sol',
      backgroundProvider: 'p_acp',
      backgroundModel: 'gemini-4-hydrogen-medium',
      backgroundThinkingEffort: 'high',
    },
  });
  assert.equal(acpBg.provider, 'p_acp');
  assert.equal(acpBg.baseUrl, 'acp://antigravity');
  assert.equal(acpBg.model, 'gemini-4-hydrogen-medium');
  assert.equal(acpBg.apiKey, '');
  assert.equal(acpBg.thinkingEffort, 'high');

  // Invalid provider throws clearly
  assert.throws(() => resolveBackgroundModelTarget({
    ...cfg,
    api: { ...cfg.api, backgroundProvider: 'missing_provider', backgroundModel: 'm1' },
  }), /不存在/);

  // Renaming a model updates api.backgroundModel as well
  const renamePatch = providerModelEditPatch(cfg, {
    providerId: 'p_dsh',
    expectedBaseUrl: 'http://127.0.0.1:18791/v1',
    modelId: 'gpt-6.1-sol',
    expectedName: 'gpt-6.1-sol',
    id: 'gpt-6.2-sol',
    name: 'GPT 6.2 Sol',
  });
  assert.equal(renamePatch.api.backgroundModel, 'gpt-6.2-sol');
});

test('real createHttpServer + registerComposedConsoleRoutes + wrapConsoleRoutes support full Local ACP lifecycle', async () => {
  const cfgState = {
    api: { baseUrl: 'acp://antigravity', model: 'gemini-4-hydrogen-medium', provider: 'p_acp' },
    providers: [
      { id: 'p_acp', displayName: 'Antigravity ACP', protocol: 'acp', baseUrl: 'acp://antigravity', acp: { preset: 'antigravity', command: '', args: ['acp'] }, models: [] },
    ],
    dshProviderKeys: {},
    server: { token: '' },
    allow: { private: ['10002'], groups: [] },
  };

  const configStore = {
    get: () => cfgState,
    onChange: () => () => {},
    update(patch) {
      if (patch.providers) cfgState.providers = patch.providers;
      if (patch.dshProviderKeys) cfgState.dshProviderKeys = patch.dshProviderKeys.__replace__ ?? { ...cfgState.dshProviderKeys, ...patch.dshProviderKeys };
      if (patch.api) cfgState.api = { ...cfgState.api, ...patch.api };
    },
  };

  const fakeController = {
    getConfig: () => ({ defaultThoughtLevel: 'medium', extraArgs: ['--sandbox'] }),
    detectAcp({ command }) {
      return { ok: true, binaryFound: true, binaryPath: command || 'C:\\mock\\agy.EXE', args: ['acp'] };
    },
    async probeAcp() {
      return {
        ok: true,
        latencyMs: 9,
        currentModel: 'gemini-4-hydrogen-medium',
        models: [{ id: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)' }],
      };
    },
    async testNativeSearch({ cfgSnapshot }) {
      return {
        ok: true,
        supported: true,
        verdict: 'supported',
        channel: 'acp',
        providerName: 'Antigravity ACP',
        model: cfgSnapshot?.api?.model || 'gemini-4-hydrogen-medium',
        latencyMs: 12,
        reply: 'Active LTS is Node.js 26',
        toolCalls: [{ id: 'c1', title: '"Node.js current LTS version" on Web', status: 'completed' }],
        note: '实测已触发模型内置搜索',
      };
    },
  };

  const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmerisle-http-test-'));
  registerController(testDataDir, fakeController);

  const http = createHttpServer({
    config: configStore,
    staticDir: testDataDir,
  });

  const wrappedRegister = wrapConsoleRoutes(
    (h, d) => registerComposedConsoleRoutes(h, d, {
      routes: [{ id: 'acp-status', register: registerStatusRoute }],
    }),
    { getController: () => fakeController },
  );

  await wrappedRegister(http, {
    config: configStore,
    sessions: { listSummaries: () => [], peek: () => null, todayUsage: () => ({}) },
    store: { listChats: () => [] },
    memory: { listFiles: () => [] },
    loader: { listEntries: () => [] },
    orchestrator: { status: () => ({}) },
    registry: { list: () => [] },
    log: { info() {}, warn() {}, error() {}, recent: () => [] },
    dataDir: testDataDir,
  });

  const port = await http.listen(0);
  const base = `http://127.0.0.1:${port}`;
  try {
    // 1. POST /api/providers (create a new Local ACP provider)
    const createRes = await fetch(`${base}/api/providers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        displayName: 'Custom CLI',
        protocol: 'acp',
        baseUrl: 'acp://custom-cli',
        acp: { preset: 'custom', command: 'custom-acp', args: ['acp', '--stdio'], defaultThoughtLevel: 'high' },
      }),
    }).then((r) => r.json());
    assert.equal(createRes.ok, true);
    assert.equal(createRes.provider.protocol, 'acp');
    assert.equal(createRes.provider.baseURL, 'acp://custom-cli');
    assert.equal(createRes.provider.acp.command, 'custom-acp');

    // 2. POST /api/providers/update (update ACP config)
    const updateRes = await fetch(`${base}/api/providers/update`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providerId: createRes.provider.id,
        expected: {
          displayName: 'Custom CLI',
          baseUrl: 'acp://custom-cli',
          acp: createRes.provider.acp,
        },
        changes: {
          acp: { preset: 'custom', command: 'custom-acp-v2', args: ['acp'], defaultThoughtLevel: 'low' },
        },
      }),
    }).then((r) => r.json());
    assert.equal(updateRes.ok, true);
    assert.equal(updateRes.provider.acp.command, 'custom-acp-v2');

    // 3. POST /api/acp/detect
    const detectRes = await fetch(`${base}/api/acp/detect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preset: 'antigravity', baseUrl: 'acp://antigravity', command: '' }),
    }).then((r) => r.json());
    assert.equal(detectRes.ok, true);
    assert.equal(detectRes.binaryFound, true);

    // 4. POST /api/test/api, POST /api/providers/test-chat, POST /api/providers/fetch-models, GET /api/models, POST /api/providers/test-all
    const testApiRes = await fetch(`${base}/api/test/api`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((r) => r.json());
    assert.equal(testApiRes.ok, true);
    assert.match(testApiRes.reply, /本地 ACP \+ 原生 MCP/);

    const testChatRes = await fetch(`${base}/api/providers/test-chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ providerId: 'p_acp', model: 'gemini-4-hydrogen-medium', expectedBaseUrl: 'acp://antigravity' }),
    }).then((r) => r.json());
    assert.equal(testChatRes.ok, true);
    assert.equal(testChatRes.result.ok, true);

    const fetchModelsRes = await fetch(`${base}/api/providers/fetch-models`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ providerId: 'p_acp', expectedBaseUrl: 'acp://antigravity' }),
    }).then((r) => r.json());
    assert.equal(fetchModelsRes.ok, true);
    assert.equal(fetchModelsRes.models[0].id, 'gemini-4-hydrogen-medium');

    const getModelsRes = await fetch(`${base}/api/models`).then((r) => r.json());
    assert.deepEqual(getModelsRes, { models: [{ id: 'gemini-4-hydrogen-medium' }] });

    const testAllRes = await fetch(`${base}/api/providers/test-all`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((r) => r.json());
    assert.equal(testAllRes.ok, true);
    assert.equal(testAllRes.okCount, 2);

    const testNativeRes = await fetch(`${base}/api/search/test-native`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((r) => r.json());
    assert.equal(testNativeRes.ok, true);
    assert.equal(testNativeRes.supported, true);
    assert.equal(testNativeRes.channel, 'acp');

    // 5. DELETE /api/providers clears api.backgroundProvider & api.backgroundModel when matching
    cfgState.api.backgroundProvider = createRes.provider.id;
    cfgState.api.backgroundModel = 'custom-bg-model';
    const delRes = await fetch(`${base}/api/providers`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ providerId: createRes.provider.id }),
    }).then((r) => r.json());
    assert.equal(delRes.ok, true);
    assert.equal(cfgState.api.backgroundProvider, '');
    assert.equal(cfgState.api.backgroundModel, '');
  } finally {
    unregisterController(testDataDir, fakeController);
    await http.close();
    fs.rmSync(testDataDir, { recursive: true, force: true });
  }
});

test('mapAcpUsageToOpenAI and runner populate camelCase usage and cache hit rate', async () => {
  const mapped = mapAcpUsageToOpenAI({
    inputTokens: 1000,
    outputTokens: 200,
    cachedReadTokens: 8000,
    totalTokens: 9200,
  });
  assert.equal(mapped.prompt_tokens, 9000);
  assert.equal(mapped.completion_tokens, 200);
  assert.equal(mapped.total_tokens, 9200);
  assert.equal(mapped.prompt_tokens_details.cached_tokens, 8000);

  const acc = addUsage(emptyUsage(), mapped);
  assert.equal(acc.promptTokens, 9000);
  assert.equal(acc.cachedTokens, 8000);
  assert.ok(cacheHitRate(acc) > 0.88);

  const bridge = createMcpBridgeServer();
  await bridge.start();
  const mockWorker = {
    alive: true,
    sessionId: 'sess-u',
    wakeupCount: 0,
    currentModel: 'gemini-4-hydrogen',
    currentThoughtLevel: 'medium',
    configOptions: [
      { id: 'model', options: [{ value: 'gemini-4-hydrogen' }] },
      { id: 'thought_level', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
    ],
    allowedTools: [],
    async newSession({ allowedTools }) { this.allowedTools = allowedTools; return { sessionId: 'sess-u' }; },
    async setConfigOption() {},
    async prompt() {
      return {
        text: '测试成功',
        thought: '',
        stopReason: 'end_turn',
        usage: { inputTokens: 1500, outputTokens: 120, cachedReadTokens: 6000, totalTokens: 7620 },
        contextTokens: 7620,
      };
    },
  };
  const controller = {
    getConfig: () => ({ turnTimeoutMs: 10000, extraArgs: [] }),
    async ensureStarted() {},
    getMcpBridge: () => bridge,
    getSessionPool: () => ({ acquireWorker: async () => ({ worker: mockWorker, reused: false }), releaseWorker() {} }),
  };
  const runner = createAcpAgentRunner(async () => ({}), { getController: () => controller });
  const fakeSession = { sent: [] };
  try {
    const res = await runner({
      cfg: { api: { baseUrl: 'acp://antigravity', model: 'gemini-4-hydrogen-medium' } },
      session: { chatKey: 'private:10002', sent: [] },
      execContext: { chatKey: 'private:10002', session: fakeSession },
      systemPrompt: '你是这边。',
      userPrompt: 'hi',
      tools: [{ type: 'function', function: { name: 'send_message', parameters: { type: 'object', properties: { text: { type: 'string' } } } } }],
      invokeTool: async (_n, args) => { fakeSession.sent.push({ text: args.text }); return { ok: true, result: {} }; },
    });
    assert.equal(res.usage.promptTokens, 7500);
    assert.equal(res.usage.cachedTokens, 6000);
    assert.equal(res.usage.completionTokens, 120);
    assert.equal(res.usage.totalTokens, 7620);
    assert.equal(res.usage.calls, 1);
    assert.ok(cacheHitRate(res.usage) > 0.79);
  } finally {
    await bridge.close();
  }
});

test('resolveSingleTurnAcpTarget routes her-life/memory-book to ACP while keeping memory-service HTTP overrides untouched', () => {
  const cfg = {
    api: { baseUrl: 'acp://antigravity', provider: 'p_acp', model: 'gemini-4-hydrogen-medium', timeoutMs: 180000 },
    providers: [
      { id: 'p_acp', displayName: 'Antigravity ACP', protocol: 'acp', baseUrl: 'acp://antigravity' },
      { id: 'p_dsh', displayName: 'DSH 后台副轨', baseUrl: 'http://127.0.0.1:18791/v1', apiKey: 'k' },
    ],
  };

  // her-life / memory-book pass no overrides -> route to primary ACP
  const pluginTarget = resolveSingleTurnAcpTarget({ cfg, overrides: null }, {});
  assert.equal(pluginTarget.provider.id, 'p_acp');
  assert.equal(pluginTarget.model, 'gemini-4-hydrogen-medium');

  // memory-service with useChatModel: false passes HTTP overrides -> stay on HTTP (returns null)
  const memTarget = resolveSingleTurnAcpTarget({
    cfg,
    overrides: { provider: 'p_dsh', baseUrl: 'http://127.0.0.1:18791/v1', model: 'gpt-6.1-sol' },
  }, {});
  assert.equal(memTarget, null);

  // non-ACP primary returns null
  const httpPrimary = resolveSingleTurnAcpTarget({
    cfg: { api: { baseUrl: 'https://api.example.com/v1', provider: 'p_dsh', model: 'gpt-6.1-sol' }, providers: cfg.providers },
    overrides: null,
  }, {});
  assert.equal(httpPrimary, null);
});

test('createSingleTurnExecutor and wrapLlmComplete run Option A cleanly (ACP tool-free medium thought vs DSH HTTP passthrough)', async () => {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmerisle-acp-singleturn-'));
  const sessionNewPayloads = [];
  const configCalls = [];
  const promptCalls = [];
  const spawnedChildren = [];
  let maxActiveConcurrent = 0;
  let activeConcurrent = 0;
  let permOutcomeSeen = null;

  const orderedExecutor = createSingleTurnExecutor({
    dataDir: tmpDataDir,
    getConfig: () => ({
      singleTurnThoughtLevel: 'medium',
      turnTimeoutMs: 30_000,
      extraArgs: ['--sandbox'],
    }),
    spawnFactory() {
      const child = createFakeChild((msg, c) => {
        if (msg.method === 'initialize') {
          c.stdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
            },
          })}\n`);
        } else if (msg.method === 'session/new') {
          sessionNewPayloads.push(msg.params);
          c.stdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: `st_${sessionNewPayloads.length}`,
              configOptions: [
                { id: 'model', currentValue: 'gemini-4-hydrogen', options: [{ value: 'gemini-4-hydrogen' }] },
                { id: 'thought_level', currentValue: 'low', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
              ],
            },
          })}\n`);
        } else if (msg.method === 'session/set_config_option') {
          configCalls.push({ configId: msg.params.configId, value: msg.params.value });
          c.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
        } else if (msg.method === 'session/prompt') {
          activeConcurrent += 1;
          maxActiveConcurrent = Math.max(maxActiveConcurrent, activeConcurrent);
          promptCalls.push(msg.params);
          c.stdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            id: 777,
            method: 'session/request_permission',
            params: { toolCall: { title: 'Run mcp_glimmerisle_send_message' }, options: [{ optionId: 'allow_once', kind: 'allow_once' }] },
          })}\n`);
          setTimeout(() => {
            c.stdout.write(`${JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                update: {
                  sessionUpdate: 'agent_thought_chunk',
                  content: { type: 'text', text: '思考一下今晚日记' },
                },
              },
            })}\n`);
            c.stdout.write(`${JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: '{"diary":"今晚很安静"}' },
                },
              },
            })}\n`);
            activeConcurrent -= 1;
            c.stdout.write(`${JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                stopReason: 'end_turn',
                usage: { inputTokens: 120, outputTokens: 35, cachedReadTokens: 80, totalTokens: 235, thoughtTokens: 12 },
              },
            })}\n`);
          }, 25);
        } else if (msg.method === 'session/close') {
          c.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
        }
      });
      const origWrite = child.stdin.write.bind(child.stdin);
      child.stdin.write = (chunk, ...rest) => {
        const str = chunk.toString('utf8');
        for (const line of str.split('\n').filter(Boolean)) {
          try {
            const parsed = JSON.parse(line);
            if (parsed.id === 777 && parsed.result) permOutcomeSeen = parsed.result.outcome;
          } catch { /* ignore */ }
        }
        return origWrite(chunk, ...rest);
      };
      spawnedChildren.push(child);
      return child;
    },
  });

  const httpCalls = [];
  const mockController = {
    getConfig: () => ({
      singleTurnThoughtLevel: 'medium',
    }),
    completeSingleTurn: (args, target) => orderedExecutor.execute(args, target),
  };
  const wrappedComplete = wrapLlmComplete(async (args) => {
    httpCalls.push(args);
    return { message: { role: 'assistant', content: '{"impressions":[]}' }, usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } };
  }, { getController: () => mockController });

  const cfg = {
    api: { baseUrl: 'acp://antigravity', provider: 'p_acp', model: 'gemini-4-hydrogen-low', timeoutMs: 30_000 },
    providers: [
      { id: 'p_acp', displayName: 'Antigravity ACP', protocol: 'acp', baseUrl: 'acp://antigravity', acp: { preset: 'antigravity', command: 'mock-acp', args: ['acp'] } },
      { id: 'p_dsh', displayName: 'DSH 后台副轨', baseUrl: 'http://127.0.0.1:18791/v1', apiKey: 'k' },
    ],
  };

  try {
    // 1. Concurrent plugin calls (e.g. her-life + memory-book) serialize through single-turn ACP
    let requestSeen = null;
    const [r1, r2] = await Promise.all([
      wrappedComplete({
        cfg,
        messages: [
          { role: 'system', content: '写一条今晚日记' },
          { role: 'user', content: '开始吧' },
        ],
        onRequest: (notice) => { requestSeen = notice; },
      }),
      wrappedComplete({
        cfg,
        messages: [
          { role: 'system', content: '生成今天的生活' },
          { role: 'user', content: '输出 JSON' },
        ],
      }),
    ]);

    assert.equal(maxActiveConcurrent, 1);
    assert.equal(sessionNewPayloads.length, 2);
    assert.deepEqual(sessionNewPayloads[0].mcpServers, []);
    assert.match(sessionNewPayloads[0]._meta.antigravity.systemPrompt.append, /纯文本生成模式/);
    assert.deepEqual(permOutcomeSeen, { outcome: 'cancelled' });
    assert.equal(configCalls.some((c) => c.configId === 'thought_level' && c.value === 'medium'), true);
    assert.equal(r1.message.content, '{"diary":"今晚很安静"}');
    assert.equal(r1.reasoning, '思考一下今晚日记');
    assert.equal(r1.usage.prompt_tokens, 200);
    assert.equal(r1.usage.prompt_tokens_details.cached_tokens, 80);
    assert.equal(r1._usedModel, 'gemini-4-hydrogen-low');
    assert.equal(requestSeen?.model, 'gemini-4-hydrogen-low');
    assert.equal(r2.message.content, '{"diary":"今晚很安静"}');
    assert.equal(httpCalls.length, 0);
    assert.equal(orderedExecutor.status().active, 0);
    assert.equal(orderedExecutor.status().completedCount, 2);
    assert.equal(spawnedChildren.every((c) => c.exitCode === 0), true);

    // 2. memory-service with HTTP overrides bypasses ACP and calls previousComplete
    const memRes = await wrappedComplete({
      cfg,
      overrides: { provider: 'p_dsh', baseUrl: 'http://127.0.0.1:18791/v1', model: 'gpt-6.1-sol' },
      messages: [{ role: 'user', content: '整理印象' }],
    });
    assert.equal(memRes.message.content, '{"impressions":[]}');
    assert.equal(httpCalls.length, 1);

    // 3. Rejects tool-bearing requests explicitly
    await assert.rejects(
      () => orderedExecutor.execute({
        cfg,
        tools: [{ type: 'function', function: { name: 'foo' } }],
        messages: [{ role: 'user', content: 'hi' }],
      }),
      /不支持工具调用/,
    );

    // 4. Fallback formatting when supportsSystemPromptAppend is false
    const fallbackPrompt = messagesToAcpSingleTurn([
      { role: 'system', content: '系统设定' },
      { role: 'user', content: '你好' },
    ], { supportsSystemPromptAppend: false });
    assert.equal(fallbackPrompt.systemPromptAppend, '');
    assert.match(fallbackPrompt.promptBlocks[0].text, /系统设定/);

    // 5. Aborted queued waiter rejects cleanly without blocking queue
    const ac = new AbortController();
    const pFirst = wrappedComplete({ cfg, messages: [{ role: 'user', content: '占位' }] });
    const pAborted = wrappedComplete({ cfg, signal: ac.signal, messages: [{ role: 'user', content: '取消' }] });
    ac.abort(new Error('手动取消'));
    await assert.rejects(() => pAborted, /手动取消/);
    const firstDone = await pFirst;
    assert.equal(firstDone.message.content, '{"diary":"今晚很安静"}');

    // 6. cfg.api.backgroundThinkingEffort overrides default 'medium' on single-turn ACP
    configCalls.length = 0;
    const highCfg = { ...cfg, api: { ...cfg.api, backgroundThinkingEffort: 'high' } };
    const rHigh = await wrappedComplete({ cfg: highCfg, messages: [{ role: 'user', content: '高思考测试' }] });
    assert.equal(rHigh.message.content, '{"diary":"今晚很安静"}');
    assert.equal(configCalls.some((c) => c.configId === 'thought_level' && c.value === 'high'), true);

    // 7. When primary is HTTP but explicit background override targets ACP, wrapLlmComplete routes to ACP cleanly
    configCalls.length = 0;
    const httpPrimaryCfg = {
      api: { baseUrl: 'http://127.0.0.1:18791/v1', provider: 'p_dsh', model: 'gpt-6.1-sol', timeoutMs: 30_000 },
      providers: cfg.providers,
    };
    const rBgAcp = await wrappedComplete({
      cfg: httpPrimaryCfg,
      overrides: { provider: 'p_acp', baseUrl: 'acp://antigravity', model: 'gemini-4-hydrogen-low', thinkingEffort: 'low' },
      messages: [{ role: 'user', content: '后台显式走 ACP' }],
    });
    assert.equal(rBgAcp.message.content, '{"diary":"今晚很安静"}');
    // Fake child initializes thought_level='low'; resolved 'low' skips redundant setConfigOption (unlike 'medium' which would call it)
    assert.equal(configCalls.some((c) => c.configId === 'thought_level'), false);

    // 8. When primary is ACP and explicit HTTP overrides are given (e.g. backgroundModel or memory-service), passes straight to HTTP
    const bgHttpRes = await wrappedComplete({
      cfg,
      overrides: { provider: 'p_dsh', baseUrl: 'http://127.0.0.1:18791/v1', model: 'gpt-6.1-sol', thinkingEffort: 'low' },
      messages: [{ role: 'user', content: '显式走 HTTP' }],
    });
    assert.equal(bgHttpRes.message.content, '{"impressions":[]}');
    assert.equal(httpCalls.length, 2);
  } finally {
    await orderedExecutor.close();
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
});

test('useModelNativeSearch gates web_search, adapts prompt, handles dialects, and allows read-only ACP search_web', async () => {
  // 1. tools.js hides web_search while retaining web_fetch and search_images
  const registry = createToolRegistry();
  registry.register({
    id: 'web_search',
    ownerId: 'web-tools',
    name: '联网搜索',
    category: 'web',
    requiresSearch: true,
    params: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    execute: async () => ({ ok: true }),
  });
  registry.register({
    id: 'web_fetch',
    ownerId: 'web-tools',
    name: '读网页',
    category: 'web',
    requiresSearch: true,
    params: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    execute: async () => ({ ok: true }),
  });
  registry.register({
    id: 'search_images',
    ownerId: 'web-tools',
    name: '搜图片',
    category: 'web',
    requiresSearch: true,
    params: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    execute: async () => ({ ok: true }),
  });
  const loaderStub = { isActive: () => true, listEntries: () => [] };
  const nativeCtx = buildToolAvailabilityContext({
    tools: { enabled: true, categories: { web: true } },
    webSearch: { enabled: true, useModelNativeSearch: true },
  }, loaderStub);
  assert.equal(registry.availability('web_search', nativeCtx).ok, false);
  assert.equal(registry.availability('web_search', nativeCtx).code, 'model-native-search');
  assert.equal(registry.availability('web_fetch', nativeCtx).ok, true);
  assert.equal(registry.availability('search_images', nativeCtx).ok, true);

  // 2. prompt.js switches search instruction cleanly
  const nativePrompt = buildSystemPrompt({
    cfg: { persona: { botName: '这边' }, webSearch: { enabled: true, useModelNativeSearch: true } },
    isPrivate: true,
  });
  assert.match(nativePrompt, /模型自带的联网搜索能力/);
  assert.doesNotMatch(nativePrompt, /主动用 web_search 搜索/);

  // 3. acp-client allows built-in web search ONLY when allowBuiltInWebSearch=true and rejectAll=false
  assert.equal(isBuiltInWebSearchTool({ toolCall: { title: '"Node.js LTS" on Web', kind: 'search' } }), true);
  assert.equal(isBuiltInWebSearchTool({ toolCall: { title: 'Run mcp_glimmerisle_web_search' } }), false);
  assert.equal(isBuiltInWebSearchTool({ toolCall: { title: 'run_command', kind: 'execute' } }), false);

  const allowSearch = evaluateToolPermission({
    toolCall: { title: '"Node.js LTS" on Web', kind: 'search' },
    options: [{ optionId: 'allow_once', kind: 'allow_once' }],
  }, ['send_message'], { allowBuiltInWebSearch: true });
  assert.equal(allowSearch.allowed, true);

  const denyCmdEvenWithSearch = evaluateToolPermission({
    toolCall: { title: 'run_command', kind: 'execute' },
    options: [{ optionId: 'allow_once', kind: 'allow_once' }],
  }, ['send_message'], { allowBuiltInWebSearch: true });
  assert.equal(denyCmdEvenWithSearch.allowed, false);

  const rejectAllWins = evaluateToolPermission({
    toolCall: { title: '"Node.js LTS" on Web', kind: 'search' },
    options: [{ optionId: 'allow_once', kind: 'allow_once' }],
  }, ['send_message'], { rejectAll: true, allowBuiltInWebSearch: true });
  assert.equal(rejectAllWins.allowed, false);

  // 4. HTTP dialects build and strip native search params cleanly
  assert.deepEqual(buildNativeSearchParams({ dialect: 'qwen' }), { enable_search: true });
  assert.deepEqual(buildNativeSearchParams({ dialect: 'openrouter' }), { plugins: [{ id: 'web', max_results: 5 }] });
  assert.deepEqual(buildNativeSearchParams({ dialect: 'xai' }), { search_parameters: { mode: 'auto' } });
  assert.deepEqual(buildNativeSearchParams({ dialect: 'generic' }), {});
  assert.equal(looksLikeNativeSearchRejection('unknown parameter: enable_search'), true);
  assert.deepEqual(stripNativeSearchParams({ model: 'qwen-plus', enable_search: true, plugins: [] }), { model: 'qwen-plus' });

  // 5. runner.mjs passes allowBuiltInWebSearch & captures native_search in messages without duplicating MCP calls
  const bridge = createMcpBridgeServer();
  await bridge.start();
  let seenAllowBuiltIn = null;
  const fakeSession = { sent: [] };
  const mockWorker = {
    alive: true,
    sessionId: 'sess-search',
    wakeupCount: 0,
    currentModel: 'gemini-4-hydrogen',
    currentThoughtLevel: 'medium',
    allowedTools: [],
    allowBuiltInWebSearch: false,
    async newSession({ allowedTools, allowBuiltInWebSearch }) {
      this.allowedTools = allowedTools;
      seenAllowBuiltIn = allowBuiltInWebSearch;
      return { sessionId: 'sess-search' };
    },
    async setConfigOption() {},
    async prompt({ onToolCall }) {
      onToolCall?.({ id: 's1', title: '"Node.js LTS" on Web', status: 'in_progress' });
      onToolCall?.({ id: 's1', title: '"Node.js LTS" on Web', status: 'completed' });
      // MCP update that matches allowed tool should NOT create duplicate native_search entry
      onToolCall?.({ id: 'm1', title: 'Run mcp_glimmerisle_send_message', status: 'completed' });
      await handleMcpJsonRpc({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'send_message', arguments: { text: '目前最新 LTS 是 Node 26 哦' } },
      }, {
        GLIMMERISLE_MCP_CALLBACK_URL: bridge.baseUrl,
        GLIMMERISLE_MCP_TOKEN: bridge.token,
        GLIMMERISLE_CHAT_KEY: 'private:10002',
      });
      return { text: '', thought: '', stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 } };
    },
  };
  const controller = {
    getConfig: () => ({ turnTimeoutMs: 10000, extraArgs: [] }),
    async ensureStarted() {},
    getMcpBridge: () => bridge,
    getSessionPool: () => ({ acquireWorker: async () => ({ worker: mockWorker, reused: false }), releaseWorker() {} }),
  };
  const runner = createAcpAgentRunner(async () => ({}), { getController: () => controller });
  try {
    const res = await runner({
      cfg: {
        api: { baseUrl: 'acp://antigravity', model: 'gemini-4-hydrogen-medium' },
        webSearch: { enabled: true, useModelNativeSearch: true },
      },
      session: { chatKey: 'private:10002', sent: [] },
      execContext: { chatKey: 'private:10002', session: fakeSession },
      systemPrompt: '你是这边。',
      userPrompt: '查下 Node.js LTS',
      tools: [{ type: 'function', function: { name: 'send_message', parameters: { type: 'object', properties: { text: { type: 'string' } } } } }],
      invokeTool: async (name, args) => {
        if (name === 'send_message') fakeSession.sent.push({ text: args.text });
        return { ok: true, result: { sent: true } };
      },
    });
    assert.equal(seenAllowBuiltIn, true);
    const nativeCalls = res.messages.filter((m) => m.role === 'tool' && m.toolCall?.name === 'native_search');
    assert.equal(nativeCalls.length, 1);
    assert.equal(nativeCalls[0].toolCall.state, 'completed');
    assert.equal(res.sent.length, 1);
  } finally {
    await bridge.close();
  }
});

test('resolveTurnContextTokens prefers usage_update and avoids cumulative totalTokens inflation', () => {
  // 1. Authoritative usage_update.used wins over cumulative usage.totalTokens
  assert.equal(
    resolveTurnContextTokens({
      usageUpdateUsed: 38000,
      usage: { inputTokens: 43282, cachedReadTokens: 99776, outputTokens: 1369, totalTokens: 144427 },
      prevContextTokens: 0,
      toolCallCount: 2,
    }),
    38000,
  );

  // 2. Fallback without usage_update when inputExcludesCache is true (cold multi-tool turn)
  const coldNext = resolveTurnContextTokens({
    usageUpdateUsed: 0,
    usage: { inputTokens: 43282, cachedReadTokens: 99776, outputTokens: 1369, totalTokens: 144427 },
    prevContextTokens: 0,
    toolCallCount: 2,
  });
  assert.equal(coldNext, 44651);

  // 3. Reused wakeup 2 under inputExcludesCache accumulates uncached delta on top of prevContextTokens
  const warmNext = resolveTurnContextTokens({
    usageUpdateUsed: 0,
    usage: { inputTokens: 9416, cachedReadTokens: 80366, outputTokens: 500, totalTokens: 90282 },
    prevContextTokens: coldNext,
    toolCallCount: 1,
  });
  assert.equal(warmNext, 54567);

  // 4. Fallback when inputExcludesCache is false and toolCallCount > 0 averages cumulative totalTokens
  assert.equal(
    resolveTurnContextTokens({
      usageUpdateUsed: 0,
      usage: { inputTokens: 80000, outputTokens: 2000, totalTokens: 82000 },
      prevContextTokens: 0,
      toolCallCount: 1,
    }),
    41000,
  );
});

test('session-pool + AcpWorker reuse sessions across wakeups even when cumulative totalTokens > maxSessionContextTokens', async () => {
  for (const mode of ['with_usage_update', 'fallback_input_excludes_cache']) {
    let promptNum = 0;
    const pool = createSessionPool({
      config: {
        maxConcurrentSessions: 1,
        sessionIdleTimeoutMs: 60_000,
        turnTimeoutMs: 10_000,
        maxWakeupsPerSession: 8,
        maxSessionContextTokens: 100_000,
        extraArgs: [],
      },
      workspaceDir: os.tmpdir(),
      spawnFactory() {
        return createFakeChild((msg, child) => {
          if (msg.method === 'initialize') {
            child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })}\n`);
          } else if (msg.method === 'session/new') {
            child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-cache' } })}\n`);
          } else if (msg.method === 'session/prompt') {
            promptNum += 1;
            if (mode === 'with_usage_update') {
              const used = promptNum === 1 ? 39000 : 102000;
              child.stdout.write(`${JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: { update: { sessionUpdate: 'usage_update', used } },
              })}\n`);
              child.stdout.write(`${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  stopReason: 'end_turn',
                  usage: { inputTokens: 41000, cachedReadTokens: 103000, outputTokens: 1000, totalTokens: 145000 },
                },
              })}\n`);
            } else {
              const usage = promptNum === 1
                ? { inputTokens: 41000, cachedReadTokens: 103000, outputTokens: 1000, totalTokens: 145000 }
                : { inputTokens: 60000, cachedReadTokens: 100000, outputTokens: 1000, totalTokens: 161000 };
              child.stdout.write(`${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: { stopReason: 'end_turn', usage },
              })}\n`);
            }
          } else if (msg.method === 'session/close') {
            child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
          }
        });
      },
    });

    try {
      const spec = resolveProviderAcpSpec({
        id: 'p_acp',
        protocol: 'acp',
        baseUrl: 'acp://antigravity',
        acp: { command: 'mock-acp', args: ['acp'], maxWakeupsPerSession: 8, maxSessionContextTokens: 100_000 },
      });
      spec.binaryFound = true;
      spec.binaryPath = 'mock-acp';

      // Wakeup 1: cold session, cumulative totalTokens = 145000 > 100000, real context ~39k / ~42k
      const a1 = await pool.acquireWorker({ systemKey: 'sys1', chatScope: 'group:1', providerSpec: spec });
      assert.equal(a1.reused, false);
      await a1.worker.newSession({ systemKey: 'sys1', chatScope: 'group:1' });
      await a1.worker.prompt({ promptBlocks: [{ type: 'text', text: 'turn 1' }] });
      a1.worker.wakeupCount += 1;
      assert.ok(a1.worker.lastContextTokens < 100_000, `expected < 100k in ${mode}, got ${a1.worker.lastContextTokens}`);
      pool.releaseWorker(a1.worker);

      // Wakeup 2: same systemKey + chatScope MUST reuse
      const a2 = await pool.acquireWorker({ systemKey: 'sys1', chatScope: 'group:1', providerSpec: spec });
      assert.equal(a2.reused, true, `expected wakeup 2 reuse in ${mode}`);
      await a2.worker.prompt({ promptBlocks: [{ type: 'text', text: 'turn 2' }] });
      a2.worker.wakeupCount += 1;
      assert.ok(a2.worker.lastContextTokens >= 100_000, `expected >= 100k after turn 2 in ${mode}, got ${a2.worker.lastContextTokens}`);
      pool.releaseWorker(a2.worker);

      // Wakeup 3: real context >= 100000 MUST reset (reused: false)
      const a3 = await pool.acquireWorker({ systemKey: 'sys1', chatScope: 'group:1', providerSpec: spec });
      assert.equal(a3.reused, false, `expected wakeup 3 reset in ${mode}`);
      pool.releaseWorker(a3.worker);
    } finally {
      await pool.close();
    }
  }
});

test('delta-prompt parses transcripts cleanly, omits unchanged prefix/suffix blocks, handles multiline/slides/recalls/speaker switches, and falls back safely', () => {
  const mkPrompt = ({ records, unread, time, speaker, memoryBook }) => [
    '【可用表情包】\n- ai_1 备注:白毛比心\n- ai_2 备注:困困猫',
    '【记忆】\n- 群友信息：普通群\n- 长期偏好：不要刷屏',
    `【聊天记录】\n记录索引只用于定位；工具使用的消息 ID 是 # 后的数字。\n${records.join('\n')}`,
    '【已读信息】\n聊天记录中未列为本轮未读的内容都是已读历史，不要求再次回应。',
    '【当前活跃话题】\n聊天',
    `【未读信息】\n本轮只需考虑以下记录（正文已在上方，不重复列出）：\n${unread.join('\n')}`,
    `【当前时间】${time}`,
    '【群里怎么说话 —— 形式短碎、语气自然温软】\n短一点。',
    `【现在说话的是「${speaker.name}」】\n${speaker.note}`,
    `【记忆簿·这轮相关】（本地旧记录，不是本轮新消息）\n${memoryBook}`,
  ].join('\n\n');

  const speakerA = { name: '丘丘', note: '- 喜欢开玩笑。' };
  const speakerB = { name: 'GLM-5.4', note: '- 常用反问调侃。' };
  const mem1 = '【长期精华（★重要的事）】\n- 11-24 约定一起去玩';
  const mem2 = '【长期精华（★重要的事）】\n- 11-24 约定一起去玩\n- 10002：补充近况';

  const turn1 = mkPrompt({
    records: [
      '记录:1001 [12-05 17:00] 丘丘(QQ:111)：第一条\n\n中间带空行的多段落',
      '记录:1002 [12-05 17:01] GLM-5.4(QQ:222)：第二条',
      '记录:1003 [12-05 17:02] 丘丘(QQ:111)：第三条',
    ],
    unread: ['记录:1003'],
    time: '2026-12-05 17:02:10',
    speaker: speakerA,
    memoryBook: mem1,
  });

  const snap1 = captureTranscriptSnapshot(turn1);
  assert.ok(snap1);
  assert.equal(snap1.seenRecords.size, 3);
  assert.equal(snap1.seenRecords.get('1001'), '记录:1001 [12-05 17:00] 丘丘(QQ:111)：第一条\n\n中间带空行的多段落');

  // Turn 2: sliding window drops 1001, adds 1004, switches speaker A -> B, updates memoryBook
  const turn2 = mkPrompt({
    records: [
      '记录:1002 [12-05 17:01] GLM-5.4(QQ:222)：第二条',
      '记录:1003 [12-05 17:02] 丘丘(QQ:111)：第三条',
      '记录:1004 [12-05 17:03] GLM-5.4(QQ:222)：第四条',
    ],
    unread: ['记录:1004'],
    time: '2026-12-05 17:03:05',
    speaker: speakerB,
    memoryBook: mem2,
  });

  const d2 = buildIncrementalUserPrompt(turn2, snap1);
  assert.equal(d2.applied, true);
  assert.ok(d2.promptText.includes('【新增聊天记录】'));
  assert.ok(!d2.promptText.includes('【可用表情包】'));
  assert.ok(!d2.promptText.includes('【记忆】'));
  assert.ok(!d2.promptText.includes('记录:1002'));
  assert.ok(!d2.promptText.includes('记录:1003'));
  assert.ok(d2.promptText.includes('记录:1004 [12-05 17:03] GLM-5.4(QQ:222)：第四条'));
  assert.ok(!d2.promptText.includes('已撤回或移除'), 'Sliding window drop must not be reported as recall');
  assert.ok(d2.promptText.includes('【未读信息】'));
  assert.ok(d2.promptText.includes('【当前时间】2026-12-05 17:03:05'));
  assert.ok(d2.promptText.includes('【现在说话的是「GLM-5.4」】'));
  assert.ok(d2.promptText.includes('10002：补充近况'));
  assert.ok(!d2.promptText.includes('【群里怎么说话'));
  assert.ok(d2.stats.sentChars < d2.stats.fullChars);

  // Turn 3: 1003 recalled within window, speaker switches B -> A (must re-emit speaker A), memoryBook unchanged
  const turn3 = mkPrompt({
    records: [
      '记录:1002 [12-05 17:01] GLM-5.4(QQ:222)：第二条',
      '记录:1004 [12-05 17:03] GLM-5.4(QQ:222)：第四条',
      '记录:1005 [12-05 17:04] 丘丘(QQ:111)：第五条',
    ],
    unread: ['记录:1005'],
    time: '2026-12-05 17:04:00',
    speaker: speakerA,
    memoryBook: mem2,
  });

  const d3 = buildIncrementalUserPrompt(turn3, d2.nextSnapshot);
  assert.equal(d3.applied, true);
  assert.ok(d3.promptText.includes('记录:1005 [12-05 17:04] 丘丘(QQ:111)：第五条'));
  assert.ok(d3.promptText.includes('已撤回或移除：记录:1003'));
  assert.ok(d3.promptText.includes('【现在说话的是「丘丘」】'));
  assert.ok(!d3.promptText.includes('【记忆簿·这轮相关】'));

  // Non-standard layout or non-numeric index ("位置1") must safely fall back
  assert.equal(parseTranscriptUserPrompt('普通提示词没有聊天记录标记'), null);
  const positionalPrompt = turn1.replace('记录:1001 ', '记录:位置1 ');
  assert.equal(parseTranscriptUserPrompt(positionalPrompt), null);
  const fallbackRes = buildIncrementalUserPrompt(positionalPrompt, d3.nextSnapshot);
  assert.equal(fallbackRes.applied, false);
  assert.equal(fallbackRes.promptText, positionalPrompt);
  assert.equal(fallbackRes.nextSnapshot, null);
});

test('createAcpAgentRunner sends incremental userPrompt on reused sessions and resets snapshot on prompt error', async () => {
  const bridge = createMcpBridgeServer();
  await bridge.start();
  const promptCalls = [];
  let shouldThrow = false;

  const mockWorker = {
    alive: true,
    sessionId: 'sess-delta',
    wakeupCount: 0,
    lastContextTokens: 0,
    lastTurnSnapshot: null,
    configOptions: [],
    currentModel: 'gemini-4-hydrogen',
    currentThoughtLevel: 'medium',
    allowedTools: [],
    allowBuiltInWebSearch: false,
    async newSession() {
      this.wakeupCount = 0;
      this.lastTurnSnapshot = null;
    },
    async setConfigOption() {},
    async prompt({ promptBlocks }) {
      promptCalls.push(promptBlocks.map((b) => b.text).join('\n'));
      if (shouldThrow) {
        throw new Error('模拟 ACP 临时中断');
      }
      return { text: '收到', thought: '', stopReason: 'end_turn', usage: { inputTokens: 200, outputTokens: 20 } };
    },
  };

  let acquireCount = 0;
  const controller = {
    getConfig: () => ({ turnTimeoutMs: 10000, extraArgs: [] }),
    async ensureStarted() {},
    getMcpBridge: () => bridge,
    getSessionPool: () => ({
      acquireWorker: async () => {
        acquireCount += 1;
        return { worker: mockWorker, reused: acquireCount > 1 };
      },
      releaseWorker() {},
    }),
  };

  const runner = createAcpAgentRunner(async () => ({}), { getController: () => controller });
  const baseCfg = {
    api: { baseUrl: 'acp://antigravity', provider: 'p_acp', model: 'gemini-4-hydrogen-medium' },
    providers: [{ id: 'p_acp', protocol: 'acp', baseUrl: 'acp://antigravity', acp: { preset: 'antigravity' } }],
  };
  const makeUserPrompt = (records, unread, time) => [
    '【可用表情包】\n- ai_1 备注:卖萌',
    '【记忆】\n- 基础记忆',
    `【聊天记录】\n记录索引只用于定位；工具使用的消息 ID 是 # 后的数字。\n${records.join('\n')}`,
    '【已读信息】\n聊天记录中未列为本轮未读的内容都是已读历史，不要求再次回应。',
    `【未读信息】\n本轮只需考虑以下记录（正文已在上方，不重复列出）：\n${unread}`,
    `【当前时间】${time}`,
  ].join('\n\n');

  try {
    // Turn 1 (cold): full prompt
    const r1 = await runner({
      cfg: baseCfg,
      session: { chatKey: 'group:delta', sent: [] },
      execContext: { chatKey: 'group:delta' },
      systemPrompt: '系统提示',
      userPrompt: makeUserPrompt(['记录:1 [12-05 17:00] 丘丘(QQ:111)：你好'], '记录:1', '2026-12-05 17:00:00'),
      tools: [],
      invokeTool: async () => ({ ok: true }),
    });
    assert.equal(r1.error, null);
    assert.ok(mockWorker.lastTurnSnapshot);
    assert.ok(promptCalls[0].includes('【可用表情包】'));
    assert.ok(promptCalls[0].includes('记录:1 [12-05 17:00] 丘丘(QQ:111)：你好'));

    // Turn 2 (reused): incremental prompt
    const r2 = await runner({
      cfg: baseCfg,
      session: { chatKey: 'group:delta', sent: [] },
      execContext: { chatKey: 'group:delta' },
      systemPrompt: '系统提示',
      userPrompt: makeUserPrompt([
        '记录:1 [12-05 17:00] 丘丘(QQ:111)：你好',
        '记录:2 [12-05 17:01] 丘丘(QQ:111)：在吗',
      ], '记录:2', '2026-12-05 17:01:00'),
      tools: [],
      invokeTool: async () => ({ ok: true }),
    });
    assert.equal(r2.error, null);
    assert.equal(r2.messages[1].acpDelta?.applied, true);
    assert.ok(promptCalls[1].includes('【新增聊天记录】'));
    assert.ok(!promptCalls[1].includes('【可用表情包】'));
    assert.ok(!promptCalls[1].includes('记录:1 [12-05 17:00] 丘丘(QQ:111)：你好'));
    assert.ok(promptCalls[1].includes('记录:2 [12-05 17:01] 丘丘(QQ:111)：在吗'));

    // Turn 3 (error): must clear lastTurnSnapshot
    shouldThrow = true;
    const r3 = await runner({
      cfg: baseCfg,
      session: { chatKey: 'group:delta', sent: [] },
      execContext: { chatKey: 'group:delta' },
      systemPrompt: '系统提示',
      userPrompt: makeUserPrompt([
        '记录:1 [12-05 17:00] 丘丘(QQ:111)：你好',
        '记录:2 [12-05 17:01] 丘丘(QQ:111)：在吗',
        '记录:3 [12-05 17:02] 丘丘(QQ:111)：喂',
      ], '记录:3', '2026-12-05 17:02:00'),
      tools: [],
      invokeTool: async () => ({ ok: true }),
    });
    assert.ok(r3.error);
    assert.equal(mockWorker.lastTurnSnapshot, null);

    // Turn 4 (after error): safely falls back to full prompt
    shouldThrow = false;
    const r4 = await runner({
      cfg: baseCfg,
      session: { chatKey: 'group:delta', sent: [] },
      execContext: { chatKey: 'group:delta' },
      systemPrompt: '系统提示',
      userPrompt: makeUserPrompt([
        '记录:1 [12-05 17:00] 丘丘(QQ:111)：你好',
        '记录:2 [12-05 17:01] 丘丘(QQ:111)：在吗',
        '记录:3 [12-05 17:02] 丘丘(QQ:111)：喂',
      ], '记录:3', '2026-12-05 17:02:30'),
      tools: [],
      invokeTool: async () => ({ ok: true }),
    });
    assert.equal(r4.error, null);
    assert.equal(r4.messages[1].acpDelta, undefined);
    assert.ok(promptCalls[3].includes('【可用表情包】'));
    assert.ok(promptCalls[3].includes('记录:1 [12-05 17:00] 丘丘(QQ:111)：你好'));
    assert.ok(mockWorker.lastTurnSnapshot);
  } finally {
    await bridge.close();
  }
});

test('resolveProviderAcpSpec forwards maxConcurrentSessions and session-pool honors provider override', async () => {
  const spec = resolveProviderAcpSpec({
    id: 'p_acp',
    protocol: 'acp',
    baseUrl: 'acp://antigravity',
    acp: { command: 'mock-acp', args: ['acp'], maxConcurrentSessions: 3, maxWakeupsPerSession: 20, maxSessionContextTokens: 180_000 },
  });
  assert.equal(spec.maxConcurrentSessions, 3);
  assert.equal(spec.maxWakeupsPerSession, 20);
  assert.equal(spec.maxSessionContextTokens, 180_000);
  spec.binaryFound = true;
  spec.binaryPath = 'mock-acp';

  let sessionSeq = 0;
  const pool = createSessionPool({
    config: {
      maxConcurrentSessions: 2,
      sessionIdleTimeoutMs: 60_000,
      turnTimeoutMs: 10_000,
      maxWakeupsPerSession: 8,
      maxSessionContextTokens: 100_000,
      extraArgs: [],
    },
    workspaceDir: os.tmpdir(),
    spawnFactory() {
      return createFakeChild((msg, child) => {
        if (msg.method === 'initialize') {
          child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })}\n`);
        } else if (msg.method === 'session/new') {
          sessionSeq += 1;
          child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `sess-c-${sessionSeq}` } })}\n`);
        } else if (msg.method === 'session/close') {
          child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
        }
      });
    },
  });

  try {
    const a1 = await pool.acquireWorker({ systemKey: 's1', chatScope: 'group:1', providerSpec: spec });
    await a1.worker.newSession({ systemKey: 's1', chatScope: 'group:1' });
    const a2 = await pool.acquireWorker({ systemKey: 's1', chatScope: 'group:2', providerSpec: spec });
    await a2.worker.newSession({ systemKey: 's1', chatScope: 'group:2' });
    const a3 = await pool.acquireWorker({ systemKey: 's1', chatScope: 'group:3', providerSpec: spec });
    await a3.worker.newSession({ systemKey: 's1', chatScope: 'group:3' });

    const st = pool.status();
    assert.equal(st.maxConcurrentSessions, 3);
    assert.equal(st.workerCount, 3);
    assert.equal(st.queuedWaiters, 0);

    pool.releaseWorker(a1.worker);
    pool.releaseWorker(a2.worker);
    pool.releaseWorker(a3.worker);
  } finally {
    await pool.close();
  }
});

test('delta-prompt omits unchanged cross-platform recency suffix block and re-emits when updated', () => {
  const mkPrompt = ({ records, unread, recency, time }) => [
    '【可用表情包】\n- ai_1 备注:卖萌',
    '【记忆】\n- 基础记忆',
    `【聊天记录】\n记录索引只用于定位；工具使用的消息 ID 是 # 后的数字。\n${records.join('\n')}`,
    '【已读信息】\n聊天记录中未列为本轮未读的内容都是已读历史，不要求再次回应。',
    `【未读信息】\n本轮只需考虑以下记录（正文已在上方，不重复列出）：\n${unread.join('\n')}`,
    `【跨软件近期私聊参考（刚刚在 QQ 上聊过的最近 1 条，仅作上下文衔接；本轮回复仍发往当前软件）】\n${recency}`,
    `【当前时间】${time}`,
  ].join('\n\n');

  const t1 = mkPrompt({
    records: ['记录:10 [12-29 10:00] 主人(TG:999)：早安'],
    unread: ['记录:10'],
    recency: '[09:55] 主人：刚在 QQ 发了消息',
    time: '2026-12-29 10:00:05',
  });
  const snap1 = captureTranscriptSnapshot(t1);
  assert.ok(snap1);

  const t2 = mkPrompt({
    records: [
      '记录:10 [12-29 10:00] 主人(TG:999)：早安',
      '记录:11 [12-29 10:01] 主人(TG:999)：吃早饭了吗',
    ],
    unread: ['记录:11'],
    recency: '[09:55] 主人：刚在 QQ 发了消息',
    time: '2026-12-29 10:01:05',
  });
  const d2 = buildIncrementalUserPrompt(t2, snap1);
  assert.equal(d2.applied, true);
  assert.ok(!d2.promptText.includes('【跨软件近期私聊参考'));
  assert.ok(d2.promptText.includes('记录:11'));

  const t3 = mkPrompt({
    records: [
      '记录:10 [12-29 10:00] 主人(TG:999)：早安',
      '记录:11 [12-29 10:01] 主人(TG:999)：吃早饭了吗',
      '记录:12 [12-29 10:02] 主人(TG:999)：顺便看下 QQ',
    ],
    unread: ['记录:12'],
    recency: '[10:02] 主人：QQ 这边补了一句',
    time: '2026-12-29 10:02:05',
  });
  const d3 = buildIncrementalUserPrompt(t3, d2.nextSnapshot);
  assert.equal(d3.applied, true);
  assert.ok(d3.promptText.includes('【跨软件近期私聊参考'));
  assert.ok(d3.promptText.includes('QQ 这边补了一句'));
});
