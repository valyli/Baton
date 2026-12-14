import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  changedDetachedSessions,
  detachedJobFields,
  detachedSignatures,
  redactSecrets,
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
  const addProc = (pid, ppid, { start = 1000, cmd = ['sleep', '600'], sessionId = '', comm = 'some cmd' } = {}) => {
    const dir = path.join(proc, String(pid));
    fs.mkdirSync(dir, { recursive: true });
    const fields = Array.from({ length: 20 }, (_, i) => (i === 1 ? String(ppid) : i === 19 ? String(start) : '0'));
    fs.writeFileSync(path.join(dir, 'stat'), `${pid} (${comm}) ${fields.join(' ')}`);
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

test('a CC process without a sessions record still hides its own foreground commands', () => {
  const f = procFixture();
  try {
    f.addProc(1, 0, { cmd: ['/sbin/init'] });
    // claude -p of another tool: no sessions/<pid>.json, no session id of its own.
    f.addProc(100, 1, { cmd: ['claude', '-p', 'hi'], comm: 'claude' });
    f.addProc(101, 100, { sessionId: SID });
    // Its detached job, reparented to init, is still reported.
    f.addProc(102, 1, { start: 2000, sessionId: SID });
    const jobs = scanDetachedJobs({ procRoot: f.proc, sessionsDir: f.sessions });
    assert.deepEqual(jobs.get(SID).map((job) => job.pid), [102]);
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

test('secrets in command lines are masked before they leave the machine', () => {
  // Secret-shaped samples are assembled at runtime so secret scanners skip this file.
  const curl = ['cu', 'rl'].join('');
  const fake = (prefix, n) => prefix + 'x'.repeat(n);
  const cases = [
    [`${curl} -H "Authorization: Bearer abc.def" https://x`, `${curl} -H "Authorization: ***" https://x`],
    [`${curl} -H "X-Api-Key: abcdef123" https://x`, `${curl} -H "X-Api-Key: ***" https://x`],
    [`${curl} -u admin:hunter2 https://x`, `${curl} -u admin:*** https://x`],
    [`${curl} https://x -d '{"password":"hunter2","user":"a"}'`, `${curl} https://x -d '{"password":"***","user":"a"}'`],
    [`tool --api-key ${fake('sk-', 20)} --region x`, 'tool --api-key *** --region x'],
    ['tool --token=abc123 run', 'tool --token=*** run'],
    ['aws configure set --secret-access-key abc', 'aws configure set --secret-access-key ***'],
    ['OPENAI_API_KEY=abc python3 a.py', 'OPENAI_API_KEY=*** python3 a.py'],
    ['PASSWORD=x TOKEN=abc ./run', 'PASSWORD=*** TOKEN=*** ./run'],
    ['docker run -e PASSWORD=x -e DB_PASS=y img', 'docker run -e PASSWORD=*** -e DB_PASS=*** img'],
    ['python3 a.py api_key=abc', 'python3 a.py api_key=***'],
    [`${curl} "https://x/y?api_key=abc&n=1"`, `${curl} "https://x/y?api_key=***&n=1"`],
    ['git clone https://me:pw@host/repo', 'git clone https://***@host/repo'],
    ['mysql -u root -pS3cret db', 'mysql -u root -p*** db'],
    ['sshpass -p hunter2 ssh h', 'sshpass -p *** ssh h'],
    ['redis-cli -h h -a hunter2 ping', 'redis-cli -h h -a *** ping'],
    [`aws s3 ls # ${fake('AK' + 'IA', 16).toUpperCase()}`, 'aws s3 ls # ***'],
    [`gh api x ${fake('gh' + 'p_', 30)}`, 'gh api x ***'],
    [`claude --x ${fake('sk-' + 'ant-api03-', 26)}`, 'claude --x ***'],
  ];
  for (const [input, expected] of cases) assert.equal(redactSecrets(input), expected, input);
  // Ordinary commands are left alone.
  for (const plain of [
    'cdk deploy --no-auth --region ap-northeast-1',
    'git log --author Bob',
    'pytest --tokenizer tests/x.py',
    'tar czf pk-backup-2026-12-14-full.tgz sk-backup-2026-12-14-full',
    'aws s3 cp a s3://b --sse-kms-key-id arn:aws:kms:x',
    'mkdir -p /tmp/x && python3 -m http.server 8000',
    'sort -k 2 keys.txt',
  ]) assert.equal(redactSecrets(plain), plain);
  assert.equal(shorten('x --password hunter2'), 'x --password ***');
});

test('a detached-job recheck of an older Session posts metadata without replaying its transcript', { skip: process.platform !== 'linux' }, (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'baton-detached-recheck-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, ['--input-type=module'], {
    cwd: fileURLToPath(new URL('../../', import.meta.url)),
    env: { ...process.env, HOME: home, USERPROFILE: home },
    encoding: 'utf8',
    timeout: 30_000,
    input: `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import path from 'node:path';
      import { spawnSync } from 'node:child_process';
      import { createServer } from 'node:http';
      import { CLAUDE_PROJECTS } from './bridge/config.mjs';
      import { refreshDetachedJobs } from './bridge/detached-jobs.mjs';
      import { initHttp } from './bridge/http.mjs';
      import { synced } from './bridge/extract.mjs';
      import { createClaudeFileQueue, recheckDetachedJobs } from './bridge/watcher.mjs';
      import { knownProjects, recentSessions } from './bridge/sync.mjs';
      const requests = [];
      const server = createServer(async (request, response) => {
        let body = '';
        for await (const chunk of request) body += chunk;
        requests.push({ url: request.url, body: JSON.parse(body) });
        response.end('{}');
      });
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const id = '${SID}';
      // A real nohup-style job: its shell exits, so it is reparented away from this test
      // (which may itself run under a CC).
      const job = { pid: Number(spawnSync('sh', ['-c', 'sleep 30 >/dev/null 2>&1 & echo $!'], {
        env: { ...process.env, CLAUDE_CODE_SESSION_ID: id }, encoding: 'utf8',
      }).stdout.trim()) };
      job.kill = () => process.kill(job.pid);
      try {
        const config = { server: 'http://127.0.0.1:' + server.address().port, apiKey: 'test', deviceName: 'test' };
        initHttp(config);
        const file = path.join(CLAUDE_PROJECTS, '-old', id + '.jsonl');
        knownProjects.add('-old');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const lines = [
          { type: 'user', uuid: 'u1', message: { role: 'user', content: 'run the job' } },
          { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'started' }] } },
        ];
        fs.writeFileSync(file, lines.map(line => JSON.stringify(line)).join('\\n') + '\\n');
        // Catalogued at startup but older than a day: history was never synced.
        recentSessions.add(id);
        await new Promise(resolve => setTimeout(resolve, 200));
        await recheckDetachedJobs(createClaudeFileQueue(config), refreshDetachedJobs());
        const sessionPosts = requests.filter(r => r.url === '/api/bridge/sync-sessions');
        assert.equal(sessionPosts.length, 1);
        assert.deepEqual(sessionPosts[0].body.sessions[0].detachedJobs.map(job => [job.pid, job.cmd]), [[job.pid, 'sleep 30']]);
        assert.equal(requests.filter(r => r.url === '/api/bridge/sync-messages').length, 0);
        // History is left for the next real update, which syncs it from line 0.
        assert.equal(synced.has(id), false);
      } finally {
        job.kill();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
    `,
  });
  assert.equal(result.status, 0, `${result.error || ''}\n${result.stdout}\n${result.stderr}`);
});
