// Session page find bar, opened from a search result (session-search.js): "Search: X 1 / N ∧ ∨ ✕".
// The Bridge lists which messages of the session match; the bar loads older pages until the
// one asked for is in the conversation, marks the words and outlines the current message.
import { state } from './state.js';
import { layoutPixels } from './page-zoom.js';
import { cancelSessionSearch, searchTokens, sendSessionSearch, tokenPattern } from './session-search-rpc.js';

const READY_WAIT_MS = 15_000;
const OLDER_PAGES = 50;
const OLDER_WAIT_MS = 30_000;
const MESSAGE_NODES = '.msg-user[data-message-id], .tl-item.assistant-text[data-message-id]';
const SKIP = 'button, svg, .katex, .mermaid, .msg-meta, .copy-btn, mark.session-find-mark';
const UP_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"'
  + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 15l6-6 6 6"/></svg>';
const DOWN_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"'
  + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';
const CLOSE_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"'
  + ' stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';

let bar = null;
let find = null; // { query, role, device, sessionId, hits, index, pattern, tokens, request, busy, missing, generation }
let frame = 0;
let observer = null;

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

function ensureBar() {
  if (bar) return bar;
  bar = document.createElement('div');
  bar.id = 'sessionFindBar';
  bar.className = 'session-find-bar';
  bar.setAttribute('role', 'search');
  bar.hidden = true;
  bar.innerHTML = '<span class="session-find-label"></span><span class="session-find-count" aria-live="polite"></span>'
    + '<button type="button" class="session-find-prev" aria-label="Previous match" title="Previous match">' + UP_ICON + '</button>'
    + '<button type="button" class="session-find-next" aria-label="Next match" title="Next match">' + DOWN_ICON + '</button>'
    + '<button type="button" class="session-find-close" aria-label="Close search" title="Close">' + CLOSE_ICON + '</button>';
  bar.querySelector('.session-find-prev').addEventListener('click', () => step(-1));
  bar.querySelector('.session-find-next').addEventListener('click', () => step(1));
  bar.querySelector('.session-find-close').addEventListener('click', () => endSessionFind());
  document.body.appendChild(bar);
  return bar;
}

function selectorFor(id) {
  const value = window.CSS?.escape ? CSS.escape(id) : String(id).replace(/["\\]/g, '\\$&');
  return '.msg-user[data-message-id="' + value + '"], .tl-item.assistant-text[data-message-id="' + value + '"]';
}

function textRoot(node) {
  return node.classList.contains('msg-user') ? node.querySelector('.msg-text') : node;
}

function nodesFor(content, id) {
  return [...content.querySelectorAll(selectorFor(id))].filter(node => !node.closest('.skeleton-messages'));
}

function ready(content) {
  return !!content.querySelector('.messages:not(.skeleton-messages)');
}

function render() {
  if (!bar || !find) return;
  bar.querySelector('.session-find-label').innerHTML = 'Search: <b></b>';
  bar.querySelector('.session-find-label b').textContent = find.query;
  const count = bar.querySelector('.session-find-count');
  if (find.hits === null) count.textContent = 'Searching…';
  else if (!find.hits.length) count.textContent = 'No matches';
  else count.textContent = (find.index + 1) + ' / ' + find.hits.length + (find.missing ? ' · not loaded' : '');
  const none = !find.hits || find.hits.length < 2;
  bar.querySelector('.session-find-prev').disabled = none;
  bar.querySelector('.session-find-next').disabled = none;
  bar.toggleAttribute('aria-busy', !!find.busy);
}

function place() {
  const content = document.getElementById('content');
  const messages = content?.querySelector('.messages');
  if (!bar || bar.hidden || !messages) return;
  const box = content.getBoundingClientRect();
  const column = messages.getBoundingClientRect();
  const style = window.getComputedStyle(messages);
  const padLeft = parseFloat(style.paddingLeft) || 0;
  const padRight = parseFloat(style.paddingRight) || 0;
  bar.style.top = (layoutPixels(box.top) + 8) + 'px';
  bar.style.left = (layoutPixels(column.left) + padLeft) + 'px';
  bar.style.width = Math.max(0, layoutPixels(column.width) - padLeft - padRight) + 'px';
  document.body.style.setProperty('--session-find-space', (layoutPixels(bar.getBoundingClientRect().height) + 8) + 'px');
}

function markNode(node) {
  const root = textRoot(node);
  if (!root || !find.pattern) return;
  const marks = root.querySelectorAll('mark.session-find-mark').length;
  if (root.dataset.sessionFind === find.query + '\n' + marks) return;
  unmarkNode(root);
  let count = 0;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: text => (text.parentElement?.closest(SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const texts = [];
  for (let text = walker.nextNode(); text; text = walker.nextNode()) texts.push(text);
  for (const text of texts) {
    const value = text.nodeValue;
    find.pattern.lastIndex = 0;
    if (!find.pattern.test(value)) continue;
    find.pattern.lastIndex = 0;
    const parts = document.createDocumentFragment();
    let last = 0;
    for (let match; (match = find.pattern.exec(value));) {
      if (!match[0]) { find.pattern.lastIndex++; continue; }
      if (match.index > last) parts.appendChild(document.createTextNode(value.slice(last, match.index)));
      const mark = document.createElement('mark');
      mark.className = 'session-find-mark';
      mark.textContent = match[0];
      parts.appendChild(mark);
      count++;
      last = match.index + match[0].length;
    }
    if (last < value.length) parts.appendChild(document.createTextNode(value.slice(last)));
    text.replaceWith(parts);
  }
  root.dataset.sessionFind = find.query + '\n' + count;
}

function unmarkNode(root) {
  for (const mark of root.querySelectorAll('mark.session-find-mark')) {
    mark.replaceWith(document.createTextNode(mark.textContent));
  }
  root.normalize();
  delete root.dataset.sessionFind;
}

function onSession(mine) {
  return state.appState.session === mine.sessionId
    && (!state.activeThreadId || state.activeThreadId === mine.sessionId);
}

function markAll() {
  frame = 0;
  if (!find) return;
  if (!onSession(find)) { endSessionFind(); return; }
  const content = document.getElementById('content');
  if (!content) return;
  place();
  if (!find.hits?.length) return;
  observer?.disconnect();
  try {
    const hits = new Set(find.hits);
    const currentId = find.hits[find.index];
    for (const node of content.querySelectorAll(MESSAGE_NODES)) {
      const id = node.dataset.messageId;
      if (!hits.has(id) || node.closest('.skeleton-messages')) continue;
      markNode(node);
      node.classList.toggle('session-find-current', id === currentId);
    }
    for (const node of content.querySelectorAll('.session-find-current')) {
      if (node.dataset.messageId !== currentId) node.classList.remove('session-find-current');
    }
  } finally {
    observe();
  }
}

function schedule() {
  if (!frame) frame = requestAnimationFrame(markAll);
}

function observe() {
  const content = document.getElementById('content');
  if (!observer) observer = new MutationObserver(schedule);
  if (content) observer.observe(content, { childList: true, subtree: true, characterData: true });
}

function expand(node) {
  const text = node.querySelector('.msg-text.clamped');
  if (text) { text.classList.remove('clamped'); text.classList.add('expanded'); }
}

function scrollTo(content, node) {
  state.stickBottom = false;
  const offset = bar && !bar.hidden ? layoutPixels(bar.getBoundingClientRect().bottom - content.getBoundingClientRect().top) + 12 : 12;
  const first = node.querySelector('mark.session-find-mark');
  const anchor = first && first.getBoundingClientRect().top - node.getBoundingClientRect().top > content.clientHeight / 2
    ? first : node;
  const top = anchor.getBoundingClientRect().top - content.getBoundingClientRect().top;
  content.scrollTo({ top: Math.max(0, content.scrollTop + layoutPixels(top) - offset), behavior: 'auto' });
}

// Waits for the conversation, then loads older pages until the message is there.
async function show(index) {
  if (!find || !find.hits?.length) return;
  const mine = find;
  const generation = ++mine.generation;
  mine.index = (index + mine.hits.length) % mine.hits.length;
  mine.busy = true;
  mine.missing = false;
  render();
  const id = mine.hits[mine.index];
  const content = document.getElementById('content');
  try {
    const readyBy = Date.now() + READY_WAIT_MS;
    while (content && !ready(content) && Date.now() < readyBy) {
      if (find !== mine || mine.generation !== generation) return;
      await pause(100);
    }
    const giveUp = Date.now() + OLDER_WAIT_MS;
    for (let loads = 0; content && Date.now() < giveUp;) {
      if (find !== mine || mine.generation !== generation || !onSession(mine)) return;
      if (state.wsLoadingOlder) { await pause(100); continue; }
      const nodes = nodesFor(content, id);
      if (nodes.length) {
        nodes.forEach(expand);
        markAll();
        scrollTo(content, nodes[0]);
        return;
      }
      if (!state.wsHasMore || loads >= OLDER_PAGES) break;
      loads++;
      await window.loadOlderAndPrepend();
    }
    mine.missing = true;
  } finally {
    if (find === mine && mine.generation === generation) {
      mine.busy = false;
      render();
    }
  }
}

function step(delta) {
  if (!find?.hits?.length) return;
  void show(find.index + delta);
}

// Without the Bridge (offline, older version) the bar still finds what is on the page.
function hitsOnPage(mine) {
  const content = document.getElementById('content');
  if (!content) return [];
  const selector = mine.role === 'user' ? '.msg-user[data-message-id]'
    : mine.role === 'assistant' ? '.tl-item.assistant-text[data-message-id]'
      : MESSAGE_NODES;
  const ids = [];
  for (const node of content.querySelectorAll(selector)) {
    const root = textRoot(node);
    const text = (root?.textContent || '').toLowerCase();
    const id = node.dataset.messageId;
    if (id && !ids.includes(id) && mine.tokens.every(token => text.includes(token))) ids.push(id);
  }
  return ids;
}

function received(mine, request) {
  if (find !== mine) return;
  mine.request = null;
  const reply = request.replies.get(mine.device);
  let hits = reply && reply.done && !reply.error ? reply.items.map(hit => hit.id).filter(Boolean) : null;
  if (!hits || (!hits.length && reply?.indexing)) hits = hitsOnPage(mine);
  if (mine.targetId && !hits.includes(mine.targetId)) hits.push(mine.targetId);
  mine.hits = hits;
  const at = hits.indexOf(mine.targetId);
  render();
  if (hits.length) void show(at >= 0 ? at : hits.length - 1);
}

export function startSessionFind({ query, role = '', device, sessionId, targetId = '' }) {
  endSessionFind();
  const tokens = searchTokens(query);
  if (!tokens.length || !sessionId) return;
  find = {
    query, role, device, sessionId, targetId, tokens,
    pattern: tokenPattern(query), hits: null, index: 0, request: null, busy: false, missing: false, generation: 0,
  };
  const mine = find;
  ensureBar().hidden = false;
  document.body.classList.add('session-find-open');
  render();
  observe();
  window.addEventListener('resize', schedule);
  schedule();
  void window.loadViewerLibs().then(() => {
    if (find !== mine) return;
    window.connectWs?.();
    mine.request = sendSessionSearch({ query, role, device, sessionId }, (request, final) => {
      if (final) received(mine, request);
    });
  });
}

export function endSessionFind() {
  if (!find) return;
  cancelSessionSearch(find.request);
  find = null;
  if (frame) cancelAnimationFrame(frame);
  frame = 0;
  observer?.disconnect();
  window.removeEventListener('resize', schedule);
  if (bar) bar.hidden = true;
  const content = document.getElementById('content');
  const space = parseFloat(document.body.style.getPropertyValue('--session-find-space')) || 0;
  document.body.classList.remove('session-find-open');
  if (content && content.scrollTop > space) content.scrollTop -= space;
  for (const root of document.querySelectorAll('[data-session-find]')) unmarkNode(root);
  for (const node of document.querySelectorAll('.session-find-current')) node.classList.remove('session-find-current');
}

export function sessionFindActive() {
  return !!find;
}

Object.assign(window, { startSessionFind, endSessionFind });

export const _test = { markAll, show, step, hitsOnPage, current: () => find };
