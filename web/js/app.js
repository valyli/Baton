// App state, routing, page loading
import { state } from './state.js';
import { layoutPixels } from './page-zoom.js';
import {
  invalidateListCache,
  migrateLegacyListCache,
  readListCache,
  writeListCache,
} from './list-cache.js';
import { createListPageStore, LIST_PAGE_SIZE } from './list-pagination.js';
import {
  attachEdgeBackGesture,
  markCurrentRoute,
  prepareNavigation as prepareEdgeNavigation,
  savePagePreview,
  takePreviousNavigation,
} from './edge-back.js';
import { detachedJobCount, detachedSummary, detachedTitle } from './detached-jobs.js';
import {
  creatableRuntimes,
  newSessionRuntimePreferenceKey,
  nextNewSessionRuntime,
  preferredNewSessionRuntime,
} from './new-session-runtime.js';
import { setBreadcrumbItemsLoading } from './components/breadcrumb.js';
import { attachmentPreviewText } from './components/attachment.js';
import { loadingSpinner, setButtonLoading } from './components/loading.js';
import { updateWsStatusIndicator } from './components/ws-status.js';
import { setNativeTabTitle } from './macos-tabs.js';
import { openProjectTerminal } from './terminal.js';
import { openSessionRename } from './components/session-rename.js';
import { showCenteredModal, hideCenteredModal } from './components/modal-viewport.js';
import { saveHomeTerminalView, savedHomeTerminal, saveTerminalView, shouldRestoreTerminal } from './terminal-view-state.js';
import { homeProject } from './project/home.js';
import { showToast } from './components/toast.js';
import {
  fetchSessionOrg,
  forgetSessionOrgIds,
  groupColor,
  isSectionOpen,
  isUnread,
  markSessionSeen,
  mergedSessions,
  navigableSessions,
  orgNow,
  peekSessionOrg,
  seenLocally,
  sessionFlag,
  sessionPlacement,
  sessionSections,
  setSectionOpen,
  shouldPausePreload,
  updateSessionOrg,
} from './session-org.js';
import { openFlagEditor, openGroupMenu, openGroupPicker } from './components/session-org-modal.js';
import { parsePreviewTarget } from './preview-link.js';
import { openExternalLink, previewNativeAvailable } from './native-shell.js';
import { FOLDER_ICON_SVG, GIT_BRANCH_ICON_SVG, TERMINAL_ICON_SVG } from './components/icons.js';
import { shouldRestoreGitStatus } from './git/view-state.js';
import { deleteProjectDataCache } from './cache/project-data-cache.js';
import {
  browseNewProjectPath,
  closeNewProjectDirectoryPicker,
  newProjectParentDirectory,
  onNewProjectPathInput,
} from './project/directory-picker.js';
import {
  activateComposerDraft,
  deactivateComposerDraft,
  initComposerDrafts,
} from './drafts/composer-draft.js';

initComposerDrafts();

var _navVersion = 0;
var _listPrefetches = {};
var _listPages = createListPageStore(12);
var _activeListKey = null;
var _activeListOptions = null;
var LIST_PRELOAD_PX = 1200;
var _pageWasHidden = document.visibilityState === 'hidden';
var _foregroundRefresh = null;
var _agentThreadsCache = new Map();
var AGENT_THREADS_CACHE_LIMIT = 32;
var _navPointer = null;
var _breadcrumbUpdatePending = false;
var _gitStatusModulePromise = null;

// Stubs replaced when loadViewerLibs() resolves — needed on the device-list path.
if (typeof window.disconnectWs !== 'function') window.disconnectWs = function () {};
if (typeof window.updateSpinner !== 'function') window.updateSpinner = function () {};

function osName(os) {
  return { darwin: 'macOS', linux: 'Linux', win32: 'Windows' }[os] || os || 'unknown';
}

function openGitStatusPage(options) {
  if (!_gitStatusModulePromise) {
    _gitStatusModulePromise = import('./git/status.js').catch(function (error) {
      _gitStatusModulePromise = null;
      throw error;
    });
  }
  window.deactivateSessionSearch?.();
  return _gitStatusModulePromise.then(function (module) {
    module.openGitStatus(options);
  });
}

function openPreviewPortPrompt() {
  if (!state.appState.device) return;
  void import('./preview.js').then(module => module.showPreviewInput(state.appState.device))
    .catch(error => showStats(`Preview unavailable: ${error.message}`));
}

function timeAgo(iso) {
  var diff = Date.now() - new Date(iso).getTime();
  if (diff < 60000) return 'just now';
  if (diff < 3600000) return Math.floor(diff / 60000) + 'm ago';
  if (diff < 86400000) return Math.floor(diff / 3600000) + 'h ago';
  return Math.floor(diff / 86400000) + 'd ago';
}

function formatSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1048576).toFixed(1) + ' MB';
}

function esc(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function releaseNavPointer(pointer) {
  if (!pointer || _navPointer !== pointer) return;
  _navPointer = null;
  pointer.waiters.forEach(function (resolve) { resolve(); });
  if (_breadcrumbUpdatePending) setTimeout(updateBreadcrumb, 0);
}

document.addEventListener('pointerdown', function (e) {
  var target = e.target.closest && e.target.closest('.list > .item[data-id], #breadcrumb a');
  if (!target || e.isPrimary === false || (e.pointerType === 'mouse' && e.button !== 0)) return;
  _navPointer = { id: e.pointerId, target: target, waiters: _navPointer ? _navPointer.waiters : [] };
}, true);

document.addEventListener('pointerup', function (e) {
  if (!_navPointer || e.pointerId !== _navPointer.id) return;
  var pointer = _navPointer;
  setTimeout(function () { releaseNavPointer(pointer); }, 500);
}, true);

document.addEventListener('pointercancel', function (e) {
  if (_navPointer && e.pointerId === _navPointer.id) releaseNavPointer(_navPointer);
}, true);

document.addEventListener('click', function (e) {
  if (_navPointer && _navPointer.target.contains(e.target)) releaseNavPointer(_navPointer);
}, true);

function waitForListPointer() {
  if (!_navPointer) return Promise.resolve();
  return new Promise(function (resolve) { _navPointer.waiters.push(resolve); });
}

// ---- Batch-delete selection ----
// Checkbox markup prepended to each item in select mode (CSS slides it in from the left).
function selectBox(id) {
  var on = state.selected.has(id);
  return '<span class="sel-box' + (on ? ' on' : '') + '" data-selid="' + esc(id) + '">'
    + (on ? '<svg viewBox="0 0 16 16" width="12" height="12"><path d="M13 4L6 11l-3-3" stroke="var(--on-accent)" stroke-width="2.5" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>' : '')
    + '</span>';
}

function sessionRenameButton() {
  return '<button class="session-rename-button" type="button" title="Rename session" aria-label="Rename session"'
    + ' onclick="event.stopPropagation();openSessionRename()">'
    + '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">'
    + '<path d="m16 3 5 5-12 12-6 1 1-6Z M14 5l5 5"/></svg></button>';
}

function currentSessionGroup() {
  var app = state.appState;
  var org = app.project && peekSessionOrg(app.device, app.project.hash);
  var groupId = org && org.marks[app.session]?.g;
  return (groupId && org.groups.find(function (g) { return g.id === groupId; })) || null;
}

function currentSessionFlag() {
  var app = state.appState;
  return app.project ? sessionFlag(peekSessionOrg(app.device, app.project.hash), app.session) : null;
}

// Group shows the Session's group name; narrow screens drop the "Flag" / "Group" / "Archive" labels
// but keep "Follow up" and a group name.
function sessionOrgButtons() {
  var group = currentSessionGroup();
  var groupTitle = group ? 'Group: ' + group.name : 'Add to group';
  var flag = currentSessionFlag();
  var flagTitle = flag ? 'Follow up' + (flag.note ? ': ' + flag.note : '') : 'Flag to follow up later';
  return '<button class="session-meta-button session-flag-button' + (flag ? ' has-flag' : '') + '" type="button"'
    + ' title="' + esc(flagTitle) + '" aria-label="' + esc(flagTitle) + '" aria-pressed="' + !!flag + '"'
    + ' onclick="event.stopPropagation();openCurrentSessionFlag()">' + FLAG_ICON_SVG
    + '<i class="session-meta-label">' + (flag ? 'Follow up' : 'Flag') + '</i></button>'
    + '<button class="session-meta-button session-group-button' + (group ? ' has-group' : '') + '" type="button"'
    + (group ? ' data-group-color="' + groupColor(group) + '"' : '')
    + ' title="' + esc(groupTitle) + '" aria-label="' + esc(groupTitle) + '"'
    + ' onclick="event.stopPropagation();openCurrentSessionGroupPicker()">' + GROUP_ICON_SVG
    + '<i class="session-meta-label">' + esc(group ? group.name : 'Group') + '</i></button>'
    + '<button class="session-meta-button session-archive-button" type="button" title="Archive session" aria-label="Archive session"'
    + ' onclick="event.stopPropagation();archiveCurrentSession(this)">' + ARCHIVE_ICON_SVG
    + '<i class="session-meta-label">Archive</i></button>';
}

// Toggle select mode by mutating the live DOM (add/remove the checkbox column) —
// no list re-fetch/re-render, so entering/leaving doesn't flash.
function applySelectModeDom() {
  var list = document.querySelector('.list');
  if (!list) return;
  list.classList.toggle('select-mode', state.selectMode);
  list.querySelectorAll('.item[data-id]').forEach(function (item) {
    var existing = item.querySelector(':scope > .sel-box');
    if (state.selectMode) {
      if (!existing) item.insertAdjacentHTML('afterbegin', selectBox(item.getAttribute('data-id')));
    } else if (existing) {
      existing.remove();
    }
  });
}

function enterSelectMode(type, firstId) {
  state.selectMode = true;
  state.selectType = type;
  state.selected = new Set(firstId ? [firstId] : []);
  applySelectModeDom();
  updateBreadcrumb();
}

function exitSelectMode() {
  state.selectMode = false;
  state.selectType = null;
  state.selected = new Set();
  applySelectModeDom();
  updateBreadcrumb();
}

// Toggle one item's selection by mutating just its checkbox — no list re-fetch/re-render.
function toggleSelected(id) {
  var on = !state.selected.has(id);
  if (on) state.selected.add(id); else state.selected.delete(id);
  var box = document.querySelector('.list.select-mode .item[data-id="' + (window.CSS && CSS.escape ? CSS.escape(id) : id) + '"] .sel-box');
  if (box) {
    box.classList.toggle('on', on);
    box.innerHTML = on ? '<svg viewBox="0 0 16 16" width="12" height="12"><path d="M13 4L6 11l-3-3" stroke="var(--on-accent)" stroke-width="2.5" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>' : '';
  }
  updateBreadcrumb(); // refresh the Delete count only
}

var LONG_PRESS_MS = 800;
var LONG_PRESS_MOVE_PX = 8;

function detachLongPress(container) {
  if (!container || typeof container.__longPressCleanup !== 'function') return;
  container.__longPressCleanup();
}

// Long-press vs text-selection: require a deliberate 800ms hold so a slightly
// slow click cannot become an edit action. Moving, scrolling, dragging, or
// leaving cancels it.
// In select mode a click toggles the item (capture handler beats the baked nav onclick).
// With onLongPress (home device cards) the hold calls it instead of entering select mode.
function attachLongPress(container, type, onLongPress) {
  detachLongPress(container);
  var timer = null, sx = 0, sy = 0, targetId = null, activePointerId = null;
  var gestureVersion = 0, justLongPressed = false;
  var clear = function () {
    gestureVersion++;
    if (timer !== null) { clearTimeout(timer); timer = null; }
    targetId = null;
    activePointerId = null;
  };
  var clearPointer = function (e) {
    if (activePointerId !== null && e.pointerId !== activePointerId) return;
    clear();
  };
  var onPointerDown = function (e) {
    // A replacement/duplicate pointerdown must invalidate the previous timer.
    // Otherwise its remaining delay can be mistaken for a very short new press.
    clear();
    justLongPressed = false; // new gesture: a stale flag must not swallow this tap
    if (state.selectMode || e.isPrimary === false) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.target.closest && e.target.closest('button, input, textarea, select, [role="button"], [contenteditable="true"]')) return;
    var item = e.target.closest && e.target.closest(onLongPress ? '.device-card[data-name]' : '.item[data-id]');
    if (!item) return;
    var pressVersion = gestureVersion;
    var pressId = item.getAttribute(onLongPress ? 'data-name' : 'data-id');
    var pointerId = e.pointerId;
    sx = e.clientX; sy = e.clientY; targetId = pressId; activePointerId = pointerId;
    timer = setTimeout(function () {
      if (pressVersion !== gestureVersion
          || activePointerId !== pointerId
          || targetId !== pressId
          || state.selectMode) return;
      timer = null;
      justLongPressed = true;
      if (onLongPress) onLongPress(pressId);
      else enterSelectMode(type, pressId);
    }, LONG_PRESS_MS);
  };
  var onPointerMove = function (e) {
    if (timer === null || e.pointerId !== activePointerId) return;
    var dx = e.clientX - sx, dy = e.clientY - sy;
    if ((dx * dx) + (dy * dy) > LONG_PRESS_MOVE_PX * LONG_PRESS_MOVE_PX) clear();
  };
  var onClick = function (e) {
    if (onLongPress) {
      if (justLongPressed) { justLongPressed = false; e.preventDefault(); e.stopPropagation(); }
      return;
    }
    if (!state.selectMode) return;
    if (e.target.closest && e.target.closest('.org-head')) return; // section toggles stay usable
    e.preventDefault(); e.stopPropagation(); // beat the item's baked navigation onclick
    // The pointerup after a long-press fires a click; swallow it (selection already made).
    if (justLongPressed) { justLongPressed = false; return; }
    var item = e.target.closest && e.target.closest('.item[data-id]');
    if (item && e.target.closest('.session-rename-button')) {
      openSessionRename(item.dataset.sid);
      return;
    }
    if (item) toggleSelected(item.getAttribute('data-id'));
  };

  container.addEventListener('pointerdown', onPointerDown);
  container.addEventListener('pointermove', onPointerMove);
  container.addEventListener('pointerup', clearPointer);
  container.addEventListener('pointercancel', clearPointer);
  container.addEventListener('pointerleave', clearPointer);
  container.addEventListener('scroll', clear, true);
  container.addEventListener('dragstart', clear);
  container.addEventListener('click', onClick, true);

  var cleanup = function () {
    clear();
    container.removeEventListener('pointerdown', onPointerDown);
    container.removeEventListener('pointermove', onPointerMove);
    container.removeEventListener('pointerup', clearPointer);
    container.removeEventListener('pointercancel', clearPointer);
    container.removeEventListener('pointerleave', clearPointer);
    container.removeEventListener('scroll', clear, true);
    container.removeEventListener('dragstart', clear);
    container.removeEventListener('click', onClick, true);
    if (container.__longPressCleanup === cleanup) delete container.__longPressCleanup;
  };
  container.__longPressCleanup = cleanup;
}

// Unified 3-state (running / needs_input / completed); legacy idle/stopped/unknown → Done.
// Running with backgroundTasks: the turn ended but background tasks will resume it.
function statusLabel(status, backgroundTasks) {
  if (status === 'running' && backgroundTasks > 0) return 'Background';
  if (status === 'running') return 'Running';
  if (status === 'needs_input') return 'Needs input';
  return 'Done';
}

// needs_input reuses the amber .badge.idle style; Done reuses the grey .badge.stopped (quiet terminal state).
function statusClass(status, backgroundTasks) {
  if (status === 'running' && backgroundTasks > 0) return 'background';
  if (status === 'running') return 'running';
  if (status === 'needs_input') return 'idle';
  return 'stopped';
}

function sessionRuntime(sessionId, runtime) {
  return runtime === 'codex' || String(sessionId || '').indexOf('codex:') === 0 ? 'codex' : 'claude';
}

function nativeSessionId(sessionId, nativeId, runtime) {
  var value = String(nativeId || sessionId || '');
  return sessionRuntime(sessionId, runtime) === 'codex' && value.indexOf('codex:') === 0
    ? value.slice('codex:'.length)
    : value;
}

function shortSessionId(sessionId, nativeId, runtime) {
  var value = nativeSessionId(sessionId, nativeId, runtime);
  return sessionRuntime(sessionId, runtime) === 'codex' ? value.slice(-8) : value.slice(0, 8);
}

function runtimeIcon(sessionId, runtime) {
  var value = sessionRuntime(sessionId, runtime);
  var label = value === 'codex' ? 'Codex' : 'Claude Code';
  return '<span class="runtime-mark' + (value === 'codex' ? ' runtime-mark-codex' : '')
    + '" role="img" aria-label="' + label + '" title="' + label + '">'
    + '<img class="runtime-icon" width="16" height="16" decoding="sync" src="' + esc(window.__runtimeIconSource?.(value) || './assets/' + (value === 'codex' ? 'codex.svg' : 'claude-code.svg')) + '" alt="" aria-hidden="true"></span>';
}

function activeSessionThread() {
  return state.sessionThreads.find(function (thread) {
    return thread.sessionId === state.activeThreadId;
  }) || null;
}

function agentThreadShortId(thread) {
  var value = String(thread.nativeSessionId || thread.sessionId || '');
  var marker = ':subagent:';
  var markerIndex = value.indexOf(marker);
  if (markerIndex >= 0) {
    var childId = value.slice(markerIndex + marker.length).replace(/^agent-/, '');
    return childId.slice(-8) || childId;
  }
  return shortSessionId(
    thread.sessionId,
    thread.nativeSessionId,
    thread.runtime || state.appState.runtime,
  );
}

function agentThreadStatus(threads) {
  var agents = threads.filter(function (thread) {
    return thread.sessionId !== state.rootSessionId;
  });
  if (agents.some(function (thread) { return thread.status === 'needs_input'; })) return 'needs-input';
  if (agents.some(function (thread) { return thread.status === 'running'; })) return 'running';
  return 'completed';
}

function cachedSessionThreads(rootSessionId) {
  var entry = _agentThreadsCache.get(rootSessionId);
  if (!entry) return [];
  _agentThreadsCache.delete(rootSessionId);
  _agentThreadsCache.set(rootSessionId, entry);
  return entry.map(function (thread) { return { ...thread }; });
}

function rememberSessionThreads(rootSessionId, threads) {
  _agentThreadsCache.delete(rootSessionId);
  _agentThreadsCache.set(
    rootSessionId,
    threads.map(function (thread) { return { ...thread }; }),
  );
  while (_agentThreadsCache.size > AGENT_THREADS_CACHE_LIMIT) {
    _agentThreadsCache.delete(_agentThreadsCache.keys().next().value);
  }
}

function sessionRuntimeControl() {
  var runtime = sessionRuntime(
    state.rootSessionId || state.appState.session,
    state.appState.runtime,
  );
  var label = runtimeLabel(runtime);
  var text = runtime === 'codex' ? 'Codex' : 'Claude';
  if (state.sessionThreads.length <= 1) {
    return '<span class="badge session-runtime-label" title="' + label + '">' + text + '</span>';
  }
  return '<button class="badge session-runtime-label agent-thread-trigger" type="button"'
    + ' onclick="event.stopPropagation();openAgentThreadsModal()" aria-label="' + label + ': show agent threads"'
    + ' aria-haspopup="dialog" aria-controls="agentThreadsModal"'
    + ' title="' + label + ' · Agent threads">' + text
    + '<i class="agent-thread-dot ' + agentThreadStatus(state.sessionThreads)
    + '" aria-hidden="true"></i></button>';
}

function runtimeLabel(runtime) {
  return runtime === 'codex' ? 'Codex' : 'Claude Code';
}

function newSessionRuntimeControl() {
  var runtimes = state.newSessionRuntimes;
  var current = state.appState.runtime;
  if (!runtimes.length || !current) return '';
  var mark = runtimeIcon('__new__', current);
  if (runtimes.length === 1) return mark;
  var next = nextNewSessionRuntime(runtimes, current);
  return '<button class="runtime-switch" type="button" onclick="toggleNewSessionRuntime()"'
    + ' aria-label="Switch coding runtime. Current: ' + runtimeLabel(current) + '"'
    + ' title="Switch to ' + runtimeLabel(next) + '">' + mark + '</button>';
}

function showStats() {}  // no-op, stats bar removed

function navHref(view, params) {
  if (view === 'devices') return '#/';
  if (view === 'projects') return '#/' + encodeURIComponent(params.device);
  if (view === 'sessions') return '#/' + encodeURIComponent(params.device) + '/' + encodeURIComponent(params.projectHash);
  return '#/';
}

function displayDeviceName(deviceName) {
  return state.deviceDisplayNameMap[deviceName]
    || window.__deviceDisplayNames?.[deviceName]
    || deviceName;
}

function nativeTabTitle() {
  var app = state.appState;
  if (app.session === '__new__') return 'New Session';
  if (app.session) {
    return attachmentPreviewText(state.rootSessionPreview || app.sessionPreview
      || shortSessionId(state.rootSessionId || app.session, '', app.runtime));
  }
  if (app.project) return app.project.name;
  if (app.device) return displayDeviceName(app.device);
  return 'Baton';
}

function updateBreadcrumb() {
  setNativeTabTitle(nativeTabTitle());
  if (_navPointer && _navPointer.target.closest('#breadcrumb')) {
    _breadcrumbUpdatePending = true;
    return;
  }
  _breadcrumbUpdatePending = false;
  var el = document.getElementById('breadcrumb');
  var parts = [];
  if (state.appState.device) {
    parts.push('<a href="' + navHref('projects', {device: state.appState.device}) + '" onclick="loadProjects(\'' + esc(state.appState.device) + '\');return false;">' + esc(displayDeviceName(state.appState.device)) + '</a>');
  }
  if (state.appState.project) {
    parts.push('<a href="' + navHref('sessions', {device: state.appState.device, projectHash: state.appState.project.hash}) + '" onclick="loadSessions(\'' + esc(state.appState.device) + '\',\'' + esc(state.appState.project.hash) + '\',\'' + esc(state.appState.project.name) + '\');return false;">' + esc(state.appState.project.name) + '</a>');
  }
  if (state.appState.session) {
    var label = state.appState.sessionPreview
      || shortSessionId(state.appState.session, '', state.appState.runtime) + '...';
    parts.push('<span>' + esc(label) + '</span>');
  }
  var _addSvg = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>';
  var _gearHtml = '<button class="top-search" type="button" onclick="window.toggleSessionSearch&&toggleSessionSearch()" aria-label="Search sessions" title="Search sessions"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><line x1="16.5" y1="16.5" x2="21" y2="21"/></svg></button><a href="setup.html" class="top-gear" title="Settings"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg></a>';
  var topRight = document.getElementById('top-right');
  topRight.classList.remove('syncing');
  topRight.classList.toggle('select-actions', state.selectMode);
  if (state.selectMode) {
    var n = state.selected.size;
    var archiveLabel = n && selectedSessionsArchived() ? 'Unarchive' : 'Archive';
    // Icon + label; narrow screens keep only the icon so Cancel and Delete still fit.
    var orgButtons = state.selectType === 'session'
      ? '<button class="text-btn org-action" ' + (n ? '' : 'disabled') + ' onclick="openSessionGroupPicker()"'
        + ' aria-label="Group" title="Group">' + GROUP_ICON_SVG + '<span class="org-action-label">Group</span></button>'
        + '<button class="text-btn org-action" ' + (n ? '' : 'disabled') + ' onclick="archiveSelectedSessions(this)"'
        + ' aria-label="' + archiveLabel + '" title="' + archiveLabel + '">'
        + (archiveLabel === 'Archive' ? ARCHIVE_ICON_SVG : UNARCHIVE_ICON_SVG)
        + '<span class="org-action-label">' + archiveLabel + '</span></button>'
      : '';
    topRight.innerHTML = '<button class="text-btn" onclick="exitSelectMode()">Cancel</button>' + orgButtons
      + '<button class="text-btn danger" ' + (n ? '' : 'disabled') + ' onclick="openDeleteModal()">Delete' + (n ? '<span class="sel-count">' + n + '</span>' : '') + '</button>';
  } else if (state.appState.project) {
    var runtimeMark = state.appState.session === '__new__'
      ? newSessionRuntimeControl()
      : '';
    var filesButton = state.appState.session !== '__new__'
      ? '<button class="project-files-entry" type="button" onclick="openProjectFiles()"'
        + ' aria-label="Project files" title="Project files">' + FOLDER_ICON_SVG + '</button>'
      : '';
    var terminalButton = state.appState.session !== '__new__'
      ? '<button class="project-files-entry project-terminal-entry" type="button" onclick="openProjectTerminalPage()"'
        + ' aria-label="Project terminal" title="Terminal">' + TERMINAL_ICON_SVG + '</button>'
      : '';
    var gitButton = state.appState.session !== '__new__'
      ? '<button class="project-files-entry git-status-entry" type="button" onclick="openGitStatusPage()"'
        + ' aria-label="Git changes" title="Git changes">' + GIT_BRANCH_ICON_SVG + '</button>'
      : '';
    var voiceButton = state.appState.session && state.appState.session !== '__new__'
      ? (window.voiceModeControl?.() || '')
      : '';
    topRight.innerHTML = runtimeMark + filesButton + gitButton + terminalButton + voiceButton
      + '<button class="new-session-btn" onclick="startNewSession(\'' + esc(state.appState.project.hash) + '\')" title="New Session">' + _addSvg + '</button>';
  } else if (state.appState.device && !state.appState.project) {
    var homeFilesButton = '<button class="project-files-entry" type="button" onclick="openHomeFilesPage(this)"'
      + ' aria-label="Home files" title="Home files">' + FOLDER_ICON_SVG + '</button>';
    var homeTerminalButton = '<button class="project-files-entry project-terminal-entry" type="button" onclick="openHomeTerminalPage(this)"'
      + ' aria-label="Home terminal" title="Terminal">' + TERMINAL_ICON_SVG + '</button>';
    var previewButton = '<button class="project-files-entry" type="button" onclick="openPreviewPortPrompt()"'
      + ' aria-label="Remote preview" title="Remote preview">'
      + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">'
      + '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a15 15 0 0 1 0 18M12 3a15 15 0 0 0 0 18"/></svg></button>';
    topRight.innerHTML = homeFilesButton + previewButton + homeTerminalButton
      + '<button class="new-session-btn" onclick="createNewProject()" title="New Project">' + _addSvg + '</button>';
  } else if (!topRight.querySelector('.top-search')) {
    topRight.innerHTML = _gearHtml;
  }
  updateWsStatusIndicator();
  var titleHtml = '';
  var titleMeta = '';
  if (state.appState.session) {
    parts.pop();
    var titleText = esc(attachmentPreviewText(state.rootSessionPreview
      || state.appState.sessionPreview
      || shortSessionId(
        state.rootSessionId || state.appState.session,
        '',
        state.appState.runtime,
      ) + '...'));
    var agentMark = state.appState.isAgent ? '<span class="badge agent">Agent</span>' : '';
    // The flag stays in sight when a long title hides the title-row buttons.
    var flag = state.appState.session !== '__new__' && currentSessionFlag();
    var flagMark = flag ? '<i class="session-flag breadcrumb-flag" role="img" aria-label="Follow up" title="'
      + esc(flag.note || 'Flagged to follow up') + '">' + FLAG_ICON_SVG + '</i>' : '';
    titleHtml = '<span class="breadcrumb-sep">/</span>' + flagMark + '<span class="breadcrumb-title">' + titleText + '</span>';
    if (state.appState.session !== '__new__') {
      titleMeta = '<div class="session-title-meta">' + sessionRuntimeControl() + agentMark
        + sessionRenameButton() + sessionOrgButtons() + '</div>';
    }
  }
  var titleSession = state.rootSessionId || state.appState.session || '';
  var oldNav = el.querySelector('.breadcrumb-nav');
  var expanded = oldNav?.dataset.sessionId === titleSession && oldNav.classList.contains('expanded');
  el.innerHTML = '<div class="breadcrumb-nav' + (expanded ? ' expanded' : '')
    + '" data-session-id="' + esc(titleSession) + '" onclick="toggleBreadcrumbExpand(this)">'
    + parts.join('<span class="breadcrumb-sep">/</span>') + titleHtml + titleMeta
    + '</div>' + (titleMeta ? sessionStepHtml() : '');
  updateSessionStepButtons();
  el.classList.toggle('session-detail', !!state.appState.session);
  var title = el.querySelector('.breadcrumb-title');
  if (title && state.appState.session !== '__new__') {
    title.tabIndex = 0;
    title.setAttribute('role', 'button');
    title.setAttribute('aria-expanded', String(!!expanded));
    title.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        toggleBreadcrumbExpand(title.parentElement);
      }
    });
  }
  el.style.display = parts.length > 0 ? 'flex' : 'none';
  requestAnimationFrame(function () {
    updateBreadcrumbTruncation(el.querySelector('.breadcrumb-nav'));
  });
}

function openProjectTerminalPage() {
  const device = state.appState.device;
  const project = state.appState.project;
  const session = state.appState.session;
  if (!device || !project || session === '__new__') return;
  window.deactivateSessionSearch?.();
  const opening = openProjectTerminal({ device, projectHash: project.hash, projectName: project.name });
  saveNav();
  saveTerminalView(state.appState);
  return opening;
}

let homeOpening = null;

// Home tools open only while the project list of the same device is still showing.
function withHomeProject(open, button) {
  const device = state.appState.device;
  if (!device || state.appState.project || homeOpening) return homeOpening;
  button?.setAttribute('aria-busy', 'true');
  homeOpening = homeProject(device).then(project => {
    if (state.appState.device === device && !state.appState.project) return open(device, project);
  }).catch(error => showToast(error.message === 'project not found'
    ? 'Update this device’s Bridge to browse files.' : `Home folder unavailable: ${error.message}`))
    .finally(() => {
      homeOpening = null;
      button?.removeAttribute('aria-busy');
    });
  return homeOpening;
}

function openHomeFilesPage(button) {
  return withHomeProject((device, project) => window.openHomeFiles?.(project), button);
}

function openHomeTerminal(device, projectHash) {
  const opening = openProjectTerminal({ device, projectHash, projectName: '~' });
  saveNav();
  saveHomeTerminalView(device, projectHash);
  return opening;
}

function openHomeTerminalPage(button) {
  return withHomeProject((device, project) => {
    // Resolving home needed the control socket; the terminal uses its own.
    if (!state.wsSessionId) disconnectWs();
    return openHomeTerminal(device, project.hash);
  }, button);
}

function updateBreadcrumbTruncation(nav) {
  if (!nav) return;
  nav.classList.remove('is-truncated', 'meta-below');
  if (nav.classList.contains('expanded')) return;
  // Zoom can round the two integer measurements in opposite directions.
  var tolerance = document.documentElement.classList.contains('macos-page-zoom') || window.batonPageZoom?.enabled ? 1 : 0;
  var overflows = function () { return nav.scrollWidth > nav.clientWidth + tolerance; };
  if (!overflows()) return;
  // The title fits but its buttons don't: give the buttons a line of their own.
  if (nav.querySelector('.session-title-meta')) {
    nav.classList.add('meta-below');
    if (!overflows()) return;
    nav.classList.remove('meta-below');
  }
  nav.classList.add('is-truncated');
}

function toggleBreadcrumbExpand(nav) {
  nav.classList.toggle('expanded');
  nav.querySelector('.breadcrumb-title')?.setAttribute('aria-expanded', String(nav.classList.contains('expanded')));
  requestAnimationFrame(function () { updateBreadcrumbTruncation(nav); });
}

// Renames are tier 4; a Bridge auto title (message.auto) ranks with CC's ai-title (tier 3).
function applySessionTitle(message) {
  if (!message.name || !message.sessionId || !message.device || !message.projectHash) return;
  var isOpen = state.appState.session === message.sessionId;
  if (message.auto && isOpen && (state._titleTier || 0) > 3) return;
  var listKey = 'sessions:' + message.device + ':' + message.projectHash;
  var entry = _listPages.peek(listKey);
  entry?.items.forEach(function (session) {
    if (session.sessionId === message.sessionId) session.preview = message.name;
  });
  invalidateListCache(listKey);
  delete _listPrefetches[listKey];
  localStorage.removeItem('apeek_home_cache');
  _agentThreadsCache.delete(message.sessionId);
  if (state.appState.device !== message.device || state.appState.project?.hash !== message.projectHash) return;
  document.querySelectorAll('.list .session-item').forEach(function (item) {
    if (item.dataset.sid !== message.sessionId) return;
    item.dataset.preview = message.name;
    item.querySelector('.title').textContent = attachmentPreviewText(message.name);
  });
  state.sessionThreads.forEach(function (thread) {
    if (thread.sessionId === message.sessionId) thread.preview = message.name;
  });
  if (state.rootSessionId === message.sessionId) state.rootSessionPreview = message.name;
  if (isOpen) {
    state.appState.sessionPreview = message.name;
    state._titleTier = message.auto ? 3 : 4;
    if (!message.auto) state._titleRename = { sessionId: message.sessionId, name: message.name };
  }
  updateBreadcrumb();
  saveNav();
}

window.addEventListener('resize', function () {
  requestAnimationFrame(function () {
    updateBreadcrumbTruncation(document.querySelector('#breadcrumb .breadcrumb-nav'));
  });
});

async function refreshSessionThreads() {
  if (!state.rootSessionId || !state.appState.project || !state.appState.device) {
    state.sessionThreads = [];
    return [];
  }
  var rootSessionId = state.rootSessionId;
  var requestVersion = state.threadRequestVersion;
  var data = await api('/api/bridge/session-threads', {
    device: state.appState.device,
    project: state.appState.project.hash,
    session: rootSessionId,
  });
  if (requestVersion !== state.threadRequestVersion
    || rootSessionId !== state.rootSessionId) {
    return state.sessionThreads;
  }
  var threads = Array.isArray(data.threads) ? data.threads : [];
  if (!threads.some(function (thread) {
    return thread.sessionId === state.rootSessionId;
  })) {
    threads.unshift({
      sessionId: state.rootSessionId,
      preview: state.rootSessionPreview,
      status: state.wsRunning ? 'running' : 'completed',
      threadKind: 'main',
      canSend: true,
      runtime: state.appState.runtime,
    });
  }
  state.sessionThreads = threads;
  rememberSessionThreads(rootSessionId, threads);
  var active = activeSessionThread();
  state.activeThreadCanSend = active ? active.canSend !== false : true;
  applyThreadInputState();
  updateBreadcrumb();
  var modal = document.getElementById('agentThreadsModal');
  if (modal && modal.classList.contains('open')) renderAgentThreadsModal();
  updateSendBtn();
  return threads;
}

function updateAgentThreadsMainButton() {
  var mainButton = document.getElementById('agentThreadsMain');
  if (!mainButton) return;
  var isMain = state.activeThreadId === state.rootSessionId;
  mainButton.dataset.sessionId = state.rootSessionId || '';
  mainButton.textContent = 'Main Session';
  mainButton.setAttribute('aria-current', isMain ? 'true' : 'false');
  mainButton.setAttribute(
    'aria-label',
    isMain ? 'Close agent list; currently viewing main session' : 'Return to main session',
  );
  mainButton.title = isMain ? 'Close agent list' : 'Return to main session';
}

function renderAgentThreadsModal() {
  var list = document.getElementById('agentThreadsList');
  if (!list) return;
  updateAgentThreadsMainButton();
  var byId = new Map(state.sessionThreads.map(function (thread) {
    return [thread.sessionId, thread];
  }));
  var childrenByParent = new Map();
  state.sessionThreads.forEach(function (thread) {
    if (thread.sessionId === state.rootSessionId) return;
    var parentId = byId.has(thread.parentSessionId)
      ? thread.parentSessionId
      : state.rootSessionId;
    var children = childrenByParent.get(parentId) || [];
    children.push(thread);
    childrenByParent.set(parentId, children);
  });

  function connectorHtml(depth, ancestorOpen, isLast) {
    if (!depth) return '';
    var parts = [];
    ancestorOpen.forEach(function (open, index) {
      if (!open) return;
      var left = -((depth - index - 1) * 24) - 12;
      parts.push('<i class="agent-thread-rail" style="left:' + left + 'px"></i>');
    });
    if (depth) {
      parts.push('<i class="agent-thread-rail current'
        + (isLast ? ' last' : '') + '"></i>');
      parts.push('<i class="agent-thread-elbow"></i>');
    }
    return '<span class="agent-thread-connectors" aria-hidden="true">'
      + parts.join('') + '</span>';
  }

  function rowHtml(thread, depth, ancestorOpen, isLast) {
    var isMain = thread.sessionId === state.rootSessionId;
    var nickname = String(thread.agentName || '').trim();
    var role = String(thread.agentRole || '').trim();
    var identity = '';
    if (nickname && role) identity = nickname + ' [' + role + ']';
    else if (nickname) identity = nickname;
    else if (role) identity = '[' + role + ']';
    else identity = 'Agent';
    var pathName = String(thread.agentPath || '').split('/').filter(Boolean).pop() || '';
    pathName = pathName.replace(/[_-]+/g, ' ');
    var name = thread.preview || state.rootSessionPreview || 'Main';
    if (!isMain) {
      var inheritedPreview = thread.preview === state.rootSessionPreview;
      name = (!inheritedPreview && thread.preview) || pathName || identity;
    }
    var metaParts = [];
    if (!isMain && identity && identity !== name) metaParts.push(identity);
    if (!isMain) {
      metaParts.push(agentThreadShortId(thread));
    }
    if (Number.isFinite(Number(thread.size))) {
      metaParts.push(formatSize(Number(thread.size)));
    } else if (isMain) {
      metaParts.push(shortSessionId(
        thread.sessionId,
        thread.nativeSessionId,
        thread.runtime || state.appState.runtime,
      ));
    }
    var selected = thread.sessionId === state.activeThreadId;
    var indent = isMain ? 0 : Math.min(4, Math.max(0, depth));
    return '<button class="agent-thread-row' + (selected ? ' selected' : '') + '"'
      + ' type="button" data-session-id="' + esc(thread.sessionId) + '"'
      + ' style="--agent-indent:' + indent + '"'
      + ' onclick="switchAgentThread(this.dataset.sessionId)">'
      + connectorHtml(indent, ancestorOpen.slice(0, indent - 1), isLast)
      + '<span class="agent-thread-copy"><span class="agent-thread-title">'
      + '<strong>' + esc(name) + '</strong>'
      + '<span class="badge ' + statusClass(thread.status, thread.backgroundTasks) + '">'
      + esc(statusLabel(thread.status, thread.backgroundTasks)) + '</span></span>'
      + '<span class="agent-thread-meta"><small>' + esc(metaParts.join(' · ')) + '</small>'
      + (thread.lastActive ? '<time>' + esc(timeAgo(thread.lastActive)) + '</time>' : '')
      + '</span>'
      + '</span></button>';
  }

  function childHtml(parentId, ancestorOpen, depth) {
    var children = childrenByParent.get(parentId) || [];
    return children.map(function (thread, index) {
      var isLast = index === children.length - 1;
      var grandchildren = childrenByParent.get(thread.sessionId) || [];
      return rowHtml(thread, depth, ancestorOpen, isLast)
        + childHtml(
          thread.sessionId,
          depth === 0 ? [] : ancestorOpen.concat(!isLast),
          depth + 1,
        );
    }).join('');
  }

  var root = byId.get(state.rootSessionId) || state.sessionThreads[0];
  if (!root) {
    list.innerHTML = '';
    return;
  }
  list.innerHTML = childHtml(root.sessionId, [], 0);
}

function renderAgentThreadsSkeleton() {
  var list = document.getElementById('agentThreadsList');
  if (!list) return;
  list.innerHTML = Array.from({ length: 3 }, function () {
    return '<div class="agent-thread-row agent-thread-skeleton">'
      + '<span class="agent-thread-copy">'
      + '<span class="agent-thread-title"><i class="skel agent-thread-skel-name"></i>'
      + '<i class="skel agent-thread-skel-status"></i></span>'
      + '<span class="agent-thread-meta"><i class="skel agent-thread-skel-detail"></i>'
      + '<i class="skel agent-thread-skel-time"></i></span></span></div>';
  }).join('');
}

async function openAgentThreadsModal() {
  var modal = document.getElementById('agentThreadsModal');
  if (!modal) return;
  var rootSessionId = state.rootSessionId;
  updateAgentThreadsMainButton();
  modal.style.display = 'flex';
  modal.classList.remove('open');
  void modal.offsetWidth;
  modal.classList.add('open');
  if (state.sessionThreads.length > 1) renderAgentThreadsModal();
  else renderAgentThreadsSkeleton();
  try {
    await refreshSessionThreads();
  } catch (error) {
    if (rootSessionId !== state.rootSessionId) return;
    var list = document.getElementById('agentThreadsList');
    if (list && state.sessionThreads.length <= 1) {
      list.innerHTML = '<div class="agent-thread-empty">Unable to load agents</div>';
    }
    return;
  }
  if (rootSessionId !== state.rootSessionId
    || !modal.classList.contains('open')) return;
  renderAgentThreadsModal();
}

function closeAgentThreadsModal() {
  var modal = document.getElementById('agentThreadsModal');
  if (!modal) return;
  modal.classList.remove('open');
  var box = modal.querySelector('.agent-threads-box');
  var reduceMotion = window.matchMedia
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!box || reduceMotion) {
    modal.style.display = 'none';
    return;
  }
  var settled = false;
  var fallbackTimer = 0;
  function finishClose(event) {
    if (settled) return;
    if (event && (event.target !== box || event.propertyName !== 'transform')) return;
    settled = true;
    clearTimeout(fallbackTimer);
    box.removeEventListener('transitionend', finishClose);
    if (!modal.classList.contains('open')) modal.style.display = 'none';
  }
  box.addEventListener('transitionend', finishClose);
  fallbackTimer = setTimeout(finishClose, 320);
}

function switchAgentThread(sessionId) {
  var thread = state.sessionThreads.find(function (candidate) {
    return candidate.sessionId === sessionId;
  });
  if (!thread || sessionId === state.activeThreadId) {
    closeAgentThreadsModal();
    return;
  }
  closeAgentThreadsModal();
  loadMessages(sessionId, thread.preview || thread.agentName || '', {
    rootSessionId: state.rootSessionId,
    rootSessionPreview: state.rootSessionPreview,
    preserveThreads: true,
    canSend: thread.canSend !== false,
  });
}

function showInputBar(visible) {
  var bar = document.getElementById('input-bar');
  var scrollButton = document.getElementById('scroll-bottom-btn');
  bar.style.display = visible ? 'flex' : 'none';
  scrollButton.style.display = visible ? '' : 'none';
  if (visible) {
    applyThreadInputState();
    if (typeof initVoiceButton === 'function') initVoiceButton();
  }
  if (!visible) {
    deactivateComposerDraft();
    if (typeof dismissPermissionPrompt === 'function') dismissPermissionPrompt();
    if (typeof window.closeSlashPopup === 'function') window.closeSlashPopup();
    document.getElementById('scroll-bottom-btn').classList.remove('visible');
    document.body.classList.remove('new-session');
    // Restore input-bar to body if it was moved into #content
    if (bar.parentElement !== document.body) document.body.appendChild(bar);
    state.wsRunning = false;
    updateSpinner();
  }
}

function applyThreadInputState() {
  var bar = document.getElementById('input-bar');
  var input = document.getElementById('msg-input');
  if (!bar || !input) return;
  var blocked = !state.activeThreadCanSend;
  bar.toggleAttribute('inert', blocked);
  bar.setAttribute('aria-disabled', String(blocked));
  input.readOnly = blocked;
  input.placeholder = blocked ? 'Subagent is read-only' : 'Send a message...';
  if (blocked) {
    input.value = '';
    input.style.height = 'auto';
  }
  if (typeof updateSendBtn === 'function') updateSendBtn();
}

function resetSessionThreads() {
  closeAgentThreadsModal();
  state._titleRename = null;
  state.threadRequestVersion++;
  state.rootSessionId = null;
  state.rootSessionPreview = '';
  state.activeThreadId = null;
  state.activeThreadCanSend = true;
  state.sessionThreads = [];
  var list = document.getElementById('agentThreadsList');
  if (list) list.innerHTML = '';
}

function saveNav() {
  sessionStorage.setItem('baton-nav', JSON.stringify(state.appState));
}

function navigateUp() {
  if (window.closeProjectTerminal?.()) return true;
  if (state.selectMode) { exitSelectMode(); return true; }

  var active = document.activeElement;
  if (active && typeof active.blur === 'function') active.blur();

  // A session opened from search results goes back to the results.
  var backToSearch = window.takeSessionSearchReturn?.() === true;
  var moved = navigateUpPage();
  if (moved && backToSearch) window.openSessionSearch({ restore: true });
  return moved;
}

function navigateUpPage() {
  var previous = takePreviousNavigation();
  if (previous) {
    if (previous.session && previous.device && previous.project) {
      state.appState = previous;
      loadMessages(previous.session, previous.sessionPreview);
    } else if (previous.project && previous.device) {
      loadSessions(previous.device, previous.project.hash, previous.project.name);
    } else if (previous.device) {
      loadProjects(previous.device);
    } else {
      loadDevices();
    }
    return true;
  }

  var device = state.appState.device;
  var project = state.appState.project;
  if (state.appState.session && device && project) {
    loadSessions(device, project.hash, project.name);
    return true;
  }
  if (project && device) {
    loadProjects(device);
    return true;
  }
  if (device) {
    loadDevices();
    return true;
  }
  return false;
}

function projectListOptions(device) {
  return {
    key: 'projects:' + device,
    itemsKey: 'projects',
    idKey: 'projectHash',
    skeleton: '<div class="list">' + skeletonItems(4, 'project') + '</div>',
    html: function (data) { return projectsHtml(device, data, false); },
    render: function (data) { renderProjects(device, data); },
    fetchPage: function (cursor) {
      var params = { device: device, limit: LIST_PAGE_SIZE };
      if (cursor) params.cursor = cursor;
      return api('/api/bridge/projects', params);
    }
  };
}

function sessionListOptions(device, projectHash) {
  return {
    key: 'sessions:' + device + ':' + projectHash,
    itemsKey: 'sessions',
    idKey: 'sessionId',
    skeleton: '<div class="list">' + skeletonItems(5, 'session') + '</div>',
    html: function (data) { return sessionsHtml(device, projectHash, data, false); },
    render: function (data) { renderSessions(device, projectHash, data); },
    pausePreload: function () {
      var org = peekSessionOrg(device, projectHash);
      var entry = _listPages.peek('sessions:' + device + ':' + projectHash);
      return !!entry && shouldPausePreload(
        org, entry.items, isSectionOpen(device, projectHash, 'archived'), orgNow(org)
      );
    },
    fetchPage: function (cursor) {
      var params = { device: device, project: projectHash, limit: LIST_PAGE_SIZE };
      if (cursor) params.cursor = cursor;
      return api('/api/bridge/sessions', params);
    }
  };
}

function listData(options, items) {
  var data = {};
  data[options.itemsKey] = items;
  return data;
}

function listTarget(targetState) {
  if (!targetState) {
    if (state.appState.session && state.appState.project) {
      targetState = {
        device: state.appState.device,
        project: state.appState.project,
        session: null
      };
    } else if (state.appState.project) {
      targetState = { device: state.appState.device, project: null, session: null };
    }
  }
  if (!targetState || !targetState.device) return null;
  if (!targetState.project) {
    return Object.assign({ state: targetState }, projectListOptions(targetState.device));
  }
  if (!targetState.session) {
    return Object.assign(
      { state: targetState },
      sessionListOptions(targetState.device, targetState.project.hash)
    );
  }
  return null;
}

function preloadListTarget(target) {
  var memory = target && _listPages.peek(target.key);
  if (!target || (memory && memory.loaded) || readListCache(target.key) || _listPrefetches[target.key]) return;
  _listPrefetches[target.key] = target.fetchPage(null).then(function (data) {
    writeListCache(target.key, data);
    return data;
  }).catch(function () {
    return null;
  });
}

function previewBreadcrumb(targetState) {
  var parts = [];
  if (targetState.device) {
    parts.push('<a>' + esc(targetState.device) + '</a>');
  }
  if (targetState.project) {
    parts.push('<a>' + esc(targetState.project.name) + '</a>');
  }
  return '<div class="breadcrumb-nav">'
    + parts.join('<span class="breadcrumb-sep">/</span>')
    + '</div>';
}

function prepareNavigationPreview(targetState) {
  var target = listTarget(targetState);
  if (!target) return null;

  var memory = _listPages.peek(target.key);
  var cached = memory && memory.loaded
    ? listData(target, memory.items)
    : readListCache(target.key);
  preloadListTarget(target);
  var topBar = document.querySelector('body > .top-bar');
  if (!topBar) return null;

  return {
    topBarHtml: topBar.innerHTML,
    breadcrumbHtml: previewBreadcrumb(target.state),
    breadcrumbDisplay: 'flex',
    contentHtml: cached ? target.html(cached) : target.skeleton,
    scrollTop: memory && memory.loaded ? memory.scrollTop : 0
  };
}

attachEdgeBackGesture(navigateUp, prepareNavigationPreview);
document.addEventListener('click', function (e) {
  if (e.target.closest('a[href="setup.html"]')) savePagePreview();
}, true);

migrateLegacyListCache();

function captureListAnchor(content) {
  var top = content.getBoundingClientRect().top;
  var items = content.querySelectorAll('.list > .item[data-id]');
  for (var i = 0; i < items.length; i++) {
    var rect = items[i].getBoundingClientRect();
    if (rect.bottom >= top) {
      return { id: items[i].getAttribute('data-id'), offset: rect.top - top };
    }
  }
  return null;
}

function restoreListPosition(content, scrollTop, anchor) {
  content.scrollTop = scrollTop || 0;
  if (!anchor) return;
  var items = content.querySelectorAll('.list > .item[data-id]');
  for (var i = 0; i < items.length; i++) {
    if (items[i].getAttribute('data-id') !== anchor.id) continue;
    var top = content.getBoundingClientRect().top;
    content.scrollTop += layoutPixels(items[i].getBoundingClientRect().top - top - anchor.offset);
    return;
  }
}

function renderListEntry(options, entry, scrollTop, anchor) {
  var content = document.getElementById('content');
  options.render(listData(options, entry.items));
  restoreListPosition(content, scrollTop, anchor);
  entry.scrollTop = content.scrollTop;
}

function setBreadcrumbLoading(loading) {
  setBreadcrumbItemsLoading(
    document.querySelectorAll('#breadcrumb .breadcrumb-nav a'),
    loading,
  );
}

function setListLoading(loading) {
  var content = document.getElementById('content');
  content.classList.toggle('list-loading', loading);
  var existing = content.querySelector('.loading-more');
  if (!loading) {
    if (existing) existing.remove();
    return;
  }
  if (!existing && content.querySelector('.list')) {
    content.insertAdjacentHTML('beforeend', '<div class="loading-more">'
      + loadingSpinner({ size: 'small', label: 'Loading more' }) + '</div>');
  }
}

function rememberActiveListScroll() {
  if (!_activeListKey) return;
  var content = document.getElementById('content');
  _listPages.rememberScroll(_activeListKey, content.scrollTop);
}

function deactivateList() {
  rememberActiveListScroll();
  setListLoading(false);
  detachLongPress(document.getElementById('content'));
  _activeListKey = null;
  _activeListOptions = null;
}

function invalidatePagedList(key) {
  invalidateListCache(key);
  _listPages.invalidate(key);
  delete _listPrefetches[key];
}

function isCurrentList(options, navVersion, requestId) {
  var entry = _listPages.peek(options.key);
  return _navVersion === navVersion
    && _activeListKey === options.key
    && entry
    && entry.requestId === requestId;
}

function isLatestListRequest(options, requestId) {
  var entry = _listPages.peek(options.key);
  return entry && entry.requestId === requestId;
}

async function loadPagedList(options, navVersion) {
  var content = document.getElementById('content');
  var entry = _listPages.get(options.key);
  var hadMemory = entry.loaded;
  var cached = hadMemory ? null : readListCache(options.key);
  var previousOrder = hadMemory
    ? entry.items.slice(0, LIST_PAGE_SIZE).map(function (item) { return item[options.idKey]; })
    : null;
  _activeListKey = options.key;
  _activeListOptions = options;

  setListLoading(false);
  setBreadcrumbLoading(true);
  if (hadMemory) {
    renderListEntry(options, entry, entry.scrollTop, null);
  } else if (cached) {
    entry = _listPages.applyFirst(options.key, cached, options.itemsKey, options.idKey, false);
    renderListEntry(options, entry, 0, null);
  } else {
    detachLongPress(content);
    content.innerHTML = options.skeleton;
    content.scrollTop = 0;
  }

  var requestId = _listPages.begin(options.key, true);
  var refreshed = false;
  try {
    var prefetched = _listPrefetches[options.key];
    delete _listPrefetches[options.key];
    var fresh = prefetched ? await prefetched : await options.fetchPage(null);
    if (!fresh) fresh = await options.fetchPage(null);
    if (isLatestListRequest(options, requestId)) writeListCache(options.key, fresh);
    if (!isCurrentList(options, navVersion, requestId)) return;
    await waitForListPointer();
    if (!isCurrentList(options, navVersion, requestId)) return;

    var anchor = hadMemory ? captureListAnchor(content) : null;
    var keepScroll = content.scrollTop;
    var preserveLoaded = hadMemory && entry.items.length > LIST_PAGE_SIZE;
    entry = _listPages.applyFirst(
      options.key, fresh, options.itemsKey, options.idKey, preserveLoaded
    );
    var orderChanged = previousOrder && previousOrder.some(function (id, index) {
      return !entry.items[index] || entry.items[index][options.idKey] !== id;
    });
    renderListEntry(options, entry, orderChanged ? 0 : keepScroll, orderChanged ? null : anchor);
    refreshed = true;
  } catch (e) {
    if (_navVersion === navVersion && _activeListKey === options.key && !entry.loaded) {
      content.innerHTML = '<div class="empty">Error: ' + esc(e.message) + '</div>';
    }
  } finally {
    var stillCurrent = isCurrentList(options, navVersion, requestId);
    _listPages.finish(options.key, requestId);
    if (stillCurrent) {
      setBreadcrumbLoading(false);
      if (refreshed) maybeLoadNextListPage();
    }
  }
}

async function loadNextListPage() {
  var options = _activeListOptions;
  if (!options) return;
  var entry = _listPages.peek(options.key);
  if (!entry || !entry.loaded || !entry.hasMore || !entry.nextCursor) return;
  var requestId = _listPages.begin(options.key, false);
  if (requestId === null) return;

  var navVersion = _navVersion;
  var cursor = entry.nextCursor;
  var appended = false;
  setListLoading(true);
  try {
    var page = await options.fetchPage(cursor);
    if (!isCurrentList(options, navVersion, requestId)) return;
    await waitForListPointer();
    if (!isCurrentList(options, navVersion, requestId)) return;
    var content = document.getElementById('content');
    var keepScroll = content.scrollTop;
    entry = _listPages.append(options.key, page, options.itemsKey, options.idKey);
    renderListEntry(options, entry, keepScroll, null);
    appended = true;
  } catch (e) {
    // Keep the loaded pages; the next scroll retries this cursor.
  } finally {
    var stillCurrent = isCurrentList(options, navVersion, requestId);
    _listPages.finish(options.key, requestId);
    if (stillCurrent) {
      setListLoading(false);
      if (appended) maybeLoadNextListPage();
    }
  }
}

function maybeLoadNextListPage() {
  if (!_activeListOptions || state.appState.session) return;
  if (_activeListOptions.pausePreload && _activeListOptions.pausePreload()) return;
  var content = document.getElementById('content');
  var distance = content.scrollHeight - content.scrollTop - content.clientHeight;
  if (distance < LIST_PRELOAD_PX) loadNextListPage();
}

function toggleActiveSessions() {
  var grid = document.getElementById('active-section');
  var title = grid && grid.previousElementSibling;
  if (!grid) return;
  var show = grid.style.display === 'none';
  grid.style.display = show ? '' : 'none';
  if (title) title.classList.toggle('expanded', show);
  sessionStorage.setItem('apeek_activeCollapsed', show ? '0' : '1');
}

// ---- Active session card click ----
function openActiveSession(el) {
  var d = el.dataset;
  state.appState = {
    device: d.device,
    project: { hash: d.phash, name: d.pname },
    session: null,
    sessionPreview: '',
    isAgent: d.isagent === 'true',
    runtime: sessionRuntime(d.sid, d.runtime)
  };
  loadMessages(d.sid, d.preview);
}

function openSession(el) {
  if (el.dataset.archived && state.appState.device && state.appState.project) {
    updateSessionOrg(state.appState.device, state.appState.project.hash, 'unarchive', {
      sessionIds: [el.dataset.sid],
    }).catch(function () {});
  }
  state.appState.isAgent = el.dataset.isagent === 'true';
  state.appState.runtime = sessionRuntime(el.dataset.sid, el.dataset.runtime);
  loadMessages(el.dataset.sid, el.dataset.preview);
}

async function openNotificationSession(target) {
  window.closeProjectTerminal?.({ keepAlive: false });
  markLeavingSessionSeen({
    device: target.device,
    project: { hash: target.projectHash },
    session: target.rootSessionId || target.sessionId,
  });
  state.appState = {
    device: target.device,
    project: { hash: target.projectHash, name: target.projectName || target.projectHash },
    session: null,
    sessionPreview: '',
    runtime: sessionRuntime(target.sessionId),
  };
  return loadMessages(target.sessionId, target.sessionTitle || '', {
    rootSessionId: target.rootSessionId || target.sessionId,
  });
}

function shortModel(m) {
  return (m || 'unknown').replace(/^claude-/, '');
}

// ---- Devices ----
function rememberDevices(data) {
  (data?.devices || []).forEach(function (device) {
    state.deviceOnlineMap[device.deviceName] = device.online;
    state.deviceDisplayNameMap[device.deviceName] = device.deviceDisplayName || device.deviceName;
  });
  window.__deviceDisplayNames = state.deviceDisplayNameMap;
}

async function loadDevices() {
  window.deactivateProjectTerminal?.();
  window.deactivateProjectFiles?.();
  window.deactivateGitStatus?.();
  window.deactivateSessionSearch?.();
  resetSessionThreads();
  deactivateList();
  var wasHome = !state.appState.device && !state.appState.project && !state.appState.session;
  var homePreview = prepareNavigation({ device: null, project: null, session: null });
  var myNav = ++_navVersion;
  if (state.selectMode) { state.selectMode = false; state.selectType = null; state.selected = new Set(); }
  state.appState = { device: null, project: null, session: null, sessionPreview: '' };
  markCurrentRoute(state.appState);
  disconnectWs();
  showInputBar(false);
  updateBreadcrumb();
  if (window.__homeLoadPromise) document.getElementById('top-right').classList.add('syncing');
  saveNav();
  attachLongPress(document.getElementById('content'), 'device', openDeviceDeleteModal);

  // The inline shell starts the cold-load run before app.js arrives. Reuse it
  // instead of launching a second request/render pipeline.
  if (window.__homeLoadPromise && wasHome) {
    window.__preload = null;
    return window.__homeLoadPromise.then(function (fresh) {
      if (_navVersion !== myNav || !fresh || !fresh[1]) return;
      rememberDevices(fresh[1]);
    });
  }

  var preload = wasHome ? window.__preload : null;
  window.__preload = null;
  var activePromise = (preload && preload.active) || api('/api/bridge/active-sessions', window.__homeActiveParams?.());
  var devicesPromise = (preload && preload.devices) || api('/api/bridge/devices');
  return window.__loadHome(activePromise, devicesPromise, {
    resetScroll: !homePreview,
    restoreSnapshot: homePreview,
    isCurrent: function () { return _navVersion === myNav; },
    onFresh: function (_activeData, devData) {
      rememberDevices(devData);
      showStats(devData.devices.length + ' device(s)');
    }
  });
}

function refreshForegroundView() {
  if (document.visibilityState !== 'visible') return Promise.resolve(false);
  if (document.getElementById('projectTerminalPage')) return Promise.resolve(false);
  if (_foregroundRefresh) return _foregroundRefresh;
  _foregroundRefresh = Promise.resolve().then(function () {
    if (state.sessionSearchOpen) {
      var searchJobs = [window.refreshSessionSearch?.()];
      if (state.appState.session && typeof window.resumeSessionForeground === 'function') {
        searchJobs.push(window.resumeSessionForeground());
      }
      return Promise.all(searchJobs);
    }
    if (state.projectFilesOpen || state.gitStatusOpen) {
      var jobs = [state.projectFilesOpen ? window.refreshProjectFiles?.() : window.refreshGitStatus?.()];
      if (state.appState.session && typeof window.resumeSessionForeground === 'function') {
        jobs.push(window.resumeSessionForeground());
      }
      return Promise.all(jobs);
    }
    if (state.appState.session) {
      return typeof window.resumeSessionForeground === 'function'
        ? window.resumeSessionForeground()
        : false;
    }
    if (state.appState.project && state.appState.device) {
      return loadSessions(
        state.appState.device,
        state.appState.project.hash,
        state.appState.project.name,
      );
    }
    if (state.appState.device) return loadProjects(state.appState.device);
    return loadDevices();
  }).finally(function () {
    _foregroundRefresh = null;
  });
  return _foregroundRefresh;
}

function handleVisibilityChange() {
  if (document.visibilityState === 'hidden') {
    _pageWasHidden = true;
    markCurrentSessionSeen();
    return;
  }
  if (!_pageWasHidden) return;
  _pageWasHidden = false;
  refreshForegroundView();
}

document.addEventListener('visibilitychange', handleVisibilityChange);

// ---- Projects ----
function projectsHtml(device, data, sel) {
  return '<div class="list' + (sel ? ' select-mode' : '') + '">' + data.projects.map(function (p) {
    var rc = p.runningCount || 0, ic = p.needsInputCount || 0;
    var projHref = '#/' + encodeURIComponent(device) + '/' + encodeURIComponent(p.projectHash);
    // Nav onclick always baked; in select mode the capture click handler intercepts + toggles.
    var onclick = 'loadSessions(\'' + esc(device) + '\',\'' + esc(p.projectHash) + '\',\'' + esc(p.projectName) + '\');return false;';
    return '<a class="item project-item" data-id="' + esc(p.projectHash) + '" href="' + projHref + '" onclick="' + onclick + '">'
      + (sel ? selectBox(p.projectHash) : '')
      + '<div class="item-main"><div class="item-top"><span class="title">' + esc(p.projectName) + '</span><span class="item-time">' + timeAgo(p.lastActive) + '</span></div>'
      + '<div class="subtitle">' + esc(p.projectPath) + '</div>'
      + '<div class="item-bottom"><span class="meta-left">' + p.sessionCount + ' sessions</span><span class="item-status">' + rc + ' running &middot; ' + ic + ' needs input</span></div></div>'
      + '</a>';
  }).join('') + '</div>';
}

function renderProjects(device, data) {
  var content = document.getElementById('content');
  var sel = state.selectMode && state.selectType === 'project';
  detachLongPress(content);
  content.innerHTML = projectsHtml(device, data, sel);
  attachLongPress(content, 'project');
  showStats(data.projects.length + ' project(s)');
}

async function loadProjects(device) {
  window.deactivateProjectTerminal?.();
  window.deactivateProjectFiles?.();
  window.deactivateGitStatus?.();
  window.deactivateSessionSearch?.();
  resetSessionThreads();
  rememberActiveListScroll();
  document.body.classList.add('browse-view');
  var restoreLoadedPages = state.appState.device === device && !!state.appState.project;
  var options = projectListOptions(device);
  if (!restoreLoadedPages) _listPages.invalidate(options.key);
  prepareNavigation({ device: device, project: null, session: null });
  var myNav = ++_navVersion;
  if (state.selectMode) { state.selectMode = false; state.selectType = null; state.selected = new Set(); }
  state.appState = { device: device, project: null, session: null, sessionPreview: '' };
  markCurrentRoute(state.appState);
  disconnectWs();
  showInputBar(false);
  updateBreadcrumb();
  saveNav();
  return loadPagedList(options, myNav);
}

// ---- Sessions ----
function sessionsHtml(device, projectHash, data, sel) {
  if (!data.sessions.length) {
    return '<div class="empty">No sessions yet<br><br>'
      + '<button class="modal-btn cancel" onclick="startNewSession(\'' + esc(projectHash) + '\')">Start a session</button></div>';
  }
  var org = peekSessionOrg(device, projectHash);
  var now = orgNow(org);
  var sections = org ? sessionSections(org, data.sessions, now) : null;
  var item = function (s, color) {
    return sessionItemHtml(device, projectHash, s, sel, '', {
      color: color, unread: isUnread(org, s, now), flag: sessionFlag(org, s.sessionId),
    });
  };
  var items = function (list, color) { return list.map(function (s) { return item(s, color); }).join(''); };
  if (!sections || (!sections.groups.length && !sections.archived.length)) {
    return '<div class="list' + (sel ? ' select-mode' : '') + '">' + items(data.sessions) + '</div>';
  }
  var open = function (key) { return isSectionOpen(device, projectHash, key); };
  var html = sections.groups.map(function (g) {
    var key = 'g:' + g.id;
    return orgHeadHtml(key, g.name, String(g.sessions.length), open(key), true, g.color)
      + (open(key) ? items(g.sessions, g.color) : '');
  }).join('');
  if (sections.groups.length) {
    html += orgHeadHtml('ungrouped', 'Sessions', String(sections.ungrouped.length), open('ungrouped'), false);
  }
  if (!sections.groups.length || open('ungrouped')) html += items(sections.ungrouped);
  var entry = _listPages.peek('sessions:' + device + ':' + projectHash);
  // Later pages can only hold archived Sessions if something archives them.
  var laterMayArchive = entry && entry.hasMore && (org.autoArchiveDays > 0
    || Object.values(org.marks).some(function (m) { return m && m.a; }));
  if (!sections.archived.length && !laterMayArchive) {
    return '<div class="list sectioned' + (sel ? ' select-mode' : '') + '">' + html + '</div>';
  }
  var more = laterMayArchive && !open('archived') ? '+' : '';
  html += orgHeadHtml('archived', 'Archived', sections.archived.length + more, open('archived'), false);
  if (open('archived')) {
    html += sections.archived.map(function (s) {
      return sessionItemHtml(device, projectHash, s, sel, 'archived', { flag: sessionFlag(org, s.sessionId) });
    }).join('');
  }
  return '<div class="list sectioned' + (sel ? ' select-mode' : '') + '">' + html + '</div>';
}

var GROUP_ICON_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"'
  + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3 9 5-9 5-9-5 9-5z"/><path d="m3 13 9 5 9-5"/></svg>';
var ARCHIVE_ICON_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"'
  + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="5" rx="1"/>'
  + '<path d="M5 9v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9"/><path d="M10 13h4"/></svg>';
var FLAG_ICON_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"'
  + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="flag-cloth" d="M5 15s1-1 4-1 5 2 8 2 3-1 3-1V3s-1 1-3 1-5-2-8-2-4 1-4 1z"/>'
  + '<path d="M5 22V15"/></svg>';
var UNARCHIVE_ICON_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"'
  + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="5" rx="1"/>'
  + '<path d="M5 9v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9"/><path d="m9 15 3-3 3 3"/><path d="M12 12v6"/></svg>';

// The toggle and the group menu are sibling buttons, so both stay reachable by keyboard and screen readers.
function orgHeadHtml(key, name, count, open, menu, color) {
  return '<div class="org-head' + (open ? ' open' : '') + '" data-section="' + esc(key) + '">'
    + '<button class="org-toggle" type="button" aria-expanded="' + open + '" onclick="toggleOrgSection(this.parentNode)">'
    + '<svg class="org-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"'
    + ' stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>'
    + (color ? '<span class="group-dot" data-group-color="' + color + '" aria-hidden="true"></span>' : '')
    + '<span class="org-name">' + esc(name) + '</span><span class="org-count">' + esc(count) + '</span></button>'
    + (menu ? '<button class="org-menu" type="button" aria-label="Group options" title="Group options"'
      + ' onclick="openOrgGroupMenu(this)">'
      + '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">'
      + '<circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg></button>' : '')
    + '</div>';
}

// `mark`: { color } of the Session's group, { unread } when it finished and has not been opened since,
// { flag } when it is flagged to follow up (session-org.js sessionFlag).
function sessionItemHtml(device, projectHash, s, sel, archived, mark) {
    mark = mark || {};
    var sessionHref = '#/' + encodeURIComponent(device) + '/' + encodeURIComponent(projectHash) + '/' + s.sessionId;
    var agentCount = Math.max(0, Number(s.agentCount) || 0);
    var agentBadge = s.isAgent && !agentCount ? '<span class="badge agent">Agent</span>' : '';
    var childAgentsBadge = agentCount
      ? '<span class="badge agent">' + agentCount + ' agent' + (agentCount === 1 ? '' : 's') + '</span>'
      : '';
    var displayStatus = s.status;
    var sLabel = statusLabel(displayStatus, s.backgroundTasks);
    var sClass = statusClass(displayStatus, s.backgroundTasks);
    var statusBadge = '<span class="badge ' + sClass + '">' + sLabel + '</span>';
    var detachedCount = detachedJobCount(s);
    var detachedBadge = detachedCount
      ? '<span class="badge detached" title="' + esc(detachedTitle(s)) + '">' + detachedCount + ' detached</span>'
      : '';
    var runtime = sessionRuntime(s.sessionId);
    var nativeId = nativeSessionId(s.sessionId, '', runtime);
    var shortId = shortSessionId(s.sessionId, '', runtime);
    var title = attachmentPreviewText(s.preview || (s.isAgent && s.agentName) || 'No preview');
    var resumeCommand = (runtime === 'codex' ? 'codex resume ' : 'claude --resume ') + nativeId;
    var sidLabel = '<span class="meta-sid-copy" title="Copy ' + esc(resumeCommand) + '"'
      + ' data-copy="' + esc(resumeCommand) + '">' + esc(shortId) + '</span>';
    var metadata = '<span>' + esc(s.model || 'unknown model') + '</span>'
      + '<span class="meta-sid" title="' + esc(nativeId) + '"> &middot; ' + sidLabel + '</span>'
      + '<span> &middot; ' + formatSize(s.size) + '</span>';
    var secondary = s.status === 'needs_input' && s.agentDetail
      ? '<span class="session-secondary-toggle" role="button" tabindex="0" aria-label="Show session metadata">'
        + '<span class="session-secondary-view session-detail-view">' + esc(s.agentDetail) + '</span>'
        + '<span class="session-secondary-view session-meta-view">' + metadata + '</span></span>'
      : detachedCount
      ? '<span class="session-secondary-toggle detached" role="button" tabindex="0" aria-label="Show session metadata"'
        + ' data-detail-label="Show detached commands" title="' + esc(detachedTitle(s)) + '">'
        + '<span class="session-secondary-view session-detail-view">' + esc(detachedSummary(s)) + '</span>'
        + '<span class="session-secondary-view session-meta-view">' + metadata + '</span></span>'
      : '<span class="session-secondary-static">' + metadata + '</span>';
    // Nav onclick always baked; in select mode the capture click handler intercepts + toggles.
    var onclick = 'if(window.getSelection().toString())return false;openSession(this);return false;';
    var flagIcon = mark.flag ? '<i class="session-flag" role="img" aria-label="Follow up" title="'
      + esc(mark.flag.note || 'Flagged to follow up') + '">' + FLAG_ICON_SVG + '</i>' : '';
    var flagNote = mark.flag && mark.flag.note ? '<div class="session-flag-note">' + esc(mark.flag.note) + '</div>' : '';
    return '<a class="item session-item' + (mark.unread ? ' unread' : '') + (mark.flag ? ' flagged' : '') + '" data-id="' + esc(s.sessionId) + '" href="' + sessionHref + '" data-sid="' + esc(s.sessionId) + '" data-preview="' + esc(s.preview || '') + '" data-runtime="' + runtime + '" data-isagent="' + (s.isAgent ? 'true' : '') + '"' + (archived ? ' data-archived="1"' : '') + (mark.color ? ' data-group-color="' + mark.color + '"' : '') + ' onclick="' + onclick + '">'
      + (sel ? selectBox(s.sessionId) : '')
      + '<div class="item-main"><div class="item-top">' + (mark.unread ? UNREAD_DOT_HTML : '') + flagIcon + '<span class="title">' + esc(title) + '</span>'
      + sessionRenameButton()
      + '<span class="session-badges">' + agentBadge + childAgentsBadge + detachedBadge + statusBadge + runtimeIcon(s.sessionId, runtime) + '</span></div>'
      + flagNote
      + '<div class="item-bottom session-item-bottom"><span class="session-secondary-slot">' + secondary + '</span>'
      + '<span class="item-time">' + timeAgo(s.lastActive) + '</span></div></div>'
      + '</a>';
}

function activeSessionList() {
  var options = _activeListOptions;
  if (!options || state.appState.session || !state.appState.project) return null;
  if (options.key !== 'sessions:' + state.appState.device + ':' + state.appState.project.hash) return null;
  var entry = _listPages.peek(options.key);
  return entry && entry.loaded ? { options: options, entry: entry } : null;
}

// Re-render the open Session list in place after its org (groups / archive) changed.
async function rerenderSessionList(keepHead) {
  var list = activeSessionList();
  if (!list) return;
  await waitForListPointer();
  if (activeSessionList()?.entry !== list.entry) return;
  var content = document.getElementById('content');
  var findHead = function () {
    return Array.from(content.querySelectorAll('.org-head')).find(function (h) { return h.dataset.section === keepHead; });
  };
  var head = keepHead && findHead();
  var headTop = head ? head.getBoundingClientRect().top : 0;
  var focused = head && head.contains(document.activeElement) ? document.activeElement.className : '';
  // At the top, stay at the top: a group created above the first row should be visible.
  var anchor = head || content.scrollTop <= 0 ? null : captureListAnchor(content);
  renderListEntry(list.options, list.entry, content.scrollTop, anchor);
  if (head) {
    var next = findHead();
    if (next) content.scrollTop += layoutPixels(next.getBoundingClientRect().top - headTop);
    list.entry.scrollTop = content.scrollTop;
    var refocus = next && focused && next.querySelector('.' + focused.split(' ')[0]);
    if (refocus) refocus.focus({ preventScroll: true });
  }
  if (state.selectMode) updateBreadcrumb();
  maybeLoadNextListPage();
}

function refreshSessionOrg(device, projectHash, navVersion) {
  fetchSessionOrg(device, projectHash).then(function () {
    if (navVersion === _navVersion) rerenderSessionList();
  }, function () {});
}

function toggleOrgSection(head) {
  var app = state.appState;
  if (!app.project) return;
  var key = head.dataset.section;
  setSectionOpen(app.device, app.project.hash, key, !isSectionOpen(app.device, app.project.hash, key));
  rerenderSessionList(key);
}

function selectedSessionRows() {
  var list = activeSessionList();
  var org = peekSessionOrg(state.appState.device, state.appState.project?.hash);
  var rows = mergedSessions(org, list ? list.entry.items : []);
  return { org: org, rows: rows.filter(function (s) { return state.selected.has(s.sessionId); }) };
}

function selectedSessionsArchived() {
  var picked = selectedSessionRows();
  var now = orgNow(picked.org);
  return picked.rows.length > 0 && picked.rows.every(function (s) {
    return sessionPlacement(picked.org, s, now).archived;
  });
}

async function applySessionOrg(op, extra) {
  var app = state.appState;
  await updateSessionOrg(app.device, app.project.hash, op, extra);
  if (state.selectMode) exitSelectMode();
  await rerenderSessionList();
}

async function archiveSelectedSessions(button) {
  if (!state.selected.size || !state.appState.project) return;
  var unarchive = selectedSessionsArchived();
  setButtonLoading(button, unarchive ? 'Unarchiving' : 'Archiving');
  try {
    await applySessionOrg(unarchive ? 'unarchive' : 'archive', { sessionIds: Array.from(state.selected) });
  } catch (e) {
    setButtonLoading(button);
    showToast((unarchive ? 'Unarchive' : 'Archive') + ' failed: ' + e.message);
  }
}

function openSessionGroupPicker() {
  if (!state.selected.size || !state.appState.project) return;
  var picked = selectedSessionRows();
  var ids = Array.from(state.selected);
  openGroupPicker({
    count: ids.length,
    groups: picked.org ? picked.org.groups : [],
    anyGrouped: !!picked.org && ids.some(function (id) { return picked.org.marks[id]?.g; }),
    onMove: function (groupId) { return applySessionOrg('move', { groupId: groupId, sessionIds: ids }); },
    onCreate: function (name) { return applySessionOrg('create_group', { name: name, sessionIds: ids }); },
    onUngroup: function () { return applySessionOrg('ungroup', { sessionIds: ids }); },
  });
}

// Session page: the open Session is the root Session, the one the list shows.
async function applyCurrentSessionOrg(op, extra) {
  var app = state.appState;
  var sessionId = app.session;
  await updateSessionOrg(app.device, app.project.hash, op, Object.assign({ sessionIds: [sessionId] }, extra));
  if (state.appState.session === sessionId) updateBreadcrumb();
}

async function openCurrentSessionGroupPicker() {
  var app = state.appState;
  if (!app.project || !app.session || app.session === '__new__') return;
  var sessionId = app.session;
  var org = peekSessionOrg(app.device, app.project.hash)
    || await fetchSessionOrg(app.device, app.project.hash).catch(function () { return null; });
  if (state.appState.session !== sessionId) return;
  var group = currentSessionGroup();
  openGroupPicker({
    count: 1,
    title: 'Move this session to group',
    currentGroupId: group ? group.id : '',
    groups: org ? org.groups : [],
    anyGrouped: !!group,
    onMove: function (groupId) { return applyCurrentSessionOrg('move', { groupId: groupId }); },
    onCreate: function (name) { return applyCurrentSessionOrg('create_group', { name: name }); },
    onUngroup: function () { return applyCurrentSessionOrg('ungroup'); },
  });
}

// Flags stay until removed; Home lists every flagged Session under Follow up.
async function openCurrentSessionFlag() {
  var app = state.appState;
  if (!app.project || !app.session || app.session === '__new__') return;
  var sessionId = app.session;
  if (!peekSessionOrg(app.device, app.project.hash)) {
    await fetchSessionOrg(app.device, app.project.hash).catch(function () {});
    if (state.appState.session !== sessionId) return;
  }
  var flag = currentSessionFlag();
  openFlagEditor({
    flagged: !!flag,
    note: flag ? flag.note : '',
    onSave: function (note) { return applyCurrentSessionOrg('flag', { note: note }); },
    onRemove: function () { return applyCurrentSessionOrg('unflag'); },
  });
}

// Home Follow up ✓.
async function unflagSession(device, projectHash, sessionId) {
  try {
    await updateSessionOrg(device, projectHash, 'unflag', { sessionIds: [sessionId] });
  } catch (e) {
    showToast('Could not remove the flag: ' + e.message);
    throw e;
  }
}

// An archive mark lapses while the Session is active, so a running Session is not archived.
async function archiveCurrentSession(button) {
  var app = state.appState;
  if (!app.project || !app.session || app.session === '__new__' || button.hasAttribute('aria-busy')) return;
  if (state.wsRunning || window.hasActivePermissionPrompt?.()) {
    showToast('Wait for this session to stop before archiving it');
    return;
  }
  var device = app.device;
  var project = app.project;
  var sessionId = app.session;
  setButtonLoading(button, 'Archiving');
  try {
    await updateSessionOrg(device, project.hash, 'archive', { sessionIds: [sessionId] });
  } catch (e) {
    if (state.appState.session === sessionId) updateBreadcrumb();
    showToast('Archive failed: ' + e.message);
    return;
  }
  if (state.appState.session !== sessionId) return;
  showToast('Archived');
  loadSessions(device, project.hash, project.name);
}

function refreshCurrentSessionOrg(navVersion) {
  var app = state.appState;
  if (!app.project) return;
  fetchSessionOrg(app.device, app.project.hash).then(function () {
    if (navVersion === _navVersion) updateBreadcrumb();
  }, function () {});
}

function openOrgGroupMenu(button) {
  var app = state.appState;
  var id = button.closest('.org-head')?.dataset.section.replace(/^g:/, '');
  var org = app.project && peekSessionOrg(app.device, app.project.hash);
  var group = org && org.groups.find(function (g) { return g.id === id; });
  if (!group) return;
  var list = activeSessionList();
  var count = sessionSections(org, list ? list.entry.items : [], orgNow(org)).groups
    .find(function (g) { return g.id === id; }).sessions.length;
  var device = app.device;
  var projectHash = app.project.hash;
  var keepOpen = async function (op, extra) {
    await updateSessionOrg(device, projectHash, op, Object.assign({ groupId: id }, extra));
    await rerenderSessionList('g:' + id);
  };
  openGroupMenu({
    group: group,
    count: count,
    position: function () {
      var groups = (peekSessionOrg(device, projectHash) || { groups: [] }).groups;
      var index = groups.findIndex(function (g) { return g.id === id; });
      return index < 0 ? null : {
        color: groupColor(groups[index]),
        index: index,
        groups: groups.map(function (g) { return { id: g.id, name: g.name, color: groupColor(g) }; }),
      };
    },
    onRename: function (name) { return applySessionOrg('rename_group', { groupId: id, name: name }); },
    onDelete: function () { return applySessionOrg('delete_group', { groupId: id }); },
    onColor: function (color) { return keepOpen('set_color', { color: color }); },
    onMove: function (offset) { return keepOpen('move_group', { offset: offset }); },
  });
}

var UNREAD_DOT_HTML = '<i class="unread-dot" role="img" aria-label="Unread" title="Finished — not opened yet"></i>';

// ---- Unread dots: a Session counts as seen when it is opened, left, hidden, or stops running on screen ----
var _seenWrites = new Map(); // device:project:sid → { again } while its write is in flight

function sessionListRow(device, projectHash, sessionId) {
  var entry = _listPages.peek('sessions:' + device + ':' + projectHash);
  var org = peekSessionOrg(device, projectHash);
  return mergedSessions(org, entry ? entry.items : []).find(function (s) { return s.sessionId === sessionId; }) || null;
}

function markViewedSeen(device, projectHash, sessionId) {
  if (!device || !projectHash || !sessionId || sessionId === '__new__') return;
  var key = device + ':' + projectHash + ':' + sessionId;
  var pending = _seenWrites.get(key);
  if (pending) { pending.again = true; return; }
  pending = { again: false };
  _seenWrites.set(key, pending);
  var row = sessionListRow(device, projectHash, sessionId);
  markSessionSeen(device, projectHash, sessionId, row && row.lastActive).catch(function () {}).then(function () {
    _seenWrites.delete(key);
    if (pending.again) markViewedSeen(device, projectHash, sessionId);
  });
}

function markCurrentSessionSeen() {
  var app = state.appState;
  if (app.project) markViewedSeen(app.device, app.project.hash, app.session);
}

function markLeavingSessionSeen(target) {
  var app = state.appState;
  if (!app.project || !app.session || app.session === '__new__') return;
  if (target && target.device === app.device && target.project?.hash === app.project.hash
    && target.session === app.session) return;
  markCurrentSessionSeen();
}

// Every route change goes through here, so leaving a Session marks it seen.
function prepareNavigation(target) {
  markLeavingSessionSeen(target);
  return prepareEdgeNavigation(target);
}

// A Session that finishes while on screen has been seen. (window timers stop with the page.)
var _watchedRun = { key: '', running: false };
window.setInterval(function () {
  var app = state.appState;
  var key = app.project && app.session && app.session !== '__new__'
    ? app.device + ':' + app.project.hash + ':' + app.session : '';
  var running = !!state.wsRunning;
  if (key && key === _watchedRun.key && _watchedRun.running && !running
    && document.visibilityState === 'visible') markCurrentSessionSeen();
  _watchedRun = { key: key, running: running };
}, 2000);

function sessionSeenLocally(device, projectHash, sessionId, lastActive) {
  return seenLocally(device, projectHash, sessionId, lastActive);
}

// ---- Session page ∧ / ∨: the rows the project's list shows (session-org.js navigableSessions) ----
var STEP_UP_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"'
  + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 15 6-6 6 6"/></svg>';
var STEP_DOWN_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"'
  + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
var MAX_STEP_PAGES = 3;
var _sessionNavLoads = {};
var _sessionNavRefreshes = {}; // sessionId -> refreshes tried

function sessionStepHtml() {
  return '<div class="session-step" role="group" aria-label="Switch session">'
    + '<button class="session-step-button" type="button" data-step="-1" disabled title="Previous session (above in the list)"'
    + ' aria-label="Previous session" onclick="event.stopPropagation();goToAdjacentSession(-1, this)">' + STEP_UP_SVG + '</button>'
    + '<button class="session-step-button" type="button" data-step="1" disabled title="Next session (below in the list)"'
    + ' aria-label="Next session" onclick="event.stopPropagation();goToAdjacentSession(1, this)">' + STEP_DOWN_SVG + '</button>'
    + '</div>';
}

function adjacentSessions() {
  var app = state.appState;
  if (!app.project || !app.session || app.session === '__new__') return null;
  var entry = _listPages.peek('sessions:' + app.device + ':' + app.project.hash);
  if (!entry || !entry.loaded) return null;
  var org = peekSessionOrg(app.device, app.project.hash);
  var now = orgNow(org);
  var isOpen = function (key) { return isSectionOpen(app.device, app.project.hash, key); };
  var rows = navigableSessions(org, entry.items, now, isOpen);
  // Later pages only add rows to the main list, and not once they are past the auto-archive age.
  var tailOpen = !(org && org.groups.length) || isOpen('ungrouped');
  return {
    rows: rows,
    index: rows.findIndex(function (s) { return s.sessionId === app.session; }),
    canLoadMore: entry.hasMore && !!entry.nextCursor && tailOpen && !shouldPausePreload(org, entry.items, false, now),
  };
}

function updateSessionStepButtons() {
  var box = document.querySelector('#breadcrumb .session-step');
  if (!box || box.dataset.loading) return;
  var nav = adjacentSessions();
  box.querySelector('[data-step="-1"]').disabled = !nav || nav.index <= 0;
  box.querySelector('[data-step="1"]').disabled = !nav || !(nav.index + 1 < nav.rows.length || nav.canLoadMore);
  if (nav && nav.index < 0) refreshSessionNavList();
}

// A Session newer than the loaded list (just created, or started on the computer): fetch the
// first page again, a few times while the Bridge catches up.
function refreshSessionNavList() {
  var app = state.appState;
  var sessionId = app.session;
  var tries = _sessionNavRefreshes[sessionId] || 0;
  if (tries >= 3) return;
  _sessionNavRefreshes[sessionId] = tries + 1;
  var options = sessionListOptions(app.device, app.project.hash);
  setTimeout(function () {
    if (state.appState.session !== sessionId) return;
    options.fetchPage(null).then(function (page) {
      _listPages.applyFirst(options.key, page, options.itemsKey, options.idKey, true);
      if (state.appState.session === sessionId) updateSessionStepButtons();
    }).catch(function () {});
  }, tries ? 5000 : 0);
}

// Opened from Home or a notification, the project's list may not be loaded yet.
function ensureSessionNavList(device, projectHash) {
  var options = sessionListOptions(device, projectHash);
  var entry = _listPages.peek(options.key);
  if (entry && entry.loaded) return Promise.resolve();
  var cached = readListCache(options.key);
  if (cached) {
    _listPages.applyFirst(options.key, cached, options.itemsKey, options.idKey, false);
    return Promise.resolve();
  }
  if (!_sessionNavLoads[options.key]) {
    _sessionNavLoads[options.key] = options.fetchPage(null).then(function (page) {
      writeListCache(options.key, page);
      var current = _listPages.peek(options.key);
      if (!current || !current.loaded) _listPages.applyFirst(options.key, page, options.itemsKey, options.idKey, false);
    }).finally(function () { delete _sessionNavLoads[options.key]; });
  }
  return _sessionNavLoads[options.key];
}

async function loadMoreSessionRows(device, projectHash) {
  var options = sessionListOptions(device, projectHash);
  var entry = _listPages.peek(options.key);
  if (!entry || !entry.hasMore || !entry.nextCursor) return false;
  var cursor = entry.nextCursor;
  var page = await options.fetchPage(cursor);
  entry = _listPages.peek(options.key);
  if (!entry) return false;
  if (entry.nextCursor === cursor) _listPages.append(options.key, page, options.itemsKey, options.idKey);
  return true;
}

// Load later pages until `found(nav)` holds; stops after MAX_STEP_PAGES or when the Session changes.
async function loadSessionRowsUntil(found) {
  var app = state.appState;
  var device = app.device;
  var projectHash = app.project.hash;
  var sessionId = app.session;
  var box = document.querySelector('#breadcrumb .session-step');
  var nav = adjacentSessions();
  if (box) box.dataset.loading = '1';
  try {
    for (var pages = 0; nav && !found(nav) && nav.canLoadMore && pages < MAX_STEP_PAGES; pages++) {
      if (!await loadMoreSessionRows(device, projectHash)) break;
      if (state.appState.session !== sessionId) return null;
      nav = adjacentSessions();
    }
  } finally {
    if (box) delete box.dataset.loading;
  }
  if (state.appState.session !== sessionId) return null;
  updateSessionStepButtons();
  return nav;
}

function prepareSessionStep(navVersion) {
  var app = state.appState;
  if (!app.project || !app.session || app.session === '__new__') return;
  ensureSessionNavList(app.device, app.project.hash).then(function () {
    if (navVersion !== _navVersion) return;
    updateSessionStepButtons();
    // An older Session from Home: find it on a later page so ∧ / ∨ start from its row.
    var nav = adjacentSessions();
    if (nav && nav.index < 0 && nav.canLoadMore) {
      loadSessionRowsUntil(function (n) { return n.index >= 0; }).catch(function () {});
    }
  }, function () {});
}

async function goToAdjacentSession(step, button) {
  if (button.disabled) return;
  var sessionId = state.appState.session;
  var nav = adjacentSessions();
  if (!nav) return;
  var target = nav.index + step >= 0 ? nav.rows[nav.index + step] : null;
  if (!target && step > 0 && nav.canLoadMore) {
    button.disabled = true;
    nav = await loadSessionRowsUntil(function (n) { return n.index + 1 < n.rows.length; }).catch(function () { return null; });
    if (!nav || state.appState.session !== sessionId) return;
    target = nav.rows[nav.index + 1];
  }
  if (!target) return;
  state.appState.isAgent = !!target.isAgent;
  state.appState.runtime = sessionRuntime(target.sessionId);
  loadMessages(target.sessionId, target.preview || '');
}

// ---- New Session: the group is chosen before the Session exists and applied after the first send ----
var _newSessionGroup = null; // { id } of an existing group or { name } of one to create

function newSessionGroupHtml() {
  var app = state.appState;
  var org = app.project && peekSessionOrg(app.device, app.project.hash);
  var pick = _newSessionGroup;
  var group = pick && pick.id && org ? org.groups.find(function (g) { return g.id === pick.id; }) : null;
  var name = group ? group.name : (pick && pick.name) || '';
  var color = group ? groupColor(group) : '';
  return '<button class="new-session-group-button' + (name ? ' has-group' : '') + '" type="button"'
    + (color ? ' data-group-color="' + color + '"' : '') + ' aria-haspopup="dialog"'
    + ' onclick="openNewSessionGroupPicker()">' + GROUP_ICON_SVG
    + (color ? '<span class="group-dot" aria-hidden="true"></span>' : '')
    + '<span class="new-session-group-name">' + esc(name ? 'Group: ' + name : 'No group') + '</span>'
    + '<span class="caret" aria-hidden="true">▾</span></button>';
}

function renderNewSessionGroup() {
  var box = document.querySelector('.new-session-group');
  if (box) box.innerHTML = newSessionGroupHtml();
}

async function openNewSessionGroupPicker() {
  var app = state.appState;
  if (app.session !== '__new__' || !app.project) return;
  var org = peekSessionOrg(app.device, app.project.hash)
    || await fetchSessionOrg(app.device, app.project.hash).catch(function () { return null; });
  if (state.appState.session !== '__new__') return;
  var pick = _newSessionGroup;
  openGroupPicker({
    count: 1,
    title: 'Put the new session in',
    noGroup: true,
    currentLabel: 'Selected',
    // A group still to be created has no row, so nothing shows as selected.
    currentGroupId: pick ? pick.id || null : '',
    groups: org ? org.groups : [],
    anyGrouped: false,
    onMove: function (groupId) { _newSessionGroup = { id: groupId }; renderNewSessionGroup(); },
    onCreate: function (name) { _newSessionGroup = { name: name }; renderNewSessionGroup(); },
    onUngroup: function () { _newSessionGroup = null; renderNewSessionGroup(); },
  });
}

function applyNewSessionGroup(sessionId) {
  var pick = _newSessionGroup;
  _newSessionGroup = null;
  var app = state.appState;
  if (!pick || !app.project) return;
  var device = app.device;
  var projectHash = app.project.hash;
  var write = pick.id
    ? updateSessionOrg(device, projectHash, 'move', { groupId: pick.id, sessionIds: [sessionId] })
    : updateSessionOrg(device, projectHash, 'create_group', { name: pick.name, sessionIds: [sessionId] });
  write.then(function () {
    if (state.appState.session === sessionId) updateBreadcrumb();
  }, function (e) {
    showToast('Could not put the session in the group: ' + e.message);
  });
}

function attachSessionIdCopy(container) {
  container.querySelectorAll('.meta-sid-copy').forEach(function (target) {
    var label = target.textContent;
    target.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      if (target.classList.contains('copied') || !navigator.clipboard?.writeText) return;
      navigator.clipboard.writeText(target.dataset.copy).then(function () {
        target.textContent = '✓';
        target.classList.add('copied');
        setTimeout(function () {
          target.textContent = label;
          target.classList.remove('copied');
        }, 2000);
      }, function () {});
    });
  });
}

function attachSessionSecondaryToggles(container) {
  container.querySelectorAll('.session-secondary-toggle').forEach(function (target) {
    function toggle(event) {
      event.preventDefault();
      event.stopPropagation();
      var showingMetadata = target.classList.toggle('show-meta');
      target.setAttribute('aria-label', showingMetadata
        ? target.dataset.detailLabel || 'Show pending request'
        : 'Show session metadata');
    }

    target.addEventListener('click', toggle);
    target.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' || event.key === ' ') toggle(event);
    });
  });
}

function renderSessions(device, projectHash, data) {
  var content = document.getElementById('content');
  var sel = state.selectMode && state.selectType === 'session';
  detachLongPress(content);
  content.innerHTML = sessionsHtml(device, projectHash, data, sel);
  if (!data.sessions.length) {
    showStats('0 session(s)');
    return;
  }
  var list = content.querySelector('.list');
  attachSessionIdCopy(list);
  attachSessionSecondaryToggles(list);
  attachLongPress(content, 'session');
  showStats(data.sessions.length + ' session(s)');
}

async function loadSessions(device, projectHash, projectName) {
  window.deactivateProjectTerminal?.();
  window.deactivateProjectFiles?.();
  window.deactivateGitStatus?.();
  window.deactivateSessionSearch?.();
  resetSessionThreads();
  rememberActiveListScroll();
  document.body.classList.add('browse-view');
  var restoreLoadedPages = state.appState.device === device
    && !!state.appState.session
    && !!state.appState.project
    && state.appState.project.hash === projectHash;
  var options = sessionListOptions(device, projectHash);
  if (!restoreLoadedPages) _listPages.invalidate(options.key);
  prepareNavigation({
    device: device,
    project: { hash: projectHash, name: projectName || projectHash },
    session: null
  });
  var myNav = ++_navVersion;
  if (state.selectMode) { state.selectMode = false; state.selectType = null; state.selected = new Set(); }
  state.appState = { device: device, project: { hash: projectHash, name: projectName || projectHash }, session: null, sessionPreview: '' };
  markCurrentRoute(state.appState);
  disconnectWs();
  showInputBar(false);
  updateBreadcrumb();
  saveNav();
  var loaded = loadPagedList(options, myNav);
  refreshSessionOrg(device, projectHash, myNav);
  return loaded;
}

function createNewProject() {
  var modal = document.getElementById('newProjectModal');
  var input = document.getElementById('newProjectInput');
  var err = document.getElementById('newProjectError');
  input.value = '~';
  err.textContent = '';
  showCenteredModal(modal);
  browseNewProjectPath('');
  setTimeout(function () {
    if (modal.style.display === 'none') return;
    input.focus({ preventScroll: true });
    input.setSelectionRange(input.value.length, input.value.length);
  }, 100);
}

function closeNewProjectModal() {
  closeNewProjectDirectoryPicker();
  if (state._pendingCreatePath) {
    state._pendingCreatePath = null;
    disconnectWs();
  }
  var modal = document.getElementById('newProjectModal');
  hideCenteredModal(modal);
  var input = document.getElementById('newProjectInput');
  var btn = modal.querySelector('.modal-btn.confirm');
  if (input) input.disabled = false;
  setButtonLoading(btn);
}

async function submitNewProject() {
  var input = document.getElementById('newProjectInput');
  var err = document.getElementById('newProjectError');
  var btn = document.querySelector('#newProjectModal .modal-btn.confirm');
  if (btn.disabled) return;
  var projectPath = input.value.trim();
  if (!projectPath) { err.textContent = 'Path cannot be empty'; return; }
  err.textContent = '';
  state._pendingCreatePath = projectPath;
  // Loading state: disable inputs, show spinner on button
  input.disabled = true;
  setButtonLoading(btn, 'Creating');
  try {
    await window.loadViewerLibs();
    if (state._pendingCreatePath !== projectPath) return;
    ensureWsAndSend({ action: 'create_project', projectPath: projectPath, device: state.appState.device || '' });
  } catch (error) {
    if (state._pendingCreatePath !== projectPath) return;
    state._pendingCreatePath = null;
    input.disabled = false;
    setButtonLoading(btn);
    err.textContent = error.message || 'Could not create project.';
  }
}

var _deleteCountdownTimer = null;
var _deviceToDelete = null;

function showDeleteFilesOption(show) {
  document.querySelector('#deleteModal .delete-toggle').style.display = show ? '' : 'none';
  document.getElementById('deleteHint').style.display = show ? '' : 'none';
}

function openDeleteModal() {
  if (!state.selected.size) return;
  _deviceToDelete = null;
  showDeleteFilesOption(true);
  var modal = document.getElementById('deleteModal');
  var n = state.selected.size;
  var isProject = state.selectType === 'project';
  var noun = (isProject ? 'project' : 'session') + (n > 1 ? 's' : '');
  document.getElementById('deleteModalTitle').textContent = 'Delete ' + n + ' ' + noun + '?';
  document.getElementById('deleteModalDesc').textContent = isProject
    ? 'This removes ' + (n > 1 ? 'these projects' : 'this project') + ' and all their session records from the list. Data on the device is kept unless you check below.'
    : 'This removes ' + (n > 1 ? 'these sessions' : 'this session') + ' from the list. Data on the device is kept unless you check below.';
  document.getElementById('deleteFilesCb').checked = false;
  var err = document.getElementById('deleteError'); if (err) err.textContent = '';
  resetDeleteBtn();
  showCenteredModal(modal);
}

function resetDeleteBtn() {
  if (_deleteCountdownTimer) { clearInterval(_deleteCountdownTimer); _deleteCountdownTimer = null; }
  var btn = document.getElementById('deleteConfirmBtn');
  setButtonLoading(btn);
  btn.textContent = 'Delete';
}

// A 5s countdown before the confirm button is clickable (guards misfires).
function armDeleteCountdown(label) {
  var btn = document.getElementById('deleteConfirmBtn');
  var left = 5;
  btn.disabled = true; btn.textContent = label + ' (' + left + ')';
  _deleteCountdownTimer = setInterval(function () {
    left--;
    if (left <= 0) { clearInterval(_deleteCountdownTimer); _deleteCountdownTimer = null; btn.disabled = false; btn.textContent = label; }
    else btn.textContent = label + ' (' + left + ')';
  }, 1000);
}

// Checking "delete original data" arms the countdown.
function onDeleteFilesToggle() {
  var btn = document.getElementById('deleteConfirmBtn');
  if (btn.getAttribute('aria-busy') === 'true') return;
  if (_deleteCountdownTimer) { clearInterval(_deleteCountdownTimer); _deleteCountdownTimer = null; }
  if (!document.getElementById('deleteFilesCb').checked) { btn.disabled = false; btn.textContent = 'Delete'; return; }
  armDeleteCountdown('Delete');
}

function closeDeleteModal() {
  resetDeleteBtn();
  _deviceToDelete = null;
  hideCenteredModal(document.getElementById('deleteModal'));
}

// Removing a device deletes its records and makes its Bridge uninstall itself; files stay.
function openDeviceDeleteModal(device) {
  _deviceToDelete = device;
  var name = (window.__deviceDisplayNames || {})[device] || device;
  document.getElementById('deleteModalTitle').textContent = 'Remove ' + name + '?';
  document.getElementById('deleteModalDesc').textContent = 'This removes the device with all its project and session records. '
    + 'Its Bridge stops and no longer starts automatically; files on the device are kept. To add it again, run a new install command from Setup.';
  document.getElementById('deleteFilesCb').checked = false;
  showDeleteFilesOption(false);
  var err = document.getElementById('deleteError'); if (err) err.textContent = '';
  resetDeleteBtn();
  armDeleteCountdown('Remove');
  showCenteredModal(document.getElementById('deleteModal'));
}

async function submitDeviceDelete(btn) {
  var device = _deviceToDelete;
  setButtonLoading(btn, 'Removing');
  try {
    await apiPost('/api/bridge/delete-device', { deviceName: device });
  } catch (e) {
    var err = document.getElementById('deleteError'); if (err) err.textContent = 'Remove failed: ' + e.message;
    setButtonLoading(btn);
    btn.textContent = 'Remove';
    return;
  }
  closeDeleteModal();
  localStorage.removeItem('apeek_home_cache');
  invalidatePagedList('projects:' + device);
  document.querySelectorAll('.device-card[data-name]').forEach(function (card) {
    if (card.dataset.name === device) card.remove();
  });
  loadDevices();
}

// Confirm original-file deletion before removing list records, so an active
// session or failed device deletion remains visible and can be retried.
async function performDelete(device, isProject, ids, deleteFiles) {
  var body = { deviceName: device };
  if (isProject) body.projectHashes = ids; else body.sessionIds = ids;
  var filesResult = null;
  if (deleteFiles) {
    await window.loadViewerLibs(); // ensure WS is connected before relying on it
    filesResult = await new Promise(function (resolve) {
      var reqId = 'del-' + Date.now() + '-' + Math.random().toString(36).slice(2);
      window._deleteFilesResolvers = window._deleteFilesResolvers || {};
      var done = false;
      var timer;
      var armTimeout = function () {
        clearTimeout(timer);
        timer = setTimeout(function () { finish({ ok: false, timeout: true }); }, 8000);
      };
      var finish = function (r) {
        if (done) return;
        if (r.pending) { armTimeout(); return; }
        done = true;
        clearTimeout(timer);
        delete window._deleteFilesResolvers[reqId];
        resolve(r);
      };
      window._deleteFilesResolvers[reqId] = finish;
      armTimeout();
      try {
        ensureWsAndSend(Object.assign({ action: 'delete_files', device: device, requestId: reqId, progress: true }, isProject ? { projectHashes: ids } : { sessionIds: ids }));
      } catch (error) { finish({ ok: false, error: error.message }); }
    });
    if (!filesResult.ok) {
      throw new Error(filesResult.timeout
        ? 'The device stopped confirming file deletion. Check the connection and retry.'
        : filesResult.error || 'Some original files could not be deleted.');
    }
  }
  await apiPost('/api/bridge/delete', body);
  return { ddb: true, files: filesResult };
}

async function submitDelete() {
  var btn = document.getElementById('deleteConfirmBtn');
  if (btn.disabled) return;
  if (_deviceToDelete) return submitDeviceDelete(btn);
  var ids = Array.from(state.selected);
  if (!ids.length) return;
  var device = state.appState.device || '';
  var deleteFiles = !!document.getElementById('deleteFilesCb').checked;
  var isProject = state.selectType === 'project';
  if (_deleteCountdownTimer) { clearInterval(_deleteCountdownTimer); _deleteCountdownTimer = null; }
  setButtonLoading(btn, 'Deleting');
  try {
    await performDelete(device, isProject, ids, deleteFiles);
  } catch (e) {
    var err = document.getElementById('deleteError'); if (err) err.textContent = 'Delete failed: ' + e.message;
    setButtonLoading(btn);
    return;
  }
  closeDeleteModal();
  if (isProject) {
    await Promise.all(ids.map(function (projectHash) {
      return deleteProjectDataCache({
        server: state.SERVER,
        device: device,
        projectHash: projectHash,
      });
    }));
    invalidatePagedList('projects:' + device);
    ids.forEach(function (projectHash) {
      invalidatePagedList('sessions:' + device + ':' + projectHash);
    });
    loadProjects(device);
  } else {
    invalidatePagedList('sessions:' + state.appState.device + ':' + state.appState.project.hash);
    forgetSessionOrgIds(state.appState.device, state.appState.project.hash, ids);
    loadSessions(state.appState.device, state.appState.project.hash, state.appState.project.name);
  }
}

// New-session hero agent checkbox toggled — reflect in breadcrumb + send button.
function onNewAsAgentToggle(checked) {
  state.appState.isAgent = checked;
  updateBreadcrumb();
  if (typeof updateSendBtn === 'function') updateSendBtn();
}

function applyNewSessionRuntime(runtime, remember) {
  if (!runtime || !state.newSessionRuntimes.includes(runtime)) return;
  state.appState.runtime = runtime;
  if (remember) {
    try {
      localStorage.setItem(
        newSessionRuntimePreferenceKey(state.appState.device),
        runtime,
      );
    } catch (e) {}
  }
  var agent = document.getElementById('newAsAgent');
  var agentToggle = document.getElementById('newAgentToggle');
  if (runtime !== 'claude') {
    state.appState.isAgent = false;
    if (agent) agent.checked = false;
  }
  if (agentToggle) agentToggle.hidden = runtime !== 'claude';
  var messages = document.querySelector('.messages');
  if (messages) messages.className = 'messages runtime-' + runtime;
  updateBreadcrumb();
  if (typeof updateSendBtn === 'function') updateSendBtn();
}

function toggleNewSessionRuntime() {
  if (state.appState.session !== '__new__') return;
  applyNewSessionRuntime(
    nextNewSessionRuntime(state.newSessionRuntimes, state.appState.runtime),
    true,
  );
}

async function startNewSession(projectHash) {
  window.deactivateSessionSearch?.();
  window.deactivateProjectTerminal?.();
  window.deactivateProjectFiles?.();
  window.deactivateGitStatus?.();
  resetSessionThreads();
  deactivateList();
  document.body.classList.remove('browse-view');
  markLeavingSessionSeen({ device: state.appState.device, project: state.appState.project, session: '__new__' });
  _newSessionGroup = null;
  // A touch-scroll from the previous session can keep dispatching after the
  // route changes. Mark the new-session route before the async viewer load so
  // those stale events cannot re-show the session-only scroll indicator.
  state.appState.session = '__new__';
  activateComposerDraft('__new__');
  state.stickBottom = true;
  document.getElementById('scroll-bottom-btn').classList.remove('visible');
  var myNav = ++_navVersion;
  prepareNavigation({
    device: state.appState.device,
    project: state.appState.project,
    session: '__new__'
  });
  await window.loadViewerLibs();
  if (_navVersion !== myNav) return;
  var runtimes = creatableRuntimes();
  state.newSessionRuntimes = runtimes;
  var savedRuntime = '';
  try {
    savedRuntime = localStorage.getItem(
      newSessionRuntimePreferenceKey(state.appState.device),
    ) || '';
  } catch (e) {}
  var runtime = preferredNewSessionRuntime(runtimes, savedRuntime);
  // Clear a prior session's permission prompt so its disabled input doesn't carry over.
  if (typeof dismissPermissionPrompt === 'function') dismissPermissionPrompt();
  state.appState.sessionPreview = 'New Session';
  state.appState.runtime = runtime || 'claude';
  markCurrentRoute(state.appState);
  // Reset tier — else a prior session's ai-title tier (3) blocks this session's first-prompt fallback (tier 1).
  state._titleTier = 0;
  state.appState.isAgent = false;
  updateBreadcrumb();
  saveNav();
  // Reset WS message state for new session
  state.wsAllMessages = [];
  state.wsMessageUuids = new Set();
  state.wsMessageCount = 0;
  state.wsRenderedCount = 0;
  state.wsHasMore = false;
  state.wsOldestTimestamp = '';
  state.wsLoadingOlder = false;
  disconnectWs();
  state.pendingSentMessages = [];
  var content = document.getElementById('content');
  var bar = document.getElementById('input-bar');
  if (bar && bar.parentElement !== document.body) document.body.appendChild(bar);
  if (!runtime) {
    content.innerHTML = '<div class="empty">Session creation unavailable</div>';
    document.body.classList.remove('new-session');
    showInputBar(false);
    return;
  }
  // Agent mode: always starts unchecked; choice is not persisted across sessions.
  content.innerHTML =
    '<div class="new-session-hero">'
      + '<img class="hero-logo" src="assets/baton-logo.svg" alt="">'
      + '<div class="hero-title">Baton</div>'
      + '<label class="agent-toggle" id="newAgentToggle"' + (runtime === 'claude' ? '' : ' hidden') + '><input type="checkbox" id="newAsAgent" onchange="onNewAsAgentToggle(this.checked)">Claude Agents Run in background</label>'
      + '<div class="new-session-group">' + newSessionGroupHtml() + '</div>'
    + '</div>'
    + '<div class="messages runtime-' + runtime + '" hidden></div>';
  document.body.classList.add('new-session');
  showInputBar(true);
  // Move input-bar into #content so it sits with the hero in centered flex group.
  // Restored to body on first send (see ws.js doSend) or on showInputBar(false).
  if (bar && bar.parentElement !== content) content.appendChild(bar);
  // Sync the static #send-btn placeholder to the current composer state
  if (typeof updateSendBtn === 'function') updateSendBtn();
  connectWs(null, projectHash);
}

// ---- Messages ----
async function loadMessages(sessionId, preview, options) {
  window.deactivateSessionSearch?.({ rootSessionId: (options && options.rootSessionId) || sessionId });
  window.deactivateProjectTerminal?.();
  window.deactivateProjectFiles?.();
  window.deactivateGitStatus?.();
  options = options || {};
  var rootSessionId = options.rootSessionId || sessionId;
  var rootSessionPreview = options.rootSessionPreview
    || (rootSessionId === sessionId ? preview : state.rootSessionPreview)
    || '';
  deactivateList();
  document.body.classList.remove('browse-view');
  prepareNavigation({
    device: state.appState.device,
    project: state.appState.project,
    session: rootSessionId
  });
  // Update state + breadcrumb before any await — a fast follow-up nav must not be
  // overwritten when this call resumes.
  document.body.classList.remove('new-session');
  var myNav = ++_navVersion;
  state.rootSessionId = rootSessionId;
  state.rootSessionPreview = rootSessionPreview;
  state.activeThreadId = sessionId;
  state.activeThreadCanSend = options.canSend !== false;
  if (state.activeThreadCanSend) activateComposerDraft(sessionId);
  else deactivateComposerDraft();
  applyThreadInputState();
  if (!options.preserveThreads) {
    state.threadRequestVersion++;
    state.sessionThreads = cachedSessionThreads(rootSessionId);
    var threadList = document.getElementById('agentThreadsList');
    if (threadList) threadList.innerHTML = '';
    closeAgentThreadsModal();
  }
  state.appState.session = rootSessionId;
  state.appState.sessionPreview = rootSessionPreview;
  state.appState.runtime = sessionRuntime(sessionId, state.appState.runtime);
  markCurrentRoute(state.appState);
  state.stickBottom = true; // open a session pinned to the latest message
  // List preview = bridge's getPreview (custom > ai > summary > firstUser > lastPrompt); treat as ai-title tier floor.
  state._titleTier = preview ? 3 : 0;
  state.wsRunning = false;
  updateBreadcrumb();
  refreshCurrentSessionOrg(myNav);
  markCurrentSessionSeen();
  prepareSessionStep(myNav);
  if (options.restoreGitStatus) openGitStatusPage({ restoring: true });
  // Skeleton before any await — loadViewerLibs can take a while and the old page would linger.
  var content = document.getElementById('content');
  content.innerHTML = skeletonMessages();
  showInputBar(true);
  await window.loadViewerLibs();
  if (_navVersion !== myNav) return;
  updateSendBtn();

  state.wsAllMessages = [];
  state.wsMessageUuids = new Set();
  state.wsMessageCount = 0;
  state.wsHasMore = false;
  state.wsOldestTimestamp = '';
  state.wsLoadingOlder = false;
  // Switching sessions: drop the prior session's optimistic bubbles + orphan
  // state so they cannot match messages from the newly opened session.
  state.pendingSentMessages = [];
  startWs(sessionId);
  if (!options.preserveThreads) {
    refreshSessionThreads().catch(function () {});
  }

  try {
    var t0 = performance.now();
    var result = await loadLatestMessages(sessionId);
    if (_navVersion !== myNav) return;
    if (result.ok === false && state.wsAllMessages.length === 0
      && !content.querySelector('.messages .assistant-turn, .messages .msg-user')) {
      throw result.error || new Error('Unable to load messages');
    }
    var latency = Math.round(performance.now() - t0);
    requestAnimationFrame(function () {
      if (_navVersion === myNav) maybeLoadOlderAndPrepend();
    });
    showStats(state.wsMessageCount + ' messages | ' + latency + 'ms');
  } catch (e) {
    if (_navVersion !== myNav) return;
    content.innerHTML = '<div class="empty">Error: ' + esc(e.message) + '</div>';
  }
  saveNav();
}

// ---- Scroll-to-bottom ----
function scrollToBottom() {
  var el = document.getElementById('content');
  state.stickBottom = true; // tapping the button re-enables follow-new-content
  el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
}

// Keep scroll-to-bottom button 12px above #input-bar regardless of platform/keyboard/safe-area.
function positionScrollBtn() {
  var bar = document.getElementById('input-bar');
  var btn = document.getElementById('scroll-bottom-btn');
  if (!bar || !btn) return;
  if (bar.offsetHeight === 0 || bar.style.display === 'none') { btn.style.bottom = ''; return; }
  btn.style.bottom = (bar.offsetHeight + 12) + 'px';
}
var _scrollBtnPositionTimer = 0;
function scheduleScrollBtnPosition() {
  positionScrollBtn();
  requestAnimationFrame(function () {
    requestAnimationFrame(positionScrollBtn);
  });
  clearTimeout(_scrollBtnPositionTimer);
  _scrollBtnPositionTimer = setTimeout(positionScrollBtn, 420);
}
(function () {
  var bar = document.getElementById('input-bar');
  if (bar && window.ResizeObserver) {
    new ResizeObserver(positionScrollBtn).observe(bar);
  }
  window.addEventListener('resize', scheduleScrollBtnPosition);
  window.addEventListener('orientationchange', scheduleScrollBtnPosition);
  positionScrollBtn();
})();

(function () {
  var btn = document.getElementById('scroll-bottom-btn');
  var content = document.getElementById('content');
  var pointerId = null;
  var pointerStartY = 0;
  var userScrollActive = false;
  var userScrollSettleTimer = 0;
  var resumeBottomWhenSettled = false;

  function bottomDistance() {
    return content.scrollHeight - content.scrollTop - content.clientHeight;
  }

  function updateScrollButton() {
    if (!state.appState.session || state.appState.session === '__new__') {
      btn.classList.remove('visible');
      return false;
    }
    var buttonWasVisible = btn.classList.contains('visible');
    var nearBottom = bottomDistance() < 100;
    btn.classList.toggle('visible', !nearBottom);
    if (!state.stickBottom && buttonWasVisible && nearBottom) {
      state.stickBottom = true;
    }
    return !nearBottom;
  }

  function settleUserScrollSoon() {
    clearTimeout(userScrollSettleTimer);
    userScrollSettleTimer = setTimeout(function () {
      if (pointerId !== null) return;
      userScrollActive = false;
      if (state.stickBottom) {
        resumeBottomWhenSettled = false;
      } else if (resumeBottomWhenSettled) {
        resumeBottomWhenSettled = false;
        state.stickBottom = true;
      }
      updateScrollButton();
    }, 140);
  }

  function interruptBottomFollow() {
    if (!state.appState.session || state.appState.session === '__new__') return;
    var wasUserScrollActive = userScrollActive;
    if (!wasUserScrollActive) {
      resumeBottomWhenSettled = false;
      state.stickBottom = false;
    }
    userScrollActive = true;
    var buttonIsVisible = updateScrollButton();
    if (wasUserScrollActive && state.stickBottom && buttonIsVisible) {
      state.stickBottom = false;
    }
    settleUserScrollSoon();
  }

  content.addEventListener('pointerdown', function (event) {
    if (event.isPrimary === false || (event.button != null && event.button !== 0)) return;
    resumeBottomWhenSettled = false;
    pointerId = event.pointerId;
    pointerStartY = event.clientY;
  }, { passive: true });

  content.addEventListener('pointermove', function (event) {
    if (pointerId === null || event.pointerId !== pointerId) return;
    if (Math.abs(event.clientY - pointerStartY) < 4) return;
    interruptBottomFollow();
  }, { passive: true });

  function finishPointer(event) {
    if (pointerId === null || event.pointerId !== pointerId) return;
    pointerId = null;
    if (userScrollActive) settleUserScrollSoon();
  }
  content.addEventListener('pointerup', finishPointer, { passive: true });
  content.addEventListener('pointercancel', finishPointer, { passive: true });
  content.addEventListener('wheel', function (event) {
    if (event.deltaX || event.deltaY) interruptBottomFollow();
  }, { passive: true });

  content.addEventListener('scroll', function () {
    if (!state.appState.session) {
      rememberActiveListScroll();
      maybeLoadNextListPage();
      return;
    }
    if (state.appState.session === '__new__') {
      btn.classList.remove('visible');
      state.stickBottom = true;
      return;
    }
    var buttonWasVisible = btn.classList.contains('visible');
    var buttonIsVisible = updateScrollButton();
    if (userScrollActive) {
      if (buttonIsVisible) resumeBottomWhenSettled = false;
      else if (buttonWasVisible) resumeBottomWhenSettled = true;
      settleUserScrollSoon();
    }

    if (_scrollingToTop) { settleSoon(120); return; }

    // Load older messages when scrolling near top
    maybeLoadOlderAndPrepend();
  });

  function settleSoon(ms) {
    clearTimeout(_scrollToTopTimer);
    _scrollToTopTimer = setTimeout(function () {
      _scrollingToTop = false;
      maybeLoadOlderAndPrepend();
    }, ms);
  }

  // Tap top bar to scroll to top (skip Setup/Logout links)
  document.querySelector('.top-bar').addEventListener('click', function (e) {
    if (e.target.closest('.top-action')) return;
    if (!state.appState.session) return;
    state.stickBottom = false;
    _scrollingToTop = true;
    settleSoon(400);
    content.scrollTo({ top: 0, behavior: 'smooth' });
  });
})();

var _scrollingToTop = false, _scrollToTopTimer = null, _pinRo = null, _pinRoTimer = null;

var _hasScrollAnchoring = window.CSS && CSS.supports && CSS.supports('overflow-anchor', 'auto');

async function maybeLoadOlderAndPrepend() {
  var content = document.getElementById('content');
  if (!content
    || content.scrollTop >= 1200
    || !state.wsHasMore
    || state.wsLoadingOlder) {
    return false;
  }
  await loadOlderAndPrepend();
  return true;
}

async function loadOlderAndPrepend() {
  if (!state.appState.session || state.appState.session === '__new__') return;
  var content = document.getElementById('content');
  var container = content.querySelector('.messages');
  if (!container) return;

  if (state.wsLoadingOlder) return;
  var msgs = await loadOlderMessages(state.activeThreadId || state.appState.session);

  var viewportTop = content.getBoundingClientRect().top;
  var candidates = Array.from(container.querySelectorAll(
    '[data-tool-id], [data-message-id], [data-anchor], [data-native-id]'
  )).map(function (node) {
    var rect = node.getBoundingClientRect();
    return { node: node, top: rect.top, bottom: rect.bottom, height: rect.height };
  }).filter(function (item) { return item.height > 0 && item.bottom > viewportTop; });
  var loader = container.querySelector(':scope > .loading-older');
  if (loader && !state.wsHasMore) loader.classList.add('exhausted'); // no more history: reclaim its space
  if (!msgs || !msgs.length) return;

  // Prepend after the loader so it stays the first child. Pagination updates
  // message state without reconciling the existing DOM, keeping this atomic.
  var html = renderMessages(msgs, state.appState.runtime);
  if (loader) loader.insertAdjacentHTML('afterend', html);
  else container.insertAdjacentHTML('afterbegin', html);
  if (window.markTurnAdjacency) markTurnAdjacency(container); // reconnect the pagination seam
  loadImages(container);
  clampOverflow(container);
  if (window.renderMermaidBlocks) renderMermaidBlocks(container);
  if (window.renderKatexBlocks) renderKatexBlocks(container);

  // Cross-page grouping can hide the old group head or shrink its parent row.
  var saved = candidates.find(function (item) {
    return item.node.isConnected && item.node.getBoundingClientRect().height > 0;
  });
  var anchor = saved && saved.node;
  if (anchor) content.scrollTop += layoutPixels(anchor.getBoundingClientRect().top - saved.top);

  if (_pinRo) { _pinRo.disconnect(); _pinRo = null; }
  clearTimeout(_pinRoTimer);
  if (anchor && window.ResizeObserver && !_hasScrollAnchoring) {
    var pinTop = anchor.getBoundingClientRect().top;
    var lastSet = content.scrollTop;
    _pinRo = new ResizeObserver(function () {
      if (Math.abs(content.scrollTop - lastSet) > 2) { _pinRo.disconnect(); _pinRo = null; return; }
      var delta = anchor.getBoundingClientRect().top - pinTop;
      if (delta) {
        content.scrollTop += layoutPixels(delta);
        lastSet = content.scrollTop;
        pinTop = anchor.getBoundingClientRect().top;
      }
    });
    _pinRo.observe(container);
    _pinRoTimer = setTimeout(function () { if (_pinRo) { _pinRo.disconnect(); _pinRo = null; } }, 800);
  }
}

// The inline shell may already show home; other lists replace this with their own long-press.
attachLongPress(document.getElementById('content'), 'device', openDeviceDeleteModal);

// Auto-connect + restore last session
(function () {
  if (!state.KEY) return; // auth guard in index.html handles redirect
  // Inline shell already painted + replayed navigation — skip to avoid clearing its state.
  if (window.__inlineRendered) return;

  if (window.__preload?.devices) {
    Promise.resolve(window.__preload.devices).then(function (data) {
      if (!data) return;
      rememberDevices(data);
      if (state.appState.device) updateBreadcrumb();
    });
  }

  // Route immediately so skeleton shows without waiting for any network call
  var nav = sessionStorage.getItem('baton-nav');
  var hash = location.hash.replace(/^#\/?/, '');
  if (hash) {
    history.replaceState(null, '', location.pathname + location.search);
    var seg = hash.split('/').map(decodeURIComponent);
    var hashProjectName = seg[1] ? seg[1].split('-').pop() || seg[1] : '';
    if (seg.length >= 3 && seg[2] && seg[2] !== '__new__') {
      state.appState = { device: seg[0], project: { hash: seg[1], name: hashProjectName }, session: null, sessionPreview: '' };
      loadMessages(seg[2], '', {
        restoreGitStatus: shouldRestoreGitStatus({
          device: seg[0],
          project: { hash: seg[1] },
          session: seg[2],
        }),
      });
    } else if (seg.length >= 2 && seg[1]) { loadSessions(seg[0], seg[1], hashProjectName); }
    else if (seg.length >= 1 && seg[0]) { loadProjects(seg[0]); }
    else { loadDevices(); }
  } else if (nav) {
    try {
      var s = JSON.parse(nav);
      if (s.session && s.session !== '__new__') {
        state.appState = { device: s.device, project: s.project, session: null, sessionPreview: '' };
        loadMessages(s.session, s.sessionPreview, {
          restoreGitStatus: shouldRestoreGitStatus({
            device: s.device,
            project: s.project,
            session: s.session,
          }),
        });
      } else if (s.project) {
        loadSessions(s.device, s.project.hash, s.project.name);
      } else if (s.device) {
        loadProjects(s.device);
      } else {
        loadDevices();
      }
    } catch(e) { loadDevices(); }
  } else {
    loadDevices();
  }
  if (!state.appState.session && shouldRestoreGitStatus(state.appState)) {
    openGitStatusPage({ restoring: true });
  }
  var homeTerminalHash = savedHomeTerminal(state.appState);
  if (homeTerminalHash) openHomeTerminal(state.appState.device, homeTerminalHash);
  else if (shouldRestoreTerminal(state.appState)) openProjectTerminalPage();
})();

// In a native shell (WKWebView/WebView2/ArkWeb) target=_blank can't open a tab,
// so external links would navigate the webview itself. Intercept and hand off to
// the system browser (plugin-opener, scoped to http/https in capabilities, or the
// HarmonyOS bridge). Real browsers keep target=_blank and open a tab natively.
document.addEventListener('click', function (e) {
  var a = e.target.closest && e.target.closest('a.ext-link');
  if (!a || !a.href) return;
  if (!previewNativeAvailable()) return;
  if (state.appState.device && parsePreviewTarget(a.href)) {
    e.preventDefault();
    void import('./preview.js').then(module => module.openPreviewLink(a.href, state.appState.device))
      .catch(error => showStats(`Preview unavailable: ${error.message}`));
    return;
  }
  e.preventDefault();
  openExternalLink(a.href).catch(function () {});
});

// Function bridges for inline HTML handlers + legacy IIFE consumers.
// All shared state lives in state.js, not on window.
Object.assign(window, {
  osName, timeAgo, formatSize, esc, statusLabel, statusClass, displayDeviceName,
  showStats, navHref, updateBreadcrumb, toggleBreadcrumbExpand,
  openSessionRename, applySessionTitle,
  openPreviewPortPrompt,
  showInputBar, saveNav, navigateUp, openActiveSession, openSession, openNotificationSession, shortModel,
  loadDevices, loadProjects, loadSessions,
  refreshForegroundView,
  createNewProject, closeNewProjectModal, submitNewProject,
  browseNewProjectPath, newProjectParentDirectory, onNewProjectPathInput,
  exitSelectMode, toggleSelected, openDeleteModal, closeDeleteModal, submitDelete, onDeleteFilesToggle,
  toggleOrgSection, openOrgGroupMenu, openSessionGroupPicker, archiveSelectedSessions,
  openCurrentSessionGroupPicker, openCurrentSessionFlag, unflagSession, archiveCurrentSession,
  goToAdjacentSession, openNewSessionGroupPicker, applyNewSessionGroup, sessionSeenLocally,
  startNewSession, onNewAsAgentToggle, toggleNewSessionRuntime, loadMessages, toggleActiveSessions,
  refreshSessionThreads, openAgentThreadsModal, closeAgentThreadsModal, switchAgentThread,
  openGitStatusPage,
  openProjectTerminalPage,
  openHomeFilesPage,
  openHomeTerminalPage,
  scrollToBottom, positionScrollBtn, loadOlderAndPrepend,
  maybeLoadOlderAndPrepend,
});

if (window.__APEEK_TEST__) {
  window.__listTest = {
    get: function (key) { return _listPages.peek(key); },
    loadNext: loadNextListPage,
    invalidate: invalidatePagedList,
    activeKey: function () { return _activeListKey; },
    pageSize: LIST_PAGE_SIZE,
    select: enterSelectMode,
    refreshForeground: refreshForegroundView,
    agentStatus: agentThreadStatus,
  };
}
