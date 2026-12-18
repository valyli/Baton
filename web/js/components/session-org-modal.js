import { showCenteredModal, hideCenteredModal } from './modal-viewport.js';
import { setButtonLoading } from './loading.js';

const MAX_GROUP_NAME = 60;
const COLOR_NAMES = { blue: 'Blue', green: 'Green', purple: 'Purple', pink: 'Pink', cyan: 'Cyan', red: 'Red', gray: 'Gray' };

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function validName(name) {
  return name && name.length <= MAX_GROUP_NAME && !/[\x00-\x1f\x7f]/.test(name);
}

function groupDot(color) {
  return '<span class="group-dot" data-group-color="' + escapeHtml(color || '') + '" aria-hidden="true"></span>';
}

// One modal at a time; `run(button, label, action)` shows progress and keeps the modal open on failure.
// With `after`, success also keeps it open and `after()` refreshes the controls.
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
  const run = async (button, label, action, after) => {
    if (busy) return;
    busy = true;
    error.textContent = '';
    const controls = [...overlay.querySelectorAll('button, input')];
    controls.forEach(c => { c.dataset.wasDisabled = c.disabled ? '1' : ''; c.disabled = true; });
    setButtonLoading(button, label);
    try {
      await action();
      busy = false;
      if (!after) { close(); return; }
      setButtonLoading(button);
      controls.forEach(c => { c.disabled = c.dataset.wasDisabled === '1'; });
      after();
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
// The session page passes `title` and the Session's `currentGroupId`; the new-Session page
// passes `noGroup` for a "No group" choice (current while currentGroupId is '') and `currentLabel`.
export function openGroupPicker({ count, title, currentGroupId, currentLabel, groups, anyGrouped, noGroup, onMove, onCreate, onUngroup }) {
  const pick = (id, name, color) => {
    const current = id === currentGroupId;
    return '<button type="button" class="org-pick' + (current ? ' current' : '') + '" data-group="' + escapeHtml(id) + '"'
      + (current ? ' disabled aria-current="true"' : '') + '>'
      + (id ? groupDot(color) : '')
      + '<span class="org-pick-name">' + escapeHtml(name) + '</span>'
      + (current ? '<span class="org-pick-current">✓ ' + escapeHtml(currentLabel || 'Current') + '</span>' : '') + '</button>';
  };
  const groupButtons = (noGroup ? pick('', 'No group') : '') + groups.map(g => pick(g.id, g.name, g.color)).join('');
  const body = (groupButtons ? '<div class="org-pick-list">' + groupButtons + '</div>' : '')
    + '<form class="org-new-group"><input class="modal-input" type="text" maxlength="' + MAX_GROUP_NAME + '"'
    + ' autocomplete="off" placeholder="New group name" aria-label="New group name">'
    + '<button type="submit" class="modal-btn confirm">Create</button></form>'
    + (anyGrouped ? '<button type="button" class="modal-btn cancel org-ungroup">Remove from group</button>' : '');
  const heading = title || 'Move ' + count + ' session' + (count === 1 ? '' : 's') + ' to group';
  openModal('sessionGroupPicker', heading, body, (overlay, run) => {
    overlay.querySelectorAll('.org-pick').forEach(button => {
      button.addEventListener('click', () => run(button, 'Moving', () =>
        button.dataset.group ? onMove(button.dataset.group) : onUngroup()));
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

// Rename, recolour, reorder or delete a group; deleting keeps its Sessions in the main list.
// Colour and order changes keep the menu open; `position()` returns the group's current
// { color, index, groups } after each one, `groups` being every group as { id, name, color } in
// list order. The menu covers the list, so the order row shows that list with this group marked.
export function openGroupMenu({ group, count, position, onRename, onDelete, onColor, onMove }) {
  const colors = Object.keys(COLOR_NAMES).map(c => '<button type="button" class="org-color" data-color="' + c + '"'
    + ' data-group-color="' + c + '" aria-label="' + COLOR_NAMES[c] + '" title="' + COLOR_NAMES[c] + '"></button>').join('');
  const body = '<form class="org-rename"><input class="modal-input" type="text" maxlength="' + MAX_GROUP_NAME + '"'
    + ' autocomplete="off" aria-label="Group name" value="' + escapeHtml(group.name) + '">'
    + '<button type="submit" class="modal-btn confirm">Rename</button></form>'
    + '<div class="org-menu-row"><span class="org-menu-label" id="orgColorLabel">Color</span>'
    + '<div class="org-colors" role="group" aria-labelledby="orgColorLabel">' + colors + '</div></div>'
    + '<div class="org-menu-row"><span class="org-menu-label" id="orgOrderLabel">Order</span>'
    + '<div class="org-order" role="group" aria-labelledby="orgOrderLabel">'
    + '<button type="button" class="modal-btn cancel org-move" data-offset="-1">↑ Move up</button>'
    + '<button type="button" class="modal-btn cancel org-move" data-offset="1">↓ Move down</button></div>'
    + '<ol class="org-order-list" role="list" aria-label="Group order"></ol></div>'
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
    const sync = () => {
      const at = position();
      if (!at) return;
      overlay.querySelectorAll('.org-color').forEach(b => {
        const on = b.dataset.color === at.color;
        b.setAttribute('aria-pressed', String(on));
        b.disabled = on;
      });
      overlay.querySelectorAll('.org-move').forEach(b => {
        b.disabled = b.dataset.offset === '-1' ? at.index <= 0 : at.index >= at.groups.length - 1;
      });
      overlay.querySelector('.org-order-list').innerHTML = at.groups.map((g, i) => '<li class="org-order-item'
        + (i === at.index ? ' current" aria-current="true' : '') + '" data-group-color="' + escapeHtml(g.color || '') + '">'
        + '<span class="org-order-num" aria-hidden="true">' + (i + 1) + '</span>' + groupDot(g.color)
        + '<span class="org-order-name">' + escapeHtml(g.name) + '</span></li>').join('');
      reveal();
    };
    // Scroll only the order list so the marked group stays visible.
    const reveal = () => {
      const list = overlay.querySelector('.org-order-list');
      const current = list.querySelector('.current');
      if (current && current.offsetTop < list.scrollTop) list.scrollTop = current.offsetTop;
      else if (current && current.offsetTop + current.offsetHeight > list.scrollTop + list.clientHeight) {
        list.scrollTop = current.offsetTop + current.offsetHeight - list.clientHeight;
      }
    };
    overlay.querySelectorAll('.org-color').forEach(b => {
      b.addEventListener('click', () => run(b, '', () => onColor(b.dataset.color), sync));
    });
    overlay.querySelectorAll('.org-move').forEach(b => {
      b.addEventListener('click', () => run(b, 'Moving', () => onMove(Number(b.dataset.offset)), sync));
    });
    sync();
    // The overlay is laid out only after mount returns.
    requestAnimationFrame(reveal);
  });
}

const MAX_FLAG_NOTE = 200;

// Follow up flag on the open Session: an optional one-line note; Remove shows once it is flagged.
export function openFlagEditor({ flagged, note, onSave, onRemove }) {
  const body = '<p class="org-flag-hint">Flagged sessions stay on Home under Follow up until you mark them done.</p>'
    + '<form class="org-flag-form"><input class="modal-input" type="text" maxlength="' + MAX_FLAG_NOTE + '"'
    + ' autocomplete="off" placeholder="What to come back for (optional)" aria-label="Follow up note"'
    + ' value="' + escapeHtml(note || '') + '">'
    + '<button type="submit" class="modal-btn confirm">' + (flagged ? 'Save' : 'Flag') + '</button></form>'
    + (flagged ? '<button type="button" class="modal-btn cancel org-unflag">Remove flag</button>' : '');
  openModal('sessionFlagEditor', flagged ? 'Follow up' : 'Flag to follow up', body, (overlay, run) => {
    const input = overlay.querySelector('.org-flag-form input');
    const save = overlay.querySelector('.org-flag-form .confirm');
    const sync = () => { save.disabled = /[\x00-\x1f\x7f]/.test(input.value.replace(/\s+/g, ' ')); };
    input.addEventListener('input', sync);
    overlay.querySelector('.org-flag-form').addEventListener('submit', event => {
      event.preventDefault();
      if (save.disabled) return;
      run(save, 'Saving', () => onSave(input.value.replace(/\s+/g, ' ').trim()));
    });
    const remove = overlay.querySelector('.org-unflag');
    if (remove) remove.addEventListener('click', () => run(remove, 'Removing', onRemove));
  });
}
