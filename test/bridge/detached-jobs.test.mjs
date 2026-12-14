import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import test from 'node:test';
import {
  changedDetachedSessions,
  detachedJobFields,
  detachedSignatures,
  rememberDetachedJobs,
  scanDetachedJobs,
  shorten,
  withDetachedJobs,
} from '../../bridge/detached-jobs.mjs';

const SID = '94949494-9494-4949-8949-949494949494';
const OTHER = '95959595-9595-4959-8959-959595959595';
const BOOT = 1_800_000_000;

function procFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'baton-detached-'));
  const proc = path.join(root, 'proc');
  const sessions = path.join(root, 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  fs.mkdirSync(proc, { recursive: true });
  fs.writeFileSync(path.join(proc, 'stat'), `cpu 0 0 0\nbtime ${BOOT}\nprocesses 1\n`);
  const addProc = (pid, ppid, { start = 1000, cmd = ['sleep', '600'], sessionId = '' } = {}) => {
    const dir = path.join(proc, String(pid));
    fs.mkdirSync(dir, { recursive: true });
    const fields = Array.from({ length: 20 }, (_, i) => (i === 1 ? String(ppid) : i === 19 ? String(start) : '0'));
    fs.writeFileSync(path.join(dir, 'stat'), `${pid} (some cmd) ${fields.join(' ')}`);
    fs.writeFileSync(path.join(dir, 'cmdline'), cmd.join('\0') + '\0');
    const env = ['HOME=/home/u', 'PATH=/bin'];
    if (sessionId) env.push(`CLAUDE_CODE_SESSION_ID=${sessionId}`);
    fs.writeFileSync(path.join(dir, 'environ'), env.join('\0') + '\0');
  };
  const addRecord = (pid, sessionId, procStart = 1000) => fs.writeFileSync(
    path.join(sessions, `${pid}.json`),
    JSON.stringify({ pid, sessionId, procStart: String(procStart), status: 'idle' }),
  );
  return { root, proc, sessions, addProc, addRecord, };
}

test('a detached process carrying the session id is reported once, at its topmost process', () => {
  const f = procFixture();
  try {
    f.addProc(1, 0, { cmd: ['/sbin/init'] });
    f.addProc(50, 1, { cmd: ['systemd', '--user'] });
    // Live CC 100 runs a foreground command: not detached.
    f.addProc(100, 50, { cmd: ['claude'] });
    f.addRecord(100, OTHER);
    f.addProc(101, 100, { sessionId: SID });
    // A setsid'd CC wrapper shell (reparented to systemd --user) and its job.
    const wrapper = ['/bin/bash', '-c', `source /home/u/.claude/shell-snapshots/snapshot-bash-1.sh 2>/dev/null || true && eval 'setsid nohup ./run.sh '"'"'a b'"'"' &' < /dev/null && pwd -P >| /tmp/claude-1-cwd`];
    f.addProc(200, 50, { start: 6000, cmd: wrapper, sessionId: SID });
    f.addProc(201, 200, { start: 6000, cmd: ['bash', './run.sh', 'a b'], sessionId: SID });
    f.addProc(202, 201, { start: 6100, cmd: ['python3', 'job.py'], sessionId: SID });
    // An earlier plain nohup job of the same session.
    f.addProc(300, 1, { start: 3000, cmd: ['python3', '/home/u/research/x.py', '--n', '3'], sessionId: SID });
    // A wrapper whose job already exited falls back to the eval text.
    f.addProc(400, 1, { start: 4000, cmd: wrapper, sessionId: OTHER });
    // No session id: not ours.
    f.addProc(500, 1, { cmd: ['nginx'] });

    const jobs = scanDetachedJobs({ procRoot: f.proc, sessionsDir: f.sessions });
    assert.deepEqual([...jobs.keys()].sort(), [OTHER, SID].sort());
    assert.deepEqual(jobs.get(SID).map((job) => job.pid), [300, 200]);
    assert.equal(jobs.get(SID)[1].cmd, 'bash ./run.sh a b');
    assert.equal(jobs.get(SID)[0].startedAt, new Date((BOOT + 30) * 1000).toISOString());
    assert.equal(jobs.get(OTHER)[0].cmd, "setsid nohup ./run.sh 'a b' &");
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('a stale CC record does not hide its orphaned job', () => {
  const f = procFixture();
  try {
    f.addProc(1, 0, { cmd: ['/sbin/init'] });
    // pid 100 was reused after CC died: its start time no longer matches the record.
    f.addProc(100, 1, { start: 9000, cmd: ['other'] });
    f.addRecord(100, SID, 1000);
    f.addProc(101, 100, { sessionId: SID });
    const jobs = scanDetachedJobs({ procRoot: f.proc, sessionsDir: f.sessions });
    assert.deepEqual(jobs.get(SID).map((job) => job.pid), [101]);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('catalog fields are capped, and only changes in the job list need a sync', () => {
  const jobs = new Map([[SID, Array.from({ length: 7 }, (_, i) => ({ pid: 10 + i, cmd: 'sleep', startedAt: '' }))]]);
  const fields = detachedJobFields(SID, jobs);
  assert.equal(fields.detachedJobs.length, 5);
  assert.equal(fields.detachedJobCount, 7);
  assert.deepEqual(detachedJobFields(OTHER, jobs), {});

  detachedSignatures.clear();
  assert.deepEqual(changedDetachedSessions(jobs), [SID]);
  rememberDetachedJobs(SID, fields);
  assert.deepEqual(changedDetachedSessions(jobs), []);
  // The job exits: one more sync clears the badge.
  assert.deepEqual(changedDetachedSessions(new Map()), [SID]);
  rememberDetachedJobs(SID, {});
  assert.deepEqual(changedDetachedSessions(new Map()), []);

  // Child threads never carry the list; stale fields are dropped from a reused object.
  assert.deepEqual(withDetachedJobs({ id: SID, detachedJobCount: 1, detachedJobs: [{}] }, new Map()), { id: SID });
  assert.deepEqual(withDetachedJobs({ id: 'x', parentSessionId: SID }, jobs), { id: 'x', parentSessionId: SID });
  assert.equal(withDetachedJobs({ id: SID }, jobs).detachedJobCount, 7);
});

test('commands are shortened for display', () => {
  assert.equal(shorten(`  python3   ${os.homedir()}/a.py\n--x  `), 'python3 ~/a.py --x');
  const long = shorten('x'.repeat(500));
  assert.equal(long.length, 160);
  assert.ok(long.endsWith('…'));
});
