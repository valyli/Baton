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

test('group colours, unread dots, group order, ∧ / ∨ and a group for a new session', async context => {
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

  const now = Date.now();
  const HOUR = 3600000;
  const row = function (id, hours, extra) {
    return { sessionId: id, preview: 'S ' + id, lastActive: new Date(now - hours * HOUR).toISOString(), size: 1, model: 'm', status: 'completed', ...extra };
  };
  const page1 = [row('a', 1), row('b', 2), row('c', 3), row('m', 4, { status: 'running' })];
  const page2 = [row('n', 5)];
  let org = {
    groups: [{ id: 'g2', name: 'Two', color: 'cyan' }, { id: 'g1', name: 'One' }],
    marks: { a: { g: 'g1' }, b: { g: 'g1' }, c: { g: 'g2' } },
    autoArchiveDays: 14, unreadSince: now - 24 * HOUR, pinnedSessions: [], now,
  };
  const posts = [];
  const sessionRequests = [];
  let failNext = null;

  async function api(pathname, params) {
    if (pathname === '/api/bridge/session-org') return org;
    if (pathname === '/api/bridge/sessions') {
      sessionRequests.push(params);
      return params.cursor === 'p2'
        ? { sessions: page2, hasMore: false, nextCursor: null }
        : { sessions: page1, hasMore: true, nextCursor: 'p2' };
    }
    throw new Error(`Unexpected request: ${pathname}`);
  }
  async function apiPost(pathname, body) {
    posts.push(body);
    if (failNext) { const error = failNext; failNext = null; throw error; }
    const marks = { ...org.marks };
    let groups = org.groups.map(function (g) { return { ...g }; });
    const set = function (patch) { body.sessionIds.forEach(function (id) { marks[id] = { ...marks[id], ...patch }; }); };
    if (body.op === 'seen') set({ r: Date.now() });
    if (body.op === 'move') set({ g: body.groupId });
    if (body.op === 'create_group') { groups = [...groups, { id: 'g9', name: body.name, color: 'red' }]; set({ g: 'g9' }); }
    if (body.op === 'set_color') groups.find(function (g) { return g.id === body.groupId; }).color = body.color;
    if (body.op === 'move_group') {
      const index = groups.findIndex(function (g) { return g.id === body.groupId; });
      const [moved] = groups.splice(index, 1);
      groups.splice(Math.max(0, Math.min(groups.length, index + body.offset)), 0, moved);
    }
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
    const content = document.getElementById('content');
    const heads = function () {
      return Array.from(content.querySelectorAll('.org-head[data-section^="g:"]')).map(function (h) {
        return h.dataset.section + ':' + h.querySelector('.group-dot').dataset.groupColor;
      });
    };
    const item = function (id) { return content.querySelector('.list > .item[data-id="' + id + '"]'); };
    const menu = function () { return document.getElementById('sessionGroupMenu'); };
    const picker = function () { return document.getElementById('sessionGroupPicker'); };
    const step = function (dir) { return document.querySelector('#breadcrumb .session-step-button[data-step="' + dir + '"]'); };
    const seenIds = function () { return posts.filter(function (p) { return p.op === 'seen'; }).map(function (p) { return p.sessionIds[0]; }); };
    const openList = async function () {
      window.loadSessions('D', 'P', 'Project');
      await waitFor(function () { return item('a') && heads().length === 2; });
    };

    state.appState = { device: 'D', project: { hash: 'P', name: 'Project' }, session: null, sessionPreview: '' };
    await openList();

    await context.test('groups show their colour; grouped rows carry it as a stripe', async () => {
      assert.deepEqual(heads(), ['g:g2:cyan', 'g:g1:red']);
      assert.equal(item('a').dataset.groupColor, 'red');
      assert.equal(item('c').dataset.groupColor, 'cyan');
      assert.equal(item('m').dataset.groupColor, undefined);
    });

    await context.test('finished Sessions not opened yet show an unread dot; running ones do not', async () => {
      assert.deepEqual(['a', 'b', 'c', 'm'].filter(function (id) { return item(id).classList.contains('unread'); }), ['a', 'b', 'c']);
      assert.ok(item('a').querySelector('.item-top .title').previousElementSibling.classList.contains('unread-dot'));
      assert.equal(item('m').querySelector('.unread-dot'), null);
    });

    await context.test('a Session waiting on background tasks shows Background, not Running or Done', async () => {
      const badge = function (id) { return item(id).querySelector('.session-badges .badge:not(.session-runtime-label)'); };
      assert.equal(badge('m').textContent.trim(), 'Running');
      page1[3] = { ...page1[3], backgroundTasks: 1 };
      await openList();
      assert.equal(badge('m').textContent.trim(), 'Background');
      assert.ok(badge('m').classList.contains('background'));
      assert.equal(item('m').classList.contains('unread'), false);
      page1[3] = row('m', 4, { status: 'running' });
      await openList();
      assert.equal(badge('m').textContent.trim(), 'Running');
    });

    await context.test('detached commands add a badge and a secondary line but keep the status', async () => {
      const startedAt = new Date(Date.now() - 125 * 60000).toISOString();
      const jobs = [{ pid: 7, cmd: 'bash run.sh <x>', startedAt }, { pid: 8, cmd: 'sleep 600', startedAt }];
      page1[0] = { ...page1[0], detachedJobs: jobs, detachedJobCount: 3 };
      await openList();
      const badges = Array.from(item('a').querySelectorAll('.session-badges .badge')).map(function (b) { return b.textContent.trim(); });
      assert.deepEqual(badges, ['3 detached', 'Done']);
      const line = item('a').querySelector('.session-secondary-toggle.detached');
      assert.equal(line.querySelector('.session-detail-view').textContent, 'Detached: bash run.sh <x> · 2h 5m (+2 more)');
      assert.match(line.title, /sleep 600 · 2h 5m\n\+1 more/);
      line.click();
      assert.ok(line.classList.contains('show-meta'));
      assert.equal(line.getAttribute('aria-label'), 'Show detached commands');
      page1[0] = { ...page1[0], detachedJobs: [], detachedJobCount: 0 };
      await openList();
      assert.equal(item('a').querySelector('.badge.detached'), null);
      assert.ok(item('a').querySelector('.session-secondary-static'));
    });

    await context.test('the group menu changes colour and order and stays open', async () => {
      window.openOrgGroupMenu(content.querySelector('.org-head[data-section="g:g1"] .org-menu'));
      const swatch = function (c) { return menu().querySelector('.org-color[data-color="' + c + '"]'); };
      const move = function (offset) { return menu().querySelector('.org-move[data-offset="' + offset + '"]'); };
      // The menu covers the list, so it lists the groups itself with this one marked.
      const order = function () {
        return Array.from(menu().querySelectorAll('.org-order-list .org-order-item')).map(function (li) {
          return (li.classList.contains('current') ? '*' : '') + li.querySelector('.org-order-num').textContent + ' '
            + li.querySelector('.org-order-name').textContent + ':' + li.querySelector('.group-dot').dataset.groupColor;
        });
      };
      assert.deepEqual(order(), ['1 Two:cyan', '*2 One:red']);
      assert.equal(menu().querySelector('.org-order-item.current').getAttribute('aria-current'), 'true');
      assert.equal(swatch('red').getAttribute('aria-pressed'), 'true');
      assert.equal(move(-1).disabled, false);
      assert.equal(move(1).disabled, true);
      assert.equal(menu().querySelector('.org-color[data-color="orange"]'), null);

      swatch('green').click();
      await waitFor(function () { return swatch('green').getAttribute('aria-pressed') === 'true'; });
      assert.deepEqual(posts.at(-1), { device: 'D', project: 'P', op: 'set_color', groupId: 'g1', color: 'green' });
      assert.ok(menu());
      assert.deepEqual(heads(), ['g:g2:cyan', 'g:g1:green']);
      assert.deepEqual(order(), ['1 Two:cyan', '*2 One:green']);

      move(-1).click();
      await waitFor(function () { return !move(1).disabled; });
      assert.deepEqual(posts.at(-1), { device: 'D', project: 'P', op: 'move_group', groupId: 'g1', offset: -1 });
      assert.equal(move(-1).disabled, true);
      assert.deepEqual(heads(), ['g:g1:green', 'g:g2:cyan']);
      assert.deepEqual(order(), ['*1 One:green', '2 Two:cyan']);

      failNext = new Error('Network down');
      move(1).click();
      await waitFor(function () { return menu().querySelector('.modal-error').textContent; });
      assert.equal(menu().querySelector('.modal-error').textContent, 'Network down');
      assert.equal(move(1).disabled, false);
      assert.equal(move(-1).disabled, true);
      assert.deepEqual(heads(), ['g:g1:green', 'g:g2:cyan']);
      assert.deepEqual(order(), ['*1 One:green', '2 Two:cyan']);
      menu().querySelector('.modal-actions .cancel').click();
      assert.equal(menu(), null);
    });

    await context.test('opening a Session marks it seen; back on the list its dot is gone', async () => {
      window.openSession(item('a'));
      await waitFor(function () { return step(1); });
      assert.deepEqual(seenIds(), ['a']);
      await openList();
      assert.equal(item('a').classList.contains('unread'), false);
      assert.equal(item('b').classList.contains('unread'), true);
      // Leaving the Session marked it seen again, so it finishing on screen leaves no dot.
      assert.deepEqual(seenIds(), ['a', 'a']);
    });

    await context.test('∧ / ∨ follow the list across groups and load the next page at the end', async () => {
      window.openSession(item('a'));
      await waitFor(function () { return step(1) && !step(1).disabled; });
      assert.equal(step(-1).disabled, true);
      const order = ['a'];
      for (var i = 0; i < 4; i++) {
        const from = state.appState.session;
        await window.goToAdjacentSession(1, step(1));
        await waitFor(function () { return state.appState.session !== from; });
        order.push(state.appState.session);
      }
      assert.deepEqual(order, ['a', 'b', 'c', 'm', 'n']);
      assert.ok(sessionRequests.some(function (p) { return p.cursor === 'p2'; }));
      await waitFor(function () { return step(1)?.disabled; });
      assert.equal(step(-1).disabled, false);
      assert.equal(state.appState.isAgent, false);
      await window.goToAdjacentSession(-1, step(-1));
      assert.equal(state.appState.session, 'm');
      assert.ok(seenIds().includes('b') && seenIds().includes('n'));
    });

    await context.test('collapsed groups are skipped', async () => {
      const org = await vite.ssrLoadModule('/js/session-org.js');
      org.setSectionOpen('D', 'P', 'g:g2', false);
      await openList();
      window.openSession(item('b'));
      await waitFor(function () { return step(1) && !step(1).disabled; });
      await window.goToAdjacentSession(1, step(1));
      assert.equal(state.appState.session, 'm');
      org.setSectionOpen('D', 'P', 'g:g2', true);
    });

    await context.test('a Session opened from Home loads its project list for ∧ / ∨', async () => {
      const before = sessionRequests.length;
      state.appState = { device: 'D', project: { hash: 'Q', name: 'Other' }, session: null, sessionPreview: '' };
      window.loadMessages('b', 'S b');
      assert.equal(step(1).disabled, true);
      await waitFor(function () { return !step(1).disabled; });
      assert.equal(sessionRequests.length, before + 1);
      assert.equal(sessionRequests.at(-1).project, 'Q');
      assert.equal(step(-1).disabled, false);
    });

    await context.test('the group button on the session page uses the group colour', async () => {
      await waitFor(function () { return document.querySelector('.session-group-button.has-group'); });
      assert.equal(document.querySelector('.session-group-button').dataset.groupColor, 'green');
    });

    await context.test('a Session newer than the loaded list fetches the list again for ∧ / ∨', async () => {
      state.appState = { device: 'D', project: { hash: 'P', name: 'Project' }, session: null, sessionPreview: '' };
      page1.unshift(row('z', 0.5));
      const before = sessionRequests.length;
      window.loadMessages('z', 'S z');
      await waitFor(function () { return step(-1) && !step(-1).disabled; });
      assert.ok(sessionRequests.slice(before).some(function (p) { return p.cursor === undefined; }));
      assert.equal(step(1).disabled, false);
      page1.shift();
    });

    await context.test('a new Session gets its group after the first send creates it', async () => {
      state.appState = { device: 'D', project: { hash: 'P', name: 'Project' }, session: '__new__', sessionPreview: '' };
      content.innerHTML = '<div class="new-session-group"></div>';
      const chip = function () { return content.querySelector('.new-session-group-button'); };
      await window.openNewSessionGroupPicker();
      assert.equal(picker().querySelector('.modal-title').textContent, 'Put the new session in');
      const none = picker().querySelector('.org-pick[data-group=""]');
      assert.equal(none.querySelector('.org-pick-current').textContent, '✓ Selected');
      assert.equal(picker().querySelector('.org-pick[data-group="g2"] .group-dot').dataset.groupColor, 'cyan');
      const count = posts.length;
      picker().querySelector('.org-pick[data-group="g2"]').click();
      await waitFor(function () { return !picker(); });
      assert.equal(chip().textContent.replace('▾', ''), 'Group: Two');
      assert.equal(chip().dataset.groupColor, 'cyan');
      assert.equal(posts.length, count, 'nothing is saved before the Session exists');
      window.applyNewSessionGroup('new1');
      await waitFor(function () { return posts.length > count; });
      assert.deepEqual(posts.at(-1), { device: 'D', project: 'P', op: 'move', groupId: 'g2', sessionIds: ['new1'] });

      await window.openNewSessionGroupPicker();
      const input = picker().querySelector('.org-new-group input');
      input.value = 'Later';
      input.dispatchEvent(new window.Event('input'));
      picker().querySelector('.org-new-group').dispatchEvent(new window.Event('submit', { cancelable: true }));
      await waitFor(function () { return !picker(); });
      assert.equal(chip().textContent.replace('▾', ''), 'Group: Later');
      assert.equal(org.groups.some(function (g) { return g.name === 'Later'; }), false, 'no empty group is created');
      failNext = new Error('Network down');
      window.applyNewSessionGroup('new2');
      await waitFor(function () { return document.querySelector('.toast'); });
      assert.deepEqual(posts.at(-1), { device: 'D', project: 'P', op: 'create_group', name: 'Later', sessionIds: ['new2'] });
      assert.equal(document.querySelector('.toast').textContent, 'Could not put the session in the group: Network down');
      window.applyNewSessionGroup('new3');
      assert.equal(posts.at(-1).sessionIds[0], 'new2', 'the choice is used once');
    });
  } finally {
    await vite.close();
    dom.window.close();
  }
});
