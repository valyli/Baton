// Saving edits from the file viewer: small text rides the WS request, larger text goes through S3.
import { requestProjectFiles } from './rpc.js';
import { uploadAttachment } from '../components/attachment.js';
import { contentHash } from '../components/content-hash.js';

function oldBridge(error, action) {
  if (/unsupported operation/i.test(error?.message || '')) return new Error('Update Baton on this computer to ' + action);
  return error;
}

// One WS frame is 32 KB, envelope included.
export var INLINE_SAVE_BYTES = 24 * 1024;
export var SAVE_MAX_BYTES = 2 * 1024 * 1024;
var SAVE_TIMEOUT = 60000;

// A textarea turns every line ending into \n; saving puts the file's own CRLF back.
export function lineEnding(text) {
  return /\r\n/.test(text || '') ? '\r\n' : '\n';
}

export function editorText(text) {
  return String(text || '').replace(/\r\n/g, '\n');
}

export function fileText(value, ending) {
  return ending === '\r\n' ? value.replace(/\r?\n/g, '\r\n') : value;
}

async function uploadedContent(text) {
  var blob = new Blob([text], { type: 'text/plain' });
  // Its own extension keeps an edit from sharing a key with a chat attachment of the same text.
  var prepared = await window.apiPost('/api/bridge/file-prepare', {
    name: 'edit.batonedit', size: blob.size, contentType: 'text/plain', contentHash: await contentHash(blob),
  });
  if (!prepared.exists) await uploadAttachment(blob, prepared, function () {}, new AbortController().signal);
  return prepared.key;
}

// Resolves with { contentVersion }; a version mismatch rejects with error.response.conflict.
// options.sent collects the versions this view has sent: a save that timed out may still land later, and a
// "conflict" with one of those is our own text, not someone else's change.
export async function saveProjectFile(target, text, options) {
  options = options || {};
  var encoded = new TextEncoder().encode(JSON.stringify(text)).length;
  if (new TextEncoder().encode(text).length > SAVE_MAX_BYTES) throw new Error('File is too large to save (2 MB limit)');
  var change = { baseVersion: options.baseVersion || '', force: !!options.force };
  if (encoded <= INLINE_SAVE_BYTES) change.content = text;
  else change.uploadKey = await uploadedContent(text);
  var sent = options.sent || new Set();
  var version = await contentHash(new Blob([text]));
  if (version) sent.add(version);
  function send() {
    return requestProjectFiles('write', {
      projectHash: target.projectHash,
      device: target.device,
      path: target.path,
      change: change,
    }, { timeout: SAVE_TIMEOUT });
  }
  try {
    return await send();
  } catch (error) {
    var current = error.response?.conflict ? error.response.contentVersion : '';
    if (!current || !sent.has(current)) throw oldBridge(error, 'save files here');
    if (current === version) return { ok: true, path: error.response.path, contentVersion: current };
    change.baseVersion = current;
    return send();
  }
}

export function createProjectEntry(target, kind, name) {
  return requestProjectFiles('create', {
    projectHash: target.projectHash,
    device: target.device,
    path: target.path,
    change: { kind: kind, name: name },
  }, { timeout: SAVE_TIMEOUT }).catch(function (error) { throw oldBridge(error, 'create files here'); });
}
