import { invoke } from '@tauri-apps/api/core';
import { state } from '../state.js';
import { showCenteredModal, hideCenteredModal } from '../components/modal-viewport.js';
import { requestProjectFiles } from './rpc.js';
import { homeProject } from './home.js';

var RECENT_KEY = 'baton-goto-recent';
var RECENT_LIMIT = 5;
var OPENERS = '"\'`“‘「『<（([';
var CLOSERS = '"\'`”’」』>）)]';
var TRAILING_PUNCTUATION = /[。，、；：！？,.;:!?…]+$/;
var dialog = null;

// Copying a path out of a message often brings quotes, brackets or a full stop with it.
export function parseGotoInput(text) {
  var value = String(text == null ? '' : text).trim();
  if (!value || /[\r\n]/.test(value)) return null;
  for (var previous = ''; previous !== value;) {
    previous = value;
    if (!/(?:^|[\\/])\.{1,2}$/.test(value)) value = value.replace(TRAILING_PUNCTUATION, '').trim();
    var open = OPENERS.indexOf(value[0]);
    var close = CLOSERS.indexOf(value[value.length - 1]);
    if (open >= 0 && close >= 0) value = value.slice(1, -1).trim();
    else if (open >= 0) value = value.slice(1).trim();
    else if (close >= 0 && unbalanced(value, close)) value = value.slice(0, -1).trim();
  }
  if (/^file:\/\//i.test(value)) {
    value = value.replace(/^file:\/\/(?:localhost)?/i, '');
    try { value = decodeURIComponent(value); } catch (error) {}
  }
  var line = '';
  var match = value.match(/^(.+?)#L(\d+)(?:-L?(\d+))?$/) || value.match(/^(.+?):(\d+)(?::\d+)?(?:-(\d+))?$/);
  if (match && !/^[a-z]$/i.test(match[1])) {
    value = match[1];
    line = match[2] + (match[3] ? '-' + match[3] : '');
  }
  if (!value) return null;
  return { path: value, line: line, looksLikePath: looksLikePath(value) };
}

function unbalanced(value, closeIndex) {
  var closer = CLOSERS[closeIndex];
  var opener = OPENERS[closeIndex];
  if (opener === closer) return true;
  return value.split(closer).length > value.split(opener).length;
}

function looksLikePath(value) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) || /\s/.test(value.replace(/\\ /g, ''))) {
    return /^(?:~(?:[/\\]|$)|\/|[a-z]:[\\/])/i.test(value);
  }
  return /^(?:~(?:[/\\]|$)|\/|\.{1,2}[/\\]|[a-z]:[\\/])/i.test(value)
    || /[/\\]/.test(value)
    || /^[^/\\]+\.[a-z0-9]{1,8}$/i.test(value);
}

// The Bridge returns real paths; recent entries and messages show home as `~`.
export function displayPath(absPath, home) {
  if (!absPath) return '';
  if (home && absPath === home) return '~';
  if (home && (absPath.startsWith(home + '/') || absPath.startsWith(home + '\\'))) {
    return '~' + absPath.slice(home.length);
  }
  return absPath;
}

function recentScope() {
  return JSON.stringify([state.SERVER, state.appState.device || '']);
}

function readRecentStore() {
  try {
    var parsed = JSON.parse(localStorage.getItem(RECENT_KEY) || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (error) {
    return {};
  }
}

export function recentGotoPaths() {
  var entries = readRecentStore()[recentScope()];
  return Array.isArray(entries) ? entries.filter(function (entry) { return typeof entry === 'string'; }) : [];
}

function rememberRecent(display) {
  var store = readRecentStore();
  var scope = recentScope();
  store[scope] = [display].concat(recentGotoPaths().filter(function (entry) { return entry !== display; }))
    .slice(0, RECENT_LIMIT);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(store));
  } catch (error) {}
}

function rootContext(fsRoot) {
  return { hash: fsRoot.replace(/[^a-zA-Z0-9-]/g, '-'), name: fsRoot.replace(/[\\/]+$/, '') || '/' };
}

// Project view when the path is in the open project, else home, else the filesystem root.
async function viewFor(place, projectHash, device) {
  var project = state.appState.project;
  if (project && projectHash === project.hash && typeof place.projectPath === 'string') {
    return { context: null, hash: project.hash, path: place.projectPath };
  }
  if (typeof place.homePath === 'string') {
    var home = await homeProject(device);
    return { context: home, hash: home.hash, path: place.homePath };
  }
  var root = rootContext(place.fsRoot);
  return { context: root, hash: root.hash, path: place.rootPath || '' };
}

function filesContextHash() {
  if (state.projectFilesOpen) return window.projectFilesProject?.()?.hash || '';
  return state.appState.project?.hash || '';
}

function locateError(message) {
  if (/unsupported operation/i.test(message)) return 'Update this device’s Bridge to use Go to.';
  return message;
}

export async function locateGotoPath(input, options) {
  options = options || {};
  var parsed = typeof input === 'string' ? parseGotoInput(input) : input;
  if (!parsed) throw new Error('Paste a file or folder path.');
  var device = options.device ?? state.appState.device ?? '';
  var projectHash = options.projectHash ?? filesContextHash();
  await window.loadViewerLibs();
  window.connectWs();
  var result;
  try {
    result = await requestProjectFiles('locate', { path: parsed.path, projectHash: projectHash || undefined, device: device },
      { timeout: 10000 });
  } catch (error) {
    throw new Error(locateError(error.message || String(error)));
  }
  return { parsed: parsed, result: result, projectHash: projectHash, device: device };
}

async function openPlace(place, type, line, projectHash, device) {
  var view = await viewFor(place, projectHash, device);
  if (type === 'directory') {
    await window.openProjectFilesAt(view.context, view.path);
    return;
  }
  var parts = view.path.split('/');
  var name = parts.pop();
  window.openProjectFilesAt(view.context, parts.join('/'), { highlight: name });
  // Home and filesystem-root views only browse; edits stay inside the project.
  window.openFile(place.path, name, line, null, { projectHash: view.hash, ...(view.context ? { readOnly: true } : {}) });
}

// Shared with chat path links: opens a folder, or a file over its folder with the row marked.
export async function goToPath(input, options) {
  var located = await locateGotoPath(input, options);
  var result = located.result;
  if (!result.exists) {
    var error = new Error('Not found: ' + displayPath(result.target, result.home));
    error.nearest = result.nearest ? { ...result.nearest, home: result.home } : null;
    error.located = located;
    throw error;
  }
  await openPlace(result, result.type, located.parsed.line, located.projectHash, located.device);
  rememberRecent(displayPath(result.path, result.home));
  return result;
}

export async function goToNearest(nearest, located) {
  await openPlace(nearest, 'directory', '', located.projectHash, located.device);
}

function canReadClipboard() {
  return !!(window.__TAURI_INTERNALS__ || window.navigator.clipboard?.readText);
}

function readClipboard() {
  return window.__TAURI_INTERNALS__
    ? invoke('plugin:clipboard-manager|read_text')
    : window.navigator.clipboard.readText();
}

function ensureDialog() {
  if (dialog) return dialog;
  var overlay = document.createElement('div');
  overlay.className = 'modal-overlay goto-overlay';
  overlay.style.display = 'none';
  overlay.innerHTML = '<form class="modal-box goto-box" role="dialog" aria-modal="true" aria-labelledby="gotoTitle" novalidate>'
    + '<div class="modal-title" id="gotoTitle">Go to path</div>'
    + '<div class="goto-input-row">'
    + '<input class="modal-input goto-input" type="text" placeholder="Paste a file or folder path" aria-label="Path"'
    + ' autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="go">'
    + '<button type="button" class="modal-btn goto-secondary goto-paste">Paste</button></div>'
    + '<div class="modal-error goto-error" role="alert"></div>'
    + '<button type="button" class="modal-btn goto-secondary goto-nearest" hidden></button>'
    + '<div class="goto-recent" hidden><div class="goto-recent-title">Recent</div><div class="goto-recent-list"></div></div>'
    + '<div class="modal-actions"><button type="button" class="modal-btn cancel goto-cancel">Cancel</button>'
    + '<button type="submit" class="modal-btn confirm goto-go">Go</button></div></form>';
  var form = overlay.querySelector('form');
  var input = overlay.querySelector('.goto-input');
  var error = overlay.querySelector('.goto-error');
  var nearestButton = overlay.querySelector('.goto-nearest');
  var paste = overlay.querySelector('.goto-paste');
  var busy = false;
  var previousFocus = null;
  var nearest = null;

  function setBusy(value) {
    busy = value;
    form.setAttribute('aria-busy', value ? 'true' : 'false');
    overlay.querySelectorAll('button, input').forEach(function (element) {
      if (!element.classList.contains('goto-cancel')) element.disabled = value;
    });
  }

  function showError(message, nearestPlace, located) {
    error.textContent = message || '';
    nearest = nearestPlace || null;
    dialog.located = located || null;
    nearestButton.hidden = !nearest;
    if (nearest) nearestButton.textContent = 'Open nearest folder: ' + displayPath(nearest.path, nearest.home);
  }

  function renderRecent() {
    var entries = recentGotoPaths();
    var list = overlay.querySelector('.goto-recent-list');
    overlay.querySelector('.goto-recent').hidden = !entries.length;
    list.innerHTML = '';
    entries.forEach(function (entry) {
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'goto-recent-item';
      button.title = entry;
      var label = document.createElement('span');
      label.textContent = entry;
      button.append(label);
      button.addEventListener('click', function () {
        input.value = entry;
        submit();
      });
      list.append(button);
    });
  }

  async function submit() {
    if (busy) return;
    var value = input.value;
    if (!parseGotoInput(value)) {
      showError('Paste a file or folder path.');
      input.focus();
      return;
    }
    setBusy(true);
    showError('');
    try {
      await goToPath(value);
      close();
    } catch (failure) {
      showError(failure.message, failure.nearest, failure.located);
    } finally {
      if (overlay.style.display !== 'none') {
        setBusy(false);
        input.focus({ preventScroll: true });
      } else {
        busy = false;
      }
    }
  }

  function close() {
    hideCenteredModal(overlay);
    if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
    previousFocus = null;
  }

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    submit();
  });
  overlay.querySelector('.goto-cancel').addEventListener('click', close);
  overlay.addEventListener('click', function (event) {
    if (event.target === overlay) close();
  });
  // The files page closes on Escape too; this one only closes the dialog.
  overlay.addEventListener('keydown', function (event) {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    close();
  });
  input.addEventListener('input', function () { showError(''); });
  paste.addEventListener('click', async function () {
    try {
      input.value = String(await readClipboard() || '').trim();
      showError('');
      input.scrollLeft = input.scrollWidth;
    } catch (failure) {
      showError('Unable to read clipboard. Allow paste access and try again.');
    }
    input.focus({ preventScroll: true });
  });
  nearestButton.addEventListener('click', async function () {
    if (!nearest || busy) return;
    setBusy(true);
    try {
      await goToNearest(nearest, dialog.located);
      close();
    } catch (failure) {
      showError(failure.message);
    } finally {
      if (overlay.style.display !== 'none') setBusy(false);
      else busy = false;
    }
  });
  document.body.appendChild(overlay);
  dialog = {
    overlay: overlay,
    located: null,
    open: function (value, failure) {
      previousFocus = document.activeElement;
      paste.hidden = !canReadClipboard();
      input.value = value || '';
      showError(failure?.message, failure?.nearest, failure?.located);
      renderRecent();
      setBusy(false);
      showCenteredModal(overlay);
      input.focus({ preventScroll: true });
      input.scrollLeft = input.scrollWidth;
    },
  };
  return dialog;
}

export function openGotoDialog(value, failure) {
  ensureDialog().open(value, failure);
}

function editingText(target) {
  return !!target?.closest?.('input, textarea, select, [contenteditable=""], [contenteditable="true"]');
}

function filesPageReady() {
  var page = document.getElementById('projectFilesPage');
  if (!page || page.hidden || !state.projectFilesOpen) return false;
  var viewer = document.getElementById('fileOverlay');
  if (viewer && viewer.style.display !== 'none' && viewer.style.display !== '') return false;
  return ![...document.querySelectorAll('.modal-overlay')].some(function (overlay) {
    return overlay.style.display !== 'none' && getComputedStyle(overlay).display !== 'none';
  });
}

// On the files page, pasting a path outside any text field goes straight there.
export function handleFilesPaste(event) {
  if (!filesPageReady() || editingText(event.target) || editingText(document.activeElement)) return false;
  var text = event.clipboardData?.getData('text/plain') || event.clipboardData?.getData('text') || '';
  event.preventDefault();
  var parsed = parseGotoInput(text);
  if (!parsed?.looksLikePath) {
    openGotoDialog(text.trim());
    return true;
  }
  goToPath(text).catch(function (failure) {
    openGotoDialog(text.trim(), failure);
  });
  return true;
}

document.addEventListener('paste', handleFilesPaste);

var openingPathLink = null;

// Chat path links (markdown.js `.path-link`): relative paths resolve against the Session's project.
export function openPathLink(link) {
  var path = link?.dataset?.path;
  if (!path || openingPathLink) return null;
  link.setAttribute('aria-busy', 'true');
  openingPathLink = goToPath(path).catch(function (failure) {
    openGotoDialog(path, failure);
  }).finally(function () {
    link.removeAttribute('aria-busy');
    openingPathLink = null;
  });
  return openingPathLink;
}

var LONG_PRESS_MS = 500;
var pathTouch = null;

function selectingIn(link) {
  var selection = window.getSelection?.();
  return !!selection && !selection.isCollapsed && selection.containsNode?.(link, true);
}

// A long press selects the path text; some WebViews still send a click when it ends.
function longPressed(link) {
  var touch = pathTouch;
  pathTouch = null;
  return !!touch && touch.link === link && touch.end - touch.start >= LONG_PRESS_MS;
}

document.addEventListener('touchstart', function (event) {
  var link = event.target?.closest?.('.path-link');
  pathTouch = link && event.touches?.length === 1 ? { link: link, start: Date.now(), end: 0 } : null;
}, { passive: true, capture: true });

document.addEventListener('touchend', function () {
  if (pathTouch) pathTouch.end = Date.now();
}, { passive: true, capture: true });

document.addEventListener('click', function (event) {
  var link = event.target?.closest?.('.path-link');
  if (!link || event.button || longPressed(link) || selectingIn(link)) return;
  event.preventDefault();
  openPathLink(link);
});

document.addEventListener('keydown', function (event) {
  if (event.key !== 'Enter' || !event.target?.classList?.contains('path-link')) return;
  event.preventDefault();
  openPathLink(event.target);
});

Object.assign(window, {
  openGotoDialog: openGotoDialog,
  goToPath: goToPath,
});
