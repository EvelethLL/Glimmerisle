import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..', '..', '..');

function makeNode(tag, doc) {
  const listeners = new Map();
  const attrs = new Map();
  const children = [];
  const classSet = new Set();
  const node = {
    tagName: tag.toUpperCase(),
    ownerDocument: doc,
    dataset: {},
    style: { setProperty() {}, removeProperty() {}, getPropertyValue: () => '' },
    classList: { add(...c) { c.forEach((x) => classSet.add(x)); }, remove(...c) { c.forEach((x) => classSet.delete(x)); }, toggle() {} },
    hidden: false,
    disabled: false,
    value: '',
    type: '',
    inputMode: '',
    autocomplete: '',
    spellcheck: true,
    placeholder: '',
    title: '',
    _text: '',
    get className() { return [...classSet].join(' '); },
    set className(v) {
      classSet.clear();
      for (const part of String(v || '').split(/\s+/).filter(Boolean)) classSet.add(part);
    },
    get textContent() { return this._text; },
    set textContent(v) { this._text = String(v ?? ''); },
    get children() { return children; },
    get childNodes() { return children; },
    append(...items) {
      for (const item of items) {
        if (item == null) continue;
        if (typeof item === 'string') continue;
        if (item.parentNode) item.parentNode.removeChild?.(item);
        item.parentNode = node;
        children.push(item);
      }
    },
    prepend(...items) {
      for (let i = items.length - 1; i >= 0; i -= 1) {
        const item = items[i];
        if (!item || typeof item === 'string') continue;
        if (item.parentNode) item.parentNode.removeChild?.(item);
        item.parentNode = node;
        children.unshift(item);
      }
    },
    replaceChildren(...items) {
      for (const c of children.splice(0)) c.parentNode = null;
      node.append(...items);
    },
    removeChild(child) {
      const idx = children.indexOf(child);
      if (idx >= 0) { children.splice(idx, 1); child.parentNode = null; }
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    removeAttribute(k) { attrs.delete(k); },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(evt) {
      for (const fn of listeners.get(evt.type) ?? []) fn(evt);
    },
    click() { node.dispatchEvent({ type: 'click', target: node }); },
    focus() { doc.activeElement = node; },
    querySelectorAll(selector) {
      const matches = [];
      const tagWanted = selector.toUpperCase();
      const visit = (cur) => {
        for (const ch of cur.children) {
          if (ch.tagName === tagWanted) matches.push(ch);
          visit(ch);
        }
      };
      visit(node);
      return matches;
    },
  };
  return node;
}

function makeFakeDoc() {
  const doc = {
    activeElement: null,
    createElement(tag) { return makeNode(tag, doc); },
    createElementNS(_ns, tag) { return makeNode(tag, doc); },
  };
  return doc;
}

const origDoc = globalThis.document;
globalThis.document = makeFakeDoc();
const {
  parseTgIdList,
  validateTgIdList,
  normalizeOwnerLinksDraft,
  formatTelegramStatusSummary,
  mountTelegramSection,
} = await import('../../../ui/panels/settings/telegram-section.js');
if (origDoc === undefined) delete globalThis.document;
else globalThis.document = origDoc;

describe('telegram settings UI', () => {
  it('authorizes GET /api/telegram/status and POST /api/telegram/test strictly in settings panel manifest', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'ui', 'panels', 'manifest.json'), 'utf8'));
    const settingsPanel = manifest.panels.find((p) => p.id === 'settings');
    assert.ok(settingsPanel);
    assert.ok(settingsPanel.api.some((r) => r.method === 'GET' && r.path === '/api/telegram/status'));
    assert.ok(settingsPanel.api.some((r) => r.method === 'POST' && r.path === '/api/telegram/test'));

    for (const otherId of ['home', 'chats']) {
      const other = manifest.panels.find((p) => p.id === otherId);
      assert.equal(other.api.some((r) => r.path === '/api/telegram/status' || r.path === '/api/telegram/test'), false);
    }

    const structureSrc = fs.readFileSync(path.join(APP_ROOT, 'ui', 'panels', 'settings', 'structure.js'), 'utf8');
    assert.ok(structureSrc.includes("['telegram','Telegram']") || structureSrc.includes("['telegram', 'Telegram']"));
    assert.ok(structureSrc.includes("field('telegram.blockedUsers')"));

    const panelSrc = fs.readFileSync(path.join(APP_ROOT, 'ui', 'panels', 'settings', 'panel.js'), 'utf8');
    assert.ok(panelSrc.includes("'telegram.blockedUsers'"));
  });

  it('validates TG ID lists, negative supergroup IDs, and ownerLinks drafts', () => {
    assert.deepEqual(parseTgIdList('12345，67890 12345'), ['12345', '67890']);
    assert.equal(validateTgIdList('12345, 987654').ok, true);
    assert.equal(validateTgIdList('-1001234567890').ok, false);
    assert.equal(validateTgIdList('-1001234567890, 999', { allowNegative: true }).ok, true);
    assert.equal(validateTgIdList('abc').ok, false);

    assert.deepEqual(
      normalizeOwnerLinksDraft([
        { qqId: '10001', tgId: '999888' },
        { qqId: '10001', tgId: '999888' },
        { qqId: '', tgId: '' },
      ]),
      { ok: true, links: [{ qqId: '10001', tgId: '999888' }], error: '' },
    );
    assert.equal(normalizeOwnerLinksDraft([{ qqId: '10001', tgId: '' }]).ok, false);
    assert.equal(normalizeOwnerLinksDraft([{ qqId: '12', tgId: '999888' }]).ok, false);
  });

  it('formats Telegram status summary for disabled, missing token, connected, and error states', () => {
    assert.equal(formatTelegramStatusSummary({ enabled: false }).phase, 'idle');
    assert.equal(formatTelegramStatusSummary({ enabled: true, hasToken: false }).phase, 'idle');
    const ready = formatTelegramStatusSummary({
      enabled: true,
      hasToken: true,
      connected: true,
      botUsername: 'Test_Glimmerisle_Bot',
      botFirstName: 'TestBot',
      knownChatsCount: 2,
      ownerLinksCount: 1,
    });
    assert.equal(ready.phase, 'ready');
    assert.ok(ready.title.includes('@Test_Glimmerisle_Bot'));
    assert.ok(ready.detail.includes('2 个会话'));

    const errView = formatTelegramStatusSummary({
      enabled: true,
      hasToken: true,
      connected: false,
      error: 'ETIMEDOUT',
    });
    assert.equal(errView.phase, 'error');
    assert.ok(errView.detail.includes('ETIMEDOUT'));
  });

  it('mounts status card with fallback, tests connection, and edits/deletes ownerLinks', async () => {
    const doc = makeFakeDoc();
    const prevDoc = globalThis.document;
    globalThis.document = doc;
    try {
      const host = doc.createElement('div');
      const store = {
        telegram: {
          enabled: true,
          hasToken: true,
          apiBaseUrl: 'https://api.telegram.org',
          proxyUrl: '',
          ownerLinks: [{ qqId: '10001', tgId: '111222333' }],
        },
      };
      const writes = [];
      const reqs = [];
      const section = mountTelegramSection({
        host,
        doc,
        read: (p) => p.split('.').reduce((n, k) => n?.[k], store),
        write: (p, v, replace) => {
          writes.push({ path: p, value: v, replace });
          if (p === 'telegram.ownerLinks') store.telegram.ownerLinks = v;
        },
        save: async () => {},
        request: async (method, url) => {
          reqs.push(`${method} ${url}`);
          if (url === '/api/telegram/status') throw new Error('未授权的面板 API：GET /api/telegram/status');
          if (url === '/api/status') {
            return {
              telegram: { enabled: true, hasToken: true, connected: true, botUsername: 'Test_Glimmerisle_Bot', botId: '8000000001' },
            };
          }
          if (url === '/api/telegram/test') {
            return { ok: true, botId: '8000000001', botUsername: 'Test_Glimmerisle_Bot' };
          }
          return {};
        },
      });

      await new Promise((r) => setTimeout(r, 15));
      assert.ok(reqs.includes('GET /api/telegram/status'));
      assert.ok(reqs.includes('GET /api/status'));
      assert.ok(host.children[0].children[0].children[0].textContent.includes('@Test_Glimmerisle_Bot'));

      // Click test button
      const buttons = host.querySelectorAll('button');
      const testBtn = buttons.find((b) => b.textContent === '测试连接');
      testBtn.click();
      await new Promise((r) => setTimeout(r, 15));
      assert.ok(reqs.includes('POST /api/telegram/test'));
      assert.ok(host.children[1].textContent.includes('连接成功'));

      // Add a second owner link, enter invalid then valid, then delete first
      const box = section.ownerLinksElement;
      const addBtn = box.querySelectorAll('button').find((b) => b.textContent === '+ 添加绑定');
      addBtn.click();
      const inputs = box.querySelectorAll('input');
      assert.equal(inputs.length, 4);

      // Invalid blur should not write and should mark aria-invalid
      inputs[2].value = '12';
      inputs[2].dispatchEvent({ type: 'input' });
      inputs[3].value = '444555666';
      inputs[3].dispatchEvent({ type: 'input' });
      inputs[3].dispatchEvent({ type: 'blur' });
      assert.equal(inputs[2].getAttribute('aria-invalid'), 'true');
      assert.equal(writes.length, 0);

      // Fix QQ input -> valid commit with replace: true
      inputs[2].value = '100001';
      inputs[2].dispatchEvent({ type: 'input' });
      inputs[2].dispatchEvent({ type: 'blur' });
      assert.equal(writes.length, 1);
      assert.equal(writes[0].replace, true);
      assert.equal(writes[0].value.length, 2);

      // Delete first row
      const delBtns = box.querySelectorAll('button').filter((b) => b.textContent === '删除');
      delBtns[0].click();
      assert.equal(writes.length, 2);
      assert.deepEqual(writes[1].value, [{ qqId: '100001', tgId: '444555666' }]);

      section.dispose();
    } finally {
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
    }
  });
});
