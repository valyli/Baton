import fs from 'fs';
import os from 'os';
import path from 'path';
import { CLAUDE_PROJECTS } from './config.mjs';
import { liveSessionPids } from './background-tasks.mjs';

const CLAUDE_SESSIONS = path.join(path.dirname(CLAUDE_PROJECTS), 'sessions');
const SESSION_ENV = 'CLAUDE_CODE_SESSION_ID=';
export const DETACHED_JOB_LIMIT = 5;
const CMD_LIMIT = 160;
const CACHE_MS = 5_000;
const CLK_TCK = 100;

// A command an agent detached (nohup/setsid/disown) is reparented away from its
// CC process, so Background cannot see it. CC sets CLAUDE_CODE_SESSION_ID on every
// command it runs and the variable survives detaching: a process carrying it that
// is not under a live CC process is that session's detached job. Only the topmost
// such process counts (its children carry the variable too). Linux only.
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
      if (live.has(ppid) || parent?.sessionId) { skip = true; break; }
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

function readProcesses(procRoot) {
  const procs = new Map();
  let entries;
  try { entries = fs.readdirSync(procRoot); } catch { return procs; }
  for (const pid of entries) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const stat = fs.readFileSync(path.join(procRoot, pid, 'stat'), 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      let sessionId = '';
      try {
        const entry = fs.readFileSync(path.join(procRoot, pid, 'environ'), 'latin1')
          .split('\0').find((item) => item.startsWith(SESSION_ENV));
        sessionId = entry ? entry.slice(SESSION_ENV.length) : '';
      } catch {}
      procs.set(pid, { ppid: fields[1], startTicks: Number(fields[19]) || 0, sessionId, children: [] });
    } catch {}
  }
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
const CC_WRAPPER = /\/shell-snapshots\/snapshot-[^ ]+.*\beval '((?:[^']|'"'"')*)'/s;

// A CC wrapper shell is named after the job it started (its first child), else its own command.
function describe(pid, procs, procRoot) {
  let current = pid;
  let text = cmdline(procRoot, current);
  for (let depth = 0; depth < 4; depth++) {
    const wrapped = CC_WRAPPER.exec(text);
    if (!wrapped) break;
    const child = procs.get(current)?.children[0];
    if (!child) { text = wrapped[1].replace(/'"'"'/g, "'"); break; }
    current = child;
    text = cmdline(procRoot, current);
  }
  return shorten(text);
}

export function shorten(text) {
  const home = os.homedir();
  let out = String(text || '').replace(/\s+/g, ' ').trim();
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
