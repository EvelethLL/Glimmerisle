import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { buildDefaultConfig, createConfig, sanitizeConfigForApi } from '../../../src/kernel/config.js';
import { chatAllowed, allChatsAllowed } from '../../../src/kernel/chat-access.js';
import { commandMuteKey, resolveQuietCommand } from '../../../src/kernel/command-mute-state.js';
import { createChatStore } from '../../../src/kernel/store.js';
import { createMemoryStore } from '../../../src/kernel/memory.js';
import { createIngest } from '../../../src/kernel/ingest.js';
import { buildSystemPrompt, buildUserPrompt, formatEntry } from '../../../src/kernel/prompt.js';
import { createCompositionLifecycle } from '../../../src/kernel/composition-lifecycle.js';
import { createMediaReader } from '../../../bundled/media-service/reader.js';
import { createMediaDataAdapter } from '../../../src/console/memory-media-adapters.js';
import { chatIsVisible } from '../../../src/console/chat-visibility.js';
import { serializeChat } from '../../../src/console/serializers.js';
import coreToolsPlugin from '../../../bundled/core-tools/index.js';
import * as replyToSelfWake from '../../40-reply-to-self-wake/index.mjs';
import { verdict as soulmateVerdict, ownerMode as soulmateOwnerMode, buildRules as soulmateBuildRules } from '../../../../../extensions/plugins/soulmate/index.js';
import { inScope as gpInScope, speakerOf as gpSpeakerOf, personalityBlock as gpPersonalityBlock, promptSections as gpPromptSections } from '../../../../../extensions/plugins/group-persona/index.js';
import { internals as mbInternals } from '../../../../../extensions/skills/memory-book/index.js';
import { isGroupChatKey as vnIsGroupChatKey, outputSpecForChat as vnOutputSpecForChat } from '../../../../../extensions/skills/voice-note/index.js';

const origSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  const t = origSetTimeout(fn, ms, ...args);
  t.unref?.();
  return t;
};
globalThis.window ??= {
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent() {},
  matchMedia: () => ({ matches: false, addEventListener() {} }),
  MutationObserver: class { observe() {} disconnect() {} },
  location: { origin: 'http://127.0.0.1:3210', pathname: '/panels/chats/index.html', href: 'http://127.0.0.1:3210/panels/chats/index.html' },
};
globalThis.location ??= globalThis.window.location;
globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.document ??= {
  defaultView: globalThis.window,
  documentElement: { style: { setProperty() {}, removeProperty() {}, getPropertyValue: () => '' }, dataset: {} },
  head: { appendChild() {}, append() {} },
  body: { appendChild() {}, append() {}, dataset: {}, style: { setProperty() {}, removeProperty() {}, getPropertyValue: () => '' } },
  readyState: 'complete',
  visibilityState: 'hidden',
  querySelector: () => null,
  querySelectorAll: () => [],
  getElementById: () => null,
  addEventListener() {},
  removeEventListener() {},
  createElement: () => ({ style: {}, classList: { add() {}, remove() {}, toggle() {} }, addEventListener() {}, setAttribute() {} }),
};
const { resolveSenderProfile, createTgAvatarLoader } = await import('../../../ui/panels/chats/message-view.js');
globalThis.setTimeout = origSetTimeout;

import { createTelegramClient, translateTelegramUpdate, buildTelegramTextAndEntities, redactToken, formatFetchError, isTransientPollError } from '../telegram-client.mjs';
import { inspectWebpHeader, isCompliantStaticStickerWebp, prepareTelegramStickerWebp } from '../sticker-converter.mjs';
import { resolveCanonicalMemoryTarget, buildCrossPlatformRecencySection } from '../identity-bridge.mjs';
import { parseTranscriptUserPrompt } from '../../20-agy-acp-mcp/delta-prompt.mjs';
import {
  wrapChatStore,
  wrapMemoryStore,
  wrapServiceHost,
  wrapSystemPrompt,
  wrapUserPrompt,
  wrapAgentRunner,
  wrapConsoleRoutes,
} from '../index.mjs';

function makeTmpDir(prefix = 'glimmerisle-tg-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
);

const TINY_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

describe('50-telegram-bridge', () => {
  it('stays 100% lazy when disabled and never makes network calls', async () => {
    let called = 0;
    const client = createTelegramClient({
      cfg: () => buildDefaultConfig(),
      fetchImpl: async () => { called += 1; throw new Error('should not fetch'); },
    });
    await client.start();
    assert.equal(called, 0);
    assert.equal(client.status().enabled, false);
    assert.equal(client.status().connected, false);
    await client.stop();
  });

  it('redacts telegram.token in API config and error logs, and preserves token on partial update', () => {
    const dir = makeTmpDir();
    try {
      const defaults = buildDefaultConfig();
      const config = createConfig({ dataDir: dir, defaults });
      config.load();
      config.update({ telegram: { enabled: true, token: '123456789:ABCDEF_secret_token_xyz' } });

      const apiView = sanitizeConfigForApi(config.get());
      assert.equal(apiView.telegram.token, undefined);
      assert.equal(apiView.telegram.hasToken, true);

      // Partial update omitting token must preserve existing secret
      config.update({ telegram: { typingIndicator: false } });
      assert.equal(config.get().telegram.token, '123456789:ABCDEF_secret_token_xyz');

      const scrubbed = redactToken(
        'fetch https://api.telegram.org/file/bot123456789:ABCDEF_secret_token_xyz/photos/a.jpg failed',
        '123456789:ABCDEF_secret_token_xyz',
      );
      assert.ok(!scrubbed.includes('ABCDEF_secret_token_xyz'));
      assert.ok(scrubbed.includes('[REDACTED_TG_TOKEN]'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('translates private, negative supergroup, @mention, photo, sticker, and reply-to-self wake', async () => {
    const dir = makeTmpDir();
    try {
      const store = createChatStore({ dataDir: dir });
      const groupChatIds = new Map();
      const chatNames = new Map();

      // 1. Private photo + caption
      const updPrivate = translateTelegramUpdate({
        update_id: 1,
        message: {
          message_id: 101,
          date: 1700000000,
          chat: { id: 999888, type: 'private' },
          from: { id: 999888, first_name: 'Alice', is_bot: false },
          caption: '看这张图',
          photo: [
            { file_id: 'small_id', width: 90, height: 90 },
            { file_id: 'big_id', width: 800, height: 600 },
          ],
        },
      }, { botId: '555000', botUsername: 'my_her_bot', groupChatIds, chatNames });

      assert.equal(updPrivate.platform, 'tg');
      assert.equal(updPrivate.kind, 'private');
      assert.equal(updPrivate.id, '999888');
      assert.equal(updPrivate.event.message.some((s) => s.type === 'image' && s.file === 'tgfile:big_id'), true);

      // 2. Supergroup negative id + @mention
      const updGroup = translateTelegramUpdate({
        update_id: 2,
        message: {
          message_id: 202,
          date: 1700000010,
          chat: { id: -1001234567890, type: 'supergroup', title: '小窝群' },
          from: { id: 999888, first_name: 'Alice', is_bot: false },
          text: '@my_her_bot 在吗',
          entities: [{ type: 'mention', offset: 0, length: 11 }],
        },
      }, { botId: '555000', botUsername: 'my_her_bot', groupChatIds, chatNames });

      assert.equal(updGroup.kind, 'group');
      assert.equal(updGroup.id, '1001234567890');
      assert.equal(groupChatIds.get('1001234567890'), '-1001234567890');
      assert.equal(chatNames.get('tg:group:1001234567890'), '小窝群');

      // Test ingest + 40-reply-to-self-wake composition
      const cfgObj = {
        ...buildDefaultConfig(),
        telegram: {
          ...buildDefaultConfig().telegram,
          enabled: true,
          token: 't',
          allowPrivate: ['999888'],
          allowGroups: ['-1001234567890'],
        },
      };
      const wrappedIngestFactory = replyToSelfWake.wrapIngest(createIngest);
      const ingest = wrappedIngestFactory({
        cfg: () => cfgObj,
        store,
        selfIdOf: () => '11111',
      });

      const resGroup = await ingest.ingestMessage(updGroup);
      assert.equal(resGroup.accepted, true);
      assert.equal(resGroup.chatKey, 'tg:group:1001234567890');
      assert.equal(resGroup.entry.atMe, true);

      // Bot sends a self message in that TG group, then user replies to it without @
      store.appendSelf('tg:group:1001234567890', { mid: '203', text: '在的呀' });
      const updReplyToSelf = translateTelegramUpdate({
        update_id: 3,
        message: {
          message_id: 204,
          date: 1700000020,
          chat: { id: -1001234567890, type: 'supergroup', title: '小窝群' },
          from: { id: 999888, first_name: 'Alice', is_bot: false },
          text: '顺便问个事',
          reply_to_message: { message_id: 203, from: { id: 555000, is_bot: true }, text: '在的呀' },
        },
      }, { botId: '555000', botUsername: 'my_her_bot', groupChatIds, chatNames });

      const resReply = await ingest.ingestMessage(updReplyToSelf);
      assert.equal(resReply.accepted, true);
      assert.equal(resReply.entry.atMe, true);
      assert.equal(resReply.entry.reply?.toSelf, true);

      // 3. Static & animated stickers
      const updSticker = translateTelegramUpdate({
        update_id: 4,
        message: {
          message_id: 205,
          date: 1700000030,
          chat: { id: 999888, type: 'private' },
          from: { id: 999888, first_name: 'Alice', is_bot: false },
          sticker: { file_id: 'anim_sticker', is_animated: true, emoji: '😂', thumbnail: { file_id: 'thumb_123' } },
        },
      }, { botId: '555000', botUsername: 'my_her_bot' });
      assert.equal(updSticker.event.message[0].file, 'tgfile:thumb_123');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('isolates TG allowlist/denylist and normalizes negative group IDs', () => {
    const cfg = {
      ...buildDefaultConfig(),
      allow: { groups: ['222'], private: ['111'], allGroups: false, allPrivate: false },
      telegram: {
        ...buildDefaultConfig().telegram,
        enabled: true,
        allowPrivate: ['999888'],
        allowGroups: ['-1001234567890'],
        denyGroups: ['100999'],
      },
    };
    assert.equal(chatAllowed(cfg, 'private', '999888', 'tg'), true);
    assert.equal(chatAllowed(cfg, 'private', '999888', 'qq'), false);
    assert.equal(chatAllowed(cfg, 'group', '1001234567890', 'tg'), true);
    assert.equal(chatAllowed(cfg, 'group', '-1001234567890', 'tg'), true);
    assert.equal(chatAllowed(cfg, 'group', '100999', 'tg'), false);
    assert.equal(allChatsAllowed(cfg, 'private', 'tg'), false);
    assert.equal(commandMuteKey('tg:group:1001234567890'), 'tg:group:1001234567890');
    assert.equal(commandMuteKey('group:222'), '222');

    const quietCmd = resolveQuietCommand({
      cfg,
      kind: 'group',
      id: '1001234567890',
      platform: 'tg',
      event: { message: [{ type: 'text', text: '/安静' }] },
      entry: { senderId: '999888' },
      selfId: '555000',
    });
    assert.equal(quietCmd?.key, 'tg:group:1001234567890');
  });

  it('routes dual-platform send/actions, uploads images/GIFs, resolves tgfile via mediaReader, and sends typing heartbeat', async () => {
    const dir = makeTmpDir();
    const lifecycle = createCompositionLifecycle();
    try {
      const defaults = buildDefaultConfig();
      const config = createConfig({ dataDir: dir, defaults });
      config.load();
      config.update({
        telegram: {
          enabled: true,
          token: '999:TG_TEST_TOKEN',
          apiBaseUrl: 'https://tg.mock',
          typingIndicator: true,
        },
      });

      const tgCalls = [];
      const obCalls = [];

      // Create local PNG and GIF for send test
      const pngPath = path.join(dir, 'pic.png');
      const gifPath = path.join(dir, 'anim.gif');
      fs.writeFileSync(pngPath, TINY_PNG);
      fs.writeFileSync(gifPath, TINY_GIF);

      // Test telegram client directly with mock fetchImpl
      const tgClient = createTelegramClient({
        cfg: () => config.get(),
        dataDir: dir,
        fetchImpl: async (url, init) => {
          tgCalls.push({ url, method: init?.method, body: init?.body });
          if (url.endsWith('/getMe')) {
            return new Response(JSON.stringify({ ok: true, result: { id: 555000, username: 'my_her_bot', first_name: 'Her' } }));
          }
          if (url.endsWith('/getFile')) {
            return new Response(JSON.stringify({ ok: true, result: { file_id: 'f1', file_path: 'photos/file_1.png' } }));
          }
          if (url.includes('/file/bot')) {
            return new Response(TINY_PNG, { status: 200 });
          }
          if (url.endsWith('/sendChatAction')) {
            return new Response(JSON.stringify({ ok: true, result: true }));
          }
          return new Response(JSON.stringify({ ok: true, result: { message_id: 777 } }));
        },
      });

      // Send text to negative supergroup with reply
      const r1 = await tgClient.send('tg:group:1001234567890', [{ type: 'text', text: '哈喽' }], { replyToMessageId: '202' });
      assert.equal(r1[0].msgId, '777');
      const msgCall = tgCalls.find((c) => c.url.endsWith('/sendMessage'));
      const msgPayload = JSON.parse(msgCall.body);
      assert.equal(msgPayload.chat_id, '-1001234567890');
      assert.deepEqual(msgPayload.reply_parameters, { message_id: 202, allow_sending_without_reply: true });

      // Send local PNG via sendPhoto & GIF via sendAnimation
      await tgClient.send('tg:private:999888', [{ type: 'image', file: `file://${pngPath}` }]);
      assert.ok(tgCalls.some((c) => c.url.endsWith('/sendPhoto') && c.body instanceof FormData));

      await tgClient.send('tg:private:999888', [{ type: 'image', file: gifPath }]);
      assert.ok(tgCalls.some((c) => c.url.endsWith('/sendAnimation') && c.body instanceof FormData));

      // Download tgfile via mediaReader
      const reader = createMediaReader({
        cfg: () => config.get(),
        transport: { actions: { getImage: (f, opts) => tgClient.actions.getImage(f, opts) } },
      });
      const readRes = await reader.image({ file: 'tgfile:f1' }, { localRoots: [path.join(dir, 'media')] });
      assert.equal(readRes.mime, 'image/png');
      assert.ok(readRes.dataUrl.startsWith('data:image/png;base64,'));

      // Verify wrapServiceHost dual-transport facade + wrapAgentRunner typing heartbeat
      const mockBaseHost = ({ contextFor }) => {
        const ctx = contextFor('transport.provider', { onEvent: () => {} });
        void ctx;
        const onebotMock = {
          id: 'onebot',
          connected: true,
          selfId: '10001',
          send: async (chatKey, segs) => { obCalls.push({ chatKey, segs }); return [{ msgId: '1' }]; },
          status: () => ({ id: 'onebot', connected: true, selfId: '10001' }),
          actions: { getImage: async () => ({ url: 'https://example.com/qq.png' }) },
        };
        return {
          async start() {},
          async stop() {},
          get(name) { return name === 'transport.provider' ? onebotMock : undefined; },
        };
      };

      const wrappedServiceHost = wrapServiceHost(mockBaseHost)({
        config,
        lifecycle,
        contextFor: (_n, c) => c,
      });

      // Inject our mocked tgClient into the same lifecycle state via wrapAgentRunner check
      const transport = wrappedServiceHost.get('transport.provider');
      assert.equal(wrappedServiceHost.get('transport.provider'), transport);
      await transport.send('private:12345', [{ type: 'text', text: 'qq hi' }]);
      assert.equal(obCalls.length, 1);
      assert.equal(obCalls[0].chatKey, 'private:12345');

      // Verify wrapConsoleRoutes registers /api/telegram/status, /api/telegram/test, and enriches /api/status
      const routes = [];
      const mockHttp = {
        route(method, routePath, handler) {
          routes.push({ method, routePath, handler });
        },
        createRouteScope() {
          return { route(method, routePath, handler) { routes.push({ method, routePath, handler }); } };
        },
      };
      wrapConsoleRoutes((http) => {
        http.route('GET', '/api/status', async () => ({ ok: true, onebot: { connected: true } }));
      })(mockHttp, { lifecycle, dataDir: dir, config });

      const statusRoute = routes.find((r) => r.method === 'GET' && r.routePath === '/api/status');
      const statusPayload = await statusRoute.handler({});
      assert.equal(statusPayload.telegram.enabled, true);
      assert.equal(statusPayload.telegram.hasToken, true);

      const tgStatusRoute = routes.find((r) => r.method === 'GET' && r.routePath === '/api/telegram/status');
      const tgStatusPayload = await tgStatusRoute.handler({});
      assert.equal(tgStatusPayload.ok, true);
      assert.equal(tgStatusPayload.hasToken, true);
      assert.equal(Object.hasOwn(tgStatusPayload, 'token'), false);

      const tgTestRoute = routes.find((r) => r.method === 'POST' && r.routePath === '/api/telegram/test');
      assert.ok(tgTestRoute);

      // Verify wrapAgentRunner fires typing indicator for tg: and stops cleanly
      let runnerRan = false;
      const wrappedRunner = wrapAgentRunner(async () => {
        runnerRan = true;
        return { sent: [], rounds: 1 };
      });
      await wrappedRunner({
        lifecycle,
        execContext: { chatKey: 'tg:private:999888' },
        cfg: config.get(),
      });
      assert.equal(runnerRan, true);
      await lifecycle.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('shares owner memory and injects tail cross-platform recency snippet without breaking QQ prompt prefix', () => {
    const dir = makeTmpDir();
    const lifecycle = createCompositionLifecycle();
    try {
      const defaults = buildDefaultConfig();
      const config = createConfig({ dataDir: dir, defaults });
      config.load();
      config.update({
        telegram: {
          enabled: true,
          token: '999:TEST',
          ownerLinks: [{ qqId: '10001', tgId: '999888' }],
          crossPlatformContext: { enabled: true, maxMessages: 6, maxAgeMinutes: 180, shareOwnerMemory: true },
        },
      });

      const store = wrapChatStore(createChatStore)({ dataDir: dir, lifecycle });
      const memory = wrapMemoryStore(createMemoryStore)({ dataDir: dir, cfg: () => config.get(), lifecycle });
      // Ensure state has config attached
      wrapConsoleRoutes(() => {})({}, { lifecycle, dataDir: dir, config, store });

      // Append memory on TG private -> stored canonically under QQ private:10001
      const target = resolveCanonicalMemoryTarget(config.get(), 'tg:private:999888', { userId: '999888' });
      assert.equal(target.mapped, true);
      assert.equal(target.chatKey, 'private:10001');
      assert.equal(target.userId, '10001');

      memory.append('tg:private:999888', { userId: '999888', name: '主人', content: '喜欢喝冰美式' });
      const qqPromptMem = memory.formatForPrompt('private:10001', { userIds: ['10001'] });
      const tgPromptMem = memory.formatForPrompt('tg:private:999888', { userIds: ['999888'] });
      assert.equal(qqPromptMem, tgPromptMem);
      assert.ok(tgPromptMem.includes('喜欢喝冰美式'));

      // Cross-platform recency: recent QQ message appears near tail of TG userPrompt, before 【当前时间】
      const now = Date.now();
      store.appendIncoming('private:10001', {
        mid: 11, ts: now - 60_000, senderId: '10001', senderName: '主人', text: '我刚出门买咖啡了', media: [],
      });

      const wrappedUserPrompt = wrapUserPrompt(buildUserPrompt);
      const tgUserPrompt = wrappedUserPrompt({
        lifecycle,
        chatKey: 'tg:private:999888',
        isPrivate: true,
        now: new Date(now),
        memText: tgPromptMem,
        pastState: { count: 0, text: '', messages: [] },
        triggerEntries: [{ id: 1, ts: now, senderId: '999888', senderName: '主人', text: '刚上地铁啦', media: [] }],
      });

      const idxRecency = tgUserPrompt.indexOf('【跨软件近期私聊参考');
      const idxTime = tgUserPrompt.indexOf('【当前时间】');
      assert.ok(idxRecency > 0);
      assert.ok(idxTime > idxRecency);
      assert.ok(tgUserPrompt.includes('我刚出门买咖啡了'));
      assert.ok(tgUserPrompt.includes('(TG:999888)'));

      // If sibling QQ messages are stale (> 180 min), snippet is omitted
      const staleSnippet = buildCrossPlatformRecencySection({
        cfg: config.get(),
        store,
        chatKey: 'tg:private:999888',
        now: now + 200 * 60_000,
      });
      assert.equal(staleSnippet, '');

      // Verify QQ prompt stays unchanged when TG has no messages
      const qqEntry = formatEntry({ ts: now, senderId: '10001', senderName: '主人', text: 'hi' }, { platform: 'qq' });
      assert.ok(qqEntry.includes('(QQ:10001)'));
      const qqSys = buildSystemPrompt({ cfg: config.get(), chatKey: 'private:10001' });
      const tgSys = buildSystemPrompt({ cfg: config.get(), chatKey: 'tg:private:999888' });
      assert.ok(qqSys.includes('【QQ 场景规则】'));
      assert.ok(tgSys.includes('【Telegram 场景规则】'));
    } finally {
      void lifecycle.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports console/UI helpers, send_poke guard, soulmate TG recognition, and wrapSystemPrompt ownerLinks bridging', async () => {
    const dir = makeTmpDir();
    try {
      const store = createChatStore({ dataDir: dir });
      store.appendIncoming('tg:group:1001234567890', {
        mid: '50', ts: Date.now(), senderId: '999888', senderName: 'Alice', text: 'hello', media: [],
      });
      const chats = store.listChats();
      assert.equal(chats.length, 1);
      assert.equal(chats[0].chatKey, 'tg:group:1001234567890');

      const serialized = serializeChat(chats[0]);
      assert.equal(serialized.key, 'tg_group_1001234567890');

      const cfg = {
        ...buildDefaultConfig(),
        telegram: {
          ...buildDefaultConfig().telegram,
          enabled: true,
          allowGroups: ['-1001234567890'],
          ownerLinks: [{ qqId: '10001', tgId: '999888' }],
        },
      };
      assert.equal(chatIsVisible(cfg, 'tg:group:1001234567890'), true);

      const prof = resolveSenderProfile(
        { self: false, senderId: '999888', senderName: 'Alice' },
        { chatKey: 'tg_group_1001234567890' },
      );
      assert.equal(prof.avatarUrl, '');
      assert.equal(prof.qqId, '');
      assert.equal(prof.initial, 'A');

      // send_poke rejects TG gracefully
      const tools = {};
      coreToolsPlugin.setup({
        capability: () => ({ get: () => cfg }),
        registerTool: (def) => { tools[def.id] = def; },
      });
      const pokeRes = await tools.send_poke.execute({}, { chatKey: 'tg:private:999888' });
      assert.equal(pokeRes.ok, false);
      assert.ok(pokeRes.error.includes('Telegram'));

      // soulmate direct TG ID + wrapSystemPrompt ownerLinks bridging
      assert.equal(soulmateOwnerMode({
        entries: [{ senderId: '999888', text: 'hi' }],
        ids: ['999888'],
        chatKey: 'tg:private:999888',
      }), true);

      const tgRules = soulmateBuildRules({
        conf: { ids: '999888' },
        mode: true,
        chatKey: 'tg:group:1001234567890',
      });
      assert.ok(tgRules[0].content.includes('(TG:999888)'));

      // Even if soulmate only configured QQ ID, wrapSystemPrompt bridges ownerLinks to TG ID
      const qqOnlyVerdict = soulmateVerdict({
        chatKey: 'tg:private:999888',
        entries: [{ senderId: '999888', text: '在吗' }],
        cfg: { ids: '10001' },
      });
      const wrappedSys = wrapSystemPrompt(buildSystemPrompt);
      const sysText = wrappedSys({
        cfg,
        chatKey: 'tg:private:999888',
        isPrivate: true,
        extraSections: qqOnlyVerdict.rules,
      });
      assert.ok(sysText.includes('(TG:999888)'));
      assert.ok(sysText.includes('现在主人在跟你说话'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fixes group-persona for TG groups and (TG:id) speakers without altering QQ output', () => {
    assert.equal(gpInScope('tg:group:1001234567890', { targets: '' }), true);
    assert.equal(gpInScope('tg:group:1001234567890', { targets: '-1001234567890' }), true);
    assert.equal(gpInScope('tg:private:999888', { targets: '' }), false);
    assert.equal(gpInScope('group:123456', { targets: '123456' }), true);

    assert.deepEqual(
      gpSpeakerOf([{ role: 'user', content: '[12:00] 小明(TG:6789012345)：哈哈' }]),
      { name: '小明', id: '6789012345' },
    );
    assert.deepEqual(
      gpSpeakerOf([{ role: 'user', content: '[12:00] 阿伟(QQ:123456)：测试' }]),
      { name: '阿伟', id: '123456' },
    );

    const qqBlock = gpPersonalityBlock('group:123456');
    assert.equal(qqBlock, gpPersonalityBlock(''));
    assert.ok(qqBlock.includes('(QQ:号码)'));
    assert.ok(gpPersonalityBlock('tg:group:1001234567890').includes('(TG:号码)'));

    const tgSecs = gpPromptSections({ chatKey: 'tg:group:1001234567890' });
    assert.ok(tgSecs.some((s) => s.id === 'group-persona-voice'));
    const privSecs = gpPromptSections({ chatKey: 'tg:private:999888' });
    assert.equal(privSecs.some((s) => s.id === 'group-persona-voice'), false);
  });

  it('cleans (TG:id) names and unifies owner archives in memory-book across QQ and TG', async () => {
    assert.equal(mbInternals.cleanName('主人(TG:999888777)'), '主人');
    assert.equal(mbInternals.cleanName('主人(QQ:10001)'), '主人');
    assert.equal(mbInternals.shortChat('tg:group:100123456'), 'TG群100123456');
    assert.equal(mbInternals.shortChat('tg:private:999888777'), 'TG私聊999888777');
    assert.equal(mbInternals.shortChat('group:123456'), '群123456');

    const memStore = new Map();
    const prevResolver = mbInternals.identityResolverOverride;
    mbInternals.setCtxForTest({
      storage: {
        get: (k) => memStore.get(k),
        set: (k, v) => memStore.set(k, structuredClone(v)),
      },
      config: { all: () => ({ enabled: true, digestEnabled: true, maxInjectChars: 1500 }) },
      log: { info() {}, warn() {} },
    });
    mbInternals.identityResolverOverride = (ck, opts = {}) => {
      if (ck === 'tg:private:999888777') {
        const uid = opts.userId === '999888777' ? '10001' : opts.userId;
        return { chatKey: 'private:10001', userId: uid, mapped: true };
      }
      return { chatKey: ck, userId: opts.userId, mapped: false };
    };

    try {
      const remRes = await mbInternals.TOOL_REMEMBER.execute(
        { what: '刚考过驾照科目三', who: '主人(TG:999888777)', userId: '999888777', kind: '近况' },
        { chatKey: 'tg:private:999888777' },
      );
      assert.ok(remRes.content.includes('主人（QQ:10001）'));

      const qqRecall = await mbInternals.TOOL_RECALL.execute(
        { person: '10001' },
        { chatKey: 'private:10001' },
      );
      assert.ok(qqRecall.content.includes('刚考过驾照科目三'));

      const tgRecall = await mbInternals.TOOL_RECALL.execute(
        { person: '999888777' },
        { chatKey: 'tg:private:999888777' },
      );
      assert.ok(tgRecall.content.includes('刚考过驾照科目三'));

      const digest = mbInternals.buildDigest({
        chatKey: 'tg:private:999888777',
        people: [{ id: '999888777', name: '主人' }],
        recentText: '科目三',
      });
      assert.ok(digest.includes('刚考过驾照科目三'));
    } finally {
      mbInternals.identityResolverOverride = prevResolver;
    }
  });

  it('routes voice-note tg chats to opus/ogg + sendVoice and polishes TG forward/video_note/mentions/stickers', async () => {
    assert.equal(vnIsGroupChatKey('tg:group:1001234567890'), true);
    assert.equal(vnIsGroupChatKey('group:123456'), true);
    assert.equal(vnIsGroupChatKey('tg:private:999888'), false);
    assert.deepEqual(vnOutputSpecForChat('tg:private:999888'), { format: 'opus', ext: '.ogg', accept: 'audio/ogg' });
    assert.deepEqual(vnOutputSpecForChat('tg:group:1001234567890'), { format: 'opus', ext: '.ogg', accept: 'audio/ogg' });
    assert.deepEqual(vnOutputSpecForChat('private:10001'), { format: 'mp3', ext: '.mp3', accept: 'audio/mpeg' });

    const userProfiles = new Map();
    // 1) forward_origin + profile capture
    const fwdMsg = translateTelegramUpdate({
      update_id: 10,
      message: {
        message_id: 301,
        date: 1700000100,
        chat: { id: -1001234567890, type: 'supergroup', title: '小窝群' },
        from: { id: 777666, first_name: '阿白', username: 'abai_dev', is_bot: false },
        forward_origin: { type: 'channel', chat: { id: -100555, title: '技术早报' } },
        text: '今晚更新日志',
      },
    }, { botId: '555000', botUsername: 'my_her_bot', userProfiles });
    assert.equal(fwdMsg.event.message.find((s) => s.type === 'text')?.text, '[转发自 技术早报] 今晚更新日志');
    assert.deepEqual(userProfiles.get('777666'), { name: '阿白', username: 'abai_dev' });

    // 2) video_note placeholder
    const vnoteMsg = translateTelegramUpdate({
      update_id: 11,
      message: {
        message_id: 302,
        date: 1700000110,
        chat: { id: 888999, type: 'private' },
        from: { id: 888999, first_name: '小林', is_bot: false },
        video_note: { file_id: 'vn_1', length: 240, duration: 7 },
      },
    }, { botId: '555000', botUsername: 'my_her_bot', userProfiles });
    assert.equal(vnoteMsg.event.message[0].text, '[圆视频 7秒]');

    // 3) Outbound mentions: username vs text_mention
    const withUsername = buildTelegramTextAndEntities(
      [{ type: 'text', text: '收到啦' }, { type: 'at', id: '777666' }],
      userProfiles,
    );
    assert.equal(withUsername.text, '@abai_dev 收到啦');
    assert.deepEqual(withUsername.entities, [{ type: 'mention', offset: 0, length: 9 }]);

    const withTextMention = buildTelegramTextAndEntities(
      [{ type: 'text', text: '晚安' }, { type: 'at', id: '888999' }],
      userProfiles,
    );
    assert.equal(withTextMention.text, '@小林 晚安');
    assert.deepEqual(withTextMention.entities, [
      { type: 'text_mention', offset: 0, length: 3, user: { id: 888999, first_name: '小林' } },
    ]);

    // 4) OggS base64 -> sendVoice, and .webp sticker -> sendSticker (+ fallback to sendPhoto)
    const dir = makeTmpDir();
    try {
      const apiCalls = [];
      let failStickerOnce = true;
      const client = createTelegramClient({
        cfg: () => ({
          ...buildDefaultConfig(),
          telegram: { ...buildDefaultConfig().telegram, enabled: true, token: '999:TEST', apiBaseUrl: 'https://tg.mock' },
        }),
        dataDir: dir,
        fetchImpl: async (url, init) => {
          apiCalls.push({ url, body: init?.body });
          if (failStickerOnce && url.endsWith('/sendSticker')) {
            failStickerOnce = false;
            return new Response(JSON.stringify({ ok: false, description: 'Bad Request: STICKER_PNG_NOPNG' }), { status: 400 });
          }
          return new Response(JSON.stringify({ ok: true, result: { message_id: 901 } }));
        },
      });

      const oggFake = Buffer.from('OggS\x00\x02\x00\x00\x00\x00\x00\x00\x00\x00\x01\x02OpusHead', 'latin1');
      await client.send('tg:private:999888', [{ type: 'record', file: `base64://${oggFake.toString('base64')}` }]);
      const voiceCall = apiCalls.find((c) => c.url.endsWith('/sendVoice'));
      assert.ok(voiceCall && voiceCall.body instanceof FormData);

      const webpFake = Buffer.concat([Buffer.from('RIFF\x20\x00\x00\x00WEBPVP8 ', 'latin1'), Buffer.alloc(16)]);
      const webpPath = path.join(dir, 'sticker.webp');
      fs.writeFileSync(webpPath, webpFake);

      // First sticker call fails -> falls back cleanly to sendPhoto
      await client.send('tg:private:999888', [{ type: 'image', file: `file://${webpPath}` }], { mediaKind: 'sticker' });
      assert.ok(apiCalls.some((c) => c.url.endsWith('/sendSticker')));
      assert.ok(apiCalls.some((c) => c.url.endsWith('/sendPhoto')));

      // Second sticker call succeeds directly on sendSticker
      const beforeCount = apiCalls.length;
      await client.send('tg:private:999888', [{ type: 'image', file: `file://${webpPath}` }], { mediaKind: 'sticker' });
      const latestCalls = apiCalls.slice(beforeCount);
      assert.equal(latestCalls.length, 1);
      assert.ok(latestCalls[0].url.endsWith('/sendSticker'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fetches/caches TG avatars on backend, exposes /api/telegram/avatar strictly for chats and memory, and applies Scheme A QQ fallback', async () => {
    // 1. manifest.json authorizes /api/telegram/avatar ONLY in chats and memory panels
    const manifest = JSON.parse(fs.readFileSync(path.resolve('ui/panels/manifest.json'), 'utf8'));
    const chatsPanel = manifest.panels.find((p) => p.id === 'chats');
    const memoryPanel = manifest.panels.find((p) => p.id === 'memory');
    assert.ok(chatsPanel?.api?.some((r) => r.method === 'GET' && r.path === '/api/telegram/avatar'));
    assert.ok(memoryPanel?.api?.some((r) => r.method === 'GET' && r.path === '/api/telegram/avatar'));
    for (const p of manifest.panels) {
      if (p.id === 'chats' || p.id === 'memory') continue;
      assert.equal(Boolean(p.api?.some((r) => r.path === '/api/telegram/avatar')), false);
    }

    // 2. Backend avatar cache, negative cache, bot resolution, and refresh
    const dir = makeTmpDir();
    const lifecycle = createCompositionLifecycle();
    try {
      let photoCalls = 0;
      let fileCalls = 0;
      const client = createTelegramClient({
        cfg: () => ({
          ...buildDefaultConfig(),
          telegram: { ...buildDefaultConfig().telegram, enabled: true, token: '999:TEST_TOKEN', apiBaseUrl: 'https://tg.mock' },
        }),
        dataDir: dir,
        fetchImpl: async (url, init) => {
          if (url.endsWith('/getMe')) {
            return new Response(JSON.stringify({ ok: true, result: { id: 555000, username: 'my_her_bot', first_name: 'Her' } }));
          }
          if (url.endsWith('/getUserProfilePhotos')) {
            photoCalls += 1;
            const payload = JSON.parse(init?.body || '{}');
            if (payload.user_id === 111222) {
              return new Response(JSON.stringify({ ok: true, result: { total_count: 0, photos: [] } }));
            }
            return new Response(JSON.stringify({
              ok: true,
              result: {
                total_count: 1,
                photos: [[
                  { file_id: 'small_av', width: 96, height: 96 },
                  { file_id: 'med_av', width: 160, height: 160 },
                ]],
              },
            }));
          }
          if (url.endsWith('/getFile')) {
            fileCalls += 1;
            const payload = JSON.parse(init?.body || '{}');
            assert.equal(payload.file_id, 'med_av');
            return new Response(JSON.stringify({ ok: true, result: { file_id: 'med_av', file_path: 'photos/av.png' } }));
          }
          if (url.includes('/file/bot')) {
            return new Response(TINY_PNG, { status: 200 });
          }
          return new Response(JSON.stringify({ ok: true, result: true }));
        },
      });

      const a1 = await client.actions.getAvatar('999888');
      assert.equal(a1.ok, true);
      assert.equal(a1.found, true);
      assert.ok(a1.dataUrl.startsWith('data:image/png;base64,'));
      assert.equal(photoCalls, 1);
      assert.equal(fileCalls, 1);
      assert.ok(fs.existsSync(path.join(dir, 'telegram-media-cache', 'avatars', '999888.png')));

      // Second read hits cache -> zero extra network requests
      const a2 = await client.actions.getAvatar('999888');
      assert.equal(a2.dataUrl, a1.dataUrl);
      assert.equal(photoCalls, 1);

      // Force refresh bypasses cache
      const a3 = await client.actions.getAvatar('999888', { refresh: true });
      assert.equal(a3.found, true);
      assert.equal(photoCalls, 2);

      // Hidden avatar user (111222) returns miss and uses negative cache
      const hidden1 = await client.actions.getAvatar('111222');
      assert.deepEqual(hidden1, { ok: true, found: false, dataUrl: '' });
      const prevPhotoCalls = photoCalls;
      const hidden2 = await client.actions.getAvatar('111222');
      assert.deepEqual(hidden2, { ok: true, found: false, dataUrl: '' });
      assert.equal(photoCalls, prevPhotoCalls);

      // 'bot' resolves via getMe
      const botAv = await client.actions.getAvatar('bot');
      assert.equal(botAv.found, true);
      assert.ok(fs.existsSync(path.join(dir, 'telegram-media-cache', 'avatars', '555000.png')));

      // Route wiring check via wrapConsoleRoutes
      const defaults = buildDefaultConfig();
      const config = createConfig({ dataDir: dir, defaults });
      config.load();
      config.update({ telegram: { enabled: true, token: '999:TEST_TOKEN' } });
      const routes = [];
      const mockHttp = {
        route(method, routePath, handler) { routes.push({ method, routePath, handler }); },
        createRouteScope() { return { route(method, routePath, handler) { routes.push({ method, routePath, handler }); } }; },
      };
      wrapConsoleRoutes(() => {})(mockHttp, { lifecycle, dataDir: dir, config });
      const avatarRoute = routes.find((r) => r.method === 'GET' && r.routePath === '/api/telegram/avatar');
      assert.ok(avatarRoute);
      const disabledRes = await avatarRoute.handler({ query: {} });
      assert.deepEqual(disabledRes, { ok: true, found: false, dataUrl: '' });

      // 3. UI profile resolution + Scheme A fallback + deduplicating loader
      const selfIdentity = {
        selfId: '10001',
        nickname: 'TestBot',
        ownerLinks: [{ qqId: '10002', tgId: '999888' }],
      };

      const withRealTg = resolveSenderProfile(
        { self: false, senderId: '999888', senderName: '主人' },
        { selfIdentity, chatKey: 'tg_private_999888', avatarVersion: 'v1', tgAvatarUrl: a1.dataUrl },
      );
      assert.equal(withRealTg.avatarUrl, a1.dataUrl);
      assert.equal(withRealTg.tgUserId, '999888');

      // When TG avatar unavailable: bound owner & self fall back to QQ avatar; unbound friend falls back to '' (initial)
      const ownerFallback = resolveSenderProfile(
        { self: false, senderId: '999888', senderName: '主人' },
        { selfIdentity, chatKey: 'tg_private_999888', avatarVersion: 'v1' },
      );
      assert.ok(ownerFallback.avatarUrl.includes('nk=10002'));

      const selfFallback = resolveSenderProfile(
        { self: true, senderName: 'TestBot' },
        { selfIdentity, chatKey: 'tg_group_1001234567890', avatarVersion: 'v1' },
      );
      assert.equal(selfFallback.tgUserId, 'bot');
      assert.ok(selfFallback.avatarUrl.includes('nk=10001'));

      const strangerFallback = resolveSenderProfile(
        { self: false, senderId: '111222', senderName: '路人甲' },
        { selfIdentity, chatKey: 'tg_group_1001234567890', avatarVersion: 'v1' },
      );
      assert.equal(strangerFallback.avatarUrl, '');
      assert.equal(strangerFallback.initial, '路');

      // Loader deduplication & silent error degradation
      let rpcCount = 0;
      let updateEvents = 0;
      const loader = createTgAvatarLoader({
        request: async (_m, _p, _b, q) => {
          rpcCount += 1;
          if (q.userId === 'err') throw new Error('403');
          return { ok: true, found: true, dataUrl: 'data:image/png;base64,AAA=' };
        },
        onUpdate: () => { updateEvents += 1; },
      });
      loader.ensure('999888', { version: 'b1' });
      loader.ensure('999888', { version: 'b1' });
      loader.ensure('err', { version: 'b1' });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(rpcCount, 2);
      assert.equal(updateEvents, 1);
      assert.equal(loader.get('999888'), 'data:image/png;base64,AAA=');
      assert.equal(loader.get('err'), '');
      loader.dispose();
    } finally {
      await lifecycle.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('converts JPG/PNG stickers to compliant 512px WebP and caches on disk', async () => {
    const dir = makeTmpDir();
    try {
      const py = spawnSync('python', [
        '-c',
        'import io,sys; from PIL import Image; im=Image.new("RGB",(900,600),(240,120,80)); b=io.BytesIO(); im.save(b,"JPEG",quality=92); sys.stdout.buffer.write(b.getvalue())',
      ], { windowsHide: true });
      assert.equal(py.status, 0, `python Pillow required for test: ${py.stderr?.toString()}`);
      const jpgPath = path.join(dir, 'meme.jpg');
      fs.writeFileSync(jpgPath, py.stdout);

      const apiCalls = [];
      const client = createTelegramClient({
        cfg: () => ({
          ...buildDefaultConfig(),
          telegram: { ...buildDefaultConfig().telegram, enabled: true, token: '999:TEST', apiBaseUrl: 'https://tg.mock' },
        }),
        dataDir: dir,
        fetchImpl: async (url, init) => {
          apiCalls.push({ url, body: init?.body });
          return new Response(JSON.stringify({ ok: true, result: { message_id: 1001, sticker: { file_id: 'CAAC_JPG_1' } } }));
        },
      });

      await client.send('tg:private:999888', [{ type: 'image', file: `file://${jpgPath}` }], { mediaKind: 'sticker' });
      assert.equal(apiCalls.length, 1);
      assert.ok(apiCalls[0].url.endsWith('/sendSticker'));
      assert.ok(apiCalls[0].body instanceof FormData);

      const uploadedBlob = apiCalls[0].body.get('sticker');
      assert.ok(uploadedBlob);
      const uploadedBuf = Buffer.from(await uploadedBlob.arrayBuffer());
      assert.ok(isCompliantStaticStickerWebp(uploadedBuf));
      assert.deepEqual(inspectWebpHeader(uploadedBuf), { width: 512, height: 341, animated: false });

      const cacheDir = path.join(dir, 'telegram-media-cache', 'stickers');
      const cachedFiles = fs.readdirSync(cacheDir).filter((f) => f.endsWith('.webp'));
      assert.equal(cachedFiles.length, 1);

      // Direct prepareTelegramStickerWebp call should hit disk cache without invoking converter
      let convertCalled = 0;
      const hit = await prepareTelegramStickerWebp(py.stdout, {
        cacheDir,
        convertImpl: async () => { convertCalled += 1; return uploadedBuf; },
      });
      assert.equal(convertCalled, 0);
      assert.equal(hit.fromCache, true);
      assert.ok(isCompliantStaticStickerWebp(hit.buffer));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists and reuses Telegram sticker file_id per bot token with invalidation fallback', async () => {
    const dir = makeTmpDir();
    try {
      const py = spawnSync('python', [
        '-c',
        'import io,sys; from PIL import Image; im=Image.new("RGBA",(800,800),(10,20,30,200)); b=io.BytesIO(); im.save(b,"PNG"); sys.stdout.buffer.write(b.getvalue())',
      ], { windowsHide: true });
      assert.equal(py.status, 0);
      const pngPath = path.join(dir, 'sticker.png');
      fs.writeFileSync(pngPath, py.stdout);

      let token = '111:TOKEN_A';
      let convertCount = 0;
      let failCachedOnce = false;
      let uploadSeq = 0;
      const calls = [];

      const makeClient = () => createTelegramClient({
        cfg: () => ({
          ...buildDefaultConfig(),
          telegram: { ...buildDefaultConfig().telegram, enabled: true, token, apiBaseUrl: 'https://tg.mock' },
        }),
        dataDir: dir,
        stickerConverter: async () => {
          convertCount += 1;
          const out = await prepareTelegramStickerWebp(py.stdout, {});
          return out.buffer;
        },
        fetchImpl: async (url, init) => {
          const isForm = init?.body instanceof FormData;
          const json = isForm ? null : JSON.parse(String(init?.body || '{}'));
          calls.push({ url, isForm, json });
          if (url.endsWith('/sendSticker') && !isForm && failCachedOnce) {
            failCachedOnce = false;
            return new Response(JSON.stringify({ ok: false, description: 'Bad Request: wrong file identifier' }), { status: 400 });
          }
          if (url.endsWith('/sendSticker') && isForm) {
            uploadSeq += 1;
            return new Response(JSON.stringify({ ok: true, result: { message_id: 200 + uploadSeq, sticker: { file_id: `CAAC_FID_${uploadSeq}` } } }));
          }
          return new Response(JSON.stringify({ ok: true, result: { message_id: 299 } }));
        },
      });

      const clientA1 = makeClient();
      await clientA1.send('tg:private:999888', [{ type: 'image', file: `file://${pngPath}` }], { mediaKind: 'sticker' });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].isForm, true);
      assert.equal(convertCount, 1);

      // New client instance sharing dataDir loads persisted stickerFileIds and sends JSON file_id
      const clientA2 = makeClient();
      await clientA2.send('tg:private:999888', [{ type: 'image', file: `file://${pngPath}` }], { mediaKind: 'sticker' });
      assert.equal(calls.length, 2);
      assert.equal(calls[1].isForm, false);
      assert.equal(calls[1].json.sticker, 'CAAC_FID_1');
      assert.equal(convertCount, 1);

      // Switching bot token does not reuse token A's file_id, but reuses disk WebP cache
      token = '222:TOKEN_B';
      const clientB = makeClient();
      await clientB.send('tg:private:999888', [{ type: 'image', file: `file://${pngPath}` }], { mediaKind: 'sticker' });
      assert.equal(calls.length, 3);
      assert.equal(calls[2].isForm, true);
      assert.equal(convertCount, 1);

      // Cached file_id rejected by TG -> invalidates old file_id, re-uploads WebP, and caches new file_id
      token = '111:TOKEN_A';
      failCachedOnce = true;
      await clientA2.send('tg:private:999888', [{ type: 'image', file: `file://${pngPath}` }], { mediaKind: 'sticker' });
      assert.equal(calls.length, 5);
      assert.equal(calls[3].isForm, false);
      assert.equal(calls[3].json.sticker, 'CAAC_FID_1');
      assert.equal(calls[4].isForm, true);

      await clientA2.send('tg:private:999888', [{ type: 'image', file: `file://${pngPath}` }], { mediaKind: 'sticker' });
      assert.equal(calls.length, 6);
      assert.equal(calls[5].isForm, false);
      assert.equal(calls[5].json.sticker, 'CAAC_FID_3');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles @mentions and caption text separately when sending TG stickers', async () => {
    const dir = makeTmpDir();
    try {
      const py = spawnSync('python', [
        '-c',
        'import io,sys; from PIL import Image; im=Image.new("RGB",(512,512),(255,255,255)); b=io.BytesIO(); im.save(b,"WEBP"); sys.stdout.buffer.write(b.getvalue())',
      ], { windowsHide: true });
      assert.equal(py.status, 0);
      const webpPath = path.join(dir, 'ready.webp');
      fs.writeFileSync(webpPath, py.stdout);

      const calls = [];
      let seq = 0;
      const client = createTelegramClient({
        cfg: () => ({
          ...buildDefaultConfig(),
          telegram: { ...buildDefaultConfig().telegram, enabled: true, token: '999:TEST', apiBaseUrl: 'https://tg.mock' },
        }),
        dataDir: dir,
        fetchImpl: async (url, init) => {
          seq += 1;
          const isForm = init?.body instanceof FormData;
          const json = isForm ? null : JSON.parse(String(init?.body || '{}'));
          calls.push({ url, isForm, form: isForm ? init.body : null, json });
          return new Response(JSON.stringify({ ok: true, result: { message_id: 500 + seq } }));
        },
      });

      // 1) Pure @mention + sticker -> drops @ text, sends sticker directly with reply_parameters
      await client.send(
        'tg:group:1001234567890',
        [{ type: 'image', file: `file://${webpPath}` }, { type: 'at', id: '424242' }],
        { mediaKind: 'sticker', replyToMessageId: '77' },
      );
      assert.equal(calls.length, 1);
      assert.ok(calls[0].url.endsWith('/sendSticker'));
      assert.equal(calls[0].form.get('reply_parameters'), JSON.stringify({ message_id: 77, allow_sending_without_reply: true }));

      // 2) Real text + sticker -> sends sendMessage first, then sendSticker separately
      await client.send(
        'tg:group:1001234567890',
        [{ type: 'text', text: '给你看个好东西' }, { type: 'image', file: `file://${webpPath}` }],
        { mediaKind: 'sticker', replyToMessageId: '88' },
      );
      assert.equal(calls.length, 3);
      assert.ok(calls[1].url.endsWith('/sendMessage'));
      assert.equal(calls[1].json.text, '给你看个好东西');
      assert.deepEqual(calls[1].json.reply_parameters, { message_id: 88, allow_sending_without_reply: true });
      assert.ok(calls[2].url.endsWith('/sendSticker'));
      assert.equal(calls[2].form.get('reply_parameters'), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves tgfile image/audio via console mediaDataAdapter under dataDir/media/telegram with dedup and disk cache', async () => {
    const dir = makeTmpDir();
    try {
      const defaults = buildDefaultConfig();
      const config = createConfig({ dataDir: dir, defaults });
      config.load();
      config.update({ telegram: { enabled: true, token: '999:TEST', apiBaseUrl: 'https://tg.mock' } });

      const oggBuf = Buffer.from('OggS\x00\x02\x00\x00\x00\x00\x00\x00\x00\x00\x01\x02OpusHead', 'latin1');
      let getFileCalls = 0;
      let downloadCalls = 0;

      const tgClient = createTelegramClient({
        cfg: () => config.get(),
        dataDir: dir,
        fetchImpl: async (url, init) => {
          if (url.endsWith('/getFile')) {
            getFileCalls += 1;
            const payload = JSON.parse(String(init?.body || '{}'));
            if (payload.file_id === 'img_1') {
              await new Promise((r) => setTimeout(r, 15));
              return new Response(JSON.stringify({ ok: true, result: { file_id: 'img_1', file_path: 'photos/pic.png' } }));
            }
            if (payload.file_id === 'aud_1') {
              return new Response(JSON.stringify({ ok: true, result: { file_id: 'aud_1', file_path: 'voice/msg.ogg' } }));
            }
          }
          if (url.includes('/file/bot') && url.endsWith('/photos/pic.png')) {
            downloadCalls += 1;
            return new Response(TINY_PNG, { status: 200 });
          }
          if (url.includes('/file/bot') && url.endsWith('/voice/msg.ogg')) {
            downloadCalls += 1;
            return new Response(oggBuf, { status: 200 });
          }
          return new Response(JSON.stringify({ ok: false }), { status: 404 });
        },
      });

      const adapter = createMediaDataAdapter({
        transport: { actions: tgClient.actions },
        dataDir: dir,
        cfg: () => config.get(),
      });

      // Concurrent requests for the same img_1 share 1 network fetch; aud_1 also resolves cleanly
      const batch1 = await adapter.resolveAll([
        { kind: 'image', file: 'tgfile:img_1' },
        { kind: 'image', file: 'tgfile:img_1' },
        { kind: 'record', file: 'tgfile:aud_1' },
      ]);
      assert.ok(batch1[0]?.startsWith('data:image/png;base64,'));
      assert.equal(batch1[1], batch1[0]);
      assert.ok(batch1[2]?.startsWith('data:audio/ogg;base64,'));
      assert.equal(getFileCalls, 2);
      assert.equal(downloadCalls, 2);

      // Cached files live under dataDir/media/telegram/
      const cachedFiles = fs.readdirSync(path.join(dir, 'media', 'telegram'));
      assert.equal(cachedFiles.length, 2);

      // Subsequent resolveAll hits disk cache with 0 extra network calls
      const batch2 = await adapter.resolveAll([
        { kind: 'image', file: 'tgfile:img_1' },
        { kind: 'record', file: 'tgfile:aud_1' },
      ]);
      assert.equal(batch2[0], batch1[0]);
      assert.equal(batch2[1], batch1[2]);
      assert.equal(getFileCalls, 2);
      assert.equal(downloadCalls, 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('formatFetchError includes nested cause code/message and redacts bot token', () => {
    const token = '123456789:ABCDEF_secret_token_xyz';
    const rootCause = Object.assign(new Error(`connect https://api.telegram.org/bot${token}/getUpdates failed`), { code: 'ECONNRESET' });
    const midCause = Object.assign(new Error('Client network socket disconnected before secure TLS connection was established'), {
      code: 'ECONNRESET',
      cause: rootCause,
    });
    const topErr = new Error('fetch failed', { cause: midCause });

    const formatted = formatFetchError(topErr, token);
    assert.ok(formatted.startsWith('fetch failed ('));
    assert.ok(formatted.includes('ECONNRESET'));
    assert.ok(formatted.includes('TLS connection'));
    assert.ok(!formatted.includes('ABCDEF_secret_token_xyz'));
    assert.ok(formatted.includes('[REDACTED_TG_TOKEN]'));
    assert.equal(isTransientPollError(topErr), true);

    const apiErr409 = Object.assign(new Error('Telegram getUpdates 失败：Conflict'), { isTelegramApiError: true, httpStatus: 409 });
    const apiErr401 = Object.assign(new Error('Telegram getUpdates 失败：Unauthorized'), { isTelegramApiError: true, httpStatus: 401 });
    const apiErr502 = Object.assign(new Error('Telegram getUpdates 失败：Bad Gateway'), { isTelegramApiError: true, httpStatus: 502 });
    const cfgErr = Object.assign(new Error('Telegram Bot Token 未配置'), { isTelegramConfigError: true });
    assert.equal(isTransientPollError(apiErr409), false);
    assert.equal(isTransientPollError(apiErr401), false);
    assert.equal(isTransientPollError(apiErr502), true);
    assert.equal(isTransientPollError(cfgErr), false);
  });

  it('suppresses warn and stays connected while transient getUpdates/502 outage stays under 60s, resetting on recovery', async () => {
    const token = '123456789:TEST_POLL_TRANSIENT';
    const logs = { info: [], warn: [], debug: [] };
    let pollStep = 0;
    let getMeCount = 0;
    let fakeNow = 1_000_000;
    let doneResolve;
    const done = new Promise((r) => { doneResolve = r; });

    const client = createTelegramClient({
      cfg: () => ({ telegram: { enabled: true, token, apiBaseUrl: 'https://tg.mock' } }),
      log: {
        info: (m) => logs.info.push(m),
        warn: (m) => logs.warn.push(m),
        debug: (m) => logs.debug.push(m),
      },
      reconnectBaseMs: 5,
      reconnectMaxMs: 20,
      transientWarnAfterMs: 60_000,
      nowImpl: () => fakeNow,
      fetchImpl: async (url) => {
        if (url.endsWith('/getMe')) {
          getMeCount += 1;
          return new Response(JSON.stringify({ ok: true, result: { id: 42, username: 'MockBot', first_name: 'Mock' } }));
        }
        if (url.endsWith('/getUpdates')) {
          pollStep += 1;
          if (pollStep === 1) {
            fakeNow = 1_000_000;
            throw new Error('fetch failed', { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
          }
          if (pollStep === 2) {
            fakeNow = 1_020_000;
            return new Response(JSON.stringify({ ok: false, description: 'Bad Gateway' }), { status: 502 });
          }
          if (pollStep === 3) {
            fakeNow = 1_055_000;
            throw new Error('fetch failed', { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
          }
          if (pollStep === 4) {
            return new Response(JSON.stringify({ ok: true, result: [] }));
          }
          if (pollStep === 5) {
            // Proves outage timer reset on step 4 recovery (1_100_000 - 1_000_000 > 60s, yet treated as fresh 0s)
            fakeNow = 1_100_000;
            throw new Error('fetch failed', { cause: Object.assign(new Error('reset after recovery'), { code: 'ECONNRESET' }) });
          }
          if (pollStep === 6) {
            setTimeout(() => doneResolve(), 5);
            return new Response(JSON.stringify({ ok: true, result: [] }));
          }
          await new Promise((r) => setTimeout(r, 30));
          return new Response(JSON.stringify({ ok: true, result: [] }));
        }
        return new Response(JSON.stringify({ ok: false }), { status: 404 });
      },
    });

    try {
      await client.start();
      await done;
      assert.equal(client.status().connected, true);
      assert.equal(getMeCount, 1);
      assert.equal(logs.warn.length, 0);
      assert.equal(logs.debug.length, 4);
      assert.ok(logs.debug[0].includes('长轮询瞬断（第 1 次，已持续 0s）'));
      assert.ok(logs.debug[0].includes('ECONNRESET'));
      assert.ok(logs.debug[1].includes('长轮询瞬断（第 2 次，已持续 20s）'));
      assert.ok(logs.debug[1].includes('Bad Gateway'));
      assert.ok(logs.debug[2].includes('长轮询瞬断（第 3 次，已持续 55s）'));
      assert.ok(logs.debug[3].includes('已持续 0s'));
    } finally {
      await client.stop();
    }
  });

  it('drops connected and warns once transient outage reaches 60s, then re-authenticates via getMe on recovery', async () => {
    const token = '123456789:TEST_POLL_WARN60S';
    const logs = { info: [], warn: [], debug: [] };
    let pollStep = 0;
    let getMeCount = 0;
    let fakeNow = 2_000_000;
    let doneResolve;
    const done = new Promise((r) => { doneResolve = r; });

    const client = createTelegramClient({
      cfg: () => ({ telegram: { enabled: true, token, apiBaseUrl: 'https://tg.mock' } }),
      log: {
        info: (m) => logs.info.push(m),
        warn: (m) => logs.warn.push(m),
        debug: (m) => logs.debug.push(m),
      },
      reconnectBaseMs: 5,
      reconnectMaxMs: 20,
      transientWarnAfterMs: 60_000,
      nowImpl: () => fakeNow,
      fetchImpl: async (url) => {
        if (url.endsWith('/getMe')) {
          getMeCount += 1;
          return new Response(JSON.stringify({ ok: true, result: { id: 42, username: 'MockBot', first_name: 'Mock' } }));
        }
        if (url.endsWith('/getUpdates')) {
          pollStep += 1;
          if (pollStep === 1) {
            fakeNow = 2_000_000;
            throw new Error('fetch failed', { cause: Object.assign(new Error('network reset'), { code: 'UND_ERR_SOCKET' }) });
          }
          if (pollStep === 2) {
            fakeNow = 2_035_000;
            throw new Error('fetch failed', { cause: Object.assign(new Error('network reset'), { code: 'UND_ERR_SOCKET' }) });
          }
          if (pollStep === 3) {
            fakeNow = 2_060_000;
            setTimeout(() => assert.equal(client.status().connected, false), 1);
            throw new Error('fetch failed', { cause: Object.assign(new Error('network reset'), { code: 'UND_ERR_SOCKET' }) });
          }
          if (pollStep === 4) {
            setTimeout(() => doneResolve(), 5);
            return new Response(JSON.stringify({ ok: true, result: [] }));
          }
          await new Promise((r) => setTimeout(r, 30));
          return new Response(JSON.stringify({ ok: true, result: [] }));
        }
        return new Response(JSON.stringify({ ok: false }), { status: 404 });
      },
    });

    try {
      await client.start();
      await done;
      assert.equal(client.status().connected, true);
      assert.equal(getMeCount, 2);
      assert.equal(logs.debug.length, 2);
      assert.equal(logs.warn.length, 1);
      assert.ok(logs.warn[0].includes('轮询异常'));
      assert.ok(logs.warn[0].includes('UND_ERR_SOCKET'));
      assert.equal(logs.info.filter((m) => m.includes('已连接 Bot')).length, 2);
    } finally {
      await client.stop();
    }
  });

  it('immediately disconnects and warns on non-transient Telegram API error (401/409)', async () => {
    const token = '123456789:TEST_POLL_API_ERR';
    const logs = { info: [], warn: [], debug: [] };
    let pollStep = 0;
    let doneResolve;
    const done = new Promise((r) => { doneResolve = r; });

    const client = createTelegramClient({
      cfg: () => ({ telegram: { enabled: true, token, apiBaseUrl: 'https://tg.mock' } }),
      log: {
        info: (m) => logs.info.push(m),
        warn: (m) => logs.warn.push(m),
        debug: (m) => logs.debug.push(m),
      },
      reconnectBaseMs: 5,
      reconnectMaxMs: 20,
      transientWarnAfterMs: 60_000,
      nowImpl: () => 3_000_000,
      fetchImpl: async (url) => {
        if (url.endsWith('/getMe')) {
          return new Response(JSON.stringify({ ok: true, result: { id: 42, username: 'MockBot', first_name: 'Mock' } }));
        }
        if (url.endsWith('/getUpdates')) {
          pollStep += 1;
          if (pollStep === 1) {
            setTimeout(() => doneResolve(), 10);
            return new Response(JSON.stringify({ ok: false, description: 'Conflict: terminated by other getUpdates request' }), { status: 409 });
          }
          await new Promise((r) => setTimeout(r, 30));
          return new Response(JSON.stringify({ ok: true, result: [] }));
        }
        return new Response(JSON.stringify({ ok: false }), { status: 404 });
      },
    });

    try {
      await client.start();
      await done;
      assert.equal(logs.debug.length, 0);
      assert.equal(logs.warn.length, 1);
      assert.ok(logs.warn[0].includes('Conflict'));
    } finally {
      await client.stop();
    }
  });

  it('drops messages from telegram.blockedUsers at translate and dynamic poll layers', async () => {
    assert.deepEqual(buildDefaultConfig().telegram.blockedUsers, []);

    const groupChatIds = new Map();
    const chatNames = new Map();
    const userProfiles = new Map();
    const blockedGroupUpd = {
      update_id: 1,
      message: {
        message_id: 11,
        date: 1700000100,
        chat: { id: -1001234567890, type: 'supergroup', title: '测试群' },
        from: { id: 5000000001, first_name: 'Spam Bot', username: 'spam_bot_mock', is_bot: false },
        text: '）',
      },
    };
    const blockedPrivateUpd = {
      update_id: 2,
      message: {
        message_id: 12,
        date: 1700000101,
        chat: { id: 5000000001, type: 'private' },
        from: { id: 5000000001, first_name: 'Spam Bot', is_bot: false },
        text: 'hi',
      },
    };
    const allowedGroupUpd = {
      update_id: 3,
      message: {
        message_id: 13,
        date: 1700000102,
        chat: { id: -1001234567890, type: 'supergroup', title: '测试群' },
        from: { id: 6000000002, first_name: 'Alice', is_bot: false },
        text: '正常消息',
      },
    };

    // Blocked via array
    assert.equal(
      translateTelegramUpdate(blockedGroupUpd, { botId: '42', groupChatIds, chatNames, userProfiles, blockedUserIds: ['5000000001'] }),
      null,
    );
    assert.equal(userProfiles.has('5000000001'), false);
    assert.equal(chatNames.has('tg:group:1001234567890'), false);

    // Blocked via Set (private chat)
    assert.equal(
      translateTelegramUpdate(blockedPrivateUpd, { botId: '42', groupChatIds, chatNames, userProfiles, blockedUserIds: new Set(['5000000001']) }),
      null,
    );

    // Other user in same group still passes
    const ok = translateTelegramUpdate(allowedGroupUpd, { botId: '42', groupChatIds, chatNames, userProfiles, blockedUserIds: ['5000000001'] });
    assert.ok(ok);
    assert.equal(ok.event.user_id, '6000000002');

    // Dynamic poll filtering without reconnecting
    const cfgState = { telegram: { enabled: true, token: '123456789:TEST_BLOCK_POLL', apiBaseUrl: 'https://tg.mock', blockedUsers: ['5000000001'] } };
    const received = [];
    let getMeCount = 0;
    let pollStep = 0;
    let doneResolve;
    const done = new Promise((r) => { doneResolve = r; });

    const client = createTelegramClient({
      cfg: () => cfgState,
      onEvent: async (evt) => { received.push(evt); },
      log: { info() {}, warn() {}, debug() {} },
      reconnectBaseMs: 5,
      reconnectMaxMs: 20,
      fetchImpl: async (url) => {
        if (url.endsWith('/getMe')) {
          getMeCount += 1;
          return new Response(JSON.stringify({ ok: true, result: { id: 42, username: 'MockBot', first_name: 'Mock' } }));
        }
        if (url.endsWith('/getUpdates')) {
          pollStep += 1;
          if (pollStep === 1) {
            return new Response(JSON.stringify({ ok: true, result: [blockedGroupUpd, allowedGroupUpd] }));
          }
          if (pollStep === 2) {
            cfgState.telegram.blockedUsers = [];
            return new Response(JSON.stringify({
              ok: true,
              result: [{ ...blockedGroupUpd, update_id: 4, message: { ...blockedGroupUpd.message, message_id: 14 } }],
            }));
          }
          if (pollStep === 3) {
            setTimeout(() => doneResolve(), 5);
            return new Response(JSON.stringify({ ok: true, result: [] }));
          }
          await new Promise((r) => setTimeout(r, 30));
          return new Response(JSON.stringify({ ok: true, result: [] }));
        }
        return new Response(JSON.stringify({ ok: false }), { status: 404 });
      },
    });

    try {
      await client.start();
      await done;
      assert.equal(getMeCount, 1);
      assert.equal(received.length, 2);
      assert.equal(received[0].event.user_id, '6000000002');
      assert.equal(received[1].event.user_id, '5000000001');
    } finally {
      await client.stop();
    }
  });

  it('preserves cacheStableTranscript flag on wrapUserPrompt and outputs delta-prompt-compatible layout', () => {
    const wrappedStable = wrapUserPrompt(buildUserPrompt);
    assert.equal(wrappedStable.preservesCacheStableTranscript, true);

    const wrappedNested = wrapUserPrompt(wrappedStable);
    assert.equal(wrappedNested.preservesCacheStableTranscript, true);

    const wrappedLegacy = wrapUserPrompt(() => 'legacy');
    assert.notEqual(wrappedLegacy.preservesCacheStableTranscript, true);

    const dir = makeTmpDir();
    const lifecycle = createCompositionLifecycle();
    try {
      const defaults = buildDefaultConfig();
      const config = createConfig({ dataDir: dir, defaults });
      config.load();
      config.update({
        telegram: {
          enabled: true,
          token: '999:TG_TEST_DELTA',
          ownerLinks: [{ qqId: '10001', tgId: '999888' }],
          crossPlatformContext: { enabled: true, shareOwnerMemory: true, maxMessages: 6, maxAgeMinutes: 180 },
        },
      });
      const store = wrapChatStore(createChatStore)({ dataDir: dir, lifecycle });
      wrapConsoleRoutes(() => {})({}, { lifecycle, dataDir: dir, config, store });

      const now = Date.now();
      store.appendIncoming('private:10001', {
        mid: 11, ts: now - 60_000, senderId: '10001', senderName: '主人', text: '我刚在QQ发了消息', media: [],
      });

      const conversationMessages = [
        { id: 1, mid: 1, ts: now - 120_000, senderId: '999888', senderName: '主人', text: '早安', media: [] },
        { id: 2, mid: 2, ts: now, senderId: '999888', senderName: '主人', text: '喝咖啡了吗', media: [] },
      ];
      const prompt = wrappedStable({
        lifecycle,
        chatKey: 'tg:private:999888',
        isPrivate: true,
        now: new Date(now),
        cacheStableTranscript: true,
        conversationMessages,
        triggerEntries: [conversationMessages[1]],
        memText: '- 主人喜欢美式',
        stickerListText: '- s1 卖萌',
      });

      const idxTranscript = prompt.indexOf('【聊天记录】');
      const idxRead = prompt.indexOf('【已读信息】');
      const idxRecency = prompt.indexOf('【跨软件近期私聊参考');
      const idxTime = prompt.indexOf('【当前时间】');
      assert.ok(idxTranscript >= 0);
      assert.ok(idxRead > idxTranscript);
      assert.ok(idxRecency > idxRead);
      assert.ok(idxTime > idxRecency);

      const parsed = parseTranscriptUserPrompt(prompt);
      assert.ok(parsed);
      assert.equal(parsed.records.length, 2);
      assert.ok(parsed.suffixBlocks.some((b) => b.startsWith('【跨软件近期私聊参考')));
    } finally {
      lifecycle.dispose?.();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
