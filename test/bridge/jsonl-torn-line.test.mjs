import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseJsonlLine } from '../../bridge/jsonl.mjs';

const SID = '93939393-9393-4939-8939-939393939393';
const user = (uuid, text) => ({ type: 'user', uuid, message: { role: 'user', content: text } });
const assistant = (uuid, text) => ({ type: 'assistant', uuid, message: { role: 'assistant', content: [{ type: 'text', text }] } });
// What a disk-full append left on 12/14: a record cut off inside a multi-byte character,
// with CC's next record appended on the same line.
const cutOff = (record, next) => {
  const bytes = Buffer.from(JSON.stringify(record));
  return Buffer.concat([bytes.subarray(0, bytes.indexOf(Buffer.from('现')) + 1), Buffer.from(JSON.stringify(next))]).toString('utf8');
};

test('a whole line parses as one record', () => {
  assert.deepEqual(parseJsonlLine('{"type":"user","uuid":"u1"}', true), { record: { type: 'user', uuid: 'u1' } });
});

test('an unparsable line without its newline is still being written', () => {
  assert.deepEqual(parseJsonlLine('{"type":"user","uuid":"u1","message":{"con', false), { incomplete: true });
});

test('a cut-off line keeps the whole record appended after it', () => {
  const next = { type: 'queue-operation', operation: 'enqueue', content: { a: [{ b: 1 }] }, uuid: 'q1' };
  const line = cutOff({ type: 'last-prompt', lastPrompt: '给客户看的。现在有人想抢这个方向' }, next);
  assert.ok(line.includes('�'));
  assert.deepEqual(parseJsonlLine(line, true), { record: next, corrupt: true });
});

test('a cut-off line with nothing whole after it is skipped', () => {
  assert.deepEqual(parseJsonlLine('{"type":"assistant","message":{"content":[{"type":"text","text":"ab', true),
    { record: null, corrupt: true });
  // A nested object at the end of the cut-off part is not a record.
  assert.deepEqual(parseJsonlLine('{"type":"x","a":[{"b":1},{"c":2}]', true), { record: null, corrupt: true });
  assert.deepEqual(parseJsonlLine('garbage', true), { record: null, corrupt: true });
});

test('the watcher and a full resync read past a cut-off line in the middle of a transcript', { skip: process.platform !== 'linux' }, (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'baton-torn-line-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const lines = [
    JSON.stringify(user('u1', 'first')),
    JSON.stringify(assistant('a1', 'reply one')),
    cutOff({ type: 'last-prompt', lastPrompt: '现在什么情况' }, user('u2', 'appended on the cut-off line')),
    JSON.stringify(assistant('a2', 'reply two')),
    JSON.stringify(user('u3', '现在什么情况？')),
  ];
  const result = spawnSync(process.execPath, ['--input-type=module'], {
    cwd: fileURLToPath(new URL('../../', import.meta.url)),
    env: { ...process.env, HOME: home, USERPROFILE: home },
    encoding: 'utf8',
    timeout: 30_000,
    input: `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import path from 'node:path';
      import { createServer } from 'node:http';
      import { CLAUDE_PROJECTS } from './bridge/config.mjs';
      import { initHttp } from './bridge/http.mjs';
      import { extractClaudeMessages, synced } from './bridge/extract.mjs';
      import { createClaudeFileQueue } from './bridge/watcher.mjs';
      import { knownProjects, recentSessions } from './bridge/sync.mjs';
      import { claudeRuntime } from './bridge/claude-runtime.mjs';
      const requests = [];
      const server = createServer(async (request, response) => {
        let body = '';
        for await (const chunk of request) body += chunk;
        requests.push({ url: request.url, body: JSON.parse(body) });
        response.end('{}');
      });
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const uploaded = () => requests.filter(r => r.url === '/api/bridge/sync-messages')
        .flatMap(r => r.body.messages.map(m => m.uuid));
      try {
        const config = { server: 'http://127.0.0.1:' + server.address().port, apiKey: 'test', deviceName: 'test' };
        initHttp(config);
        const id = '${SID}';
        const file = path.join(CLAUDE_PROJECTS, '-torn', id + '.jsonl');
        const lines = ${JSON.stringify(lines)};
        knownProjects.add('-torn');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        // Synced up to the cut-off line, as on 12/14: the watcher used to stop there for good.
        fs.writeFileSync(file, lines.join('\\n') + '\\n');
        recentSessions.add(id);
        synced.set(id, 2);
        const enqueue = createClaudeFileQueue(config);
        await enqueue(path.join('-torn', id + '.jsonl'), id);
        assert.deepEqual(uploaded(), ['u2', 'a2', 'u3']);
        assert.equal(synced.get(id), 5);

        // A later line still mid-write waits for its newline, then syncs.
        fs.appendFileSync(file, JSON.stringify({ type: 'assistant', uuid: 'a3', message: { role: 'assistant', content: [{ type: 'text', text: 'x' }] } }).slice(0, 40));
        await enqueue(path.join('-torn', id + '.jsonl'), id);
        assert.equal(synced.get(id), 5);
        fs.writeFileSync(file, lines.join('\\n') + '\\n' + JSON.stringify({ type: 'assistant', uuid: 'a3', message: { role: 'assistant', content: [{ type: 'text', text: 'x' }] } }) + '\\n');
        await enqueue(path.join('-torn', id + '.jsonl'), id);
        assert.equal(synced.get(id), 6);
        assert.deepEqual(uploaded().slice(3), ['a3']);

        // Full resync (sync_session, Bridge start): same records, and a half-written last line is not counted.
        fs.appendFileSync(file, '{"type":"user","uuid":"u4","mess');
        const full = await extractClaudeMessages(file, id, { startLine: 0, watermarks: new Map() });
        assert.deepEqual(full.messages.map(m => m.uuid), ['u1', 'a1', 'u2', 'a2', 'u3', 'a3']);
        assert.equal(full.nextLine, 6);

        // Bridge start: a Session stuck behind such a line (or written while the Bridge was down)
        // catches up from its watermark instead of waiting for a write that never comes.
        const session = { runtime: 'claude', nativeSessionId: id, _filePath: file, _lineCount: 7 };
        const watermarks = new Map([[id, 2]]);
        const context = { storageSessionId: id, watermarks, uploader: async (sid, messages) => startup.push(...messages.map(m => m.uuid)) };
        const startup = [];
        assert.equal(claudeRuntime.shouldSkipInitial(session, context), false);
        await claudeRuntime.syncInitialMessages(session, context);
        assert.deepEqual(startup, ['u2', 'a2', 'u3', 'a3']);
        assert.equal(watermarks.get(id), 6);
        // Caught up to the half-written last line: next start still checks it, uploads nothing new.
        startup.length = 0;
        await claudeRuntime.syncInitialMessages(session, context);
        assert.deepEqual(startup, []);
        assert.equal(claudeRuntime.shouldSkipInitial({ ...session, _lineCount: 6 }, context), true);
        assert.equal(claudeRuntime.shouldSkipInitial({ ...session, _lineCount: undefined }, context), true);
      } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
    `,
  });
  assert.equal(result.status, 0, `${result.error || ''}\n${result.stdout}\n${result.stderr}`);
  assert.match(result.stderr, /line 3 was cut off mid-write, skipped \(kept the record appended after it\)/);
});
