import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { handleProjectFilesMessage } from '../../bridge/project/files.mjs';

const REQUEST_ID = '550e8400-e29b-41d4-a716-446655440000';

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'baton-project-edit-'));
  const root = path.join(base, 'project');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'app.js'), 'one\ntwo\n');
  fs.writeFileSync(path.join(base, 'outside.txt'), 'outside\n');
  return { base, root };
}

async function request(root, message, options = {}) {
  const sent = [];
  await handleProjectFilesMessage({
    action: 'project_files', requestId: REQUEST_ID, projectHash: 'project', ...message,
  }, {
    resolveProjectRoot: () => root,
    send: payload => sent.push(payload),
    ...options,
  });
  return sent;
}

async function read(root, filePath) {
  const frames = await request(root, { operation: 'read', path: filePath });
  return frames[0];
}

test('reads mark project text files editable, but not files outside the project or truncated ones', async () => {
  const { base, root } = fixture();
  try {
    assert.equal((await read(root, 'src/app.js')).editable, true);
    assert.equal((await read(root, path.join(base, 'outside.txt'))).editable, false);
    fs.symlinkSync(path.join(base, 'outside.txt'), path.join(root, 'link.txt'));
    assert.equal((await read(root, path.join(root, 'link.txt'))).editable, false);
    fs.writeFileSync(path.join(root, 'big.log'), 'line\n'.repeat(300_000));
    const big = await request(root, { operation: 'read', path: 'big.log' }, {
      postFn: async () => new Response(''),
    });
    assert.equal(big.at(-1).truncated, true);
    assert.equal(big.at(-1).editable, false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a write over the loaded version replaces the file atomically and keeps its mode and CRLF', async () => {
  const { base, root } = fixture();
  const file = path.join(root, 'src', 'app.js');
  fs.writeFileSync(file, 'one\r\ntwo\r\n');
  fs.chmodSync(file, 0o750);
  try {
    const opened = await read(root, 'src/app.js');
    const result = await request(root, {
      operation: 'write', path: opened.path, content: 'one\r\nthree\r\n', baseVersion: opened.contentVersion,
    });
    assert.equal(result.length, 1);
    assert.equal(result[0].ok, true);
    assert.equal(result[0].contentVersion, sha256('one\r\nthree\r\n'));
    assert.equal(fs.readFileSync(file, 'utf8'), 'one\r\nthree\r\n');
    assert.equal(fs.statSync(file).mode & 0o777, 0o750);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['app.js']);
    // The returned version is the next base.
    const again = await request(root, {
      operation: 'write', path: 'src/app.js', content: 'four\n', baseVersion: result[0].contentVersion,
    });
    assert.equal(again[0].ok, true);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a file changed since it was opened is reported as a conflict, and force overwrites it', async () => {
  const { base, root } = fixture();
  const file = path.join(root, 'src', 'app.js');
  try {
    const opened = await read(root, 'src/app.js');
    fs.writeFileSync(file, 'changed by the agent\n');
    const conflict = await request(root, {
      operation: 'write', path: 'src/app.js', content: 'mine\n', baseVersion: opened.contentVersion,
    });
    assert.equal(conflict[0].ok, false);
    assert.equal(conflict[0].conflict, true);
    assert.equal(conflict[0].contentVersion, sha256('changed by the agent\n'));
    assert.equal(fs.readFileSync(file, 'utf8'), 'changed by the agent\n');
    const forced = await request(root, {
      operation: 'write', path: 'src/app.js', content: 'mine\n', baseVersion: opened.contentVersion, force: true,
    });
    assert.equal(forced[0].ok, true);
    assert.equal(fs.readFileSync(file, 'utf8'), 'mine\n');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('writes outside the project, through links leaving it, or to binary files are refused', async () => {
  const { base, root } = fixture();
  try {
    const outside = path.join(base, 'outside.txt');
    fs.symlinkSync(outside, path.join(root, 'link.txt'));
    fs.writeFileSync(path.join(root, 'image.bin'), Buffer.from([1, 0, 2]));
    for (const target of [outside, '../outside.txt', 'link.txt', 'image.bin', 'src']) {
      const result = await request(root, { operation: 'write', path: target, content: 'x', force: true });
      assert.equal(result[0].ok, false, target);
    }
    assert.equal(fs.readFileSync(outside, 'utf8'), 'outside\n');
    const nul = await request(root, { operation: 'write', path: 'src/app.js', content: 'a\0b', force: true });
    assert.match(nul[0].error, /binary/);
    // A project at the filesystem root is only browsed.
    const atRoot = await request('/', { operation: 'write', path: outside, content: 'x', force: true });
    assert.equal(atRoot[0].ok, false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('large edits arrive as an uploaded attachment that is removed after saving', async () => {
  const { base, root } = fixture();
  const home = path.join(base, 'home');
  const content = 'x'.repeat(40_000) + '\n';
  const key = sha256(content).slice(0, 32) + '.batonedit';
  const requests = [];
  const fetchFn = async (url, init) => {
    requests.push([url, init?.headers?.['x-api-key']]);
    if (url.includes('/api/bridge/file-url/')) {
      return Response.json({ size: Buffer.byteLength(content), url: 'https://s3.test/edit' });
    }
    return new Response(content);
  };
  try {
    const opened = await read(root, 'src/app.js');
    const result = await request(root, {
      operation: 'write', path: 'src/app.js', uploadKey: key, baseVersion: opened.contentVersion,
    }, { config: { server: 'https://baton.test', apiKey: 'secret' }, fetchFn, home });
    assert.equal(result[0].ok, true, result[0].error);
    assert.equal(fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8'), content);
    assert.deepEqual(requests[0], [`https://baton.test/api/bridge/file-url/${key}`, 'secret']);
    assert.equal(fs.existsSync(path.join(home, '.baton-bridge', 'attachments', key)), false);

    const tooLarge = await request(root, {
      operation: 'write', path: 'src/app.js', uploadKey: key, force: true,
    }, {
      config: { server: 'https://baton.test', apiKey: 'secret' }, home,
      fetchFn: async () => Response.json({ size: 3 * 1024 * 1024, url: 'https://s3.test/edit' }),
    });
    assert.equal(tooLarge[0].ok, false);
    assert.match(tooLarge[0].error, /size/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('new files and folders are created in the project without replacing anything', async () => {
  const { base, root } = fixture();
  try {
    const file = await request(root, { operation: 'create', path: 'src', kind: 'file', name: 'notes.md' });
    assert.deepEqual(file[0], {
      action: 'project_files', operation: 'create', requestId: REQUEST_ID,
      ok: true, kind: 'file', name: 'notes.md', path: 'src/notes.md',
    });
    assert.equal(fs.readFileSync(path.join(root, 'src', 'notes.md'), 'utf8'), '');
    const folder = await request(root, { operation: 'create', path: '', kind: 'directory', name: 'docs' });
    assert.equal(folder[0].path, 'docs');
    assert.equal(fs.statSync(path.join(root, 'docs')).isDirectory(), true);

    const existing = await request(root, { operation: 'create', path: 'src', kind: 'directory', name: 'app.js' });
    assert.match(existing[0].error, /already exists/);
    assert.equal(fs.readFileSync(path.join(root, 'src', 'app.js'), 'utf8'), 'one\ntwo\n');

    for (const name of ['', '.', '..', 'a/b', 'a\\b', ' padded', 'x'.repeat(256)]) {
      const result = await request(root, { operation: 'create', path: '', kind: 'file', name });
      assert.equal(result[0].error, 'Invalid name', JSON.stringify(name));
    }
    const kind = await request(root, { operation: 'create', path: '', kind: 'link', name: 'x' });
    assert.equal(kind[0].error, 'Invalid kind');
    for (const parent of ['..', base, '../project/../']) {
      const result = await request(root, { operation: 'create', path: parent, kind: 'file', name: 'escape.txt' });
      assert.equal(result[0].ok, false, parent);
    }
    assert.equal(fs.existsSync(path.join(base, 'escape.txt')), false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('non-UTF-8 and read-only files are shown but never written', async () => {
  const { base, root } = fixture();
  const gbk = path.join(root, 'gbk.txt');
  const locked = path.join(root, 'locked.txt');
  fs.writeFileSync(gbk, Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0a]));
  fs.writeFileSync(locked, 'locked\n');
  fs.chmodSync(locked, 0o444);
  try {
    assert.equal((await read(root, 'gbk.txt')).editable, false);
    const mangled = await request(root, { operation: 'write', path: 'gbk.txt', content: 'x', force: true });
    assert.match(mangled[0].error, /UTF-8/);
    assert.deepEqual(fs.readFileSync(gbk), Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0a]));
    if (process.getuid?.() !== 0) {
      assert.equal((await read(root, 'locked.txt')).editable, false);
      const result = await request(root, { operation: 'write', path: 'locked.txt', content: 'x', force: true });
      assert.match(result[0].error, /read-only/);
      assert.equal(fs.readFileSync(locked, 'utf8'), 'locked\n');
    }
  } finally {
    fs.chmodSync(locked, 0o644);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a UTF-8 BOM the file had is kept when the edit arrives without it', async () => {
  const { base, root } = fixture();
  const file = path.join(root, 'bom.txt');
  fs.writeFileSync(file, '\ufeffhello\n');
  try {
    const opened = await read(root, 'bom.txt');
    const result = await request(root, { operation: 'write', path: 'bom.txt', content: 'bye\n', baseVersion: opened.contentVersion });
    assert.equal(result[0].ok, true);
    assert.deepEqual(fs.readFileSync(file), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('bye\n')]));
    assert.equal(result[0].contentVersion, sha256(fs.readFileSync(file)));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a hard-linked file is rewritten in place so every link sees the edit', async () => {
  const { base, root } = fixture();
  const file = path.join(root, 'src', 'app.js');
  const twin = path.join(root, 'twin.js');
  fs.linkSync(file, twin);
  try {
    const inode = fs.statSync(file).ino;
    const opened = await read(root, 'src/app.js');
    const result = await request(root, { operation: 'write', path: 'src/app.js', content: 'short\n', baseVersion: opened.contentVersion });
    assert.equal(result[0].ok, true);
    assert.equal(fs.statSync(file).ino, inode);
    assert.equal(fs.readFileSync(twin, 'utf8'), 'short\n');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a change landing while the new text is written is a conflict, not lost', async () => {
  const { base, root } = fixture();
  const file = path.join(root, 'src', 'app.js');
  const chmod = fs.promises.chmod;
  try {
    const opened = await read(root, 'src/app.js');
    // The agent writes right after the temp file is ready and before the rename.
    fs.promises.chmod = async (...args) => {
      await chmod(...args);
      fs.writeFileSync(file, 'agent wrote this meanwhile\n');
    };
    const result = await request(root, { operation: 'write', path: 'src/app.js', content: 'mine\n', baseVersion: opened.contentVersion });
    assert.equal(result[0].conflict, true);
    assert.equal(result[0].contentVersion, sha256('agent wrote this meanwhile\n'));
    assert.equal(fs.readFileSync(file, 'utf8'), 'agent wrote this meanwhile\n');
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['app.js']);
  } finally {
    fs.promises.chmod = chmod;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('names with control characters and folders linking outside are refused', async () => {
  const { base, root } = fixture();
  fs.mkdirSync(path.join(base, 'elsewhere'));
  fs.symlinkSync(path.join(base, 'elsewhere'), path.join(root, 'out'));
  try {
    for (const name of ['a\nb', 'tab\there', 'bell\x07', 'del\x7f']) {
      const result = await request(root, { operation: 'create', path: '', kind: 'file', name });
      assert.equal(result[0].error, 'Invalid name', JSON.stringify(name));
    }
    const escaped = await request(root, { operation: 'create', path: 'out', kind: 'file', name: 'escape.txt' });
    assert.equal(escaped[0].ok, false);
    assert.deepEqual(fs.readdirSync(path.join(base, 'elsewhere')), []);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
