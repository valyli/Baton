import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  INLINE_SAVE_BYTES,
  createProjectEntry,
  editorText,
  fileText,
  lineEnding,
  saveProjectFile,
} from '../../web/js/project/file-editor.js';
import { handleProjectFilesMessage } from '../../web/js/project/rpc.js';

function captureRequests() {
  const sent = [];
  globalThis.window = {
    wsSendReliable(value) { sent.push(value); },
  };
  return sent;
}

function reply(request, fields) {
  handleProjectFilesMessage({
    action: 'project_files', operation: request.operation, requestId: request.requestId, ...fields,
  });
}

test('the editor shows \\n line endings and saving restores a CRLF file', () => {
  assert.equal(lineEnding('a\r\nb\r\n'), '\r\n');
  assert.equal(lineEnding('a\nb\n'), '\n');
  assert.equal(editorText('a\r\nb\r\n'), 'a\nb\n');
  assert.equal(fileText('a\nb\n', '\r\n'), 'a\r\nb\r\n');
  assert.equal(fileText('a\nb\n', '\n'), 'a\nb\n');
});

test('small edits ride the write request with the version they were made on', async () => {
  const sent = captureRequests();
  try {
    const saving = saveProjectFile({ projectHash: 'project', device: 'Mac', path: '/work/app/a.js' }, 'new\n', {
      baseVersion: 'v1',
    });
    while (!sent.length) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(sent.length, 1);
    assert.deepEqual({ ...sent[0], requestId: undefined }, {
      action: 'project_files', operation: 'write', projectHash: 'project', path: '/work/app/a.js',
      baseVersion: 'v1', force: false, content: 'new\n', device: 'Mac', requestId: undefined,
    });
    reply(sent[0], { ok: true, contentVersion: 'v2' });
    assert.equal((await saving).contentVersion, 'v2');
  } finally {
    delete globalThis.window;
  }
});

test('a conflict rejects with the Bridge response so the viewer can offer Reload or Overwrite', async () => {
  const sent = captureRequests();
  try {
    const saving = saveProjectFile({ projectHash: 'project', device: 'Mac', path: 'a.js' }, 'x', { baseVersion: 'v1' });
    while (!sent.length) await new Promise(resolve => setTimeout(resolve, 5));
    reply(sent[0], { ok: false, conflict: true, contentVersion: 'v9', error: 'changed' });
    await assert.rejects(saving, error => error.response.conflict === true && error.response.contentVersion === 'v9');
  } finally {
    delete globalThis.window;
  }
});

test('a late landing of our own earlier save is not shown as a conflict', async () => {
  const sha = async text => Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))).toString('hex');
  const sent = captureRequests();
  const target = { projectHash: 'project', device: 'Mac', path: 'a.js' };
  try {
    // The first save timed out on the phone but reached the file: the same text is already saved.
    const versions = new Set();
    const same = saveProjectFile(target, 'mine\n', { baseVersion: 'v1', sent: versions });
    while (!sent.length) await new Promise(resolve => setTimeout(resolve, 5));
    reply(sent[0], { ok: false, conflict: true, contentVersion: await sha('mine\n'), path: '/w/a.js' });
    assert.equal((await same).contentVersion, await sha('mine\n'));
    assert.equal(sent.length, 1);

    // Then more typing: the newer text goes over our own older save.
    const newer = saveProjectFile(target, 'mine\nmore\n', { baseVersion: 'v1', sent: versions });
    while (sent.length < 2) await new Promise(resolve => setTimeout(resolve, 5));
    reply(sent[1], { ok: false, conflict: true, contentVersion: await sha('mine\n') });
    while (sent.length < 3) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(sent[2].baseVersion, await sha('mine\n'));
    reply(sent[2], { ok: true, contentVersion: 'v3' });
    assert.equal((await newer).contentVersion, 'v3');

    // Someone else's version still rejects.
    const other = saveProjectFile(target, 'x', { baseVersion: 'v3', sent: versions });
    while (sent.length < 4) await new Promise(resolve => setTimeout(resolve, 5));
    reply(sent[3], { ok: false, conflict: true, contentVersion: 'agent' });
    await assert.rejects(other, error => error.response.contentVersion === 'agent');
  } finally {
    delete globalThis.window;
  }
});

test('an old Bridge without write or create asks to update Baton on the computer', async () => {
  const sent = captureRequests();
  try {
    const saving = saveProjectFile({ projectHash: 'project', device: 'Mac', path: 'a.js' }, 'x', { baseVersion: 'v1' });
    while (!sent.length) await new Promise(resolve => setTimeout(resolve, 5));
    reply(sent[0], { ok: false, error: 'unsupported operation' });
    await assert.rejects(saving, /Update Baton on this computer to save files here/);
    const creating = createProjectEntry({ projectHash: 'project', device: 'Mac', path: '' }, 'file', 'a.md');
    reply(sent[1], { ok: false, error: 'unsupported operation' });
    await assert.rejects(creating, /Update Baton on this computer to create files here/);
  } finally {
    delete globalThis.window;
  }
});

test('edits over one WS frame upload to S3 first and send only the key', async () => {
  const sent = captureRequests();
  const uploads = [];
  const prepares = [];
  globalThis.window.apiPost = async (url, body) => {
    prepares.push([url, body]);
    return { key: 'c'.repeat(32) + '.batonedit', url: 'https://s3.test/put', headers: { 'Content-Type': 'text/plain' } };
  };
  globalThis.XMLHttpRequest = class {
    constructor() { this.upload = {}; }
    open(method, url) { this.method = method; this.url = url; }
    setRequestHeader() {}
    send(body) {
      uploads.push([this.method, this.url, body.size]);
      this.status = 200;
      queueMicrotask(() => { this.onload(); this.onloadend(); });
    }
  };
  try {
    // Quotes double in JSON, so the escaped size decides.
    const text = '"'.repeat(INLINE_SAVE_BYTES / 2 + 10);
    const saving = saveProjectFile({ projectHash: 'project', device: 'Mac', path: 'a.json' }, text, { force: true });
    while (!sent.length) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(prepares[0][0], '/api/bridge/file-prepare');
    assert.equal(prepares[0][1].name, 'edit.batonedit');
    assert.equal(prepares[0][1].size, text.length);
    assert.deepEqual(uploads, [['PUT', 'https://s3.test/put', text.length]]);
    assert.equal(sent[0].uploadKey, 'c'.repeat(32) + '.batonedit');
    assert.equal(sent[0].force, true);
    assert.equal('content' in sent[0], false);
    reply(sent[0], { ok: true, contentVersion: 'v2' });
    await saving;
  } finally {
    delete globalThis.window;
    delete globalThis.XMLHttpRequest;
  }
});

test('creating sends the folder, kind and name', async () => {
  const sent = captureRequests();
  try {
    const creating = createProjectEntry({ projectHash: 'project', device: 'Mac', path: 'src' }, 'file', 'notes.md');
    reply(sent[0], { ok: true, kind: 'file', name: 'notes.md', path: 'src/notes.md' });
    assert.equal((await creating).path, 'src/notes.md');
    assert.equal(sent[0].operation, 'create');
    assert.equal(sent[0].path, 'src');
    assert.equal(sent[0].kind, 'file');
    assert.equal(sent[0].name, 'notes.md');
  } finally {
    delete globalThis.window;
  }
});

test('the viewer edits only Bridge-approved files and asks before dropping unsaved text', () => {
  const viewer = readFileSync(new URL('../../web/js/project/file-viewer.js', import.meta.url), 'utf8');
  const browser = readFileSync(new URL('../../web/js/project/browser.js', import.meta.url), 'utf8');
  const html = readFileSync(new URL('../../web/index.html', import.meta.url), 'utf8');
  const confirm = readFileSync(new URL('../../web/js/components/confirm-dialog.js', import.meta.url), 'utf8');
  const page = readFileSync(new URL('../../web/js/project/page.js', import.meta.url), 'utf8');
  assert.match(viewer, /function canEdit\(\) \{\s*return !!_current\?\.editable && !_current\.truncated/);
  assert.match(viewer, /_view\.options\.readOnly !== true/);
  assert.match(viewer, /async function requestCloseFileViewer\(\) \{[\s\S]*confirmDiscard\(\)/);
  assert.match(viewer, /if \(_editor\) cancelEditing\(\);\s*else closeFileViewer\(\);/);
  assert.match(viewer, /'reload', 'Reload'\], \['overwrite', 'Overwrite', true\]/);
  // Enter never overwrites or discards: the safe choice takes focus.
  assert.match(viewer, /\['overwrite', 'Overwrite', true\],\s*\], 'keep', '[^']*', 'keep'\)/);
  assert.match(confirm, /buttons\[choices\.findIndex\(\(\[value\]\) => value === focus\)\]/);
  assert.match(viewer, /\[true, 'Discard', true\]\], false,\s*'[^']*', false\)/);
  // A file mixing CRLF and LF would lose its mix through the textarea.
  assert.match(viewer, /fileText\(editorText\(_current\.text\), lineEnding\(_current\.text\)\) !== _current\.text/);
  // Escape in the editor or a dialog does not also leave the files page.
  assert.match(page, /!event\.defaultPrevented/);
  assert.match(html, /id="file-edit-btn"[^>]*hidden/);
  assert.match(html, /id="fileOverlay"[^>]*requestCloseFileViewer\(\)/);
  // Home and filesystem-root views stay read-only and have no create button.
  assert.match(browser, /homeContext \? \{ projectHash: homeContext\.hash, readOnly: true \}/);
  assert.match(browser, /onCreate: homeContext \? null : openCreateDialog/);
});
