import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { CONFIG_PATH } from './config.mjs';
import { scanJsonlLines } from './jsonl.mjs';
import { post } from './http.mjs';
import { spawnExecutable } from './platform.mjs';
import { extractFirstPromptFromMsg, normalizeProjectHash, resolveClaudeBin } from './session.mjs';
import { getAutoTitle, setAutoTitle } from './session-title-store.mjs';

// Short titles for CC sessions CC never titles (CLI, `claude -p`, SDK). The model
// is whatever the local Claude Code is configured to use, so Baton holds no model ID.
export const BACKFILL_DAYS = 30;
const USER_CHARS = 1500;
const REPLY_CHARS = 600;
const TITLE_CHARS = 60;
const GENERATE_TIMEOUT_MS = 90_000;
const RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 5 * 60_000;
const SETTINGS_POLL_MS = 60_000; // while failing, notice a fixed titleModel within a minute
const BACKFILL_GAP_MS = 2_000;
const SETTLED_MS = 20_000; // no reply text yet: title once the file stops changing
const MAX_EMPTY_RESULTS = 3;
const TAGGED_BLOCK = /^\s*<[a-z][\w-]*[\s>]/; // IDE context, reminders, command wrappers

const INSTRUCTIONS = [
  'You name conversations for a session list.',
  'Reply with only a short title for the conversation the user sends:',
  'the same language as the user message, at most 20 Chinese characters or 8 English words,',
  'no quotes, no trailing punctuation, no "Title:" prefix.',
].join(' ');

// Inherited CC session variables would make the child join the parent session. Memory and
// CLAUDE.md are off so a title costs a few hundred tokens (auto-memory alone was ~18K).
const CHILD_ENV = {
  ...Object.fromEntries([
    'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION',
    'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN',
  ].map((key) => [key, undefined])),
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
};

function blockTexts(content) {
  if (typeof content === 'string') return [content];
  return Array.isArray(content) ? content.filter((b) => b?.type === 'text' && b.text).map((b) => b.text) : [];
}

function clip(text, limit) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}

// First real user prompt plus the reply text that follows it (no tool output).
export function readTitleSource(filePath) {
  let user = '';
  let reply = '';
  const stop = {};
  try {
    scanJsonlLines(filePath, (line) => {
      if (!line.trim()) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (!user) {
        const prompt = extractFirstPromptFromMsg(msg);
        if (!prompt) return;
        // Slash commands and `!` input keep their short form; prose keeps its full text.
        const texts = blockTexts(msg.message?.content).filter((t) => !TAGGED_BLOCK.test(t));
        user = /^[/!]/.test(prompt) ? prompt : clip(texts.join('\n'), USER_CHARS);
        return;
      }
      if (extractFirstPromptFromMsg(msg)) throw stop;
      if (msg.type !== 'assistant') return;
      reply = clip(`${reply} ${blockTexts(msg.message?.content).join(' ')}`, REPLY_CHARS);
      if (reply.length >= REPLY_CHARS) throw stop;
    });
  } catch (error) {
    if (error !== stop) return null;
  }
  return { user, reply };
}

export function cleanTitle(raw) {
  const line = String(raw || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
  const title = line
    .replace(/^#+\s*/, '')
    .replace(/^\*\*(.*)\*\*$/, '$1')
    .replace(/^(?:title|标题)\s*[:：]\s*/i, '')
    .replace(/[。.!！]+$/, '')
    .replace(/^["'“”‘’「『《]+|["'“”‘’」』》]+$/g, '')
    .replace(/[。.!！]+$/, '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim();
  return title.length > TITLE_CHARS ? `${title.slice(0, TITLE_CHARS).trim()}…` : title;
}

function oneLine(text, limit = 300) {
  return clip(String(text || '').replace(/[\x00-\x1f\x7f]/g, ' '), limit);
}

export function readTitleSettings(configPath = CONFIG_PATH) {
  try {
    const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    return {
      enabled: config.autoTitles !== false,
      model: typeof config.titleModel === 'string' ? config.titleModel.trim() : '',
    };
  } catch {
    return { enabled: true, model: '' };
  }
}

// Not --bare: it reads only ANTHROPIC_API_KEY, so subscription (OAuth) logins would always fail.
export function titleArgs(model) {
  const args = [
    '-p', '--settings', '{"disableAllHooks":true}', '--strict-mcp-config',
    '--no-session-persistence', '--tools', '', '--setting-sources', 'user',
    '--output-format', 'json', '--max-turns', '1', '--system-prompt', INSTRUCTIONS,
  ];
  if (model) args.push('--model', model);
  return args;
}

// Resolves { title } or { error }; never throws.
export function generateTitle(source, { model = '', bin = resolveClaudeBin(), spawnFn = spawn } = {}) {
  if (!bin) return Promise.resolve({ error: 'Claude Code (claude) was not found on this device.' });
  const input = `<user>\n${source.user}\n</user>${source.reply ? `\n<assistant>\n${source.reply}\n</assistant>` : ''}`;
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(result);
    };
    let child;
    try {
      child = spawnExecutable(bin, titleArgs(model), {
        cwd: os.homedir(), env: CHILD_ENV, stdio: ['pipe', 'pipe', 'pipe'],
      }, spawnFn);
    } catch (error) {
      finish({ error: oneLine(error.message) });
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ error: `Claude Code did not answer within ${GENERATE_TIMEOUT_MS / 1000} seconds.` });
    }, GENERATE_TIMEOUT_MS);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (error) => finish({ error: oneLine(error.message) }));
    child.on('close', (code) => {
      let result = null;
      try { result = JSON.parse(stdout.trim().split('\n').at(-1)); } catch {}
      if (result && !result.is_error && typeof result.result === 'string') {
        finish({ title: cleanTitle(result.result) });
      } else {
        const reason = (result?.is_error && result.result) || stderr.trim().split('\n').at(-1)
          || `claude exited with code ${code}`;
        finish({ error: oneLine(reason) });
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

export class SessionTitler {
  constructor({ generate = generateTitle, settings = readTitleSettings, notify = () => {}, report = () => {},
    log = console, now = Date.now, setTimer = setTimeout } = {}) {
    Object.assign(this, { generate, settings, notify, report, log, now, setTimer });
    this.pending = new Map(); // sessionId → { filePath, backfill }
    this.titled = new Set(); // CC titled these after they were queued
    this.emptyResults = new Map();
    this.failure = null; // { count, error, since, model }
    this.retryAt = 0;
    this.timer = null;
    this.running = false;
  }

  // `titled`: CC already has a title for this session (ai-title or /rename).
  consider(sessionId, filePath, { titled = false, backfill = false } = {}) {
    if (titled) {
      // A rename or ai-title that lands while queued or generating wins over the auto title.
      this.titled.add(sessionId);
      this.pending.delete(sessionId);
      return;
    }
    if (!filePath || this.titled.has(sessionId) || getAutoTitle(sessionId)) return;
    if ((this.emptyResults.get(sessionId) || 0) >= MAX_EMPTY_RESULTS) return;
    const queued = this.pending.get(sessionId);
    if (queued && (backfill || !queued.backfill)) return;
    this.pending.delete(sessionId); // a live session jumps the backfill queue
    this.pending.set(sessionId, { filePath, backfill });
    this.schedule();
  }

  status() {
    return this.failure
      ? { ok: false, error: this.failure.error, failures: this.failure.count, since: this.failure.since }
      : null;
  }

  schedule(delay = 0) {
    if (this.running || this.timer || !this.pending.size) return;
    let wait = Math.max(delay, this.retryAt - this.now(), 0);
    if (this.failure) wait = Math.min(wait, SETTINGS_POLL_MS);
    this.timer = this.setTimer(() => { this.timer = null; this.drain(); }, wait);
    this.timer?.unref?.();
  }

  next() {
    for (const [sessionId, item] of this.pending) {
      if (!item.backfill) return [sessionId, item];
    }
    return this.pending.entries().next().value;
  }

  async drain() {
    if (this.running) return;
    this.running = true;
    let gap = 0;
    try {
      const settings = this.settings();
      if (!settings.enabled) { this.pending.clear(); return; }
      // A changed titleModel is a fix attempt; retry now instead of waiting out the backoff.
      if (this.failure && settings.model !== this.failure.model) this.retryAt = 0;
      if (this.retryAt > this.now()) return;
      const [sessionId, item] = this.next() || [];
      if (!sessionId) return;
      this.pending.delete(sessionId);
      gap = item.backfill ? BACKFILL_GAP_MS : 0;
      await this.titleOne(sessionId, item, settings.model);
    } catch (error) {
      this.log.error(`[titles] ${error.message}`);
    } finally {
      this.running = false;
      this.schedule(gap);
    }
  }

  async titleOne(sessionId, item, model) {
    if (getAutoTitle(sessionId)) return;
    const source = readTitleSource(item.filePath);
    if (!source?.user) return;
    let mtime = 0;
    try { mtime = fs.statSync(item.filePath).mtimeMs; } catch { return; }
    if (!source.reply && !item.backfill && this.now() - mtime < SETTLED_MS) {
      // The first reply is still being written; look again once the file settles.
      this.pending.set(sessionId, item);
      this.retryAt = Math.max(this.retryAt, this.now() + SETTLED_MS);
      return;
    }
    const result = await this.generate(source, { model });
    if (this.titled.has(sessionId)) return;
    if (result.error) {
      this.pending.set(sessionId, item);
      const count = (this.failure?.count || 0) + 1;
      const changed = !this.failure || this.failure.error !== result.error;
      this.failure = {
        count, error: result.error, model, since: this.failure?.since || new Date(this.now()).toISOString(),
      };
      this.retryAt = this.now() + Math.min(RETRY_BASE_MS * 2 ** (count - 1), RETRY_MAX_MS);
      if (changed || count % 10 === 0) this.log.error(`[titles] title failed (${count}x): ${result.error}`);
      if (changed) this.report(this.status());
      return;
    }
    if (this.failure) {
      this.log.log(`[titles] titles working again after ${this.failure.count} failures`);
      this.failure = null;
      this.retryAt = 0;
      this.report({ ok: true });
    }
    if (!result.title) {
      this.emptyResults.set(sessionId, (this.emptyResults.get(sessionId) || 0) + 1);
      return;
    }
    setAutoTitle(sessionId, result.title);
    this.emptyResults.delete(sessionId);
    await this.notify(sessionId, item.filePath, result.title);
  }
}

let titler = null;

export function considerSessionTitle(sessionId, filePath, options) {
  titler?.consider(sessionId, filePath, options);
}

export function sessionTitleStatus() {
  return titler?.status() || null;
}

// Untitled sessions found by the boot catalog scan, newest first.
export function backfillSessionTitles(sessions, now = Date.now()) {
  const cutoff = now - BACKFILL_DAYS * 86400_000;
  const recent = sessions
    .filter((s) => s.runtime === 'claude' && !s.parentSessionId && s._untitled && s._filePath
      && Date.parse(s.lastActive) >= cutoff && !getAutoTitle(s.nativeSessionId))
    .sort((a, b) => String(b.lastActive).localeCompare(String(a.lastActive)));
  for (const s of recent) considerSessionTitle(s.nativeSessionId, s._filePath, { backfill: true });
  return recent.length;
}

export function startSessionTitles(config) {
  titler = new SessionTitler({
    notify: async (sessionId, filePath, name) => {
      await post('/api/bridge/session-title', {
        deviceName: config.deviceName,
        projectHash: normalizeProjectHash(path.basename(path.dirname(filePath))),
        sessionId,
        name,
        auto: true,
      });
    },
    report: (status) => post('/api/bridge/title-status', { deviceName: config.deviceName, ...status }),
  });
  return titler;
}
