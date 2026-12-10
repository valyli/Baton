import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createTestServer } from './helpers/vite.mjs';
import { LIST_PAGE_SIZE } from '../../web/js/list-pagination.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const DAY = 86400000;

async function waitFor(predicate) {
  for (var i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise(function (resolve) { setTimeout(resolve, 5); });
  }
  throw new Error('Timed out waiting for list update');
}

test('Session list shows groups and a collapsed Archived section, and select mode can group and archive', async () => {
  const dom = new JSDOM(
    '<!doctype html><body>'
      + '<div class="top-bar"><div class="top-left"></div><div id="top-right"></div></div>'
      + '<div id="breadcrumb"></div><div id="content"></div>'
      + '<div id="input-bar"></div><button id="scroll-bottom-btn"></button>'
      + '</body>',
    { url: 'https://baton.test/index.html', pretendToBeVisual: true }
  );
  const window = dom.window;
  const content = window.document.getElementById('content');
  Object.defineProperty(content, 'clientHeight', { configurable: true, value: 600 });
  Object.defineProperty(content, 'scrollHeight', {
    configurable: true,
    get() { return content.querySelectorAll('.list > *').length * 64; },
  });
  window.Element.prototype.scrollTo = function () {};
  Object.assign(globalThis, {
    window,
    document: window.document,
    navigator: window.navigator,
    location: window.location,
    history: window.history,
    localStorage: window.localStorage,
    sessionStorage: window.sessionStorage,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    CSS: window.CSS,
    getComputedStyle: window.getComputedStyle,
    requestAnimationFrame: function (fn) { return setTimeout(fn, 0); },
    cancelAnimationFrame: clearTimeout,
  });
  window.requestAnimationFrame = globalThis.requestAnimationFrame;
  window.cancelAnimationFrame = globalThis.cancelAnimationFrame;
  window.__APEEK_TEST__ = true;
  window.__setTopSync = function () {};
  window.loadViewerLibs = function () { return new Promise(function () {}); };

  const now = Date.now();
  // Page one: 3 recent Sessions, then old ones; page two is entirely old.
  const session = function (id, daysAgo) {
    return {
      sessionId: id,
      preview: 'Session ' + id,
      lastActive: new Date(now - daysAgo * DAY).toISOString(),
      size: 1,
      model: 'm',
      status: 'completed',
    };
  };
  const pageOne = ['a', 'b', 'c'].map(function (id, i) { return session(id, i + 1); })
    .concat(Array.from({ length: LIST_PAGE_SIZE - 3 }, function (_, i) { return session('old' + i, 20 + i); }));
  let org = { groups: [{ id: 'g1', name: 'Release <1>' }], marks: { far: { g: 'g1' } }, autoArchiveDays: 14, pinnedSessions: [session('far', 90)], now };
  const calls = [];
  const posts = [];

  async function api(pathname, params) {
    calls.push({ pathname, params: { ...params } });
    if (pathname === '/api/bridge/sessions') {
      return params.cursor
        ? { sessions: [session('older', 120)], hasMore: false, nextCursor: null }
        : { sessions: pageOne, hasMore: true, nextCursor: 'page-2' };
    }
    if (pathname === '/api/bridge/session-org') return org;
    throw new Error(`Unexpected request: ${pathname}`);
  }
  async function apiPost(pathname, body) {
    // Unread marks are covered in session-org-extras-app.test.mjs.
    if (body.op === 'seen') return org;
    posts.push({ pathname, body });
    const marks = { ...org.marks };
    if (body.op === 'archive') body.sessionIds.forEach(function (id) { marks[id] = { ...marks[id], a: now }; });
    if (body.op === 'unarchive') body.sessionIds.forEach(function (id) { marks[id] = { u: now }; });
    if (body.op === 'move') body.sessionIds.forEach(function (id) { marks[id] = { ...marks[id], g: body.groupId }; });
    org = { ...org, marks };
    return org;
  }

  Object.assign(globalThis, {
    api,
    apiPost,
    disconnectWs: function () {},
    updateSpinner: function () {},
    skeletonItems: function () { return ''; },
    skeletonMessages: function () { return ''; },
  });
  Object.assign(window, {
    api,
    apiPost,
    disconnectWs: globalThis.disconnectWs,
    updateSpinner: globalThis.updateSpinner,
    skeletonItems: globalThis.skeletonItems,
    skeletonMessages: globalThis.skeletonMessages,
  });

  const vite = await createTestServer({
    root: path.join(ROOT, 'web'),
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true },
  });

  try {
    await vite.ssrLoadModule('/js/app.js');
    const ids = function () {
      return Array.from(content.querySelectorAll('.list > .org-head, .list > .item[data-id]'), function (el) {
        return el.classList.contains('org-head') ? '#' + el.dataset.section : el.dataset.id;
      });
    };

    const toggle = async function (selector) {
      // jsdom does not run inline handlers; call what the header's onclick calls.
      window.toggleOrgSection(content.querySelector(selector));
      await new Promise(function (resolve) { setTimeout(resolve, 0); });
    };

    await window.loadSessions('D', 'P', 'Project');
    assert.equal(calls[0].pathname, '/api/bridge/sessions');
    await waitFor(function () { return content.querySelector('.org-head'); });

    assert.deepEqual(ids(), ['#g:g1', 'far', '#ungrouped', 'a', 'b', 'c', '#archived']);
    assert.equal(content.querySelector('[data-section="g:g1"] .org-name').textContent, 'Release <1>');
    assert.equal(content.querySelector('[data-section="archived"] .org-count').textContent, String(LIST_PAGE_SIZE - 3) + '+');
    // Everything after page one is past the auto-archive age, so page two is not fetched.
    await new Promise(function (resolve) { setTimeout(resolve, 20); });
    assert.equal(calls.filter(function (c) { return c.params.cursor; }).length, 0);

    // Toggle and menu are sibling buttons; keyboard focus survives the re-render.
    assert.equal(content.querySelector('[data-section="archived"] > button.org-toggle').getAttribute('aria-expanded'), 'false');
    assert.ok(content.querySelector('[data-section="g:g1"] > button.org-menu'));
    content.querySelector('[data-section="archived"] > .org-toggle').focus();
    await toggle('[data-section="archived"]');
    assert.equal(content.querySelectorAll('.item[data-archived]').length, LIST_PAGE_SIZE - 3);
    assert.equal(window.document.activeElement, content.querySelector('[data-section="archived"] > .org-toggle'));
    assert.equal(window.document.activeElement.getAttribute('aria-expanded'), 'true');
    content.scrollTop = content.scrollHeight;
    content.dispatchEvent(new window.Event('scroll'));
    await waitFor(function () { return calls.some(function (c) { return c.params.cursor === 'page-2'; }); });
    await waitFor(function () { return content.querySelector('[data-id="older"]'); });
    await toggle('[data-section="archived"]');
    assert.equal(content.querySelectorAll('.item[data-archived]').length, 0);
    assert.equal(content.querySelector('[data-section="archived"] .org-count').textContent, String(LIST_PAGE_SIZE - 2));

    await toggle('[data-section="g:g1"]');
    assert.deepEqual(ids().slice(0, 2), ['#g:g1', '#ungrouped']);
    await toggle('[data-section="g:g1"]');

    window.__listTest.select('session', 'a');
    const topRight = window.document.getElementById('top-right');
    const button = function (label) {
      return Array.from(topRight.querySelectorAll('button')).find(function (b) { return b.textContent.startsWith(label); });
    };
    assert.ok(button('Group'));
    assert.ok(button('Archive'));
    // Section headers still toggle in select mode.
    await toggle('[data-section="ungrouped"]');
    assert.equal(content.querySelector('[data-id="a"]'), null);
    await toggle('[data-section="ungrouped"]');
    assert.ok(content.querySelector('[data-id="a"] .sel-box.on'));

    window.archiveSelectedSessions(button('Archive'));
    await waitFor(function () { return !topRight.classList.contains('select-actions'); });
    assert.deepEqual(posts.at(-1).body, { device: 'D', project: 'P', op: 'archive', sessionIds: ['a'] });
    assert.deepEqual(ids().slice(0, 6), ['#g:g1', 'far', '#ungrouped', 'b', 'c', '#archived']);

    window.__listTest.select('session', 'b');
    window.openSessionGroupPicker();
    const picker = window.document.getElementById('sessionGroupPicker');
    assert.ok(picker);
    picker.querySelector('.org-pick[data-group="g1"]').click();
    await waitFor(function () { return !window.document.getElementById('sessionGroupPicker'); });
    assert.deepEqual(posts.at(-1).body, { device: 'D', project: 'P', op: 'move', sessionIds: ['b'], groupId: 'g1' });
    assert.deepEqual(ids().slice(0, 5), ['#g:g1', 'b', 'far', '#ungrouped', 'c']);

    await toggle('[data-section="archived"]');
    window.__listTest.select('session', 'a');
    assert.ok(button('Unarchive'));
    window.exitSelectMode();

    // Opening an archived Session brings it back.
    window.openSession(content.querySelector('[data-id="a"]'));
    await waitFor(function () { return posts.at(-1).body.op === 'unarchive'; });
    assert.deepEqual(posts.at(-1).body.sessionIds, ['a']);

    // Auto-archive off and nothing archived by hand: no empty Archived header.
    org = { ...org, autoArchiveDays: 0, marks: { far: { g: 'g1' }, b: { g: 'g1' } } };
    await window.loadSessions('D', 'P', 'Project');
    await waitFor(function () { return content.querySelector('.org-head') && !content.querySelector('[data-section="archived"]'); });
    assert.deepEqual(ids().slice(0, 4), ['#g:g1', 'b', 'far', '#ungrouped']);
  } finally {
    await vite.close();
    dom.window.close();
  }
});

test('without groups or archived Sessions the list stays flat', async () => {
  const { sessionSections } = await import('../../web/js/session-org.js');
  const sections = sessionSections(
    { groups: [], marks: {}, autoArchiveDays: 14, pinnedSessions: [], skew: 0 },
    [{ sessionId: 'a', lastActive: new Date().toISOString(), status: 'completed' }],
    Date.now(),
  );
  assert.equal(sections.groups.length + sections.archived.length, 0);
});
