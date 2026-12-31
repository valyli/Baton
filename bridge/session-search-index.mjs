// Local index of what was said in each session: what the user typed and the AI's text
// replies, never tool calls or output. It is about 1% of the transcripts, so a search
// reads it in under a second. Lives under the Bridge home and runs in a worker thread.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { CLAUDE_PROJECTS } from './config.mjs';
import { parseJsonlLine } from './jsonl.mjs';
import { isClaudeLocalCommandCaveat, normalizeClaudeQueuedInput } from './claude-records.mjs';
import { normalizeProjectHash, readableProjectName } from './session.mjs';
import { getAutoTitle } from './session-title-store.mjs';
import { codexSessionIdFromPath, readCodexThreadNames, scanCodexRollout } from './codex-session.mjs';
import { extractCodexMessages } from './codex-extract.mjs';
import { resolveCodexHomes } from './runtime-capabilities.mjs';
import { storageSessionId } from './session-identity.mjs';

const FORMAT = 1;
// Baton's cloud copy of a session lasts 90 days, so it can still be opened that long.
export const KEEP_DELETED_MS = 90 * 24 * 60 * 60_000;
const MAX_SESSIONS = 50;
const MAX_SNIPPETS = 3;
const MAX_HITS = 2000;
const SNIPPET_BEFORE = 40;
const SNIPPET_AFTER = 120;
const TITLE_CHARS = 200;
const READ_CHUNK = 4 * 1024 * 1024;
// Codex rollouts are re-read whole on every change, so a large one is re-read at most every
// 30 s while it grows, and one too large to parse in the worker's memory is left out.
const CODEX_BIG_BYTES = 8 * 1024 * 1024;
const CODEX_BIG_EVERY_MS = 30_000;
const CODEX_MAX_BYTES = 96 * 1024 * 1024;
const META_UUIDS = 20;

// Same as the session page: user-role text the user did not type is not shown as theirs.
const INJECTED_USER_TEXT = [
  'This session is being continued from a previous conversation that ran out of context.',
  'Another language model started to solve this problem and produced a summary of its thinking process.',
  '[SYSTEM NOTIFICATION - NOT USER INPUT]',
  '[handback-send-enforce]',
  'The coordinator sent a message while you were working:',
  '<cross-session-message ',
  'Base directory for this skill:',
];
const INTERRUPTS = new Set(['[Request interrupted by user]', '[Request interrupted by user for tool use]']);

// The text of a user bubble as the session page shows it (renderUserBubble).
export function userSearchText(content) {
  let text = typeof content === 'string' ? content
    : Array.isArray(content) ? content.filter(block => block?.type === 'text').map(block => block.text || '').join('\n')
      : '';
  const head = text.trimStart();
  if (!head || INTERRUPTS.has(text.trim())) return '';
  if (INJECTED_USER_TEXT.some(prefix => head.startsWith(prefix))) return '';
  if (/^<(?:local-command-caveat|task-notification|system-reminder|subagent_notification)/.test(head)) return '';
  if (/<local-command-stdout>/.test(text)) return '';
  let command = '';
  text = text.replace(/<command-name>\/?([\w:-]+)<\/command-name>/g, (_, name) => { command = name; return ''; })
    .replace(/<command-message>.*?<\/command-message>\s*/gs, '')
    .replace(/<command-args>.*?<\/command-args>\s*/gs, '')
    .replace(/<local-command-caveat>.*?<\/local-command-caveat>\s*/gs, '')
    .replace(/<ide_selection>.*?<\/ide_selection>\s*/gs, '')
    .replace(/<system-reminder>.*?<\/system-reminder>\s*/gs, '')
    .replace(/<task-notification>.*?<\/task-notification>\s*/gs, '')
    .replace(/<ide_opened_file>.*?<\/ide_opened_file>\n?/g, '')
    .trim();
  return command ? `/${command}${text ? ' ' + text : ''}` : text;
}

function assistantSearchText(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content.filter(block => block?.type === 'text').map(block => block.text || '').join('\n').trim();
}

function shortTitle(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, TITLE_CHARS);
}

function lowerOf(text) {
  const lower = text.toLowerCase();
  return lower === text ? null : lower;
}

export function searchTokens(query) {
  return [...new Set(String(query || '').toLowerCase().split(/\s+/).filter(Boolean))];
}

// Most lines are tool calls and output; only parse lines that can hold dialogue or a title.
function mayHoldDialogue(line) {
  return line.includes('"type":"user"')
    || line.includes('"type":"text"')
    || line.includes('"queued_command"')
    || line.includes('-title"')
    || line.includes('"type":"summary"');
}

export function createSessionSearchIndex(options = {}) {
  const dir = options.dir;
  const claudeRoot = options.claudeProjectsRoot || CLAUDE_PROJECTS;
  const codexHomes = options.codexHomes || resolveCodexHomes();
  const now = options.now || Date.now;
  const manifestPath = path.join(dir, 'manifest.json');
  const shardDir = path.join(dir, 'sessions');
  const entries = new Map(); // storage session id → manifest entry
  const texts = new Map(); // storage session id → [{ id, role, ts, text, lower }]
  let queue = [];
  let dirty = false;
  let built = false;

  function shardPath(key) {
    return path.join(shardDir, crypto.createHash('sha1').update(key).digest('hex').slice(0, 20) + '.jsonl');
  }

  function load() {
    fs.mkdirSync(shardDir, { recursive: true });
    let saved = null;
    try { saved = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')); } catch {}
    if (saved?.format !== FORMAT) {
      fs.rmSync(shardDir, { recursive: true, force: true });
      fs.mkdirSync(shardDir, { recursive: true });
      return;
    }
    built = !!saved.built;
    for (const [key, entry] of Object.entries(saved.sessions || {})) {
      if (entry.skipped) { entries.set(key, entry); continue; }
      const messages = readShard(key);
      if (!messages) continue;
      entries.set(key, entry);
      texts.set(key, messages);
    }
  }

  function readShard(key) {
    let raw;
    try { raw = fs.readFileSync(shardPath(key), 'utf-8'); } catch (error) { return error.code === 'ENOENT' ? [] : null; }
    const byId = new Map();
    for (const line of raw.split('\n')) {
      if (!line) continue;
      try {
        const [id, role, ts, text] = JSON.parse(line);
        byId.delete(id);
        byId.set(id, { id, role, ts, text, lower: lowerOf(text) });
      } catch {}
    }
    return [...byId.values()];
  }

  function save() {
    if (!dirty) return;
    const tmp = `${manifestPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ format: FORMAT, built, sessions: Object.fromEntries(entries) }));
    fs.renameSync(tmp, manifestPath);
    dirty = false;
  }

  function writeShard(key, messages, append) {
    const body = messages.map(m => JSON.stringify([m.id, m.role, m.ts, m.text]) + '\n').join('');
    if (append) { if (body) fs.appendFileSync(shardPath(key), body); } else fs.writeFileSync(shardPath(key), body);
  }

  function unchanged(entry, filePath, stat) {
    return !!entry && !entry.deletedAt && entry.file === filePath
      && entry.size === stat.size && entry.mtimeMs === stat.mtimeMs;
  }

  // Remembered without text so an unchanged file is not read again on every scan.
  function skip(job, reason) {
    texts.delete(job.key);
    fs.rmSync(shardPath(job.key), { force: true });
    entries.set(job.key, {
      runtime: job.runtime, sessionId: job.key, skipped: reason,
      file: job.filePath, size: job.stat.size, mtimeMs: job.stat.mtimeMs,
    });
    dirty = true;
  }

  function drop(key) {
    entries.delete(key);
    texts.delete(key);
    fs.rmSync(shardPath(key), { force: true });
    dirty = true;
  }

  // Every transcript that should be indexed, with what changed since it was last read.
  function scan() {
    const seen = new Set();
    const work = [];
    let projects = [];
    try { projects = fs.readdirSync(claudeRoot); } catch {}
    for (const project of projects) {
      const projectDir = path.join(claudeRoot, project);
      let files;
      try { files = fs.readdirSync(projectDir).filter(file => file.endsWith('.jsonl') && !file.startsWith('.')); } catch { continue; }
      for (const file of files) {
        const filePath = path.join(projectDir, file);
        let stat;
        try { stat = fs.statSync(filePath); } catch { continue; }
        if (!stat.isFile()) continue;
        const nativeId = file.slice(0, -'.jsonl'.length);
        const key = storageSessionId('claude', nativeId);
        const entry = entries.get(key);
        if (seen.has(key) && entry?.file !== filePath) continue;
        seen.add(key);
        if (unchanged(entry, filePath, stat)) continue;
        work.push({ runtime: 'claude', key, nativeId, filePath, project: normalizeProjectHash(project), stat });
      }
    }
    // A thread can be written to more than one rollout; the newest one is the session.
    const rollouts = new Map();
    for (const home of codexHomes) {
      const files = [];
      walk(path.join(home, 'sessions'), files);
      for (const filePath of files) {
        const nativeId = codexSessionIdFromPath(filePath);
        if (!nativeId) continue;
        let stat;
        try { stat = fs.statSync(filePath); } catch { continue; }
        const known = rollouts.get(nativeId);
        if (!known || stat.mtimeMs > known.stat.mtimeMs) rollouts.set(nativeId, { filePath, home, stat });
      }
    }
    for (const [nativeId, { filePath, home, stat }] of rollouts) {
      const key = storageSessionId('codex', nativeId);
      const entry = entries.get(key);
      seen.add(key);
      if (unchanged(entry, filePath, stat)) continue;
      if (entry && !entry.deletedAt && !entry.skipped && entry.file === filePath && stat.size > CODEX_BIG_BYTES
        && now() - (entry.indexedAt || 0) < CODEX_BIG_EVERY_MS) continue;
      work.push({ runtime: 'codex', key, nativeId, filePath, home, stat });
    }
    const at = now();
    for (const [key, entry] of entries) {
      if (seen.has(key)) continue;
      if (entry.skipped) { drop(key); continue; }
      if (!entry.deletedAt) { entry.deletedAt = new Date(at).toISOString(); dirty = true; }
      if (at - Date.parse(entry.lastActive || 0) > KEEP_DELETED_MS) drop(key);
    }
    // The newest sessions first: that is where what was just said lives.
    work.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
    queue = work;
    return work.length;
  }

  function walk(dirPath, files) {
    let items;
    try { items = fs.readdirSync(dirPath, { withFileTypes: true }); } catch { return; }
    for (const item of items) {
      const full = path.join(dirPath, item.name);
      if (item.isDirectory()) walk(full, files);
      else if (item.isFile() && item.name.endsWith('.jsonl')) files.push(full);
    }
  }

  function indexClaude(job) {
    const previous = entries.get(job.key);
    const resume = previous && !previous.deletedAt && !previous.skipped && previous.file === job.filePath
      && previous.offset <= job.stat.size;
    const entry = resume ? { ...previous } : {
      runtime: 'claude', sessionId: job.key, project: job.project, offset: 0, meta: [],
    };
    entry.file = job.filePath;
    const meta = new Set(entry.meta || []);
    const fresh = [];
    const fd = fs.openSync(job.filePath, 'r');
    try {
      let position = entry.offset;
      let pending = Buffer.alloc(0);
      const buffer = Buffer.allocUnsafe(READ_CHUNK);
      while (position < job.stat.size) {
        const bytes = fs.readSync(fd, buffer, 0, Math.min(buffer.length, job.stat.size - position), position);
        if (!bytes) break;
        position += bytes;
        let data = pending.length ? Buffer.concat([pending, buffer.subarray(0, bytes)]) : buffer.subarray(0, bytes);
        let start = 0;
        let newline;
        while ((newline = data.indexOf(10, start)) !== -1) {
          const line = data.toString('utf8', start, newline);
          start = newline + 1;
          if (line.trim() && mayHoldDialogue(line)) readClaudeLine(line, entry, meta, fresh);
        }
        entry.offset = position - (data.length - start);
        pending = Buffer.from(data.subarray(start));
      }
    } finally {
      fs.closeSync(fd);
    }
    entry.meta = [...meta].slice(-META_UUIDS);
    entry.size = job.stat.size;
    entry.mtimeMs = job.stat.mtimeMs;
    entry.lastActive = job.stat.mtime.toISOString();
    entry.title = shortTitle(entry.customTitle || entry.aiTitle || getAutoTitle(job.nativeId)
      || entry.summary || entry.firstPrompt);
    entry.projectName = readableProjectName(entry.project);
    delete entry.deletedAt;
    const messages = resume ? texts.get(job.key) || [] : [];
    // After a restart the last lines read may already be in the shard.
    const known = resume && fresh.length ? new Set(messages.map(message => message.id)) : null;
    const added = known ? fresh.filter(message => !known.has(message.id)) : fresh;
    writeShard(job.key, added, resume);
    for (const message of added) messages.push({ ...message, lower: lowerOf(message.text) });
    entries.set(job.key, entry);
    texts.set(job.key, messages);
    dirty = true;
  }

  function readClaudeLine(line, entry, meta, fresh) {
    const parsed = parseJsonlLine(line, true);
    if (!parsed.record) return;
    const msg = normalizeClaudeQueuedInput(parsed.record);
    if (msg.type === 'custom-title' && msg.customTitle) entry.customTitle = shortTitle(msg.customTitle);
    if (msg.type === 'ai-title' && msg.aiTitle) entry.aiTitle = shortTitle(msg.aiTitle);
    if (msg.type === 'summary' && msg.summary) entry.summary = shortTitle(msg.summary);
    if ((msg.type !== 'user' && msg.type !== 'assistant') || msg.isSidechain || !msg.uuid) return;
    if (msg.type === 'user' && (msg.isMeta || msg.isCompactSummary)) {
      if (!isClaudeLocalCommandCaveat(msg)) meta.add(msg.uuid);
      return;
    }
    if (msg.type === 'user' && msg.parentUuid && meta.has(msg.parentUuid)) { meta.delete(msg.parentUuid); return; }
    const text = msg.type === 'user' ? userSearchText(msg.message?.content) : assistantSearchText(msg.message?.content);
    if (!text) return;
    if (msg.type === 'user' && !entry.firstPrompt) entry.firstPrompt = shortTitle(text);
    fresh.push({ id: msg.uuid, role: msg.type, ts: msg.timestamp || '', text });
  }

  function indexCodex(job, threadNames) {
    if (job.stat.size > CODEX_MAX_BYTES) { skip(job, 'too-large'); return; }
    const scanned = scanCodexRollout(job.filePath, {
      nativeSessionId: job.nativeId,
      threadName: threadNames.get(job.home)?.get(job.nativeId),
      runningInfo: { projects: new Set(), sessions: new Set() },
      claudeProjectsRoot: claudeRoot,
    });
    const session = scanned.session;
    // Subagent and internal threads hold the AI talking to itself, not the user.
    if (!session || session.parentSessionId) { skip(job, 'not-a-session'); return; }
    const seen = new Set();
    const messages = [];
    for (const item of extractCodexMessages(job.filePath, job.nativeId).messages) {
      if (!item.uuid || seen.has(item.uuid)) continue;
      const text = item.type === 'user' ? userSearchText(item.content)
        : item.type === 'assistant' ? assistantSearchText(item.content) : '';
      if (!text) continue;
      seen.add(item.uuid);
      messages.push({ id: item.uuid, role: item.type, ts: item.timestamp || '', text });
    }
    writeShard(job.key, messages, false);
    entries.set(job.key, {
      runtime: 'codex',
      sessionId: job.key,
      project: session.project,
      projectName: session.projectName,
      title: shortTitle(session.preview),
      file: job.filePath,
      size: job.stat.size,
      mtimeMs: job.stat.mtimeMs,
      lastActive: job.stat.mtime.toISOString(),
      indexedAt: now(),
    });
    texts.set(job.key, messages.map(message => ({ ...message, lower: lowerOf(message.text) })));
    dirty = true;
  }

  // Work through the queue for up to `budgetMs`; returns true once it is empty.
  function work(budgetMs) {
    const until = Date.now() + budgetMs;
    let threadNames = null;
    while (queue.length && Date.now() < until) {
      const job = queue.shift();
      try {
        if (job.runtime === 'claude') indexClaude(job);
        else {
          if (!threadNames) threadNames = new Map(codexHomes.map(home => [home, safeThreadNames(home)]));
          indexCodex(job, threadNames);
        }
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        console.warn(`[search] ${job.key.slice(0, 14)}: ${error.message}`);
        skip(job, 'failed');
      }
    }
    if (!queue.length && !built) { built = true; dirty = true; }
    return !queue.length;
  }

  function safeThreadNames(home) {
    try { return readCodexThreadNames(home); } catch { return new Map(); }
  }

  function progress() {
    if (built && !queue.length) return null;
    return { pending: queue.length, indexed: entries.size };
  }

  function matches(message, tokens, role) {
    if (role && message.role !== role) return false;
    const haystack = message.lower ?? message.text;
    return tokens.every(token => haystack.includes(token));
  }

  function snippet(message, tokens) {
    const text = message.lower && message.lower.length !== message.text.length ? message.lower : message.text;
    const haystack = message.lower ?? message.text;
    let at = text.length;
    for (const token of tokens) {
      const index = haystack.indexOf(token);
      if (index >= 0 && index < at) at = index;
    }
    let start = Math.max(0, at - SNIPPET_BEFORE);
    let end = Math.min(text.length, at + SNIPPET_AFTER);
    if (start > 0 && /[\uDC00-\uDFFF]/.test(text[start])) start--;
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end++;
    return {
      id: message.id,
      role: message.role,
      ts: message.ts,
      text: text.slice(start, end).replace(/\s+/g, ' ').trim(),
      ...(start > 0 ? { before: true } : {}),
      ...(end < text.length ? { after: true } : {}),
    };
  }

  function search({ query, role, sessionId } = {}) {
    const tokens = searchTokens(query);
    role = role === 'user' || role === 'assistant' ? role : '';
    if (!tokens.length) return { sessions: [], total: 0, indexing: progress() };
    if (sessionId) {
      const hits = (texts.get(sessionId) || []).filter(message => matches(message, tokens, role))
        .slice(0, MAX_HITS).map(message => ({ id: message.id, role: message.role, ts: message.ts }));
      return { sessionId, hits, indexing: progress() };
    }
    const found = [];
    for (const [key, messages] of texts) {
      let count = 0;
      const snippets = [];
      for (const message of messages) {
        if (!matches(message, tokens, role)) continue;
        count++;
        if (snippets.length < MAX_SNIPPETS) snippets.push(snippet(message, tokens));
      }
      if (!count) continue;
      const entry = entries.get(key);
      found.push({
        sessionId: key,
        runtime: entry.runtime,
        project: entry.project,
        projectName: entry.projectName,
        title: entry.title || '',
        lastActive: entry.lastActive || '',
        ...(entry.deletedAt ? { deleted: true } : {}),
        hitCount: count,
        snippets,
      });
    }
    found.sort((a, b) => (b.lastActive > a.lastActive ? 1 : b.lastActive < a.lastActive ? -1 : 0));
    return { sessions: found.slice(0, MAX_SESSIONS), total: found.length, indexing: progress() };
  }

  return {
    load,
    scan,
    work,
    save,
    search,
    progress,
    get pending() { return queue.length; },
  };
}
