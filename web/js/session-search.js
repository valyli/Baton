// Search page: find which session something was said in (your messages and the AI's text
// replies). Opening a hit starts the session find bar (session-find.js); Back returns here
// with the query and filters kept.
import { state } from './state.js';
import { registerEdgeBackLayer } from './edge-back.js';
import { cancelSessionSearch, sendSessionSearch, tokenPattern } from './session-search-rpc.js';
import { startSessionFind } from './session-find.js';
import { layoutPixels } from './page-zoom.js';
import '../css/session-search.css';

const DEBOUNCE_MS = 250;
const INDEXING_RETRY_MS = 3000;
const INDEXING_RETRIES = 20;
const LOOKUP_TTL_MS = 30_000;
const MAX_SESSIONS = 50;
const MAX_QUERY_CHARS = 200;
const SEARCH_ICON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"'
  + ' stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/>'
  + '<line x1="16.5" y1="16.5" x2="21" y2="21"/></svg>';
const HINT = 'Searches the text of your messages and the AI replies in Claude Code and Codex sessions'
  + ' on your devices. Tool output is not searched.';
const ROLES = [['', 'All'], ['user', 'Said by me'], ['assistant', 'Said by AI']];

let page = null;
let input;
let clearButton;
let chips;
let deviceSelect;
let notes;
let summary;
let list;
let role = '';
let device = '';
let devices = [];
let current = null;
let shown = null; // { query, role, sessions }
let debounce = 0;
let retry = 0;
let retries = 0;
let savedScroll = 0;
let returnTo = null;
const lookups = new Map(); // device \n project \n sessionId → { row, at }

const edgeBack = registerEdgeBackLayer({
  navigateBack: () => closeSessionSearch(),
  foregroundSelectors: ['#sessionSearchPage'],
  guardZIndex: 902,
  foregroundZIndex: 900,
});

function esc(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function plural(count, word) {
  return count + ' ' + word + (count === 1 ? '' : (word.endsWith('h') ? 'es' : 's'));
}

function deviceLabel(name) {
  return devices.find(item => item.deviceName === name)?.deviceDisplayName
    || window.displayDeviceName?.(name) || name;
}

function lookupKey(session) {
  return [session.device, session.project, session.sessionId].join('\n');
}

export function highlightHtml(text, pattern) {
  if (!pattern) return esc(text);
  let html = '';
  let last = 0;
  pattern.lastIndex = 0;
  for (let match; (match = pattern.exec(text));) {
    if (!match[0]) { pattern.lastIndex++; continue; }
    html += esc(text.slice(last, match.index)) + '<mark class="session-search-mark">' + esc(match[0]) + '</mark>';
    last = match.index + match[0].length;
  }
  return html + esc(text.slice(last));
}

function ensurePage() {
  if (page) return;
  page = document.createElement('section');
  page.id = 'sessionSearchPage';
  page.className = 'session-search-page';
  page.hidden = true;
  page.setAttribute('aria-label', 'Search sessions');
  page.innerHTML = '<div class="session-search-inner">'
    + '<div class="session-search-box">' + SEARCH_ICON
    + '<input type="search" enterkeyhint="search" autocomplete="off" autocapitalize="off" spellcheck="false"'
    + ' maxlength="' + MAX_QUERY_CHARS + '" placeholder="Search what you or the AI said…" aria-label="Search sessions">'
    + '<button class="session-search-clear" type="button" aria-label="Clear search" hidden>'
    + '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"'
    + ' stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>'
    + '<div class="session-search-chips" role="group" aria-label="Filter">'
    + ROLES.map(([value, label]) => '<button class="session-search-chip" type="button" data-role="' + value + '"'
      + ' aria-pressed="false">' + label + '</button>').join('')
    + '<span class="session-search-chip session-search-device"><select aria-label="Device">'
    + '<option value="">Any device</option></select></span></div>'
    + '<div class="session-search-notes" aria-live="polite"></div>'
    + '<div class="session-search-summary"></div>'
    + '<div class="session-search-results"></div></div>';
  document.body.appendChild(page);
  input = page.querySelector('input');
  clearButton = page.querySelector('.session-search-clear');
  chips = [...page.querySelectorAll('[data-role]')];
  deviceSelect = page.querySelector('select');
  notes = page.querySelector('.session-search-notes');
  summary = page.querySelector('.session-search-summary');
  list = page.querySelector('.session-search-results');
  input.addEventListener('input', () => {
    clearButton.hidden = !input.value;
    clearTimeout(debounce);
    debounce = setTimeout(search, DEBOUNCE_MS);
  });
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); search(); input.blur(); }
  });
  clearButton.addEventListener('click', () => {
    input.value = '';
    clearButton.hidden = true;
    search();
    input.focus();
  });
  chips.forEach(chip => chip.addEventListener('click', () => {
    role = chip.dataset.role;
    renderChips();
    search();
  }));
  deviceSelect.addEventListener('change', () => {
    device = deviceSelect.value;
    renderChips();
    search();
  });
  list.addEventListener('click', event => {
    const card = event.target.closest('.session-search-card');
    if (!card || window.getSelection?.().toString()) return;
    const snippet = event.target.closest('.session-search-snippet');
    openResult(Number(card.dataset.index), snippet?.dataset.target || '');
  });
  list.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const target = event.target.closest('.session-search-card, .session-search-snippet');
    if (!target) return;
    event.preventDefault();
    target.click();
  });
  document.addEventListener('keydown', event => {
    if (!page.hidden && event.key === 'Escape' && !modalOpen()) {
      event.preventDefault();
      closeSessionSearch();
    }
  });
  window.addEventListener('resize', place);
  renderChips();
  renderHint();
}

function modalOpen() {
  return !!document.querySelector('dialog[open]')
    || [...document.querySelectorAll('.modal-overlay')].some(node => !node.hidden && node.style.display !== 'none');
}

function place() {
  if (!page || page.hidden) return;
  const bar = document.querySelector('body > .top-bar');
  const top = bar ? bar.getBoundingClientRect().bottom : 0;
  page.style.top = Math.max(0, layoutPixels(top)) + 'px';
}

function renderChips() {
  chips.forEach(chip => {
    const on = chip.dataset.role === role;
    chip.classList.toggle('on', on);
    chip.setAttribute('aria-pressed', String(on));
  });
  const options = ['<option value="">Any device</option>'].concat(devices.map(item =>
    '<option value="' + esc(item.deviceName) + '">' + esc(deviceLabel(item.deviceName))
    + (item.online ? '' : ' (offline)') + '</option>'));
  if (device && !devices.some(item => item.deviceName === device)) {
    options.push('<option value="' + esc(device) + '">' + esc(deviceLabel(device)) + '</option>');
  }
  deviceSelect.innerHTML = options.join('');
  deviceSelect.value = device;
  deviceSelect.parentElement.classList.toggle('on', !!device);
}

function renderHint() {
  notes.innerHTML = '';
  summary.textContent = '';
  list.innerHTML = '<div class="session-search-hint">' + esc(HINT) + '</div>';
  shown = null;
}

async function loadDevices() {
  try {
    const result = await window.api('/api/bridge/devices');
    devices = Array.isArray(result?.devices) ? result.devices : [];
  } catch {
    return;
  }
  if (page && !page.hidden) renderChips();
}

function search(options = {}) {
  clearTimeout(debounce);
  clearTimeout(retry);
  cancelSessionSearch(current);
  current = null;
  const query = input.value.trim().slice(0, MAX_QUERY_CHARS);
  if (!query) { renderHint(); return; }
  const asked = { query, role, device };
  if (!options.retry) retries = 0;
  if (!options.quiet) {
    page.setAttribute('aria-busy', 'true');
    summary.textContent = 'Searching…';
  }
  current = sendSessionSearch({ query, role, ...(device ? { device } : {}) },
    (request, final) => renderResults(request, asked, final));
}

function renderResults(request, asked, final) {
  if (request !== current) return;
  const sessions = [];
  let total = 0;
  const failed = [];
  const indexing = [];
  const outdated = [];
  for (const [name, reply] of request.replies) {
    if (!reply.done) continue;
    if (reply.outdated) { outdated.push(name); continue; }
    if (reply.error) { failed.push(name); continue; }
    total += reply.total;
    if (reply.indexing) indexing.push(name);
    for (const item of reply.items) sessions.push({ ...item, device: name });
  }
  if (!final && !sessions.length) return;
  sessions.sort((a, b) => (b.lastActive > a.lastActive ? 1 : b.lastActive < a.lastActive ? -1 : 0));
  const visible = sessions.slice(0, MAX_SESSIONS);
  shown = { query: asked.query, role: asked.role, sessions: visible };
  if (final) page.removeAttribute('aria-busy');

  const lines = [];
  if (request.error) lines.push(request.error);
  if (indexing.length) {
    lines.push('Indexing sessions on ' + indexing.map(deviceLabel).join(', ') + ' — results may be incomplete.');
  }
  const offline = devices.filter(item => !item.online && (!asked.device || item.deviceName === asked.device)
    && !(request.devices || []).includes(item.deviceName)).map(item => deviceLabel(item.deviceName));
  if (offline.length) lines.push('Not searched (offline): ' + offline.join(', '));
  if (outdated.length) lines.push('Update Bridge to search ' + outdated.map(deviceLabel).join(', '));
  if (failed.length) lines.push('Search failed on ' + failed.map(deviceLabel).join(', '));
  if (final && request.timedOut && request.devices) {
    const silent = request.devices.filter(name => !request.replies.get(name)?.done);
    if (silent.length) lines.push('No answer from ' + silent.map(deviceLabel).join(', '));
  }
  if (final && request.devices && !request.devices.length && !offline.length) {
    lines.push(asked.device ? deviceLabel(asked.device) + ' is offline.' : 'No device is online.');
  }
  notes.innerHTML = lines.map(line => '<div class="session-search-note">' + esc(line) + '</div>').join('');

  const matches = visible.reduce((sum, item) => sum + (item.hitCount || 0), 0);
  summary.textContent = !visible.length
    ? (final ? 'No matches' : 'Searching…')
    : plural(total, 'session') + ' · ' + plural(matches, 'match') + ' · newest first'
      + (total > visible.length ? ' · showing ' + visible.length : '')
      + (final ? '' : ' · searching…');
  renderCards();
  if (final) lookupRows(visible);
  if (final && indexing.length && retries < INDEXING_RETRIES) {
    retries++;
    retry = setTimeout(() => {
      if (page && !page.hidden && input.value.trim() === asked.query) search({ quiet: true, retry: true });
    }, INDEXING_RETRY_MS);
  }
}

function renderCards() {
  if (!shown) return;
  const pattern = tokenPattern(shown.query);
  list.innerHTML = shown.sessions.map((session, index) => cardHtml(session, index, pattern)).join('');
}

function cardHtml(session, index, pattern) {
  const row = lookups.get(lookupKey(session))?.row;
  const title = row?.preview || session.title || (session.sessionId || '').replace(/^codex:/, '').slice(0, 8);
  const status = row
    ? '<span class="badge recent-session-status ' + esc(window.statusClass?.(row.status, row.backgroundTasks) || 'stopped')
      + '">' + esc(window.statusLabel?.(row.status, row.backgroundTasks) || 'Done') + '</span>'
    : '';
  const deleted = session.deleted
    ? '<span class="session-search-deleted" title="The original transcript is no longer on this computer;'
      + ' Baton shows its saved copy.">Transcript deleted</span>'
    : '';
  const when = window.timeAgo?.(row?.lastActive || session.lastActive) || '';
  const meta = [session.projectName || session.project, deviceLabel(session.device),
    plural(session.hitCount || 0, 'match')].map(esc).join(' · ');
  const snippets = (session.snippets || []).map(snippet => {
    const mine = snippet.role === 'user';
    return '<div class="session-search-snippet" role="link" tabindex="0" data-target="' + esc(snippet.id) + '">'
      + '<span class="session-search-who' + (mine ? ' me' : '') + '">' + (mine ? 'You' : 'AI') + '</span>'
      + (snippet.before ? '…' : '') + highlightHtml(snippet.text || '', pattern) + (snippet.after ? '…' : '')
      + '</div>';
  }).join('');
  const more = (session.hitCount || 0) - (session.snippets || []).length;
  return '<div class="session-search-card" role="link" tabindex="0" data-index="' + index + '">'
    + '<div class="session-search-head"><span class="session-search-title">' + esc(title) + '</span>'
    + deleted + status + '<span class="session-search-time">' + esc(when) + '</span></div>'
    + '<div class="session-search-meta">' + meta + '</div>' + snippets
    + (more > 0 ? '<div class="session-search-more">' + plural(more, 'more match') + ' in this session</div>' : '')
    + '</div>';
}

// Titles and status as the session list shows them; the Bridge's index only has its own copy.
async function lookupRows(sessions) {
  const now = Date.now();
  const missing = sessions.filter(session => {
    const known = lookups.get(lookupKey(session));
    return !known || now - known.at > LOOKUP_TTL_MS;
  });
  if (!missing.length) return;
  const snapshot = shown;
  let result;
  try {
    result = await window.apiPost('/api/bridge/session-lookup', {
      sessions: missing.map(session => ({ device: session.device, project: session.project, sessionId: session.sessionId })),
    });
  } catch {
    return;
  }
  for (const session of missing) lookups.set(lookupKey(session), { row: null, at: now });
  for (const row of result?.sessions || []) {
    lookups.set([row.deviceName, row.projectHash, row.sessionId].join('\n'), { row, at: now });
  }
  if (shown === snapshot && page && !page.hidden) renderCards();
}

function openResult(index, targetId) {
  const session = shown?.sessions[index];
  if (!session) return;
  const row = lookups.get(lookupKey(session))?.row;
  const query = shown.query;
  const findRole = shown.role;
  closeSessionSearch({ keepWs: true });
  state.appState = {
    device: session.device,
    project: { hash: session.project, name: session.projectName || session.project },
    session: null,
    sessionPreview: '',
    isAgent: !!row?.isAgent,
    runtime: session.runtime === 'codex' ? 'codex' : 'claude',
  };
  window.loadMessages(session.sessionId, row?.preview || session.title || '');
  startSessionFind({
    query,
    role: findRole,
    device: session.device,
    sessionId: session.sessionId,
    targetId: targetId || session.snippets?.[0]?.id || '',
  });
  returnTo = session.sessionId;
}

export function openSessionSearch(options = {}) {
  ensurePage();
  const restoring = !!options.restore;
  if (!page.hidden) { input.focus(); input.select(); return; }
  state.sessionSearchOpen = true;
  page.hidden = false;
  place();
  edgeBack.activate();
  document.body.classList.add('session-search-open');
  window.attachScrollIndicator?.(page);
  void window.loadViewerLibs().then(() => {
    if (state.sessionSearchOpen) window.connectWs();
  });
  void loadDevices();
  if (restoring) {
    page.scrollTop = savedScroll;
    renderCards();
    if (shown) lookupRows(shown.sessions);
  } else {
    page.scrollTop = 0;
    input.focus({ preventScroll: true });
    input.select();
  }
}

export function closeSessionSearch(options = {}) {
  if (!page || page.hidden) return false;
  savedScroll = page.scrollTop;
  clearTimeout(debounce);
  clearTimeout(retry);
  cancelSessionSearch(current);
  current = null;
  page.removeAttribute('aria-busy');
  page.hidden = true;
  state.sessionSearchOpen = false;
  edgeBack.deactivate();
  document.body.classList.remove('session-search-open');
  if (document.activeElement && page.contains(document.activeElement)) document.activeElement.blur();
  if (!options.keepWs && !state.wsSessionId && !state.gitStatusOpen && !state.projectFilesOpen) {
    window.disconnectWs?.();
  }
  return true;
}

// Navigation elsewhere: hide the page but keep the query, filters and results. Opening another
// thread of the session opened from the results keeps Back to the results.
export function deactivateSessionSearch(options = {}) {
  if (!returnTo || options.rootSessionId !== returnTo) returnTo = null;
  return closeSessionSearch({ keepWs: true });
}

// Back from a session opened from the results: true when the search should come back.
export function takeSessionSearchReturn() {
  const back = !!returnTo && state.appState.session === returnTo;
  returnTo = null;
  return back;
}

export function refreshSessionSearch() {
  if (!state.sessionSearchOpen) return;
  window.connectWs?.();
  void loadDevices();
  if (input.value.trim()) search({ quiet: true });
}

export function toggleSessionSearch() {
  if (page && !page.hidden) closeSessionSearch();
  else openSessionSearch();
}

document.addEventListener('keydown', event => {
  if (String(event.key).toLowerCase() !== 'k' || !(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey) return;
  if (event.defaultPrevented || event.target?.closest?.('textarea, [contenteditable="true"], .xterm')) return;
  if (modalOpen()) return;
  event.preventDefault();
  toggleSessionSearch();
});

Object.assign(window, {
  openSessionSearch,
  closeSessionSearch,
  toggleSessionSearch,
  deactivateSessionSearch,
  takeSessionSearchReturn,
  refreshSessionSearch,
});
