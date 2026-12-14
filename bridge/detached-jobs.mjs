import fs from 'fs';
import os from 'os';
import path from 'path';
import { CLAUDE_PROJECTS } from './config.mjs';
import { liveSessionPids } from './background-tasks.mjs';

const CLAUDE_SESSIONS = path.join(path.dirname(CLAUDE_PROJECTS), 'sessions');
const SESSION_ENV = 'CLAUDE_CODE_SESSION_ID=';
export const DETACHED_JOB_LIMIT = 5;
const CMD_LIMIT = 160;
const CACHE_MS = 60_000; // the watcher refreshes it every 30s
const CLK_TCK = 100;

// A command an agent detached (nohup/setsid/disown) is reparented away from its
// CC process, so Background cannot see it. CC sets CLAUDE_CODE_SESSION_ID on every
// command it runs and the variable survives detaching: a process carrying it that
// is not under a live CC process is that session's detached job. Only the topmost
// such process counts (its children carry the variable too). Linux only; only the
// Bridge user's processes (others' environ is unreadable anyway).
export function scanDetachedJobs(options = {}) {
  const jobs = new Map();
  const procRoot = options.procRoot || '/proc';
  if (!options.procRoot && process.platform !== 'linux') return jobs;
  const sessionsDir = options.sessionsDir || CLAUDE_SESSIONS;
  const live = new Set(liveSessionPids(sessionsDir, procRoot).map(({ pid }) => pid));
  const procs = readProcesses(procRoot);
  const bootSec = bootTime(procRoot);
  for (const [pid, proc] of procs) {
    if (!proc.sessionId) continue;
    let ppid = proc.ppid;
    let skip = false;
    const seen = new Set([pid]);
    while (ppid && ppid !== '0' && !seen.has(ppid)) {
      seen.add(ppid);
      const parent = procs.get(ppid);
      // A claude process without a sessions record (--no-session-persistence, another
      // CLAUDE_CONFIG_DIR) still runs its commands in the foreground.
      if (live.has(ppid) || parent?.sessionId || parent?.claude) { skip = true; break; }
      if (!parent) break;
      ppid = parent.ppid;
    }
    if (skip) continue;
    const list = jobs.get(proc.sessionId) || [];
    list.push({
      pid: Number(pid),
      cmd: describe(pid, procs, procRoot),
      startedAt: bootSec ? new Date((bootSec + proc.startTicks / CLK_TCK) * 1000).toISOString() : '',
    });
    jobs.set(proc.sessionId, list);
  }
  for (const list of jobs.values()) list.sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.pid - b.pid);
  return jobs;
}

let cached = null;
export function detachedJobsSnapshot(now = Date.now()) {
  if (!cached || now - cached.at > CACHE_MS) cached = { at: now, jobs: scanDetachedJobs() };
  return cached.jobs;
}

export function refreshDetachedJobs(now = Date.now()) {
  cached = { at: now, jobs: scanDetachedJobs() };
  return cached.jobs;
}

export function resetDetachedJobsCache() {
  cached = null;
}

// Catalog fields for one session: up to DETACHED_JOB_LIMIT jobs plus the total.
export function detachedJobFields(sessionId, jobs = detachedJobsSnapshot()) {
  const list = jobs.get(sessionId);
  if (!list?.length) return {};
  return { detachedJobs: list.slice(0, DETACHED_JOB_LIMIT), detachedJobCount: list.length };
}

// Change detection only cares which processes are alive.
export function detachedSignature(fields) {
  return (fields?.detachedJobs || []).map((job) => job.pid).join(',')
    + (fields?.detachedJobCount ? '#' + fields.detachedJobCount : '');
}

// The environment is fixed at exec, so a process's session id is read once per
// pid + start time; later scans only read stat.
const sessionIdCache = new Map();
const myUid = typeof process.getuid === 'function' ? process.getuid() : null;

function readSessionId(procRoot, pid) {
  try {
    if (myUid !== null && fs.statSync(path.join(procRoot, pid)).uid !== myUid) return '';
    const entry = fs.readFileSync(path.join(procRoot, pid, 'environ'), 'latin1')
      .split('\0').find((item) => item.startsWith(SESSION_ENV));
    return entry ? entry.slice(SESSION_ENV.length) : '';
  } catch {
    return '';
  }
}

function readProcesses(procRoot) {
  const procs = new Map();
  let entries;
  try { entries = fs.readdirSync(procRoot); } catch { return procs; }
  const seen = new Set();
  for (const pid of entries) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const stat = fs.readFileSync(path.join(procRoot, pid, 'stat'), 'utf8');
      const close = stat.lastIndexOf(')');
      const comm = stat.slice(stat.indexOf('(') + 1, close);
      const fields = stat.slice(close + 2).split(' ');
      const startTicks = Number(fields[19]) || 0;
      const key = `${procRoot}:${pid}:${startTicks}`;
      if (!sessionIdCache.has(key)) sessionIdCache.set(key, readSessionId(procRoot, pid));
      seen.add(key);
      procs.set(pid, {
        ppid: fields[1],
        startTicks,
        sessionId: sessionIdCache.get(key),
        claude: comm === 'claude' || comm === 'claude.exe',
        children: [],
      });
    } catch {}
  }
  for (const key of sessionIdCache.keys()) if (!seen.has(key)) sessionIdCache.delete(key);
  for (const [pid, proc] of procs) procs.get(proc.ppid)?.children.push(pid);
  return procs;
}

function bootTime(procRoot) {
  try {
    return Number(/^btime (\d+)$/m.exec(fs.readFileSync(path.join(procRoot, 'stat'), 'utf8'))?.[1]) || 0;
  } catch {
    return 0;
  }
}

function cmdline(procRoot, pid) {
  try {
    return fs.readFileSync(path.join(procRoot, pid, 'cmdline'), 'utf8').split('\0').filter(Boolean).join(' ');
  } catch {
    return '';
  }
}

// CC runs each command in `bash -c 'source <snapshot> … eval '<command>' …'`.
const CC_WRAPPER = /\/shell-snapshots\/snapshot-[^ ]+.*?\beval '((?:[^']|'"'"')*)'/s;

// A CC wrapper shell is named after the job it started (its first child), else its own command.
function describe(pid, procs, procRoot) {
  let current = pid;
  let text = cmdline(procRoot, current);
  for (let depth = 0; depth < 4; depth++) {
    const wrapped = CC_WRAPPER.exec(text);
    if (!wrapped) break;
    const child = firstChild(procs, current);
    if (!child) { text = wrapped[1].replace(/'"'"'/g, "'"); break; }
    current = child;
    text = cmdline(procRoot, current);
  }
  return shorten(text);
}

function firstChild(procs, pid) {
  let first = null;
  for (const child of procs.get(pid)?.children || []) {
    const a = procs.get(child);
    const b = first && procs.get(first);
    if (!b || a.startTicks < b.startTicks || (a.startTicks === b.startTicks && Number(child) < Number(first))) first = child;
  }
  return first;
}

// /proc cmdlines hold expanded values (`--api-key "$KEY"` arrives as the key itself),
// so likely secrets are masked before the text leaves the machine.
const SECRET_WORD = '(?:api[-_]?key|access[-_]?key(?:[-_]?id)?|key|token|secret|password|passwd|pass|pwd|credentials?)';
// Best effort: masks the usual ways a secret appears in a command line. Only the display
// copy is masked; flag names that merely contain a word (--author, --tokenizer) are kept.
const SECRET_PATTERNS = [
  // HTTP headers: -H "Authorization: Bearer x", -H "X-Api-Key: x"
  [/((?:^|\s)(?:-H|--header)\s*["']?[\w-]*(?:key|token|secret|auth)[\w-]*:\s*)(?:(?:Bearer|Basic|token)\s+)?[^"'\s]+/gi, '$1***'],
  // --token x, --api-key=x, --secret-access-key x, --password x (the flag name ends in the word)
  [new RegExp(`((?:^|\\s)-{1,2}(?:[a-z0-9]+[-_])*${SECRET_WORD})(=|\\s+)(?!-)\\S+`, 'gi'), '$1$2***'],
  // TOKEN=x, OPENAI_API_KEY=x, db_pass=x, ?api_key=x&
  [new RegExp(`((?:^|[\\s;&|("'?])(?:[a-z0-9]+_)*${SECRET_WORD}=)[^\\s"'&]+`, 'gi'), '$1***'],
  // {"password": "x"}, also with shell-escaped quotes
  [/(\\?"[\w-]*(?:key|token|secret|password|passwd|pwd)\\?"\s*:\s*\\?")[^"\\]*/gi, '$1***'],
  // curl -u user:pass, sshpass -p x, mysql -px, redis-cli -a x
  [/((?:^|\s)(?:-u|--user)\s+[^\s:]+:)\S+/g, '$1***'],
  [/(\bsshpass\s+-p)\s*\S+/g, '$1 ***'],
  [/(\b(?:mysql\w*|mariadb\w*)\b[^|;&]*?\s-p)(?=\S)\S+/g, '$1***'],
  [/(\bredis-cli\b[^|;&]*?\s-a)\s+\S+/g, '$1 ***'],
  [/\b(Bearer|Basic)\s+[\w.~+/=-]+/gi, '$1 ***'],
  [/(\/\/)[^\s/@:]+:[^\s/@]+@/g, '$1***@'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '***'],
  [/\bsk-(?:ant|proj|svcacct)-[\w-]{20,}|\bsk-[A-Za-z0-9]{20,}|\b(?:ghp|gho|ghs|ghu|github_pat)_\w{20,}|\bxox[abprs]-[\w-]{10,}|\bglpat-[\w-]{20,}/g, '***'],
];

export function redactSecrets(text) {
  return SECRET_PATTERNS.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), text);
}

export function shorten(text) {
  const home = os.homedir();
  let out = redactSecrets(String(text || '').replace(/\s+/g, ' ').trim());
  if (home && home !== '/') out = out.split(home).join('~');
  return out.length > CMD_LIMIT ? out.slice(0, CMD_LIMIT - 1) + '…' : out;
}

// sessionId → signature last sent, so a job starting or exiting triggers one sync.
export const detachedSignatures = new Map();

// Bridge sync replaces SESS# rows whole, so every Claude root session post carries
// the current fields (absent = none).
export function withDetachedJobs(session, jobs = detachedJobsSnapshot()) {
  delete session.detachedJobs;
  delete session.detachedJobCount;
  if (session.parentSessionId) return session;
  return Object.assign(session, detachedJobFields(session.nativeSessionId || session.id, jobs));
}

export function rememberDetachedJobs(sessionId, fields) {
  const signature = detachedSignature(fields);
  if (signature) detachedSignatures.set(sessionId, signature);
  else detachedSignatures.delete(sessionId);
}

export function changedDetachedSessions(jobs = detachedJobsSnapshot()) {
  const changed = [];
  for (const sessionId of new Set([...jobs.keys(), ...detachedSignatures.keys()])) {
    if (detachedSignature(detachedJobFields(sessionId, jobs)) !== (detachedSignatures.get(sessionId) || '')) {
      changed.push(sessionId);
    }
  }
  return changed;
}
