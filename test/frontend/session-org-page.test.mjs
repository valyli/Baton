import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createTestServer } from './helpers/vite.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const CSS = readFileSync(path.join(ROOT, 'web/css/style.css'), 'utf8');

async function waitFor(predicate) {
  for (var i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise(function (resolve) { setTimeout(resolve, 5); });
  }
  throw new Error('Timed out waiting for update');
}

test('the session page shows its group and can move, ungroup, create a group and archive', async context => {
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
    window, document, navigator: window.navigator,
    location: window.location, history: window.history,
    localStorage: window.localStorage, sessionStorage: window.sessionStorage,
    Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node, CSS: window.CSS,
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
  const session = { sessionId: 'a', preview: 'Upgrade SDK', lastActive: new Date(now - 3600000).toISOString(), size: 1, model: 'm', status: 'completed' };
  let org = {
    groups: [{ id: 'g1', name: 'Release <1>' }, { id: 'g2', name: 'Two' }],
    marks: { a: { g: 'g1' } }, autoArchiveDays: 14, pinnedSessions: [], now,
  };
  const posts = [];
  let failNext = null;

  async function api(pathname) {
    if (pathname === '/api/bridge/session-org') return org;
    if (pathname === '/api/bridge/sessions') return { sessions: [session], hasMore: false, nextCursor: null };
    throw new Error(`Unexpected request: ${pathname}`);
  }
  async function apiPost(pathname, body) {
    // Unread marks are covered in session-org-extras-app.test.mjs.
    if (body.op === 'seen') return org;
    posts.push(body);
    if (failNext) { const error = failNext; failNext = null; throw error; }
    const marks = { ...org.marks };
    let groups = org.groups;
    const set = function (patch) { body.sessionIds.forEach(function (id) { marks[id] = { ...marks[id], ...patch }; }); };
    if (body.op === 'move') set({ g: body.groupId });
    if (body.op === 'ungroup') set({ g: undefined });
    if (body.op === 'create_group') { groups = [{ id: 'g3', name: body.name }, ...groups]; set({ g: 'g3' }); }
    if (body.op === 'archive') set({ a: now });
    if (body.op === 'flag') set({ f: marks[body.sessionIds[0]]?.f || now, n: body.note || undefined });
    if (body.op === 'unflag') set({ f: undefined, n: undefined });
    org = { ...org, groups, marks, rev: (org.rev || 0) + 1 };
    return org;
  }
  const noop = function () {};
  Object.assign(globalThis, {
    api, apiPost, connectWs: noop, disconnectWs: noop, updateSpinner: noop, updateSendBtn: noop,
    dismissPermissionPrompt: noop, skeletonItems: function () { return ''; }, skeletonMessages: function () { return ''; },
  });
  Object.assign(window, {
    api, apiPost, connectWs: noop, disconnectWs: noop, updateSpinner: noop, updateSendBtn: noop,
    dismissPermissionPrompt: noop, skeletonItems: globalThis.skeletonItems, skeletonMessages: globalThis.skeletonMessages,
  });

  const vite = await createTestServer({
    root: path.join(ROOT, 'web'), logLevel: 'silent', appType: 'custom', server: { middlewareMode: true },
  });

  try {
    await vite.ssrLoadModule('/js/app.js');
    const state = (await vite.ssrLoadModule('/js/state.js')).state;
    const groupButton = function () { return document.querySelector('.session-title-meta .session-group-button'); };
    const archiveButton = function () { return document.querySelector('.session-title-meta .session-archive-button'); };
    const flagButton = function () { return document.querySelector('.session-title-meta .session-flag-button'); };
    const flagEditor = function () { return document.getElementById('sessionFlagEditor'); };
    const saveFlag = async function (note) {
      await window.openCurrentSessionFlag();
      const input = flagEditor().querySelector('.org-flag-form input');
      input.value = note;
      input.dispatchEvent(new window.Event('input'));
      flagEditor().querySelector('.org-flag-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
      await waitFor(function () { return !flagEditor(); });
    };
    const toast = function () { return document.querySelector('.toast')?.textContent; };
    const picker = function () { return document.getElementById('sessionGroupPicker'); };
    const pick = async function (selector) {
      picker().querySelector(selector).click();
      await waitFor(function () { return !picker(); });
    };

    state.appState = { device: 'D', project: { hash: 'P', name: 'Project' }, session: null, sessionPreview: '' };
    window.loadMessages('a', 'Upgrade SDK');

    await context.test('the group button follows the rename and flag buttons and names the group', async () => {
      await waitFor(function () { return groupButton()?.classList.contains('has-group'); });
      assert.ok(flagButton().previousElementSibling.classList.contains('session-rename-button'));
      assert.equal(groupButton().previousElementSibling, flagButton());
      assert.equal(groupButton().textContent, 'Release <1>');
      assert.equal(groupButton().title, 'Group: Release <1>');
      assert.equal(archiveButton().previousElementSibling, groupButton());
      assert.equal(archiveButton().textContent, 'Archive');
    });

    await context.test('the picker marks the current group and moves this session', async () => {
      await window.openCurrentSessionGroupPicker();
      assert.equal(picker().querySelector('.modal-title').textContent, 'Move this session to group');
      const current = picker().querySelector('.org-pick[data-group="g1"]');
      assert.equal(current.disabled, true);
      assert.equal(current.querySelector('.org-pick-current').textContent, '✓ Current');
      assert.equal(picker().querySelector('.org-pick[data-group="g2"]').disabled, false);
      await pick('.org-pick[data-group="g2"]');
      assert.deepEqual(posts.at(-1), { device: 'D', project: 'P', op: 'move', sessionIds: ['a'], groupId: 'g2' });
      assert.equal(groupButton().textContent, 'Two');
    });

    await context.test('Remove from group leaves only the icon label', async () => {
      await window.openCurrentSessionGroupPicker();
      await pick('.org-ungroup');
      assert.equal(posts.at(-1).op, 'ungroup');
      assert.equal(groupButton().classList.contains('has-group'), false);
      assert.equal(groupButton().title, 'Add to group');
      await window.openCurrentSessionGroupPicker();
      assert.equal(picker().querySelector('.org-ungroup'), null);
      assert.equal(picker().querySelector('.org-pick.current'), null);
      const input = picker().querySelector('.org-new-group input');
      input.value = 'Fresh';
      input.dispatchEvent(new window.Event('input'));
      picker().querySelector('.org-new-group').dispatchEvent(new window.Event('submit', { cancelable: true }));
      await waitFor(function () { return !picker(); });
      assert.deepEqual(posts.at(-1), { device: 'D', project: 'P', op: 'create_group', sessionIds: ['a'], name: 'Fresh' });
      assert.equal(groupButton().textContent, 'Fresh');
    });

    await context.test('a failed move keeps the picker open with the reason', async () => {
      await window.openCurrentSessionGroupPicker();
      failNext = new Error('Network down');
      picker().querySelector('.org-pick[data-group="g2"]').click();
      await waitFor(function () { return picker().querySelector('.modal-error').textContent; });
      assert.equal(picker().querySelector('.modal-error').textContent, 'Network down');
      picker().querySelector('.modal-actions .cancel').click();
      assert.equal(picker(), null);
      assert.equal(groupButton().textContent, 'Fresh');
    });

    await context.test('Flag saves a one-line note, keeps the first flag time, and Remove clears it', async () => {
      assert.equal(flagButton().textContent, 'Flag');
      assert.equal(flagButton().getAttribute('aria-pressed'), 'false');
      await window.openCurrentSessionFlag();
      assert.equal(flagEditor().querySelector('.modal-title').textContent, 'Flag to follow up');
      assert.equal(flagEditor().querySelector('.org-unflag'), null);
      flagEditor().querySelector('.modal-actions .cancel').click();
      await saveFlag('  Check the\t  failing   test ');
      assert.deepEqual(posts.at(-1), { device: 'D', project: 'P', op: 'flag', sessionIds: ['a'], note: 'Check the failing test' });
      assert.equal(flagButton().classList.contains('has-flag'), true);
      assert.equal(flagButton().textContent, 'Follow up');
      assert.equal(flagButton().title, 'Follow up: Check the failing test');
      const mark = document.querySelector('.breadcrumb-nav .breadcrumb-flag');
      assert.equal(mark.nextElementSibling.classList.contains('breadcrumb-title'), true);
      assert.equal(mark.title, 'Check the failing test');
      await window.openCurrentSessionFlag();
      assert.equal(flagEditor().querySelector('.modal-title').textContent, 'Follow up');
      assert.equal(flagEditor().querySelector('.org-flag-form input').value, 'Check the failing test');
      flagEditor().querySelector('.org-unflag').click();
      await waitFor(function () { return !flagEditor(); });
      assert.deepEqual(posts.at(-1), { device: 'D', project: 'P', op: 'unflag', sessionIds: ['a'] });
      assert.equal(flagButton().classList.contains('has-flag'), false);
      assert.equal(document.querySelector('.breadcrumb-flag'), null);
      await saveFlag('Reply to review');
      assert.equal(flagButton().title, 'Follow up: Reply to review');
    });

    await context.test('a failed flag keeps the editor open with the reason', async () => {
      await window.openCurrentSessionFlag();
      failNext = new Error('Invalid note');
      flagEditor().querySelector('.org-flag-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
      await waitFor(function () { return flagEditor().querySelector('.modal-error').textContent; });
      assert.equal(flagEditor().querySelector('.modal-error').textContent, 'Invalid note');
      flagEditor().querySelector('.modal-actions .cancel').click();
      assert.equal(flagEditor(), null);
    });

    await context.test('a running session is not archived', async () => {
      const count = posts.length;
      state.wsRunning = true;
      await window.archiveCurrentSession(archiveButton());
      state.wsRunning = false;
      assert.equal(posts.length, count);
      assert.equal(toast(), 'Wait for this session to stop before archiving it');
      assert.equal(state.appState.session, 'a');
    });

    await context.test('a failed archive stays on the session page', async () => {
      failNext = new Error('Network down');
      await window.archiveCurrentSession(archiveButton());
      assert.equal(toast(), 'Archive failed: Network down');
      assert.equal(state.appState.session, 'a');
      assert.equal(archiveButton().hasAttribute('aria-busy'), false);
      assert.ok(archiveButton().querySelector('svg'));
    });

    await context.test('archiving returns to the list with the session in Archived', async () => {
      await window.archiveCurrentSession(archiveButton());
      assert.deepEqual(posts.at(-1), { device: 'D', project: 'P', op: 'archive', sessionIds: ['a'] });
      assert.equal(toast(), 'Archived');
      assert.equal(state.appState.session, null);
      const content = document.getElementById('content');
      await waitFor(function () { return content.querySelector('[data-section="archived"]'); });
      assert.equal(content.querySelector('[data-section="archived"] .org-count').textContent, '1');
      assert.equal(content.querySelector('.list > .item[data-id="a"]'), null);
      // jsdom does not run inline handlers; call what the header's onclick calls.
      window.toggleOrgSection(content.querySelector('[data-section="archived"]'));
      await waitFor(function () { return content.querySelector('.item[data-id="a"]'); });
      const row = content.querySelector('.item[data-id="a"]');
      assert.ok(row.classList.contains('flagged'), 'archiving keeps the flag');
      assert.equal(row.querySelector('.session-flag').title, 'Reply to review');
      assert.equal(row.querySelector('.session-flag-note').textContent, 'Reply to review');
    });
  } finally {
    await vite.close();
    dom.window.close();
  }
});

test('session buttons take their own line when the title fits but they do not', async () => {
  const dom = new JSDOM('<!doctype html><head><style>' + CSS + '</style></head><body>'
    + '<div class="top-bar"><div id="top-right"></div></div><div id="breadcrumb" class="breadcrumb"></div>'
    + '<div id="content"></div><div id="input-bar"><textarea id="msg-input"></textarea><button id="send-btn"></button></div>'
    + '<button id="scroll-bottom-btn"></button></body>', { url: 'https://baton.test/index.html', pretendToBeVisual: true });
  const window = dom.window;
  const noop = function () {};
  Object.assign(globalThis, {
    window, document: window.document, navigator: window.navigator,
    location: window.location, history: window.history,
    localStorage: window.localStorage, sessionStorage: window.sessionStorage,
    Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node, CSS: window.CSS,
    getComputedStyle: window.getComputedStyle,
    requestAnimationFrame: function (fn) { return setTimeout(fn, 0); }, cancelAnimationFrame: clearTimeout,
    connectWs: noop, disconnectWs: noop, updateSpinner: noop, updateSendBtn: noop, dismissPermissionPrompt: noop,
  });
  window.requestAnimationFrame = globalThis.requestAnimationFrame;
  window.loadViewerLibs = async function () {};
  const vite = await createTestServer({
    root: path.join(ROOT, 'web'), logLevel: 'silent', appType: 'custom', server: { middlewareMode: true },
  });
  try {
    await vite.ssrLoadModule('/js/app.js');
    const state = (await vite.ssrLoadModule('/js/state.js')).state;
    state.appState = { device: 'D', project: { hash: 'P', name: 'Project' }, session: 'a', sessionPreview: 'Title', runtime: 'claude' };
    state.rootSessionId = 'a';
    state.sessionThreads = [];
    window.updateBreadcrumb();
    const nav = window.document.querySelector('.breadcrumb-nav');
    const meta = nav.querySelector('.session-title-meta');
    let titleWidth = 300;
    Object.defineProperties(nav, {
      clientWidth: { get: () => 320 },
      // On its own line the meta wraps inside the nav; inline it adds 120px.
      scrollWidth: {
        get: () => nav.classList.contains('is-truncated') ? 300
          : nav.classList.contains('meta-below') ? titleWidth : titleWidth + 120,
      },
    });
    const settle = async function () {
      window.dispatchEvent(new window.Event('resize'));
      await new Promise(resolve => setTimeout(resolve, 0));
    };
    await settle();
    assert.equal(nav.classList.contains('meta-below'), true);
    assert.equal(nav.classList.contains('is-truncated'), false);
    assert.equal(window.getComputedStyle(meta).display, 'flex');

    titleWidth = 400;
    await settle();
    assert.equal(nav.classList.contains('meta-below'), false);
    assert.equal(nav.classList.contains('is-truncated'), true);
    assert.equal(window.getComputedStyle(meta).display, 'none');

    titleWidth = 150;
    await settle();
    assert.equal(nav.className, 'breadcrumb-nav');
    assert.equal(window.getComputedStyle(meta).display, 'inline-flex');
  } finally {
    await vite.close();
    dom.window.close();
  }
});
