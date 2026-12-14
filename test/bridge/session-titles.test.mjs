import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getSessionMetadata } from '../../bridge/session.mjs';
import { getAutoTitle, setAutoTitle, setTitleStorePathForTest } from '../../bridge/session-title-store.mjs';
import {
  backfillSessionTitles, cleanTitle, generateTitle, readTitleSettings, readTitleSource, SessionTitler, titleArgs,
} from '../../bridge/session-titles.mjs';

const user = (text) => ({ type: 'user', message: { role: 'user', content: text } });
const assistant = (...blocks) => ({ type: 'assistant', message: { role: 'assistant', model: 'm', content: blocks } });

function tempDir(context) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'baton-titles-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  setTitleStorePathForTest(path.join(root, 'session-titles.json'));
  return root;
}

function writeSession(root, sessionId, rows, mtime) {
  const file = path.join(root, 'project', `${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  if (mtime) fs.utimesSync(file, mtime / 1000, mtime / 1000);
  return file;
}

function fakeSpawn({ stdout = '', stderr = '', code = 0 } = {}) {
  const calls = [];
  const spawnFn = (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { on() {}, end: (input) => {
      calls.push({ command, args, options, input });
      setImmediate(() => {
        if (stdout) child.stdout.emit('data', stdout);
        if (stderr) child.stderr.emit('data', stderr);
        child.emit('close', code);
      });
    } };
    child.kill = () => {};
    return child;
  };
  return { spawnFn, calls };
}

function titler(overrides = {}) {
  const events = { notified: [], reported: [], generated: [], timers: [] };
  let clock = 1_000_000_000_000;
  const instance = new SessionTitler({
    generate: async (source, options) => {
      events.generated.push({ source, options });
      return overrides.result ? overrides.result(events.generated.length) : { title: 'Short title' };
    },
    settings: overrides.settings || (() => ({ enabled: true, model: '' })),
    notify: async (...args) => events.notified.push(args),
    report: (status) => events.reported.push(status),
    log: { log() {}, error() {} },
    now: () => clock,
    setTimer: (fn, ms) => { events.timers.push(ms); return null; }, // tests drive drain() by hand
  });
  return { instance, events, advance: (ms) => { clock += ms; }, now: () => clock };
}

test('title source is the first real prompt plus reply text, without IDE context or tool output', (context) => {
  const root = tempDir(context);
  const file = writeSession(root, 's1', [
    { type: 'user', message: { content: [
      { type: 'text', text: '<ide_opened_file>The user opened a.ts</ide_opened_file>' },
      { type: 'text', text: 'Why are Baton session names only the first sentence?' },
    ] } },
    assistant({ type: 'tool_use', name: 'Read', input: {} }),
    { type: 'user', message: { content: [{ type: 'tool_result', content: 'SECRET TOOL OUTPUT' }] } },
    assistant({ type: 'text', text: 'CC only writes ai-title for VS Code sessions.' }),
    user('second prompt must not be included'),
    assistant({ type: 'text', text: 'later reply' }),
  ]);
  assert.deepEqual(readTitleSource(file), {
    user: 'Why are Baton session names only the first sentence?',
    reply: 'CC only writes ai-title for VS Code sessions.',
  });
});

test('model output is cleaned to one short line', () => {
  assert.equal(cleanTitle('Title: "Fix login bug."\nextra'), 'Fix login bug');
  assert.equal(cleanTitle('# 标题：「会话自动起标题」。'), '会话自动起标题');
  assert.equal(cleanTitle('**Deploy the stack**'), 'Deploy the stack');
  assert.equal(cleanTitle('x'.repeat(100)).length, 61);
  assert.equal(cleanTitle('  \n '), '');
});

test('generation runs local claude with no model ID unless titleModel is set', async () => {
  const args = titleArgs('');
  for (const flag of ['-p', '--strict-mcp-config', '--no-session-persistence', '--output-format']) assert.ok(args.includes(flag));
  assert.ok(!args.includes('--bare'), '--bare would ignore subscription logins');
  assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]), { disableAllHooks: true });
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.ok(!args.includes('--model'));
  assert.deepEqual(titleArgs('opus').slice(-2), ['--model', 'opus']);

  const ok = fakeSpawn({ stdout: JSON.stringify({ type: 'result', is_error: false, result: '日志按天切分' }) });
  const result = await generateTitle({ user: '帮我把日志按天切分', reply: '好的' }, { bin: '/bin/claude', spawnFn: ok.spawnFn });
  assert.deepEqual(result, { title: '日志按天切分' });
  assert.match(ok.calls[0].input, /<user>\n帮我把日志按天切分\n<\/user>\n<assistant>\n好的/);
  assert.equal(ok.calls[0].options.cwd, os.homedir());
  assert.ok(!('CLAUDE_CODE_SESSION_ID' in ok.calls[0].options.env) || ok.calls[0].options.env.CLAUDE_CODE_SESSION_ID === undefined);
  assert.equal(ok.calls[0].options.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1');
  assert.equal(ok.calls[0].options.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, '1');

  const bad = fakeSpawn({ code: 1, stdout: JSON.stringify({
    is_error: true, result: 'API Error (bogus): 400 The provided model identifier is invalid.',
  }) });
  assert.deepEqual(await generateTitle({ user: 'x' }, { bin: '/bin/claude', spawnFn: bad.spawnFn }),
    { error: 'API Error (bogus): 400 The provided model identifier is invalid.' });
  const crash = fakeSpawn({ code: 2, stderr: 'line1\nfatal: no auth\n' });
  assert.deepEqual(await generateTitle({ user: 'x' }, { bin: '/bin/claude', spawnFn: crash.spawnFn }), { error: 'fatal: no auth' });
  assert.match((await generateTitle({ user: 'x' }, { bin: null })).error, /not found/);
});

test('settings default to on with the CC model; titleModel and autoTitles are optional', (context) => {
  const root = tempDir(context);
  const config = path.join(root, 'config.json');
  assert.deepEqual(readTitleSettings(config), { enabled: true, model: '' });
  fs.writeFileSync(config, JSON.stringify({ titleModel: ' opus ', autoTitles: false }));
  assert.deepEqual(readTitleSettings(config), { enabled: false, model: 'opus' });
});

test('preview order: rename > CC ai-title > Baton title > first prompt', (context) => {
  const root = tempDir(context);
  const rows = [user('first prompt here'), assistant({ type: 'text', text: 'reply' })];
  const plain = writeSession(root, 'plain', rows);
  assert.equal(getSessionMetadata(plain, { firstPrompt: '' }).preview, 'first prompt here');
  assert.equal(getSessionMetadata(plain, { firstPrompt: '' }).titled, false);
  setAutoTitle('plain', 'Baton title');
  assert.equal(getSessionMetadata(plain, { firstPrompt: 'first prompt here' }).preview, 'Baton title');
  setAutoTitle('ai', 'Baton title');
  const ai = writeSession(root, 'ai', [...rows, { type: 'ai-title', aiTitle: 'CC title' }]);
  assert.equal(getSessionMetadata(ai, { firstPrompt: '' }).preview, 'CC title');
  assert.equal(getSessionMetadata(ai, { firstPrompt: '' }).titled, true);
  const renamed = writeSession(root, 'renamed', [...rows, { type: 'ai-title', aiTitle: 'CC title' },
    { type: 'custom-title', customTitle: 'My name' }]);
  assert.equal(getSessionMetadata(renamed, { firstPrompt: '' }).preview, 'My name');
  // A fresh load reads titles back from disk.
  setTitleStorePathForTest(path.join(root, 'session-titles.json'));
  assert.equal(getAutoTitle('plain'), 'Baton title');
});

test('a session is titled once, stored locally, and pushed to the server', async (context) => {
  const root = tempDir(context);
  const { instance, events } = titler();
  const file = writeSession(root, 's1', [user('deploy the test stack'), assistant({ type: 'text', text: 'Deploying.' })]);
  instance.consider('cc-titled', file, { titled: true });
  assert.equal(instance.pending.size, 0);
  instance.consider('s1', file);
  await instance.drain();
  assert.equal(getAutoTitle('s1'), 'Short title');
  assert.deepEqual(events.notified, [['s1', file, 'Short title']]);
  assert.equal(events.generated[0].source.user, 'deploy the test stack');
  instance.consider('s1', file);
  assert.equal(instance.pending.size, 0);
});

test('a rename or ai-title that lands while queued or generating wins over the auto title', async (context) => {
  const root = tempDir(context);
  const { instance, events } = titler();
  const rows = [user('first prompt'), assistant({ type: 'text', text: 'reply' })];
  const queued = writeSession(root, 'queued', rows);
  instance.consider('queued', queued, { backfill: true });
  instance.consider('queued', queued, { titled: true });
  assert.equal(instance.pending.size, 0);
  instance.consider('queued', queued, { backfill: true });
  assert.equal(instance.pending.size, 0, 'a titled session is not queued again');

  const busy = writeSession(root, 'busy', rows);
  instance.generate = async () => {
    instance.consider('busy', busy, { titled: true }); // CC writes ai-title mid-call
    return { title: 'Late auto title' };
  };
  instance.consider('busy', busy);
  await instance.drain();
  assert.equal(getAutoTitle('busy'), '');
  assert.deepEqual(events.notified, []);
});

test('a first turn with no reply yet waits until the file settles', async (context) => {
  const root = tempDir(context);
  const { instance, events, advance, now } = titler();
  const file = writeSession(root, 's1', [user('long first turn')], now());
  instance.consider('s1', file);
  await instance.drain();
  assert.equal(events.generated.length, 0);
  assert.ok(instance.pending.has('s1'));
  advance(25_000);
  await instance.drain();
  assert.equal(events.generated.length, 1);
});

test('failures back off, are reported once, and clear when titles work again', async (context) => {
  const root = tempDir(context);
  let model = 'bogus';
  const { instance, events, advance } = titler({
    settings: () => ({ enabled: true, model }),
    result: (n) => (n <= 2 ? { error: 'API Error: model is invalid' } : { title: 'Recovered' }),
  });
  const file = writeSession(root, 's1', [user('hello'), assistant({ type: 'text', text: 'hi' })]);
  instance.consider('s1', file);
  await instance.drain();
  assert.deepEqual(events.reported.map((s) => s.ok), [false]);
  assert.equal(instance.status().error, 'API Error: model is invalid');
  await instance.drain(); // still inside the backoff: no new call
  assert.equal(events.generated.length, 1);
  advance(60_000);
  await instance.drain();
  assert.equal(events.generated.length, 2);
  assert.equal(events.reported.length, 1, 'same error is not reported again');
  assert.equal(instance.status().failures, 2);
  assert.ok(events.timers.at(-1) <= 60_000, 'a failing titler rereads settings at least once a minute');
  model = ''; // user fixed titleModel: retry immediately
  await instance.drain();
  assert.equal(getAutoTitle('s1'), 'Recovered');
  assert.deepEqual(events.reported.at(-1), { ok: true });
  assert.equal(instance.status(), null);
});

test('live sessions jump the backfill queue and backfill only takes recent untitled roots', async (context) => {
  const root = tempDir(context);
  const { instance, events } = titler();
  const old = writeSession(root, 'old', [user('old session'), assistant({ type: 'text', text: 'x' })]);
  const live = writeSession(root, 'live', [user('live session'), assistant({ type: 'text', text: 'y' })]);
  instance.consider('old', old, { backfill: true });
  instance.consider('live', live);
  await instance.drain();
  assert.equal(events.generated[0].source.user, 'live session');

  const now = Date.parse('2026-12-14T00:00:00Z');
  const session = (id, extra) => ({ runtime: 'claude', nativeSessionId: id, _filePath: `/p/${id}.jsonl`,
    _untitled: true, lastActive: '2026-12-10T00:00:00Z', ...extra });
  const picked = [];
  const { startSessionTitles } = await import('../../bridge/session-titles.mjs');
  const started = startSessionTitles({ deviceName: 'test' });
  started.consider = (id, file, options) => picked.push([id, options.backfill]);
  setAutoTitle('done', 'Already titled');
  assert.equal(backfillSessionTitles([
    session('recent'),
    session('newer', { lastActive: '2026-12-13T00:00:00Z' }),
    session('titled', { _untitled: false }),
    session('stale', { lastActive: '2026-10-01T00:00:00Z' }),
    session('child', { parentSessionId: 'recent' }),
    session('codex', { runtime: 'codex' }),
    session('done'),
  ], now), 2, 'the count logged at startup is only what still needs a title');
  assert.deepEqual(picked, [['newer', true], ['recent', true]]);
});

test('disabling autoTitles drops the queue without calling claude', async (context) => {
  const root = tempDir(context);
  const { instance, events } = titler({ settings: () => ({ enabled: false, model: '' }) });
  instance.consider('s1', writeSession(root, 's1', [user('x'), assistant({ type: 'text', text: 'y' })]));
  await instance.drain();
  assert.equal(events.generated.length, 0);
  assert.equal(instance.pending.size, 0);
});
