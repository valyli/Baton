import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createTestServer } from './helpers/vite.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');

async function waitFor(predicate, label = 'update') {
  for (let i = 0; i < 400; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('Timed out waiting for ' + label);
}

function userBubble(id, text) {
  return '<div class="msg msg-user" data-message-id="' + id + '"><div class="msg-text">' + text + '</div>'
    + '<div class="msg-meta">retry meta</div></div>';
}
function aiText(id, html) {
  return '<div class="tl-item assistant-text" data-message-id="' + id + '">' + html + '</div>';
}

test('session search page and find bar', async context => {
  const dom = new JSDOM('<!doctype html><body><div class="top-bar"></div><div id="breadcrumb"></div>'
    + '<div id="content"></div></body>', { url: 'https://baton.test/index.html', pretendToBeVisual: true });
  const window = dom.window;
  const document = window.document;
  window.Element.prototype.getBoundingClientRect = function () {
    return { top: 0, bottom: this.classList?.contains('top-bar') ? 48 : 0, left: 0, right: 800, width: 800, height: 0 };
  };
  const scrolls = [];
  window.Element.prototype.scrollTo = function (options) { scrolls.push({ id: this.id, ...options }); };
  Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true, writable: true });
  Object.assign(globalThis, {
    window, document, location: window.location,
    Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node, NodeFilter: window.NodeFilter,
    MutationObserver: window.MutationObserver, CSS: window.CSS,
    requestAnimationFrame: fn => setTimeout(fn, 0), cancelAnimationFrame: clearTimeout,
  });
  window.requestAnimationFrame = globalThis.requestAnimationFrame;
  window.cancelAnimationFrame = globalThis.cancelAnimationFrame;
  const sent = [];
  window.wsSendReliable = frame => sent.push(frame);
  window.connectWs = () => {};
  window.disconnectWs = () => sent.push({ disconnected: true });
  window.loadViewerLibs = async () => {};
  window.timeAgo = () => '2h ago';
  window.statusClass = status => (status === 'running' ? 'running' : 'stopped');
  window.statusLabel = status => (status === 'running' ? 'Running' : 'Done');
  const posts = [];
  window.api = async () => ({ devices: [
    { deviceName: 'mac', deviceDisplayName: 'MacBook', online: true },
    { deviceName: 'linux', online: true },
    { deviceName: 'pi', online: false },
  ] });
  window.apiPost = async (pathname, body) => {
    posts.push({ pathname, body });
    return { sessions: [{ deviceName: 'mac', projectHash: '-shop', sessionId: 's-new', preview: 'Fix payments', status: 'running' }] };
  };
  const loaded = [];
  const content = document.getElementById('content');
  let olderPages = [];
  window.loadMessages = (sessionId, title) => {
    loaded.push({ sessionId, title });
    state.appState.session = sessionId;
    content.innerHTML = '<div class="messages skeleton-messages"></div>';
  };
  window.loadOlderAndPrepend = async () => {
    const html = olderPages.shift();
    if (html) content.querySelector('.messages').insertAdjacentHTML('afterbegin', html);
    state.wsHasMore = olderPages.length > 0;
  };

  const vite = await createTestServer({
    root: path.join(ROOT, 'web'), logLevel: 'silent', appType: 'custom', server: { middlewareMode: true },
  });
  let state;
  try {
    ({ state } = await vite.ssrLoadModule('/js/state.js'));
    const rpc = await vite.ssrLoadModule('/js/session-search-rpc.js');
    const search = await vite.ssrLoadModule('/js/session-search.js');
    const { _test: find } = await vite.ssrLoadModule('/js/session-find.js');
    state.appState = { device: null, project: null, session: null };

    await context.test('the reply collector waits for every device the server named', () => {
      const updates = [];
      const request = rpc.sendSessionSearch({ query: 'retry' }, (req, final) => updates.push(final));
      assert.equal(sent.at(-1).action, 'session_search');
      assert.equal(sent.at(-1).requestId, request.id);
      rpc.handleSessionSearchMessage({ requestId: request.id, dispatch: true, devices: ['a', 'b'] });
      rpc.handleSessionSearchMessage({ requestId: request.id, device: 'a', ok: true, sequence: 1, chunkCount: 2, sessions: [{ sessionId: 'x2' }] });
      assert.equal(request.replies.get('a').done, false);
      rpc.handleSessionSearchMessage({ requestId: request.id, device: 'a', ok: true, sequence: 0, chunkCount: 2, total: 2, sessions: [{ sessionId: 'x1' }] });
      assert.deepEqual(request.replies.get('a').items.map(item => item.sessionId), ['x1', 'x2']);
      assert.equal(request.replies.get('a').total, 2);
      assert.equal(request.done, false);
      rpc.handleSessionSearchMessage({ requestId: request.id, device: 'b', ok: false, error: 'Device is offline.' });
      assert.equal(request.done, true);
      assert.equal(updates.at(-1), true);
      assert.equal(rpc.handleSessionSearchMessage({ requestId: request.id, device: 'b' }), false, 'finished requests ignore late frames');
      const refused = rpc.sendSessionSearch({ query: 'x' }, () => {});
      rpc.handleSessionSearchMessage({ requestId: refused.id, ok: false, error: 'Query is too long.' });
      assert.equal(refused.done, true);
      assert.equal(refused.error, 'Query is too long.');
    });

    await context.test('a search made before ws.js has loaded is sent once it has', async () => {
      const ready = window.wsSendReliable;
      let loaded;
      window.wsSendReliable = undefined;
      const libs = new Promise(resolve => { loaded = resolve; });
      window.loadViewerLibs = () => libs;
      try {
        const request = rpc.sendSessionSearch({ query: 'early' }, () => {});
        const cancelled = rpc.sendSessionSearch({ query: 'gone' }, () => {});
        rpc.cancelSessionSearch(cancelled);
        window.wsSendReliable = ready;
        loaded();
        await waitFor(() => sent.at(-1)?.requestId === request.id, 'queued search');
        assert.equal(sent.some(frame => frame.requestId === cancelled.id), false);
        rpc.cancelSessionSearch(request);
      } finally {
        window.wsSendReliable = ready;
        window.loadViewerLibs = async () => {};
      }
    });

    await context.test('tokens are matched case-insensitively, longest first, with regex characters escaped', () => {
      const pattern = rpc.tokenPattern('a.b  Retry retry');
      assert.equal('x RETRY a.b axb'.match(pattern).join(','), 'RETRY,a.b');
      assert.equal(search.highlightHtml('<b>retry</b>', rpc.tokenPattern('retry')),
        '&lt;b&gt;<mark class="session-search-mark">retry</mark>&lt;/b&gt;');
    });

    const page = () => document.getElementById('sessionSearchPage');
    const input = () => page().querySelector('input');
    const lastSearch = () => sent.filter(frame => frame.action === 'session_search').at(-1);

    await context.test('the page opens with the hint and searches as you type', async () => {
      window.openSessionSearch();
      assert.equal(page().hidden, false);
      assert.equal(state.sessionSearchOpen, true);
      assert.equal(page().style.top, '48px', 'below the top bar');
      assert.match(page().querySelector('.session-search-hint').textContent, /Tool output is not searched/);
      assert.equal(input().placeholder, 'Search what you or the AI said…');
      await waitFor(() => page().querySelectorAll('select option').length === 4, 'devices');
      assert.deepEqual([...page().querySelectorAll('select option')].map(option => option.textContent),
        ['Any device', 'MacBook', 'linux', 'pi (offline)']);
      input().value = '幂等键 retry';
      input().dispatchEvent(new window.Event('input'));
      await waitFor(() => lastSearch()?.query === '幂等键 retry', 'debounced search');
      assert.equal(lastSearch().role, '');
      assert.equal('device' in lastSearch(), false);
      assert.equal(page().querySelector('.session-search-summary').textContent, 'Searching…');
    });

    await context.test('answers from every device are merged newest first with notes', async () => {
      const { requestId } = lastSearch();
      rpc.handleSessionSearchMessage({ requestId, dispatch: true, devices: ['linux', 'mac'] });
      rpc.handleSessionSearchMessage({
        requestId, device: 'linux', ok: true, sequence: 0, chunkCount: 1, total: 1, indexing: { pending: 3, indexed: 10 },
        sessions: [{ sessionId: 's-old', runtime: 'claude', project: '-data', projectName: 'data', title: 'Nightly sync',
          lastActive: '2026-12-29T00:00:00Z', deleted: true, hitCount: 1,
          snippets: [{ id: 'm9', role: 'assistant', text: 'retry with 幂等键', before: true }] }],
      });
      assert.equal(page().querySelectorAll('.session-search-card').length, 1, 'shown before every device answered');
      rpc.handleSessionSearchMessage({
        requestId, device: 'mac', ok: true, sequence: 0, chunkCount: 1, total: 1,
        sessions: [{ sessionId: 's-new', runtime: 'claude', project: '-shop', projectName: 'shop', title: 'Index title',
          lastActive: '2026-12-30T00:00:00Z', hitCount: 5,
          snippets: [{ id: 'u1', role: 'user', text: '记一下幂等键 retry' }, { id: 'a1', role: 'assistant', text: 'retry 幂等键' }] }],
      });
      const cards = [...page().querySelectorAll('.session-search-card')];
      assert.equal(cards.length, 2);
      assert.equal(page().querySelector('.session-search-summary').textContent, '2 sessions · 6 matches · newest first');
      assert.equal(cards[0].querySelector('.session-search-meta').textContent, 'shop · MacBook · 5 matches');
      assert.deepEqual([...cards[0].querySelectorAll('.session-search-who')].map(node => node.textContent), ['You', 'AI']);
      assert.deepEqual([...cards[0].querySelectorAll('mark')].map(node => node.textContent), ['幂等键', 'retry', 'retry', '幂等键']);
      assert.equal(cards[0].querySelector('.session-search-more').textContent, '3 more matches in this session');
      assert.equal(cards[1].querySelector('.session-search-deleted').textContent, 'Transcript deleted');
      assert.match(cards[1].querySelector('.session-search-snippet').textContent, /^AI…retry/);
      const notes = page().querySelector('.session-search-notes').textContent;
      assert.match(notes, /Indexing sessions on linux — results may be incomplete\./);
      assert.match(notes, /Not searched \(offline\): pi/);
      await waitFor(() => cards[0].isConnected === false
        && page().querySelector('.session-search-title').textContent === 'Fix payments', 'session list title');
      assert.equal(posts[0].pathname, '/api/bridge/session-lookup');
      assert.equal(posts[0].body.sessions.length, 2);
      assert.equal(page().querySelector('.badge').textContent, 'Running');
    });

    await context.test('filters go into the next search', async () => {
      page().querySelector('[data-role="user"]').click();
      assert.equal(lastSearch().role, 'user');
      assert.equal(page().querySelector('[data-role="user"]').getAttribute('aria-pressed'), 'true');
      const select = page().querySelector('select');
      select.value = 'mac';
      select.dispatchEvent(new window.Event('change'));
      assert.equal(lastSearch().device, 'mac');
      rpc.handleSessionSearchMessage({ requestId: lastSearch().requestId, dispatch: true, devices: [] });
      assert.match(page().querySelector('.session-search-notes').textContent, /MacBook is offline\./);
      assert.equal(page().querySelector('.session-search-summary').textContent, 'No matches');
      select.value = '';
      select.dispatchEvent(new window.Event('change'));
      page().querySelector('[data-role=""]').click();
      const { requestId } = lastSearch();
      rpc.handleSessionSearchMessage({ requestId, dispatch: true, devices: ['linux', 'mac'] });
      rpc.handleSessionSearchMessage({ requestId, device: 'linux', ok: false, error: 'Bridge update needed.', outdated: true });
      rpc.handleSessionSearchMessage({ requestId, device: 'mac', ok: true, sequence: 0, chunkCount: 1, total: 0, sessions: [] });
      assert.match(page().querySelector('.session-search-notes').textContent, /Update Bridge to search linux/);
      assert.doesNotMatch(page().querySelector('.session-search-notes').textContent, /Search failed/);
      page().querySelector('[data-role=""]').click();
    });

    await context.test('opening a snippet loads the session and the find bar jumps to that message', async () => {
      const { requestId } = lastSearch();
      rpc.handleSessionSearchMessage({ requestId, dispatch: true, devices: ['mac'] });
      rpc.handleSessionSearchMessage({
        requestId, device: 'mac', ok: true, sequence: 0, chunkCount: 1, total: 1,
        sessions: [{ sessionId: 's-new', runtime: 'claude', project: '-shop', projectName: 'shop', title: 'Index title',
          lastActive: '2026-12-30T00:00:00Z', hitCount: 3,
          snippets: [{ id: 'old1', role: 'user', text: '幂等键 retry old' }, { id: 'a1', role: 'assistant', text: 'retry 幂等键' }] }],
      });
      page().querySelectorAll('.session-search-snippet')[0].click();
      assert.equal(page().hidden, true);
      assert.equal(sent.some(frame => frame.disconnected), false, 'keeps the socket for the session');
      assert.deepEqual(loaded.at(-1), { sessionId: 's-new', title: 'Fix payments' });
      assert.equal(state.appState.device, 'mac');
      assert.deepEqual(state.appState.project, { hash: '-shop', name: 'shop' });
      const bar = document.getElementById('sessionFindBar');
      assert.equal(bar.hidden, false);
      assert.equal(bar.querySelector('.session-find-count').textContent, 'Searching…');
      await waitFor(() => lastSearch().sessionId === 's-new', 'session search');
      assert.equal(lastSearch().device, 'mac');

      olderPages = [userBubble('old1', 'Earlier: 幂等键 and <b>retry</b> rules')];
      state.wsHasMore = true;
      content.innerHTML = '<div class="messages">' + userBubble('u1', '记一下 幂等键 retry') + aiText('a1', '<p>Retry the 幂等键 step</p><pre><button>retry</button></pre>') + '</div>';
      rpc.handleSessionSearchMessage({ requestId: lastSearch().requestId, dispatch: true, devices: ['mac'] });
      rpc.handleSessionSearchMessage({
        requestId: lastSearch().requestId, device: 'mac', ok: true, sequence: 0, chunkCount: 1, sessionId: 's-new',
        hits: [{ id: 'old1', role: 'user' }, { id: 'u1', role: 'user' }, { id: 'a1', role: 'assistant' }],
      });
      await waitFor(() => bar.querySelector('.session-find-count').textContent === '1 / 3', 'first hit');
      const old = content.querySelector('[data-message-id="old1"]');
      assert.ok(old, 'older page loaded');
      await waitFor(() => old.classList.contains('session-find-current'), 'outline');
      assert.deepEqual([...old.querySelectorAll('mark')].map(node => node.textContent), ['幂等键', 'retry']);
      assert.equal(old.querySelector('.msg-meta mark'), null, 'meta line is not marked');
      assert.equal(state.stickBottom, false);
      assert.equal(scrolls.at(-1).id, 'content');
    });

    await context.test('∧ ∨ walk the matches and wrap around', async () => {
      const bar = document.getElementById('sessionFindBar');
      bar.querySelector('.session-find-next').click();
      await waitFor(() => bar.querySelector('.session-find-count').textContent === '2 / 3');
      await waitFor(() => content.querySelector('[data-message-id="u1"]').classList.contains('session-find-current'));
      assert.equal(content.querySelector('[data-message-id="old1"]').classList.contains('session-find-current'), false);
      bar.querySelector('.session-find-next').click();
      await waitFor(() => bar.querySelector('.session-find-count').textContent === '3 / 3');
      const ai = content.querySelector('[data-message-id="a1"]');
      await waitFor(() => ai.querySelectorAll('mark').length === 2);
      assert.equal(ai.querySelector('button mark'), null, 'buttons are not marked');
      bar.querySelector('.session-find-next').click();
      await waitFor(() => bar.querySelector('.session-find-count').textContent === '1 / 3');
      bar.querySelector('.session-find-prev').click();
      await waitFor(() => bar.querySelector('.session-find-count').textContent === '3 / 3');
    });

    await context.test('a re-render keeps the marks; closing removes them', async () => {
      const bar = document.getElementById('sessionFindBar');
      content.querySelector('.messages').insertAdjacentHTML('beforeend', userBubble('u2', 'new retry 幂等键 message'));
      content.querySelector('[data-message-id="u1"] .msg-text').textContent = '记一下 幂等键 retry';
      await waitFor(() => content.querySelectorAll('[data-message-id="u1"] mark').length === 2, 'remarked');
      assert.equal(content.querySelector('[data-message-id="u2"] mark'), null, 'only the listed messages');
      bar.querySelector('.session-find-close').click();
      assert.equal(bar.hidden, true);
      assert.equal(content.querySelectorAll('mark').length, 0);
      assert.equal(content.querySelector('.session-find-current'), null);
      assert.equal(content.querySelector('[data-message-id="old1"] .msg-text').textContent, 'Earlier: 幂等键 and retry rules');
    });

    await context.test('Back from the opened session restores the results', () => {
      assert.equal(window.takeSessionSearchReturn(), true);
      window.openSessionSearch({ restore: true });
      assert.equal(page().hidden, false);
      assert.equal(input().value, '幂等键 retry');
      assert.equal(page().querySelectorAll('.session-search-card').length, 1);
      assert.equal(window.takeSessionSearchReturn(), false, 'only once');
      window.closeSessionSearch();
      assert.equal(page().hidden, true);
      assert.equal(state.sessionSearchOpen, false);
    });

    await context.test('another thread of the opened session keeps Back to the results and ends the bar', async () => {
      window.openSessionSearch({ restore: true });
      page().querySelector('.session-search-snippet').click();
      const bar = document.getElementById('sessionFindBar');
      assert.equal(bar.hidden, false);
      window.deactivateSessionSearch({ rootSessionId: 's-new' });
      state.activeThreadId = 'agent-thread';
      content.querySelector('.messages').insertAdjacentHTML('beforeend', '<div></div>');
      await waitFor(() => bar.hidden, 'ends in the thread');
      assert.equal(window.takeSessionSearchReturn(), true);
      state.activeThreadId = null;
      window.openSessionSearch({ restore: true });
      page().querySelector('.session-search-snippet').click();
      window.deactivateSessionSearch({ rootSessionId: 's-elsewhere' });
      assert.equal(window.takeSessionSearchReturn(), false);
    });

    await context.test('without the Bridge the bar finds what is on the page', async () => {
      content.innerHTML = '<div class="messages">' + userBubble('p1', 'deploy now') + aiText('p2', '<p>Deploy done</p>')
        + userBubble('p3', 'other') + '</div>';
      state.appState.session = 's-other';
      window.startSessionFind({ query: 'deploy', role: '', device: 'pi', sessionId: 's-other' });
      await waitFor(() => lastSearch().sessionId === 's-other');
      rpc.handleSessionSearchMessage({ requestId: lastSearch().requestId, dispatch: true, devices: [] });
      const bar = document.getElementById('sessionFindBar');
      await waitFor(() => bar.querySelector('.session-find-count').textContent === '2 / 2', 'page hits');
      assert.deepEqual(find.current().hits, ['p1', 'p2']);
      state.appState.session = 'elsewhere';
      content.querySelector('.messages').insertAdjacentHTML('beforeend', '<div></div>');
      await waitFor(() => bar.hidden, 'ends when the session changes');
    });

    await context.test('Ctrl+K toggles the page, except while typing or in a dialog', () => {
      document.body.insertAdjacentHTML('beforeend', '<div class="modal-overlay" id="testModal" style="display:none"></div><textarea></textarea>');
      document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'k', ctrlKey: true }));
      assert.equal(page().hidden, false);
      document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
      assert.equal(page().hidden, true, 'a hidden dialog does not hold Escape');
      document.querySelector('textarea').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
      assert.equal(page().hidden, true);
      document.getElementById('testModal').style.display = 'flex';
      document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'k', metaKey: true }));
      assert.equal(page().hidden, true);
    });
  } finally {
    await vite.close();
    dom.window.close();
  }
});
