import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createTestServer } from './helpers/vite.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');

async function waitFor(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('Timed out waiting for update');
}

function bubble(id, text, { context = false, ts = '2026-12-18T01:00:00.000Z' } = {}) {
  return '<div class="msg msg-user' + (context ? ' agent-context' : '') + '" data-message-actions data-message-id="' + id + '"'
    + ' data-ts="' + ts + '"><div class="msg-text">' + text + '</div></div>';
}
const reply = '<div class="msg msg-assistant"><div class="msg-text">Done.</div></div>';

test('the last-message float follows what is on screen and jumps to the message', async context => {
  const dom = new JSDOM('<!doctype html><body><div id="breadcrumb"></div><div id="content"></div></body>',
    { url: 'https://baton.test/index.html', pretendToBeVisual: true });
  const window = dom.window;
  const document = window.document;
  const rects = new Map();
  const box = (top, height, left = 0, width = 800) => ({ top, bottom: top + height, height, left, right: left + width, width });
  window.Element.prototype.getBoundingClientRect = function () {
    return rects.get(this.id || this.dataset.messageId || this.className) || box(0, 0);
  };
  const scrolls = [];
  window.Element.prototype.scrollTo = function (options) { scrolls.push(options); };
  Object.assign(globalThis, {
    window, document, navigator: window.navigator, location: window.location,
    Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node,
    MutationObserver: window.MutationObserver,
    requestAnimationFrame: fn => setTimeout(fn, 0), cancelAnimationFrame: clearTimeout,
  });
  window.requestAnimationFrame = globalThis.requestAnimationFrame;
  window.timeAgo = () => '5m ago';
  const calls = [];
  let pages = [];
  window.api = async (pathname, params) => { calls.push({ pathname, ...params }); return pages.shift(); };
  const rendered = [];
  window.renderMessages = messages => {
    rendered.push(messages.length);
    return messages.map(m => m.type === 'user' ? (m.toolResult ? '' : bubble(m.id, m.text, m.timestamp ? { ts: m.timestamp } : {})) : reply).join('');
  };
  const content = document.getElementById('content');
  rects.set('content', box(60, 600, 100, 800));
  // .messages fills #content except its 15px scrollbar.
  rects.set('messages', box(60, 600, 100, 785));

  const vite = await createTestServer({
    root: path.join(ROOT, 'web'), logLevel: 'silent', appType: 'custom', server: { middlewareMode: true },
  });
  try {
    const { state } = await vite.ssrLoadModule('/js/state.js');
    const { _test } = await vite.ssrLoadModule('/js/last-prompt.js');
    await vite.ssrLoadModule('/js/components/message.js');
    const float = () => document.getElementById('last-prompt-float');
    const shown = () => !!float() && !float().hidden;
    const column = messages => { messages.style.padding = '8px 12px'; };
    new window.MutationObserver(() => content.querySelectorAll('.messages').forEach(column)).observe(content, { childList: true });
    const page = html => {
      content.innerHTML = '<div class="messages">' + html + '</div>';
      column(content.querySelector('.messages'));
      _test.reset(); _test.update();
    };
    state.appState = { session: 's1', runtime: 'claude' };
    state.activeThreadId = null;
    state.rootSessionId = null;

    await context.test('shows the last real user message once it is off screen', () => {
      rects.set('u1', box(-900, 80));
      rects.set('u2', box(-400, 80));
      page(bubble('u1', 'First ask') + reply + bubble('u2', 'Add  the\n  retry <b>button</b>') + reply
        + bubble('ctx', 'Agent context prompt', { context: true }) + bubble('empty', '   '));
      assert.equal(shown(), true);
      assert.equal(float().querySelector('.last-prompt-label').textContent, 'Your last message');
      assert.equal(float().querySelector('.last-prompt-text').textContent, 'Add the retry button');
      assert.equal(float().querySelector('.last-prompt-time').textContent, '5m ago');
      assert.equal(float().style.top, '68px');
      assert.equal(float().style.left, '112px');
      assert.equal(float().style.width, '761px', 'as wide as a user bubble, clear of the scrollbar');
      assert.equal(float().tagName, 'BUTTON');
    });

    await context.test('skips user-role messages the user did not type', () => {
      page(bubble('u1', 'First ask') + reply + bubble('u2', 'Add  the\n  retry <b>button</b>') + reply
        + bubble('cs', 'This session is being continued from a previous conversation that ran out of context. Summary…') + reply
        + bubble('sn', '[SYSTEM NOTIFICATION - NOT USER INPUT] background task finished')
        + bubble('xs', '&lt;cross-session-message from="uds:peer"&gt;hi&lt;/cross-session-message&gt;') + reply);
      assert.equal(float().querySelector('.last-prompt-text').textContent, 'Add the retry button');
    });

    await context.test('skips a message still being sent (hidden) and shows it once it appears', async () => {
      rects.set('u3', box(-200, 80));
      content.querySelector('.messages').insertAdjacentHTML('beforeend',
        '<div class="msg-user" data-message-actions hidden data-message-id="u3" data-pending="1"><div class="msg-text">Pending ask</div></div>');
      _test.update();
      assert.equal(float().querySelector('.last-prompt-text').textContent, 'Add the retry button');
      content.querySelector('[data-message-id="u3"]').hidden = false;
      await waitFor(() => float().querySelector('.last-prompt-text').textContent === 'Pending ask');
      content.querySelector('[data-message-id="u3"]').remove();
      await waitFor(() => float().querySelector('.last-prompt-text').textContent === 'Add the retry button');
    });

    await context.test('hides in a subagent thread and stays put during the edge swipe', async () => {
      Object.assign(state, { rootSessionId: 's1', activeThreadId: 'agent-1' });
      _test.update();
      assert.equal(shown(), false);
      Object.assign(state, { activeThreadId: 's1' });
      _test.update();
      assert.equal(shown(), true);
      document.body.classList.add('edge-back-active');
      rects.set('content', box(60, 600, 300, 800));
      _test.update();
      assert.equal(float().style.left, '112px', 'not moved again while #content is being dragged');
      document.body.classList.remove('edge-back-active');
      rects.set('content', box(60, 600, 100, 800));
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(float().style.left, '112px');
      Object.assign(state, { rootSessionId: null, activeThreadId: null });
    });

    await context.test('hides while enough of the message is on screen and comes back once it leaves', () => {
      rects.set('u2', box(40, 200)); // 180px of 200 on screen
      _test.update();
      assert.equal(shown(), false);
      rects.set('u2', box(-110, 200)); // 30px below the top edge: not enough to read
      _test.update();
      assert.equal(shown(), true);
      rects.set('u2', box(-100, 200)); // 40px showing
      _test.update();
      assert.equal(shown(), false);
      rects.set('u2', box(640, 20)); // a short message that fits completely
      _test.update();
      assert.equal(shown(), false);
      rects.set('u2', box(700, 80)); // below the fold
      _test.update();
      assert.equal(shown(), true);
    });

    await context.test('tapping scrolls to the message and highlights it', async () => {
      state.stickBottom = true;
      content.scrollTop = 0;
      rects.set('u2', box(700, 80));
      float().click();
      assert.equal(state.stickBottom, false);
      assert.deepEqual(scrolls.at(-1), { top: 700 - 60 - 12, behavior: 'smooth' });
      assert.ok(content.querySelector('[data-message-id="u2"]').classList.contains('last-prompt-target'));
    });

    await context.test('hides off the session page, on a new session and before messages load', () => {
      state.appState = { session: '__new__', runtime: 'claude' };
      _test.update();
      assert.equal(shown(), false);
      state.appState = { session: null };
      _test.update();
      assert.equal(shown(), false);
      state.appState = { session: 's1', runtime: 'claude' };
      content.innerHTML = '<div class="skeleton"></div>';
      _test.update();
      assert.equal(shown(), false);
      page(reply);
      state.wsHasMore = false;
      _test.update();
      assert.equal(shown(), false, 'nothing older to look in');
    });

    await context.test('reads older pages without loading them when the loaded ones hold no user message', async () => {
      Object.assign(state, { wsHasMore: true, wsOldestTimestamp: 't3', wsSessionId: 's1' });
      pages = [
        { messages: [{ type: 'assistant' }], hasMore: true, oldestTimestamp: '2026-12-18T00:30:00.000Z' },
        { messages: [{ type: 'user', id: 'old', text: 'Ship the fix', timestamp: '2026-12-18T00:00:00.000Z' }, { type: 'assistant' },
          { type: 'user', toolResult: true }, { type: 'assistant' }], hasMore: true, oldestTimestamp: 't1' },
      ];
      calls.length = 0;
      rendered.length = 0;
      page(reply + reply);
      await waitFor(shown);
      assert.deepEqual(calls, [
        { pathname: '/api/bridge/messages', session: 's1', before: 't3', limit: 200 },
        { pathname: '/api/bridge/messages', session: 's1', before: '2026-12-18T00:30:00.000Z', limit: 200 },
      ]);
      assert.deepEqual(rendered, [1, 1], 'only the user rows of a page are rendered, newest first');
      assert.equal(float().querySelector('.last-prompt-text').textContent, 'Ship the fix');
      assert.equal(float().querySelector('.last-prompt-time').textContent, '5m ago');
      assert.equal(content.querySelector('[data-message-id="old"]'), null, 'the conversation is untouched');
      assert.equal(state.wsOldestTimestamp, 't3');
      _test.update();
      assert.equal(calls.length, 2, 'one lookup per Session');
      state.wsOldestTimestamp = '2026-12-18T00:10:00.000Z';
      _test.update();
      assert.equal(calls.length, 2, 'loading pages that still end above the message keeps the result');
      state.wsOldestTimestamp = 't3';
    });

    await context.test('tapping a message on an older page loads pages until it is there', async () => {
      let loads = 0;
      window.loadOlderAndPrepend = async () => {
        loads++;
        const messages = content.querySelector('.messages');
        messages.insertAdjacentHTML('afterbegin', loads === 2 ? bubble('old', 'Ship the fix') : reply);
      };
      rects.set('old', box(-2000, 80));
      state.wsLoadingOlder = true;
      float().click();
      await new Promise(resolve => setTimeout(resolve, 150));
      assert.equal(loads, 0, 'waits for the page the scroll handler is loading');
      state.wsLoadingOlder = false;
      assert.equal(float().getAttribute('aria-busy'), 'true');
      await waitFor(() => !float().hasAttribute('aria-busy'));
      assert.equal(loads, 2);
      assert.deepEqual(scrolls.at(-1), { top: -2000 - 60 - 12, behavior: 'smooth' });
      assert.ok(content.querySelector('[data-message-id="old"]').classList.contains('last-prompt-target'));
    });

    await context.test('another Session looks again from its own oldest page', async () => {
      pages = [{ messages: [{ type: 'user', id: 'x', text: 'Other ask' }], hasMore: false }];
      calls.length = 0;
      Object.assign(state, { appState: { session: 's2', runtime: 'claude' }, wsSessionId: 's2', wsOldestTimestamp: 't9' });
      content.innerHTML = '<div class="messages">' + reply + '</div>';
      _test.update();
      await waitFor(() => float().querySelector('.last-prompt-text').textContent === 'Other ask');
      assert.deepEqual(calls, [{ pathname: '/api/bridge/messages', session: 's2', before: 't9', limit: 200 }]);
    });

    await context.test('a reset history or a failed read shows nothing', async () => {
      pages = [{ historyReset: true }];
      page(reply);
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(shown(), false);
      window.api = async () => { throw new Error('offline'); };
      page(reply);
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(shown(), false);
    });
  } finally {
    await vite.close();
    dom.window.close();
  }
});
