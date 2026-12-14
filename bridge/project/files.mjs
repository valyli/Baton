import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { finished } from 'stream/promises';
import { WS_FRAME_LIMIT } from '../config.mjs';
import { contentHash, forgetContentHash } from '../content-hash.mjs';
import { downloadAttachment } from '../attachments.mjs';
import { post } from '../http.mjs';
import { projectHashToPath } from '../session.mjs';
import { resolveProjectPath } from '../project-path.mjs';
import { sendTextFrames } from './ws-frames.mjs';

// Larger text previews stall phones; Download fetches the full file.
const FILE_MAX_BYTES = 1024 * 1024;
const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const VIDEO_MAX_BYTES = 5 * 1024 * 1024 * 1024;
const INLINE_FRAME_LIMIT = Math.min(28_000, WS_FRAME_LIMIT - 3_000);
const TEXT_WS_MAX_BYTES = 300 * 1024;
// Room for an edited file to grow past the preview limit.
const WRITE_MAX_BYTES = 2 * 1024 * 1024;
const DIRECTORY_PAGE_LIMIT = 200;
const IMAGE_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.ico', '.avif',
]);
const VIDEO_EXTENSIONS = new Set([
  '.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi',
]);
const uploadedFileKeys = new Set();
const downloadFileKeys = new Map();

async function prepareFileDownload(message, { projectRoot, postFn = post, fetchFn = fetch, send, home }) {
  const absPath = resolveReadablePath(projectRoot, message.path);
  const stat = await fs.promises.stat(absPath);
  if (!stat.isFile()) throw new Error('not a regular file');
  if (stat.size > 512 * 1024 * 1024) throw new Error('Download exceeds the 512 MB limit');
  const identity = `${absPath}\0${stat.mtimeMs}\0${stat.size}`;
  let key = downloadFileKeys.get(identity);
  if (!key) {
    sendProgress(message, send, { downloading: true });
    const hash = await contentHash(absPath, stat, home);
    const prepared = await postFn('/api/bridge/file-prepare', {
      name: path.basename(absPath), size: stat.size, contentType: 'application/octet-stream', contentHash: hash,
    });
    if (!prepared?.ok) throw new Error('Could not prepare file download');
    const info = await prepared.json();
    if (!info.key || (!info.exists && (!info.url || !info.headers))) throw new Error('Invalid upload response');
    const urls = info.exists ? [] : [...new Set([info.url, info.fallbackUrl].filter(Boolean))];
    let uploaded = !!info.exists;
    let rejected = false;
    for (const url of urls) {
      const body = fs.createReadStream(absPath);
      const closed = finished(body).catch(() => {});
      try {
        const response = await fetchFn(url, {
          method: 'PUT', headers: { ...info.headers, 'Content-Length': String(stat.size) },
          body, duplex: 'half', signal: AbortSignal.timeout(30 * 60_000),
        });
        // S3 refuses bytes that differ from the hashed content: the file changed, so another URL cannot help.
        if (response.status === 400) rejected = (await response.text()).includes('BadDigest');
        else await response.body?.cancel();
        if (response.ok) { uploaded = true; break; }
        if (rejected) break;
      } catch {} finally { body.destroy(); await closed; }
    }
    if (rejected) {
      await forgetContentHash(absPath, stat, home);
      throw new Error('File changed while preparing the download. Try again.');
    }
    if (!uploaded) throw new Error('File upload failed. Try downloading again.');
    const current = await fs.promises.stat(absPath);
    if (current.size !== stat.size || current.mtimeMs !== stat.mtimeMs) {
      throw new Error('File changed while preparing the download. Try again.');
    }
    key = info.key;
    if (downloadFileKeys.size >= 100) downloadFileKeys.delete(downloadFileKeys.keys().next().value);
    downloadFileKeys.set(identity, key);
  }
  send(responseBase(message, { ok: true, key, path: absPath, name: path.basename(absPath), size: stat.size }));
}

function inside(root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function normalizedRelativePath(value) {
  return String(value || '')
    .replaceAll('\\', '/')
    .replace(/^\/+|\/+$/g, '');
}

function resolveDirectory(root, relativePath) {
  if (path.isAbsolute(relativePath || '')) {
    throw new Error('absolute paths are not allowed');
  }
  const resolvedRoot = fs.realpathSync(root);
  const target = path.resolve(resolvedRoot, relativePath || '.');
  if (!inside(resolvedRoot, target)) throw new Error('path is outside the project');
  const realTarget = fs.realpathSync(target);
  if (!inside(resolvedRoot, realTarget)) throw new Error('path is outside the project');
  if (!fs.statSync(realTarget).isDirectory()) throw new Error('not a directory');
  return realTarget;
}

function resolveReadablePath(root, requestedPath) {
  if (!requestedPath) throw new Error('path is required');
  if (path.isAbsolute(requestedPath)) return path.resolve(requestedPath);
  const resolvedRoot = fs.realpathSync(root);
  const target = path.resolve(resolvedRoot, requestedPath);
  if (!inside(resolvedRoot, target)) throw new Error('path is outside the project');
  const realTarget = fs.realpathSync(target);
  if (!inside(resolvedRoot, realTarget)) throw new Error('path is outside the project');
  return realTarget;
}

function entryType(directory, entry) {
  if (entry.isDirectory()) return 'directory';
  if (entry.isFile()) return 'file';
  if (!entry.isSymbolicLink()) return 'file';
  try {
    return fs.statSync(path.join(directory, entry.name)).isDirectory()
      ? 'directory'
      : 'file';
  } catch {
    return 'file';
  }
}

function compareEntries(left, right) {
  if (left.type !== right.type) return left.type === 'directory' ? -1 : 1;
  return left.name.localeCompare(right.name, undefined, {
    numeric: true,
    sensitivity: 'base',
  });
}

function pageEntries(entries, cursor, envelope) {
  const start = Math.max(0, Number.parseInt(cursor || '0', 10) || 0);
  let end = Math.min(entries.length, start + DIRECTORY_PAGE_LIMIT);
  let page = entries.slice(start, end);
  while (page.length > 1
    && Buffer.byteLength(JSON.stringify({ ...envelope, entries: page })) > INLINE_FRAME_LIMIT) {
    end--;
    page = entries.slice(start, end);
  }
  return {
    entries: page,
    nextCursor: end < entries.length ? String(end) : '',
  };
}

export async function listProjectDirectory(root, relativePath = '', cursor = '', envelope = {}, directoriesOnly = false) {
  const directory = resolveDirectory(root, relativePath);
  const entries = (await fs.promises.readdir(directory, { withFileTypes: true }))
    .map((entry) => ({
      name: entry.name,
      type: entryType(directory, entry),
    }))
    .filter((entry) => !directoriesOnly || entry.type === 'directory')
    .sort(compareEntries);
  return pageEntries(entries, cursor, envelope);
}

async function browseDirectories(message, options) {
  const targetPath = resolveProjectPath(message.path, options.homeDir);
  let directory = targetPath;
  let exists = true;
  try {
    if (!(await fs.promises.stat(targetPath)).isDirectory()) throw new Error('Not a directory');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    directory = path.dirname(targetPath);
    exists = false;
  }
  const envelope = responseBase(message, {
    ok: true,
    path: directory,
    targetPath,
    parentPath: path.dirname(targetPath),
    exists,
  });
  const result = await listProjectDirectory(directory, '', message.cursor, envelope, true);
  options.send({
    ...envelope,
    entries: result.entries,
    ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
  });
}

function slashRelative(root, target) {
  return inside(root, target) ? path.relative(root, target).split(path.sep).join('/') : undefined;
}

// Names the folders a real path can be shown under: the project, home, and the filesystem root.
function placement(realPath, projectRoot, home) {
  const fsRoot = path.parse(realPath).root;
  return {
    path: realPath,
    fsRoot,
    rootPath: slashRelative(fsRoot, realPath),
    ...(projectRoot && inside(projectRoot, realPath) ? { projectPath: slashRelative(projectRoot, realPath) } : {}),
    ...(inside(home, realPath) ? { homePath: slashRelative(home, realPath) } : {}),
  };
}

async function nearestDirectory(target) {
  for (let current = path.dirname(target); ; current = path.dirname(current)) {
    try {
      const real = await fs.promises.realpath(current);
      if ((await fs.promises.stat(real)).isDirectory()) return real;
    } catch {}
    if (path.dirname(current) === current) return null;
  }
}

// Resolves a pasted path for Go to; relative paths start at the project, or at home without one.
async function locatePath(message, options) {
  const raw = typeof message.path === 'string' ? message.path.trim() : '';
  if (!raw || raw.includes('\0')) throw new Error('path is required');
  const homeDir = options.homeDir || os.homedir();
  const home = await fs.promises.realpath(homeDir);
  let projectRoot = '';
  if (message.projectHash) {
    try {
      projectRoot = await fs.promises.realpath((options.resolveProjectRoot || projectHashToPath)(message.projectHash));
    } catch {}
  }
  const target = /^~(?:$|[/\\])/.test(raw)
    ? resolveProjectPath(raw, home)
    : path.resolve(projectRoot || home, raw);
  let real;
  let stat;
  try {
    real = await fs.promises.realpath(target);
    stat = await fs.promises.stat(real);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    const nearest = await nearestDirectory(target);
    options.send(responseBase(message, {
      ok: true, exists: false, target, home,
      ...(nearest ? { nearest: placement(nearest, projectRoot, home) } : {}),
    }));
    return;
  }
  options.send(responseBase(message, {
    ok: true, exists: true, target, home,
    type: stat.isDirectory() ? 'directory' : 'file',
    ...placement(real, projectRoot, home),
  }));
}

async function uploadVideo(absPath, key, size, postFn) {
  const prep = await postFn('/api/bridge/video-prepare', { key });
  if (!prep || !prep.ok) return false;
  let info;
  try { info = await prep.json(); } catch { return false; }
  if (info.error) return false;
  if (info.exists) return true;
  if (!info.url) return false;
  try {
    const response = await fetch(info.url, {
      method: 'PUT',
      headers: {
        'Content-Type': info.contentType,
        'Content-Length': String(size),
      },
      body: fs.createReadStream(absPath),
      duplex: 'half',
    });
    return response.ok;
  } catch {
    return false;
  }
}

function responseBase(message, extra = {}) {
  return {
    action: 'project_files',
    operation: message.operation,
    requestId: message.requestId,
    ...(message.replyConnectionId
      ? { replyConnectionId: message.replyConnectionId }
      : {}),
    ...extra,
  };
}

function legacyBase(message, extra = {}) {
  return {
    action: 'file_ready',
    requestId: message.requestId,
    sessionId: message.sessionId,
    ...extra,
  };
}

function sendProgress(message, send, extra) {
  if (message.legacy) {
    send({
      action: 'file_progress',
      requestId: message.requestId,
      sessionId: message.sessionId,
      ...extra,
    });
    return;
  }
  send(responseBase(message, {
    ok: true,
    progress: true,
    ...extra,
  }));
}

async function readProjectFile(message, context) {
  const {
    send,
    postFn = post,
    projectRoot,
  } = context;
  const absPath = resolveReadablePath(projectRoot, message.path);
  const stat = await fs.promises.stat(absPath);
  if (stat.isDirectory()) throw new Error('is a directory');

  const extension = path.extname(absPath).toLowerCase();
  const base = message.legacy
    ? legacyBase(message)
    : responseBase(message, { ok: true });

  if (VIDEO_EXTENSIONS.has(extension)) {
    if (stat.size > VIDEO_MAX_BYTES) throw new Error('video too large');
    const key = crypto.createHash('sha256')
      .update(`${absPath}#${stat.mtimeMs}#${stat.size}`)
      .digest('hex').slice(0, 16) + extension;
    sendProgress(message, send, { video: true });
    const uploaded = await uploadVideo(absPath, key, stat.size, postFn);
    if (!uploaded) throw new Error('upload failed');
    send({
      ...base,
      key,
      path: absPath,
      size: stat.size,
      video: true,
    });
    return;
  }

  const image = IMAGE_EXTENSIONS.has(extension);
  if (image && stat.size > IMAGE_MAX_BYTES) throw new Error('image too large');
  if (image) {
    await prepareFileDownload(message, {
      ...context,
      send: response => send(response.progress ? response : {
        ...response, ...base, image: true, attachment: true, truncated: false,
      }),
    });
    return;
  }
  const truncated = stat.size > FILE_MAX_BYTES;
  const cap = Math.min(stat.size, FILE_MAX_BYTES);
  const handle = await fs.promises.open(absPath, 'r');
  let buffer;
  try {
    buffer = Buffer.alloc(cap);
    const { bytesRead } = await handle.read(buffer, 0, cap, 0);
    buffer = buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }

  if (buffer.subarray(0, 8192).includes(0)) {
    throw new Error('binary file');
  }
  if (truncated) {
    const newline = buffer.lastIndexOf(0x0a);
    if (newline > 0) buffer = buffer.subarray(0, newline);
  }

  const contentVersion = crypto.createHash('sha256').update(buffer).digest('hex');
  const editable = !truncated && stat.isFile() && isUtf8Text(buffer) && writable(absPath)
    && !!editableRoot(projectRoot, absPath);
  const key = crypto.createHash('sha256')
    .update(`${absPath}\0${contentVersion}`)
    .digest('hex').slice(0, 16) + extension;
  const metadata = {
    ...base,
    key,
    path: absPath,
    size: stat.size,
    truncated,
    image: false,
    contentVersion,
    editable,
  };
  if (!message.legacy && stat.size <= TEXT_WS_MAX_BYTES) {
    sendTextFrames(metadata, buffer.toString('utf8'), send);
    return;
  }
  if (message.legacy) {
    const inline = { ...metadata, content: buffer.toString('utf8') };
    if (Buffer.byteLength(JSON.stringify(inline)) <= INLINE_FRAME_LIMIT) {
      send(inline);
      return;
    }
  }

  if (!uploadedFileKeys.has(key)) {
    const response = await postFn('/api/bridge/upload-file', {
      key,
      data: buffer.toString('base64'),
    });
    if (!response || !response.ok) throw new Error('upload failed');
    uploadedFileKeys.add(key);
    if (uploadedFileKeys.size > 1000) {
      uploadedFileKeys.delete(uploadedFileKeys.values().next().value);
    }
  }
  send(metadata);
}

// Edits stay inside a real project folder; the filesystem root is only ever browsed.
function editableRoot(projectRoot, absPath) {
  let root;
  let target;
  try {
    root = fs.realpathSync(projectRoot);
    target = fs.realpathSync(absPath);
  } catch { return ''; }
  if (path.parse(root).root === root) return '';
  return inside(root, target) ? root : '';
}

function resolveEditablePath(projectRoot, requestedPath) {
  const absPath = fs.realpathSync(resolveReadablePath(projectRoot, requestedPath));
  if (!editableRoot(projectRoot, absPath)) throw new Error('Only files inside the project can be edited');
  return absPath;
}

function isTextBuffer(buffer) {
  return !buffer.subarray(0, 8192).includes(0);
}

const UTF8 = new TextDecoder('utf-8', { fatal: true });
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

// The editor works on decoded text, so GBK / Latin-1 files would come back mangled.
function isUtf8Text(buffer) {
  if (!isTextBuffer(buffer)) return false;
  try { UTF8.decode(buffer); return true; } catch { return false; }
}

function writable(absPath) {
  try { fs.accessSync(absPath, fs.constants.W_OK); return true; } catch { return false; }
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function sameStat(a, b) {
  return a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

// A rename gives the file a new inode: it would break hard links and take the Bridge user as owner.
function replaceInPlace(stat) {
  return stat.nlink > 1 || (typeof process.getuid === 'function' && stat.uid !== process.getuid());
}

async function writeThrough(handle, content) {
  await handle.writeFile(content);
  await handle.truncate(content.length);
  await handle.sync();
}

async function editedContent(message, { config, fetchFn, home }) {
  if (typeof message.content === 'string') {
    const buffer = Buffer.from(message.content, 'utf8');
    if (buffer.length > WRITE_MAX_BYTES) throw new Error('File is too large to save (2 MB limit)');
    return buffer;
  }
  if (typeof message.uploadKey !== 'string' || !message.uploadKey) throw new Error('content is required');
  if (!config?.server || !config?.apiKey) throw new Error('Bridge is not configured for uploads');
  const localPath = await downloadAttachment(message.uploadKey, config, {
    fetchFn, home, maxBytes: WRITE_MAX_BYTES,
  });
  try {
    return await fs.promises.readFile(localPath);
  } finally {
    await fs.promises.rm(localPath, { force: true });
  }
}

// Saves an edit only over the version the editor loaded. The new text is fetched first, so the version
// check sits right before the write; a synced same-folder temp file replaces the file, and a change that
// lands in between is still reported as a conflict.
async function writeProjectFile(message, context) {
  const { send, projectRoot } = context;
  const absPath = resolveEditablePath(projectRoot, message.path);
  let content = await editedContent(message, context);
  if (!isTextBuffer(content)) throw new Error('binary content cannot be saved');
  const stat = await fs.promises.stat(absPath);
  if (!stat.isFile()) throw new Error('not a regular file');
  if (stat.size > FILE_MAX_BYTES) throw new Error('File is too large to edit');
  if (!writable(absPath)) throw new Error('This file is read-only on the device');
  const current = await fs.promises.readFile(absPath);
  if (!isUtf8Text(current)) throw new Error('Only UTF-8 text files can be edited');
  const conflict = async () => {
    const latest = await fs.promises.readFile(absPath).catch(() => current);
    send(responseBase(message, {
      ok: false, conflict: true, contentVersion: sha256(latest), path: absPath,
      error: 'The file changed on the device since you opened it',
    }));
  };
  if (message.force !== true && message.baseVersion !== sha256(current)) return conflict();
  // Large files reach the editor through a decoder that drops the BOM.
  if (current.subarray(0, 3).equals(BOM) && !content.subarray(0, 3).equals(BOM)) content = Buffer.concat([BOM, content]);
  const unchanged = async () => message.force === true || sameStat(stat, await fs.promises.stat(absPath));
  if (replaceInPlace(stat)) {
    if (!(await unchanged())) return conflict();
    const handle = await fs.promises.open(absPath, 'r+');
    try { await writeThrough(handle, content); } finally { await handle.close(); }
  } else {
    const temporary = path.join(path.dirname(absPath), `.baton-edit-${crypto.randomUUID()}.tmp`);
    try {
      const handle = await fs.promises.open(temporary, 'wx', stat.mode & 0o7777);
      try { await writeThrough(handle, content); } finally { await handle.close(); }
      await fs.promises.chmod(temporary, stat.mode & 0o7777);
      if (!(await unchanged())) return conflict();
      await fs.promises.rename(temporary, absPath);
    } finally {
      await fs.promises.rm(temporary, { force: true });
    }
  }
  send(responseBase(message, {
    ok: true,
    path: absPath,
    size: content.length,
    contentVersion: sha256(content),
  }));
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

function validEntryName(name) {
  return typeof name === 'string'
    && name.trim() === name
    && name !== ''
    && name !== '.'
    && name !== '..'
    && Buffer.byteLength(name) <= 255
    && !/[\\/\x00-\x1f\x7f]/.test(name)
    && (process.platform !== 'win32' || (!/[<>:"|?*]/.test(name) && !/[. ]$/.test(name) && !WINDOWS_RESERVED.test(name)));
}

// New entries never replace anything: an existing name is an error.
async function createProjectEntry(message, { send, projectRoot }) {
  if (!validEntryName(message.name)) throw new Error('Invalid name');
  if (message.kind !== 'file' && message.kind !== 'directory') throw new Error('Invalid kind');
  const directory = resolveDirectory(projectRoot, normalizedRelativePath(message.path));
  const root = editableRoot(projectRoot, directory);
  if (!root) throw new Error('New files can only be created inside the project');
  const target = path.join(directory, message.name);
  try {
    if (message.kind === 'directory') await fs.promises.mkdir(target);
    else await fs.promises.writeFile(target, '', { flag: 'wx' });
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('A file or folder with this name already exists');
    throw error;
  }
  send(responseBase(message, {
    ok: true,
    kind: message.kind,
    name: message.name,
    path: path.relative(root, target).split(path.sep).join('/'),
  }));
}

function errorResponse(message, error) {
  const detail = error?.message || String(error);
  if (message.legacy) {
    return legacyBase(message, {
      error: detail,
      path: message.path || '',
    });
  }
  return responseBase(message, {
    ok: false,
    error: detail,
  });
}

export async function handleProjectFilesMessage(message, options = {}) {
  const send = options.send;
  if (typeof send !== 'function') throw new TypeError('send is required');
  const operation = message.operation;
  try {
    if (operation === 'browse') {
      await browseDirectories(message, options);
      return;
    }
    if (operation === 'locate') {
      await locatePath(message, options);
      return;
    }
    const resolveProjectRoot = options.resolveProjectRoot || projectHashToPath;
    const projectRoot = message.projectHash
      ? resolveProjectRoot(message.projectHash)
      : '';
    if (!projectRoot) throw new Error('project not found');
    if (operation === 'download') {
      await prepareFileDownload(message, { ...options, send, projectRoot });
      return;
    }
    if (operation === 'list') {
      const envelope = responseBase(message, { ok: true });
      const result = await listProjectDirectory(
        projectRoot,
        normalizedRelativePath(message.path),
        message.cursor,
        envelope,
      );
      send({
        ...envelope,
        entries: result.entries,
        ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
      });
      return;
    }
    if (operation === 'read') {
      await readProjectFile(message, {
        ...options,
        send,
        projectRoot,
      });
      return;
    }
    if (operation === 'write') {
      await writeProjectFile(message, { ...options, send, projectRoot });
      return;
    }
    if (operation === 'create') {
      await createProjectEntry(message, { send, projectRoot });
      return;
    }
    throw new Error('unsupported operation');
  } catch (error) {
    send(errorResponse(message, error));
  }
}

export function handleLegacyFileRequest(message, options = {}) {
  return handleProjectFilesMessage({
    ...message,
    operation: 'read',
    legacy: true,
  }, options);
}
