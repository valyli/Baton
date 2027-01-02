// Session page: a float at the top of the conversation with the last message the user sent.
// It hides while that message is on screen and comes back once it scrolls away; tapping it
// scrolls to the message. When the loaded pages hold no user message (long agent runs),
// older pages are read without touching the message state to find it.
import { state } from './state.js';
import { layoutPixels } from './page-zoom.js';

const USER_BUBBLE = '.msg-user[data-message-actions]:not(.agent-context)';
const MIN_VISIBLE_PX = 40;
const LOOKBACK_PAGES = 5;
const PAGE_SIZE = 200;
const JUMP_PAGES = 10;
const JUMP_WAIT_MS = 30_000;
const RETRY_MS = 30_000;
const HIGHLIGHT_MS = 1600;

let float = null;
let frame = 0;
let dirty = true; // the conversation changed since lastBubble was read
let bubble = null;
let lookup = null; // { sessionId, before, result: { messageId, text, ts } | null, pending, retryAt }
let current = null; // what the float shows: { sessionId, messageId, node, text, ts }
let written = '';

function rootSessionPage() {
  const session = state.appState && state.appState.session;
  if (!session || session === '__new__') return false;
  return !state.activeThreadId || !state.rootSessionId || state.activeThreadId === state.rootSessionId;
}

function bubbleText(node) {
  const text = node.querySelector('.msg-text');
  return text ? text.textContent.replace(/\s+/g, ' ').trim() : '';
}

// Only what the user typed: hooks, background tasks and other sessions also post user messages.
function isUserBubble(node) {
  if (!node.matches(USER_BUBBLE) || node.hidden) return false;
  const text = bubbleText(node);
  return !!text && !window.isInjectedUserText?.(text);
}

// User bubbles are children of .messages; walk back from the newest.
function lastBubble(root) {
  const messages = root.querySelector('.messages');
  for (let node = messages && messages.lastElementChild; node; node = node.previousElementSibling) {
    if (isUserBubble(node)) return node;
  }
  return null;
}

function visibleEnough(node, content) {
  const box = content.getBoundingClientRect();
  const rect = node.getBoundingClientRect();
  const shown = Math.min(rect.bottom, box.bottom) - Math.max(rect.top, box.top);
  return shown >= Math.min(MIN_VISIBLE_PX, rect.height);
}

function relativeTime(ts) {
  const at = Date.parse(ts);
  if (!at) return '';
  return typeof window.timeAgo === 'function' ? window.timeAgo(ts) : new Date(at).toLocaleTimeString();
}

function ensureFloat() {
  if (float) return float;
  float = document.createElement('button');
  float.type = 'button';
  float.id = 'last-prompt-float';
  float.className = 'last-prompt-float';
  float.hidden = true;
  float.innerHTML = '<span class="last-prompt-head"><span class="last-prompt-label">Your last message</span>'
    + '<span class="last-prompt-time"></span></span><span class="last-prompt-text"></span>';
  float.title = 'Show your last message';
  float.addEventListener('click', jump);
  document.body.appendChild(float);
  return float;
}

function hide() {
  written = '';
  if (float && !float.hidden) float.hidden = true;
}

// Lined up with the user bubbles: .messages less its padding (it sits inside #content's scrollbar).
function show(content, text, ts) {
  const el = ensureFloat();
  const box = content.getBoundingClientRect();
  const messages = content.querySelector('.messages');
  const column = messages.getBoundingClientRect();
  const style = window.getComputedStyle(messages);
  const padLeft = parseFloat(style.paddingLeft) || 0;
  const padRight = parseFloat(style.paddingRight) || 0;
  const time = relativeTime(ts);
  const top = layoutPixels(box.top) + 8;
  const left = layoutPixels(column.left) + padLeft;
  const width = Math.max(0, layoutPixels(column.width) - padLeft - padRight);
  const key = [text, time, top, left, width].join('\n');
  if (key === written && !el.hidden) return;
  written = key;
  el.querySelector('.last-prompt-text').textContent = text;
  el.querySelector('.last-prompt-time').textContent = time;
  el.setAttribute('aria-label', 'Your last message: ' + text + '. Show it');
  el.style.top = top + 'px';
  el.style.left = left + 'px';
  el.style.width = width + 'px';
  el.hidden = false;
}

// The newest user message of one page, rendered inert (a template loads no images).
function pageBubble(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.type !== 'user') continue;
    const holder = document.createElement('template');
    holder.innerHTML = '<div class="messages">' + window.renderMessages([messages[i]], state.appState.runtime) + '</div>';
    const node = lastBubble(holder.content);
    if (node) return { messageId: node.dataset.messageId || '', text: bubbleText(node), ts: node.dataset.ts || messages[i].timestamp || '' };
  }
  return null;
}

// Older pages, newest first, until one holds a user message. Read-only: state stays as it is.
async function findOlder(sessionId, before) {
  let cursor = before;
  for (let page = 0; page < LOOKBACK_PAGES && cursor; page++) {
    const data = await window.api('/api/bridge/messages', { session: sessionId, before: cursor, limit: PAGE_SIZE });
    if (!data || data.historyReset) return null;
    const found = pageBubble(data.messages || []);
    if (found) return found;
    if (!data.hasMore) return null;
    cursor = data.oldestTimestamp || '';
  }
  return null;
}

function olderThan(ts, before) {
  const at = Date.parse(ts);
  const edge = Date.parse(before);
  return !!at && !!edge && at < edge;
}

function lookOlder(sessionId) {
  const before = state.wsOldestTimestamp;
  if (lookup && lookup.sessionId === sessionId && (lookup.pending || !lookup.retryAt || Date.now() < lookup.retryAt)
    && (lookup.before === before || (lookup.result && olderThan(lookup.result.ts, before)))) {
    return lookup;
  }
  lookup = { sessionId, before, result: null, pending: true, retryAt: 0 };
  const mine = lookup;
  findOlder(sessionId, before).then(result => { mine.result = result; }, () => { mine.retryAt = Date.now() + RETRY_MS; })
    .finally(() => {
      mine.pending = false;
      if (lookup === mine) schedule();
    });
  return lookup;
}

function update() {
  frame = 0;
  // The edge swipe moves #content and this float together; positions are read again once it ends.
  if (document.body.classList.contains('edge-back-active')) return;
  const content = document.getElementById('content');
  if (!content || !rootSessionPage() || !content.querySelector('.messages')) { current = null; hide(); return; }
  const sessionId = state.activeThreadId || state.appState.session;
  if (dirty || !bubble || !bubble.isConnected) {
    bubble = lastBubble(content);
    dirty = false;
  }
  if (bubble) {
    current = { sessionId, messageId: bubble.dataset.messageId || '', node: bubble, text: bubbleText(bubble), ts: bubble.dataset.ts || '' };
  } else if (state.wsHasMore && state.wsOldestTimestamp && state.wsSessionId === sessionId) {
    const found = lookOlder(sessionId).result;
    current = found ? { sessionId, node: null, ...found } : null;
  } else {
    current = null;
  }
  if (!current || (current.node && visibleEnough(current.node, content))) { hide(); return; }
  show(content, current.text, current.ts);
}

function schedule() {
  if (!frame) frame = requestAnimationFrame(update);
}

function changed() {
  dirty = true;
  schedule();
}

function scrollTo(content, node) {
  const focused = document.activeElement === float;
  state.stickBottom = false;
  const top = node.getBoundingClientRect().top - content.getBoundingClientRect().top;
  content.scrollTo({ top: content.scrollTop + layoutPixels(top) - 12, behavior: 'smooth' });
  node.classList.add('last-prompt-target');
  setTimeout(() => node.classList.remove('last-prompt-target'), HIGHLIGHT_MS);
  if (focused) {
    if (!node.hasAttribute('tabindex')) node.setAttribute('tabindex', '-1');
    node.focus({ preventScroll: true });
  }
}

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

// The message may sit on an older page: load pages into the conversation until it is there.
async function jump() {
  const content = document.getElementById('content');
  const target = current;
  if (!content || !target || float.hasAttribute('aria-busy')) return;
  if (target.node && target.node.isConnected) { scrollTo(content, target.node); return; }
  float.setAttribute('aria-busy', 'true');
  const giveUp = Date.now() + JUMP_WAIT_MS;
  try {
    for (let loads = 0; loads <= JUMP_PAGES && Date.now() < giveUp;) {
      if ((state.activeThreadId || state.appState.session) !== target.sessionId) return;
      // A page the scroll handler started is still loading; it lands before ours could.
      if (state.wsLoadingOlder) { await pause(100); continue; }
      const node = lastBubble(content);
      if (node) { scrollTo(content, node); return; }
      if (!state.wsHasMore || loads === JUMP_PAGES) return;
      loads++;
      await window.loadOlderAndPrepend();
    }
  } finally {
    float.removeAttribute('aria-busy');
    changed();
  }
}

function init() {
  const content = document.getElementById('content');
  if (!content) return;
  content.addEventListener('scroll', schedule, { passive: true });
  new MutationObserver(changed).observe(content, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
  const breadcrumb = document.getElementById('breadcrumb');
  if (window.ResizeObserver) {
    const ro = new ResizeObserver(schedule);
    ro.observe(content);
    if (breadcrumb) ro.observe(breadcrumb);
  }
  window.addEventListener('resize', schedule);
  new MutationObserver(schedule).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  schedule();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();

export const _test = { update, jump, findOlder, reset: () => { lookup = null; current = null; dirty = true; written = ''; } };
