import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createTestServer } from './helpers/vite.mjs';
import { titleStatusLines } from '../../web/js/session-title-status.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const CSS = readFileSync(path.join(ROOT, 'web/css/style.css'), 'utf8');

async function waitFor(predicate) {
  for (var i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise(function (resolve) { setTimeout(resolve, 5); });
  }
  throw new Error('Timed out waiting for update');
}

test('Settings shows one line per device whose titles are failing', () => {
  assert.deepEqual(titleStatusLines([{ deviceName: 'ok' }]), []);
  const [line] = titleStatusLines([{ deviceName: 'mac', deviceDisplayName: 'MacBook',
    titleStatus: { error: 'API Error: model is invalid', failures: 3, since: '' } }]);
  assert.match(line, /^MacBook: titles failing — API Error: model is invalid\./);
  const [ended] = titleStatusLines([{ deviceName: 'pc', titleStatus: { error: 'Pick a different model.' } }]);
  assert.match(ended, /Pick a different model\. Sessions keep/);
});

test('a Bridge auto title renames the list row and open Session, but never beats a rename', async context => {
  const dom = new JSDOM(
    '<!doctype html><head><style>' + CSS + '</style></head><body>'
      + '<div class="top-bar"><div class="top-left"></div><div id="top-right"></div></div>'
      + '<div id="breadcrumb" class="breadcrumb"></div><div id="content"></div>'
      + '<div id="input-bar"><textarea id="msg-input"></textarea><button id="send-btn"></button></div>'
      + '<button id="scroll-bottom-btn"></button>'
      + '</body>',
    { url: 'https://baton.test/index.html', pretendToBeVisual: true }
  );
  const window = dom.window;
  const document = window.document;
  window.Element.prototype.scrollTo = function () {};
  Object.assign(globalThis, {
    window, document,
    location: window.location, history: window.history,
    localStorage: window.localStorage, sessionStorage: window.sessionStorage,
    Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node, CSS: window.CSS,
    getComputedStyle: window.getComputedStyle,
    requestAnimationFrame: function (fn) { return setTimeout(fn, 0); },
    cancelAnimationFrame: clearTimeout,
  });
  // Node 21+ has a getter-only globalThis.navigator.
  Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true });
  window.requestAnimationFrame = globalThis.requestAnimationFrame;
  window.cancelAnimationFrame = globalThis.cancelAnimationFrame;
  window.__APEEK_TEST__ = true;
  window.__setTopSync = function () {};
  window.loadViewerLibs = function () { return new Promise(function () {}); };

  const sessions = [
    { sessionId: 'a', preview: 'first sentence of a', lastActive: new Date().toISOString(), size: 1, model: 'm', status: 'completed' },
    { sessionId: 'b', preview: 'first sentence of b', lastActive: new Date().toISOString(), size: 1, model: 'm', status: 'completed' },
  ];
  async function api(pathname) {
    if (pathname === '/api/bridge/session-org') return { groups: [], marks: {}, pinnedSessions: [], autoArchiveDays: 0, now: Date.now() };
    if (pathname === '/api/bridge/sessions') return { sessions, hasMore: false, nextCursor: null };
    throw new Error(`Unexpected request: ${pathname}`);
  }
  const noop = function () {};
  const globals = {
    api, apiPost: async function () { return {}; }, connectWs: noop, disconnectWs: noop, updateSpinner: noop,
    updateSendBtn: noop, dismissPermissionPrompt: noop,
    skeletonItems: function () { return ''; }, skeletonMessages: function () { return ''; },
  };
  Object.assign(globalThis, globals);
  Object.assign(window, globals);

  const vite = await createTestServer({
    root: path.join(ROOT, 'web'), logLevel: 'silent', appType: 'custom', server: { middlewareMode: true },
  });
  try {
    await vite.ssrLoadModule('/js/app.js');
    const state = (await vite.ssrLoadModule('/js/state.js')).state;
    const title = function (id) {
      return document.querySelector('#content .session-item[data-sid="' + id + '"] .title')?.textContent;
    };
    state.appState = { device: 'D', project: { hash: 'P', name: 'Project' }, session: null, sessionPreview: '' };
    window.loadSessions('D', 'P', 'Project');
    await waitFor(function () { return title('a'); });

    window.applySessionTitle({ sessionId: 'a', device: 'D', projectHash: 'P', name: 'Short title A', auto: true });
    assert.equal(title('a'), 'Short title A');
    assert.equal(title('b'), 'first sentence of b');

    // Open Session showing its first prompt (tier 3 from the list preview).
    state.appState.session = 'b';
    state.appState.sessionPreview = 'first sentence of b';
    state._titleTier = 3;
    window.applySessionTitle({ sessionId: 'b', device: 'D', projectHash: 'P', name: 'Short title B', auto: true });
    assert.equal(state.appState.sessionPreview, 'Short title B');
    assert.equal(state._titleTier, 3);
    assert.equal(state._titleRename, null);

    // After a rename (tier 4) a late auto title is ignored.
    window.applySessionTitle({ sessionId: 'b', device: 'D', projectHash: 'P', name: 'My name' });
    assert.equal(state._titleTier, 4);
    window.applySessionTitle({ sessionId: 'b', device: 'D', projectHash: 'P', name: 'Late auto', auto: true });
    assert.equal(state.appState.sessionPreview, 'My name');
    assert.equal(title('b'), 'My name');
  } finally {
    await vite.close();
    dom.window.close();
  }
});
