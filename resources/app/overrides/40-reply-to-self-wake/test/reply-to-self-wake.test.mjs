import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createChatStore } from '../../../src/kernel/store.js';
import { createIngest } from '../../../src/kernel/ingest.js';
import { createResetGuards } from '../../../src/kernel/reset-guards.js';
import { wakeResolve as noPokeWakeResolve } from '../../30-no-poke-wake/wake.mjs';
import { wrapIngest, wrapWakeResolve } from '../index.mjs';

function makeHarness(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmerisle-reply-wake-'));
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const guards = createResetGuards({ isSealed: () => false, canConfigure: () => true });
  const rawStore = createChatStore({ dataDir });
  const store = guards.methods(rawStore, [
    'appendIncoming', 'appendSelf', 'markRecalled', 'updateByMid',
    'markEntryRead', 'markAllRead', 'markEntriesUnread', 'markUnreadInWindow',
    'removeByLocalIds', 'clearChat',
  ]);

  const selfId = '10001';
  const cfg = () => ({
    allowAllWhenEmpty: true,
    allow: { groups: ['200001'], private: [] },
    deny: { groups: [], private: [] },
    blocklist: {},
    globalBlocklist: [],
    persona: { botName: '这边', selfNickname: 'TestBot' },
  });

  const ingest = wrapIngest(createIngest)({
    cfg,
    store,
    selfIdOf: () => selfId,
    selfNicknameOf: () => 'TestBot',
  });

  const resolveWake = wrapWakeResolve(noPokeWakeResolve);

  return { store, ingest, resolveWake, selfId };
}

function groupMessageEvent({ mid, userId, nickname, segments, time = 1796821706 }) {
  return {
    kind: 'group',
    id: '200001',
    event: {
      message_id: mid,
      user_id: userId,
      time,
      sender: { user_id: userId, nickname, card: '' },
      message: segments,
    },
  };
}

test('1. 引用机器人自己发的消息且不@，在1/2/3档及/安静下均可唤醒并带理由 回复我', async (t) => {
  const { store, ingest, resolveWake } = makeHarness(t);
  const chatKey = 'group:200001';

  store.appendSelf(chatKey, {
    mid: -1309245196,
    text: '平时在群里挺安静的，很有自己的小世界w',
  });

  const res = await ingest.ingestMessage(groupMessageEvent({
    mid: -2028470851,
    userId: '300001',
    nickname: '测试用户',
    segments: [
      { type: 'reply', data: { id: '-1309245196' } },
      { type: 'text', data: { text: '你是否有过质疑自己的时刻呢' } },
    ],
  }));

  assert.equal(res.accepted, true);
  assert.equal(res.entry.atMe, true);
  assert.equal(res.entry.reply?.toSelf, true);

  for (const tier of [1, 2, 3]) {
    const v = resolveWake({
      entry: res.entry,
      cfg: { contextTier: tier, randomPercent: 0, keywords: [], botName: '这边', selfNickname: 'TestBot', selfId: '10001' },
      isPrivate: false,
      roll: 99,
    });
    assert.deepEqual(v, { shouldRespond: true, tier, reason: '回复我' });
  }

  const mutedVerdict = resolveWake({
    entry: res.entry,
    cfg: { contextTier: 3, commandMuteTier: 1, randomPercent: 0, keywords: [] },
    isPrivate: false,
    roll: 99,
  });
  assert.deepEqual(mutedVerdict, { shouldRespond: true, tier: 1, reason: '回复我' });
});

test('2. 引用其他群友的消息（self:false）不误触唤醒', async (t) => {
  const { store, ingest, resolveWake } = makeHarness(t);
  const chatKey = 'group:200001';

  store.appendIncoming(chatKey, {
    mid: 1001,
    senderId: '111111',
    senderName: '路人甲',
    text: '今天晚饭吃什么',
    atMe: false,
    atNames: [],
  });

  const res = await ingest.ingestMessage(groupMessageEvent({
    mid: 1002,
    userId: '222222',
    nickname: '路人乙',
    segments: [
      { type: 'reply', data: { id: '1001' } },
      { type: 'text', data: { text: '我也想知道' } },
    ],
  }));

  assert.equal(res.accepted, true);
  assert.equal(res.entry.atMe, false);
  assert.notEqual(res.entry.reply?.toSelf, true);

  assert.equal(resolveWake({
    entry: res.entry,
    cfg: { contextTier: 1, randomPercent: 0, keywords: [] },
    isPrivate: false,
    roll: 99,
  }).shouldRespond, false);

  assert.equal(resolveWake({
    entry: res.entry,
    cfg: { contextTier: 3, randomPercent: 10, keywords: [] },
    isPrivate: false,
    roll: 99,
  }).shouldRespond, false);
});

test('3. 群友把昵称改成「我」或「TestBot」时，引用他也不误判为回复自己', async (t) => {
  const { store, ingest, resolveWake } = makeHarness(t);
  const chatKey = 'group:200001';

  store.appendIncoming(chatKey, {
    mid: 2001,
    senderId: '333333',
    senderName: '我',
    text: '假装我是机器人',
    atMe: false,
    atNames: [],
  });
  store.appendIncoming(chatKey, {
    mid: 2002,
    senderId: '444444',
    senderName: 'TestBot',
    text: '我也叫这个名字',
    atMe: false,
    atNames: [],
  });

  for (const [mid, replyMid] of [[2003, '2001'], [2004, '2002']]) {
    const res = await ingest.ingestMessage(groupMessageEvent({
      mid,
      userId: '555555',
      nickname: '测试员',
      segments: [
        { type: 'reply', data: { id: replyMid } },
        { type: 'text', data: { text: '哈哈哈' } },
      ],
    }));

    assert.equal(res.accepted, true);
    assert.equal(res.entry.atMe, false);
    assert.notEqual(res.entry.reply?.toSelf, true);
    assert.equal(resolveWake({
      entry: res.entry,
      cfg: { contextTier: 1, randomPercent: 0, keywords: [] },
      isPrivate: false,
      roll: 99,
    }).shouldRespond, false);
  }
});

test('4. 被引用消息缺失或已撤回时保守忽略', async (t) => {
  const { store, ingest, resolveWake } = makeHarness(t);
  const chatKey = 'group:200001';

  store.appendSelf(chatKey, { mid: 3001, text: '这条一会要撤回' });
  store.markRecalled(chatKey, 3001);

  for (const [mid, replyMid] of [[3002, '999999'], [3003, '3001']]) {
    const res = await ingest.ingestMessage(groupMessageEvent({
      mid,
      userId: '666666',
      nickname: '群友',
      segments: [
        { type: 'reply', data: { id: replyMid } },
        { type: 'text', data: { text: '怎么没了' } },
      ],
    }));

    assert.equal(res.accepted, true);
    assert.equal(res.entry.atMe, false);
    assert.notEqual(res.entry.reply?.toSelf, true);
    assert.equal(resolveWake({
      entry: res.entry,
      cfg: { contextTier: 1, randomPercent: 0, keywords: [] },
      isPrivate: false,
      roll: 99,
    }).shouldRespond, false);
  }
});

test('5. 引用机器人但显式 @别人 或 @全体成员 时不抢答', async (t) => {
  const { store, ingest, resolveWake } = makeHarness(t);
  const chatKey = 'group:200001';

  store.appendSelf(chatKey, { mid: 4001, text: '我刚才说的是这个意思' });

  const resAtOther = await ingest.ingestMessage(groupMessageEvent({
    mid: 4002,
    userId: '777777',
    nickname: '群友A',
    segments: [
      { type: 'reply', data: { id: '4001' } },
      { type: 'at', data: { qq: '888888' } },
      { type: 'text', data: { text: ' 你看她说得对不对' } },
    ],
  }));

  assert.equal(resAtOther.accepted, true);
  assert.equal(resAtOther.entry.atMe, false);
  assert.notEqual(resAtOther.entry.reply?.toSelf, true);
  assert.equal(resolveWake({
    entry: resAtOther.entry,
    cfg: { contextTier: 1, randomPercent: 0, keywords: [] },
    isPrivate: false,
    roll: 99,
  }).shouldRespond, false);

  const resAtAll = await ingest.ingestMessage(groupMessageEvent({
    mid: 4003,
    userId: '777777',
    nickname: '群友A',
    segments: [
      { type: 'reply', data: { id: '4001' } },
      { type: 'at', data: { qq: 'all' } },
      { type: 'text', data: { text: ' 大家来看' } },
    ],
  }));

  assert.equal(resAtAll.accepted, true);
  assert.equal(resAtAll.entry.atMe, false);
  assert.notEqual(resAtAll.entry.reply?.toSelf, true);
});

test('6. 引用机器人且同时显式 @机器人 时保留原生 @我 语义', async (t) => {
  const { store, ingest, resolveWake, selfId } = makeHarness(t);
  const chatKey = 'group:200001';

  store.appendSelf(chatKey, { mid: 5001, text: '刚才的话题' });

  const res = await ingest.ingestMessage(groupMessageEvent({
    mid: 5002,
    userId: '777777',
    nickname: '群友A',
    segments: [
      { type: 'reply', data: { id: '5001' } },
      { type: 'at', data: { qq: selfId } },
      { type: 'text', data: { text: ' 展开说说' } },
    ],
  }));

  assert.equal(res.accepted, true);
  assert.equal(res.entry.atMe, true);
  assert.notEqual(res.entry.reply?.toSelf, true);
  const v = resolveWake({
    entry: res.entry,
    cfg: { contextTier: 1, randomPercent: 0, keywords: [] },
    isPrivate: false,
    roll: 99,
  });
  assert.deepEqual(v, { shouldRespond: true, tier: 1, reason: '@我' });
});

test('7. 私聊与 4 档保留原有理由，私聊静音期引用自己仍唤醒', async (t) => {
  const { store, ingest, resolveWake } = makeHarness(t);

  const privateChat = 'private:300001';
  store.appendSelf(privateChat, { mid: 6001, text: '私聊历史消息' });
  const resPriv = await ingest.ingestMessage({
    kind: 'private',
    id: '300001',
    event: {
      message_id: 6002,
      user_id: '300001',
      time: 1796821706,
      sender: { user_id: '300001', nickname: '测试用户' },
      message: [
        { type: 'reply', data: { id: '6001' } },
        { type: 'text', data: { text: '再问你一下' } },
      ],
    },
  });

  assert.equal(resPriv.accepted, true);
  assert.equal(resPriv.entry.reply?.toSelf, true);
  assert.deepEqual(resolveWake({
    entry: resPriv.entry,
    cfg: { contextTier: 1, randomPercent: 0, keywords: [] },
    isPrivate: true,
    roll: 99,
  }), { shouldRespond: true, tier: 4, reason: '私聊' });

  assert.deepEqual(resolveWake({
    entry: resPriv.entry,
    cfg: { contextTier: 1, commandMuteTier: 1, randomPercent: 0, keywords: [] },
    isPrivate: true,
    roll: 99,
  }), { shouldRespond: true, tier: 1, reason: '回复我' });

  const groupChat = 'group:200001';
  store.appendSelf(groupChat, { mid: 6003, text: '群历史消息' });
  const resGrp = await ingest.ingestMessage(groupMessageEvent({
    mid: 6004,
    userId: '300001',
    nickname: '测试用户',
    segments: [
      { type: 'reply', data: { id: '6003' } },
      { type: 'text', data: { text: '4档测试' } },
    ],
  }));

  assert.deepEqual(resolveWake({
    entry: resGrp.entry,
    cfg: { contextTier: 4, randomPercent: 100, keywords: [] },
    isPrivate: false,
    roll: 99,
  }), { shouldRespond: true, tier: 4, reason: '4档 全响应' });
});

test('8. 与 30-no-poke-wake 叠加后，拍一拍仍保持不唤醒', async (t) => {
  const { ingest, resolveWake, selfId } = makeHarness(t);

  const res = await ingest.ingestPoke({
    group_id: 200001,
    user_id: 300001,
    target_id: Number(selfId),
    self_id: Number(selfId),
  });

  assert.equal(res.accepted, true);
  assert.equal(res.entry.isPoke, true);
  const v = resolveWake({
    entry: res.entry,
    cfg: { contextTier: 4, randomPercent: 100, keywords: [] },
    isPrivate: false,
    roll: 0,
  });
  assert.equal(v.shouldRespond, false);
  assert.match(v.reason, /拍一拍不唤醒/);
});
