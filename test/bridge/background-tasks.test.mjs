import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import test from 'node:test';
import {
  BACKGROUND_GRACE_MS,
  countBackgroundTasks,
  descendantPids,
  liveBackgroundTasks,
  withBackgroundTasks,
} from '../../bridge/background-tasks.mjs';
import { claudeRuntime } from '../../bridge/claude-runtime.mjs';

const SID = '81818181-8181-4818-8818-818181818181';
const OTHER = '82828282-8282-4828-8828-828282828282';

function procFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'baton-bg-tasks-'));
  const proc = path.join(root, 'proc');
  const sessions = path.join(root, 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  const output = (sid, id) => `/tmp/claude-1000/-home-u/${sid}/tasks/${id}.output`;
  const addProc = (pid, { start = '1000', children = [], fds = [] } = {}) => {
    const dir = path.join(proc, String(pid));
    fs.mkdirSync(path.join(dir, 'task', String(pid)), { recursive: true });
    fs.mkdirSync(path.join(dir, 'fd'), { recursive: true });
    const fields = Array.from({ length: 20 }, (_, i) => (i === 19 ? start : '0'));
    fs.writeFileSync(path.join(dir, 'stat'), `${pid} (cl aude) ${fields.join(' ')}`);
    fs.writeFileSync(path.join(dir, 'task', String(pid), 'children'), children.join(' '));
    fds.forEach((target, i) => fs.symlinkSync(target, path.join(dir, 'fd', String(i + 3))));
  };
  const addRecord = (pid, sessionId, procStart = '1000') => fs.writeFileSync(
    path.join(sessions, `${pid}.json`),
    JSON.stringify({ pid, sessionId, procStart, status: 'idle' }),
  );
  return { root, proc, sessions, output, addProc, addRecord };
}

test('counts distinct task outputs held by descendants of the live CC process', () => {
  const f = procFixture();
  try {
    // CC 100 → shell 200 → sleep 201; both hold task a, 201 also b. CC's own fd does not count.
    f.addProc(100, { children: [200], fds: [f.output(SID, 'own')] });
    f.addProc(200, { children: [201], fds: [f.output(SID, 'a'), '/dev/null'] });
    f.addProc(201, { fds: [f.output(SID, 'a'), f.output(SID, 'b')] });
    f.addRecord(100, SID);
    // A task orphaned by a killed CC (record left behind, process reused) is ignored.
    f.addProc(300, { start: '2000', children: [301] });
    f.addProc(301, { fds: [f.output(OTHER, 'c')] });
    f.addRecord(300, OTHER, '1000');
    const options = { procRoot: f.proc, sessionsDir: f.sessions };

    assert.deepEqual(descendantPids(100, f.proc), ['200', '201']);
    assert.equal(countBackgroundTasks(SID, options), 2);
    assert.equal(countBackgroundTasks(OTHER, options), 0);
    assert.deepEqual([...liveBackgroundTasks(options)], [[SID, 2]]);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('only an ended turn is promoted, and the count distinguishes Background', () => {
  const runningInfo = { backgroundTasks: new Map([[SID, 1]]) };
  assert.deepEqual(withBackgroundTasks('completed', SID, runningInfo), { status: 'running', backgroundTasks: 1 });
  assert.deepEqual(withBackgroundTasks('completed', OTHER, runningInfo), { status: 'completed', backgroundTasks: 0 });
  assert.deepEqual(withBackgroundTasks('running', SID, runningInfo), { status: 'running', backgroundTasks: 0 });
  assert.deepEqual(withBackgroundTasks('needs_input', SID, runningInfo), { status: 'needs_input', backgroundTasks: 0 });
});

test('a task that just ended stays Background until the report-back turn can start', () => {
  const sid = '83838383-8383-4838-8838-838383838383';
  const tasks = new Map([[sid, 2]]);
  const t0 = 1_000_000;
  assert.deepEqual(withBackgroundTasks('completed', sid, { backgroundTasks: tasks }, t0), { status: 'running', backgroundTasks: 2 });
  // The fd is gone but CC has not started the report-back turn yet.
  assert.deepEqual(withBackgroundTasks('completed', sid, { backgroundTasks: new Map() }, t0 + 2000), { status: 'running', backgroundTasks: 2 });
  // The report-back turn started: its own end is Done straight away.
  assert.equal(withBackgroundTasks('running', sid, { backgroundTasks: new Map() }, t0 + 3000).status, 'running');
  assert.deepEqual(withBackgroundTasks('completed', sid, { backgroundTasks: new Map() }, t0 + 4000), { status: 'completed', backgroundTasks: 0 });
  // A killed task: Done once the grace has passed.
  withBackgroundTasks('completed', sid, { backgroundTasks: tasks }, t0);
  assert.equal(withBackgroundTasks('completed', sid, { backgroundTasks: new Map() }, t0 + BACKGROUND_GRACE_MS - 1).status, 'running');
  assert.deepEqual(withBackgroundTasks('completed', sid, { backgroundTasks: new Map() }, t0 + BACKGROUND_GRACE_MS), { status: 'completed', backgroundTasks: 0 });
});

function endedSession(sessionId) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'baton-bg-session-'));
  const project = '-tmp-bg-project';
  const filePath = path.join(root, project, `${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, [
    { type: 'user', uuid: 'u1', timestamp: '2026-12-12T00:00:00.000Z', message: { content: 'Run it in the background' } },
    { type: 'assistant', uuid: 'a1', timestamp: '2026-12-12T00:00:01.000Z', message: { model: 'claude-test', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Started' }] } },
  ].map(JSON.stringify).join('\n') + '\n');
  return { root, project, filePath };
}

test('stopped polling moves Background → Done only when its tasks end', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 5_000_000 });
  const fixture = endedSession(SID);
  const active = {
    sessionId: SID, nativeSessionId: SID, deviceName: 'test-device', projectHash: fixture.project,
    preview: 'Run it in the background', lastActive: '2026-12-12T00:00:01.000Z', status: 'running',
  };
  const context = (counts) => ({
    daemonMeta: new Map(),
    daemonRunning: new Set(),
    poolOwns: () => false,
    runningInfo: { projects: new Set(), sessions: new Set(), liveStatuses: new Map([[SID, 'completed']]), backgroundTasks: counts },
    lastKnownStatus: new Map(),
    backgroundTaskCounts: new Map(),
    findSessionFile: () => fixture.filePath,
  });
  try {
    const promoted = context(new Map([[SID, 1]]));
    const result = claudeRuntime.inspectActiveSession(active, promoted);
    assert.equal(result.session.status, 'running');
    assert.equal(result.session.backgroundTasks, 1);
    assert.equal(result.statusDelta.to, 'running');
    assert.equal(promoted.backgroundTaskCounts.get(SID), 1);
    // Unchanged Background row → nothing to write.
    assert.equal(claudeRuntime.inspectActiveSession({ ...active, backgroundTasks: 1 }, context(new Map([[SID, 1]]))), null);

    const settled = context(new Map());
    settled.backgroundTaskCounts.set(SID, 1);
    t.mock.timers.tick(BACKGROUND_GRACE_MS);
    const done = claudeRuntime.inspectActiveSession({ ...active, backgroundTasks: 1 }, settled);
    assert.equal(done.session.status, 'completed');
    assert.equal(done.session.backgroundTasks, undefined);
    assert.equal(done.statusDelta.from, 'running');
    assert.equal(settled.backgroundTaskCounts.has(SID), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('a headless turn ending with background tasks stays running as Background', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 9_000_000 });
  const fixture = endedSession(SID);
  try {
    for (const [counts, status, backgroundTasks] of [
      [new Map([[SID, 2]]), 'running', 2],
      [new Map(), 'completed', undefined],
    ]) {
      t.mock.timers.tick(BACKGROUND_GRACE_MS);
      let request;
      const backgroundTaskCounts = new Map();
      await claudeRuntime.updateSessionStatus(
        { deviceName: 'test-device' },
        SID,
        fixture.filePath,
        fixture.project,
        'completed',
        undefined,
        {
          daemonMeta: new Map(),
          runningInfo: { backgroundTasks: counts },
          lastKnownStatus: new Map([[SID, 'running']]),
          backgroundTaskCounts,
          postFn: async (_url, body) => { request = body; },
        },
      );
      assert.equal(request.sessions[0].status, status);
      assert.equal(request.sessions[0].backgroundTasks, backgroundTasks);
      assert.equal(request.statusDeltas[0].to, status);
      assert.equal(backgroundTaskCounts.get(SID), backgroundTasks);
    }
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});
