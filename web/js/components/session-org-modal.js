import { showCenteredModal, hideCenteredModal } from './modal-viewport.js';
import { setButtonLoading } from './loading.js';

const MAX_GROUP_NAME = 60;

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function validName(name) {
  return name && name.length <= MAX_GROUP_NAME && !/[\x00-\x1f\x7f]/.test(name);
}

// One modal at a time; `run(button, action)` shows progress and keeps the modal open on failure.
function openModal(id, title, bodyHtml, mount) {
  if (document.getElementById(id)) return;
  const previousFocus = document.activeElement;
  const overlay = document.createElement('div');
  overlay.id = id;
  overlay.className = 'modal-overlay';
  overlay.innerHTML = '<div class="modal-box session-org-modal" role="dialog" aria-modal="true" aria-labelledby="' + id + 'Title">'
    + '<h2 class="modal-title" id="' + id + 'Title">' + escapeHtml(title) + '</h2>'
    + bodyHtml
    + '<div class="modal-error" role="alert"></div>'
    + '<div class="modal-actions"><button type="button" class="modal-btn cancel">Cancel</button></div></div>';
  const error = overlay.querySelector('.modal-error');
  let busy = false;
  const close = () => {
    if (busy) return;
    hideCenteredModal(overlay);
    overlay.remove();
    if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
  };
  const run = async (button, label, action) => {
    if (busy) return;
    busy = true;
    error.textContent = '';
    const controls = [...overlay.querySelectorAll('button, input')];
    controls.forEach(c => { c.dataset.wasDisabled = c.disabled ? '1' : ''; c.disabled = true; });
    setButtonLoading(button, label);
    try {
      await action();
      busy = false;
      close();
    } catch (failure) {
      busy = false;
      error.textContent = failure.message || 'Something went wrong. Try again.';
      setButtonLoading(button);
      controls.forEach(c => { c.disabled = c.dataset.wasDisabled === '1'; });
    }
  };
  overlay.querySelector('.modal-actions .cancel').addEventListener('click', close);
  overlay.addEventListener('click', event => { if (event.target === overlay) close(); });
  overlay.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); close(); }
  });
  mount(overlay, run, error);
  showCenteredModal(overlay);
  (overlay.querySelector('input') || overlay.querySelector('.cancel')).focus({ preventScroll: true });
}

function bindNameInput(overlay, inputSelector, buttonSelector) {
  const input = overlay.querySelector(inputSelector);
  const button = overlay.querySelector(buttonSelector);
  const sync = () => { button.disabled = !validName(input.value.trim()); };
  input.addEventListener('input', sync);
  sync();
  return input;
}

// Move Sessions into an existing group, a new one, or out of their group.
// The session page passes `title` and the Session's `currentGroupId`.
export function openGroupPicker({ count, title, currentGroupId, groups, anyGrouped, onMove, onCreate, onUngroup }) {
  const groupButtons = groups.map(g => {
    const current = g.id === currentGroupId;
    return '<button type="button" class="org-pick' + (current ? ' current' : '') + '" data-group="' + escapeHtml(g.id) + '"'
      + (current ? ' disabled aria-current="true"' : '') + '>'
      + '<span class="org-pick-name">' + escapeHtml(g.name) + '</span>'
      + (current ? '<span class="org-pick-current">✓ Current</span>' : '') + '</button>';
  }).join('');
  const body = (groups.length ? '<div class="org-pick-list">' + groupButtons + '</div>' : '')
    + '<form class="org-new-group"><input class="modal-input" type="text" maxlength="' + MAX_GROUP_NAME + '"'
    + ' autocomplete="off" placeholder="New group name" aria-label="New group name">'
    + '<button type="submit" class="modal-btn confirm">Create</button></form>'
    + (anyGrouped ? '<button type="button" class="modal-btn cancel org-ungroup">Remove from group</button>' : '');
  const heading = title || 'Move ' + count + ' session' + (count === 1 ? '' : 's') + ' to group';
  openModal('sessionGroupPicker', heading, body, (overlay, run) => {
    overlay.querySelectorAll('.org-pick').forEach(button => {
      button.addEventListener('click', () => run(button, 'Moving', () => onMove(button.dataset.group)));
    });
    const input = bindNameInput(overlay, '.org-new-group input', '.org-new-group .confirm');
    overlay.querySelector('.org-new-group').addEventListener('submit', event => {
      event.preventDefault();
      const name = input.value.trim();
      if (!validName(name)) return;
      run(overlay.querySelector('.org-new-group .confirm'), 'Creating', () => onCreate(name));
    });
    const ungroup = overlay.querySelector('.org-ungroup');
    if (ungroup) ungroup.addEventListener('click', () => run(ungroup, 'Removing', onUngroup));
  });
}

// Rename or delete a group; deleting keeps its Sessions in the main list.
export function openGroupMenu({ group, count, onRename, onDelete }) {
  const body = '<form class="org-rename"><input class="modal-input" type="text" maxlength="' + MAX_GROUP_NAME + '"'
    + ' autocomplete="off" aria-label="Group name" value="' + escapeHtml(group.name) + '">'
    + '<button type="submit" class="modal-btn confirm">Rename</button></form>'
    + '<p class="org-delete-hint">Deleting the group keeps its ' + count + ' session' + (count === 1 ? '' : 's')
    + '; they move back to the main list.</p>'
    + '<button type="button" class="modal-btn confirm danger org-delete">Delete group</button>';
  openModal('sessionGroupMenu', group.name, body, (overlay, run) => {
    const input = bindNameInput(overlay, '.org-rename input', '.org-rename .confirm');
    overlay.querySelector('.org-rename').addEventListener('submit', event => {
      event.preventDefault();
      const name = input.value.trim();
      if (!validName(name) || name === group.name) return;
      run(overlay.querySelector('.org-rename .confirm'), 'Saving', () => onRename(name));
    });
    const del = overlay.querySelector('.org-delete');
    del.addEventListener('click', () => run(del, 'Deleting', onDelete));
  });
}
