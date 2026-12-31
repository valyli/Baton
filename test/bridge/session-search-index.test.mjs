import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSessionSearchIndex, KEEP_DELETED_MS, searchTokens, userSearchText } from '../../bridge/session-search-index.mjs';
import { handleSessionSearch, setSessionSearchOptionsForTest, stopSessionSearch } from '../../bridge/session-search.mjs';
import { setTitleStorePathForTest } from '../../bridge/session-title-store.mjs';

const SESSION_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SESSION_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CODEX_ID = '22222222-2222-4222-8222-222222222222';
const CODEX_FIXTURE = new URL('../codex/phase1/fixtures/codex/rollout-2026-08-06T00-00-00-22222222-2222-4222-8222-222222222222.jsonl', import.meta.url);

let counter = 0;
const user = (text, extra = {}) => ({
  type: 'user', uuid: `u-${++counter}`, timestamp: '2026-12-30T01:00:00.000Z',
  message: { role: 'user', content: text }, ...extra,
});
const assistant = (...blocks) => ({
  type: 'assistant', uuid: `a-${++counter}`, timestamp: '2026-12-30T01:00:01.000Z',
  message: { role: 'assistant', content: blocks },
});
const text = value => ({ type: 'text', text: value });

function setup(context) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'baton-search-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  setTitleStorePathForTest(path.join(root, 'session-titles.json'));
  const claude = path.join(root, 'claude');
  const codexHome = path.join(root, 'codex');
  fs.mkdirSync(claude, { recursive: true });
  let clock = Date.parse('2026-12-31T00:00:00.000Z');
  const options = { dir: path.join(root, 'index'), claudeProjectsRoot: claude, codexHomes: [codexHome], now: () => clock };
  return {
    root, claude, codexHome, options,
    setNow: value => { clock = value; },
    open: () => {
      const index = createSessionSearchIndex(options);
      index.load();
      return index;
    },
  };
}

function writeClaude(env, project, sessionId, rows, { append = false, mtime } = {}) {
  const file = path.join(env.claude, project, `${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = rows.map(row => JSON.stringify(row)).join('\n') + '\n';
  if (append) fs.appendFileSync(file, body); else fs.writeFileSync(file, body);
  if (mtime) fs.utimesSync(file, mtime / 1000, mtime / 1000);
  return file;
}

// The search worker is unref'd so it never keeps the Bridge alive; hold the test open meanwhile.
async function held(promise) {
  const timer = setInterval(() => {}, 1000);
  try { return await promise; } finally { clearInterval(timer); }
}

function build(index) {
  index.scan();
  while (!index.work(1000));
}

test('only what the user typed and the AI wrote is indexed', context => {
  const env = setup(context);
  writeClaude(env, '-tmp-shop', SESSION_A, [
    user('支付回调偶尔重复入账，查一下幂等键'),
    assistant(text('回调没有做幂等，加了唯一约束。'), { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'grep 幂等键 -r .' } }),
    user([{ type: 'tool_result', tool_use_id: 't1', content: '幂等键 found in tool output' }]),
    user('<system-reminder>幂等键 injected</system-reminder>'),
    user('This session is being continued from a previous conversation that ran out of context. 幂等键'),
    user('[Request interrupted by user]'),
    assistant({ type: 'thinking', thinking: '幂等键 thinking' }),
    { type: 'summary', summary: 'Payment callback' },
  ]);
  const index = env.open();
  build(index);
  const result = index.search({ query: '幂等键' });
  assert.equal(result.total, 1);
  const [session] = result.sessions;
  assert.equal(session.sessionId, SESSION_A);
  assert.equal(session.runtime, 'claude');
  assert.equal(session.project, '-tmp-shop');
  assert.equal(session.title, 'Payment callback');
  assert.equal(session.hitCount, 1);
  assert.equal(session.snippets[0].role, 'user');
  assert.match(session.snippets[0].text, /幂等键/);
  assert.equal(index.search({ query: 'found in tool output' }).total, 0);
  assert.equal(index.search({ query: 'thinking' }).total, 0);
  assert.equal(index.progress(), null);
});

test('words separated by spaces must all be in one message; a phrase without spaces matches whole', context => {
  const env = setup(context);
  writeClaude(env, '-tmp-a', SESSION_A, [
    user('Add a retry with exponential backoff to the S3 upload'),
    assistant(text('Retries use backoff 1s/2s/4s.')),
  ]);
  writeClaude(env, '-tmp-b', SESSION_B, [user('retry later'), assistant(text('backoff is fine'))]);
  const index = env.open();
  build(index);
  assert.deepEqual(index.search({ query: 'RETRY backoff' }).sessions.map(s => s.sessionId).sort(), [SESSION_A]);
  assert.equal(index.search({ query: 'retry' }).total, 2);
  assert.equal(index.search({ query: 'backoff to' }).sessions[0].hitCount, 1);
  assert.equal(index.search({ query: 'exponential-backoff' }).total, 0);
  assert.equal(index.search({ query: 'retries', role: 'assistant' }).sessions[0].sessionId, SESSION_A);
  assert.equal(index.search({ query: 'backoff', role: 'user' }).total, 1);
  assert.deepEqual(searchTokens('  A a  b '), ['a', 'b']);
  assert.deepEqual(index.search({ query: '   ' }), { sessions: [], total: 0, indexing: null });
});

test('results are newest first with at most three snippets each', context => {
  const env = setup(context);
  const older = Date.parse('2026-12-29T00:00:00.000Z');
  const newer = Date.parse('2026-12-30T00:00:00.000Z');
  writeClaude(env, '-tmp-a', SESSION_A, [user('deploy one'), user('deploy two'), user('deploy three'), user('deploy four')], { mtime: older });
  writeClaude(env, '-tmp-b', SESSION_B, [user('deploy now')], { mtime: newer });
  const index = env.open();
  build(index);
  const { sessions } = index.search({ query: 'deploy' });
  assert.deepEqual(sessions.map(s => s.sessionId), [SESSION_B, SESSION_A]);
  assert.equal(sessions[1].hitCount, 4);
  assert.equal(sessions[1].snippets.length, 3);
});

test('long messages give a snippet around the first match', context => {
  const env = setup(context);
  const long = 'x'.repeat(300) + ' needle ' + 'y'.repeat(300);
  writeClaude(env, '-tmp-a', SESSION_A, [user(long)]);
  const index = env.open();
  build(index);
  const [snippet] = index.search({ query: 'needle' }).sessions[0].snippets;
  assert.equal(snippet.before, true);
  assert.equal(snippet.after, true);
  assert.ok(snippet.text.length <= 160);
  assert.match(snippet.text, /needle/);
});

test('new lines are read from where the last read stopped, waiting for a torn line', context => {
  const env = setup(context);
  const file = writeClaude(env, '-tmp-a', SESSION_A, [user('first message')]);
  const index = env.open();
  build(index);
  const line = JSON.stringify(assistant(text('second reply')));
  fs.appendFileSync(file, line.slice(0, 20));
  build(index);
  assert.equal(index.search({ query: 'second' }).total, 0);
  fs.appendFileSync(file, line.slice(20) + '\n');
  build(index);
  assert.equal(index.search({ query: 'second' }).sessions[0].snippets[0].role, 'assistant');
  assert.equal(index.search({ query: 'first' }).total, 1);
  assert.equal(index.search({ query: 'message reply' }).total, 0);
});

test('a session id search lists every matching message in order', context => {
  const env = setup(context);
  writeClaude(env, '-tmp-a', SESSION_A, [user('cache one day'), assistant(text('cache set')), user('no match')]);
  const index = env.open();
  build(index);
  const result = index.search({ query: 'cache', sessionId: SESSION_A });
  assert.equal(result.sessionId, SESSION_A);
  assert.deepEqual(result.hits.map(hit => hit.role), ['user', 'assistant']);
  assert.deepEqual(index.search({ query: 'cache', sessionId: SESSION_A, role: 'user' }).hits.length, 1);
  assert.deepEqual(index.search({ query: 'cache', sessionId: SESSION_B }).hits, []);
});

test('the index is saved and loaded again without re-reading transcripts', context => {
  const env = setup(context);
  writeClaude(env, '-tmp-a', SESSION_A, [user('persisted words')]);
  const first = env.open();
  build(first);
  first.save();
  const second = env.open();
  assert.equal(second.search({ query: 'persisted' }).total, 1);
  assert.equal(second.scan(), 0);
});

test('a deleted transcript stays searchable as deleted for 90 days', context => {
  const env = setup(context);
  const mtime = Date.parse('2026-12-30T00:00:00.000Z');
  const file = writeClaude(env, '-tmp-a', SESSION_A, [user('gone soon')], { mtime });
  const index = env.open();
  build(index);
  fs.rmSync(file);
  build(index);
  const [session] = index.search({ query: 'gone' }).sessions;
  assert.equal(session.deleted, true);
  index.save();
  const reloaded = env.open();
  assert.equal(reloaded.search({ query: 'gone' }).sessions[0].deleted, true);
  env.setNow(mtime + KEEP_DELETED_MS + 1000);
  build(reloaded);
  assert.equal(reloaded.search({ query: 'gone' }).total, 0);
});

test('a transcript that comes back is no longer marked deleted', context => {
  const env = setup(context);
  const file = writeClaude(env, '-tmp-a', SESSION_A, [user('restored text')]);
  const index = env.open();
  build(index);
  const saved = fs.readFileSync(file);
  fs.rmSync(file);
  build(index);
  fs.writeFileSync(file, saved);
  build(index);
  const [session] = index.search({ query: 'restored' }).sessions;
  assert.equal(session.deleted, undefined);
  assert.equal(session.hitCount, 1);
});

test('Codex rollouts are indexed under codex: ids; subagent threads are not', context => {
  const env = setup(context);
  const day = path.join(env.codexHome, 'sessions', '2026', '08', '06');
  fs.mkdirSync(day, { recursive: true });
  fs.copyFileSync(CODEX_FIXTURE, path.join(day, path.basename(CODEX_FIXTURE.pathname)));
  const subagentId = '33333333-3333-4333-8333-333333333333';
  fs.writeFileSync(path.join(day, `rollout-2026-08-06T00-00-00-${subagentId}.jsonl`), [
    { timestamp: '2026-08-06T00:00:00.000Z', type: 'session_meta', payload: {
      id: subagentId, session_id: CODEX_ID, parent_thread_id: CODEX_ID, cwd: '/tmp/baton-codex-target',
      thread_source: 'subagent', source: { subagent: { other: 'guardian' } } } },
    { timestamp: '2026-08-06T00:00:01.000Z', type: 'event_msg', payload: { type: 'user_message', message: 'Inspect the repository' } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  const index = env.open();
  build(index);
  assert.equal(index.scan(), 0, 'the subagent rollout is remembered, not re-read');
  index.save();
  assert.equal(env.open().scan(), 0);
  const result = index.search({ query: 'inspect' });
  assert.deepEqual(result.sessions.map(s => s.sessionId), [`codex:${CODEX_ID}`]);
  const [session] = result.sessions;
  assert.equal(session.runtime, 'codex');
  assert.equal(session.title, 'Inspect the repository');
  assert.deepEqual(session.snippets.map(s => s.role), ['user', 'assistant']);
  assert.equal(index.search({ query: 'internal instruction' }).total, 0);
  assert.equal(index.search({ query: 'environment_context' }).total, 0);
  assert.equal(index.search({ query: 'git status' }).total, 0);
});

test('lines read again after a restart do not count twice', context => {
  const env = setup(context);
  const file = writeClaude(env, '-tmp-a', SESSION_A, [user('once only')]);
  const first = env.open();
  build(first);
  first.save();
  writeClaude(env, '-tmp-a', SESSION_A, [assistant(text('once more'))], { append: true });
  build(first);
  // The shard got the new line but the Bridge stopped before the manifest was saved.
  const second = env.open();
  assert.equal(second.search({ query: 'once' }).sessions[0].hitCount, 2);
  build(second);
  assert.equal(second.search({ query: 'once' }).sessions[0].hitCount, 2);
  second.save();
  assert.equal(env.open().search({ query: 'once' }).sessions[0].hitCount, 2);
  assert.ok(fs.existsSync(file));
});

test('a transcript that cannot be read is not read again until it changes', context => {
  const env = setup(context);
  const file = writeClaude(env, '-tmp-a', SESSION_A, [user('locked words')]);
  if (process.getuid?.() === 0) return;
  fs.chmodSync(file, 0);
  const index = env.open();
  const warn = console.warn;
  console.warn = () => {};
  try { build(index); } finally { console.warn = warn; }
  assert.equal(index.search({ query: 'locked' }).total, 0);
  assert.equal(index.progress(), null);
  assert.equal(index.scan(), 0);
  fs.chmodSync(file, 0o600);
  writeClaude(env, '-tmp-a', SESSION_A, [user('more words')], { append: true });
  build(index);
  assert.equal(index.search({ query: 'words' }).sessions[0].hitCount, 2);
});

test('a large Codex rollout that keeps growing is re-read at most every 30 seconds', context => {
  const env = setup(context);
  const day = path.join(env.codexHome, 'sessions', '2026', '08', '06');
  fs.mkdirSync(day, { recursive: true });
  const file = path.join(day, path.basename(CODEX_FIXTURE.pathname));
  fs.copyFileSync(CODEX_FIXTURE, file);
  fs.appendFileSync(file, JSON.stringify({ timestamp: '2026-08-06T00:00:09.000Z', type: 'event_msg',
    payload: { type: 'token_count', info: 'x'.repeat(9 * 1024 * 1024) } }) + '\n');
  const index = env.open();
  build(index);
  assert.equal(index.search({ query: 'inspect' }).total, 1);
  fs.appendFileSync(file, '\n');
  assert.equal(index.scan(), 0);
  env.setNow(Date.parse('2026-12-31T00:00:31.000Z'));
  assert.equal(index.scan(), 1);
});

test('user text is what the session page shows', () => {
  assert.equal(userSearchText('<command-name>/review</command-name><command-args>main</command-args>'), '/review');
  assert.equal(userSearchText([{ type: 'text', text: 'look' }, { type: 'image' }]), 'look');
  assert.equal(userSearchText('<local-command-stdout>ok</local-command-stdout>'), '');
  assert.equal(userSearchText('hi <ide_opened_file>a.js</ide_opened_file>'), 'hi');
});

test('the Bridge answers a search in frames that carry the request', async context => {
  const env = setup(context);
  writeClaude(env, '-tmp-a', SESSION_A, [user('frame test words'), assistant(text('frame reply'))]);
  const { now, ...workerOptions } = env.options;
  setSessionSearchOptionsForTest(workerOptions);
  context.after(() => stopSessionSearch());
  const frames = [];
  await held(handleSessionSearch({ requestId: 'r1', replyConnectionId: 'c1', query: 'frame' }, { send: frame => frames.push(frame) }));
  assert.equal(frames.length, 1);
  assert.equal(frames[0].action, 'session_search');
  assert.equal(frames[0].requestId, 'r1');
  assert.equal(frames[0].replyConnectionId, 'c1');
  assert.equal(frames[0].ok, true);
  assert.equal(frames[0].complete, true);
  assert.equal(frames[0].total, 1);
  assert.equal(frames[0].sessions[0].hitCount, 2);
  frames.length = 0;
  await held(handleSessionSearch({ requestId: 'r2', query: 'frame', role: 'user', sessionId: SESSION_A }, { send: frame => frames.push(frame) }));
  assert.equal(frames[0].sessionId, SESSION_A);
  assert.equal(frames[0].hits.length, 1);
  assert.equal(frames[0].hits[0].role, 'user');
});

test('a failed search still answers the app', async context => {
  setSessionSearchOptionsForTest({ dir: '/dev/null/not-a-dir' });
  context.after(() => stopSessionSearch());
  const frames = [];
  await held(handleSessionSearch({ requestId: 'r3', query: 'x' }, { send: frame => frames.push(frame) }));
  assert.equal(frames.length, 1);
  assert.equal(frames[0].ok, false);
  assert.equal(typeof frames[0].error, 'string');
});
