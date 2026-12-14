// "New file / New folder" dialog for the project files page.
import { showCenteredModal, hideCenteredModal } from '../components/modal-viewport.js';
import { setButtonLoading } from '../components/loading.js';

function nameError(name) {
  if (!name) return '';
  if (name === '.' || name === '..') return 'Choose another name.';
  if (/[\\/]/.test(name)) return 'A name cannot contain / or \\.';
  if (/[\x00-\x1f\x7f]/.test(name)) return 'Enter a name on one line.';
  if (new TextEncoder().encode(name).length > 255) return 'The name is too long.';
  return '';
}

// create(kind, name) resolves when the entry exists; a rejection keeps the dialog open with its message.
export function openNewEntryDialog(options) {
  if (document.getElementById('newEntryModal')) return;
  var kind = options.kind === 'directory' ? 'directory' : 'file';
  var previousFocus = document.activeElement;
  var overlay = document.createElement('div');
  overlay.id = 'newEntryModal';
  overlay.className = 'modal-overlay';
  overlay.style.zIndex = '1500';
  overlay.innerHTML = '<form class="modal-box" role="dialog" aria-modal="true" aria-labelledby="newEntryTitle">'
    + '<h2 class="modal-title" id="newEntryTitle">New</h2>'
    + '<div class="modal-desc new-entry-folder"></div>'
    + '<div class="file-tabs new-entry-kind" role="radiogroup" aria-label="Type">'
    + '<button type="button" class="file-tab" role="radio" data-kind="file">File</button>'
    + '<button type="button" class="file-tab" role="radio" data-kind="directory">Folder</button></div>'
    + '<input class="modal-input" type="text" maxlength="255" autocomplete="off" autocapitalize="off"'
    + ' autocorrect="off" spellcheck="false" aria-label="Name">'
    + '<div class="modal-error" role="alert"></div>'
    + '<div class="modal-actions"><button type="button" class="modal-btn cancel">Cancel</button>'
    + '<button type="submit" class="modal-btn confirm" disabled>Create</button></div></form>';
  var input = overlay.querySelector('input');
  var confirm = overlay.querySelector('.confirm');
  var cancel = overlay.querySelector('.cancel');
  var error = overlay.querySelector('.modal-error');
  var kindButtons = [...overlay.querySelectorAll('.new-entry-kind .file-tab')];
  overlay.querySelector('.new-entry-folder').textContent = 'In ' + (options.folderLabel || 'this folder');
  var busy = false;

  function setKind(next) {
    kind = next;
    kindButtons.forEach(function (button) {
      var active = button.dataset.kind === kind;
      button.classList.toggle('active', active);
      button.setAttribute('aria-checked', String(active));
    });
    input.placeholder = kind === 'directory' ? 'Folder name' : 'File name, e.g. notes.md';
  }
  function validate() {
    var name = input.value;
    var message = nameError(name);
    error.textContent = message;
    confirm.disabled = busy || !name.trim() || name.trim() !== name || !!message;
  }
  function close() {
    if (busy) return;
    hideCenteredModal(overlay);
    overlay.remove();
    if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
  }

  kindButtons.forEach(function (button) {
    button.addEventListener('click', function () { setKind(button.dataset.kind); input.focus(); });
  });
  input.addEventListener('input', validate);
  cancel.addEventListener('click', close);
  overlay.addEventListener('click', function (event) {
    if (event.target === overlay) close();
  });
  overlay.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
  });
  overlay.querySelector('form').addEventListener('submit', async function (event) {
    event.preventDefault();
    var name = input.value;
    if (busy || confirm.disabled) return;
    busy = true;
    input.disabled = cancel.disabled = true;
    kindButtons.forEach(function (button) { button.disabled = true; });
    setButtonLoading(confirm, 'Creating');
    try {
      await options.create(kind, name);
      busy = false;
      close();
    } catch (failure) {
      busy = false;
      error.textContent = failure.message || 'Could not create it.';
    } finally {
      input.disabled = cancel.disabled = false;
      kindButtons.forEach(function (button) { button.disabled = false; });
      setButtonLoading(confirm);
      if (overlay.isConnected) confirm.disabled = !input.value.trim();
    }
  });

  setKind(kind);
  document.body.appendChild(overlay);
  showCenteredModal(overlay);
  input.focus({ preventScroll: true });
}
