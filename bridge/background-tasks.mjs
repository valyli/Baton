import fs from 'fs';
import path from 'path';
import { CLAUDE_PROJECTS } from './config.mjs';

const CLAUDE_SESSIONS = path.join(path.dirname(CLAUDE_PROJECTS), 'sessions');
// A background Bash/Monitor task is a child shell writing its output to
// <tmp>/claude-<uid>/<cwd>/<sessionId>/tasks/<taskId>.output.
const TASK_OUTPUT = /\/tasks\/([A-Za-z0-9_-]+)\.output$/;

// CC ends its turn (idle) while a background task keeps running and resumes the
// session with a <task-notification> when it finishes. Count the tasks still held
// open by descendants of the live CC process, so an idle session that is still
// waiting on work is not shown as done. Only Linux exposes this via /proc;
// elsewhere the count is 0 and status is unchanged.
export function countBackgroundTasks(sessionId, options = {}) {
  if (!sessionId) return 0;
  return liveBackgroundTasks({ ...options, sessionId }).get(sessionId) || 0;
}

// sessionId → pending task count for every live CC session (or just options.sessionId).
export function liveBackgroundTasks(options = {}) {
  const counts = new Map();
  const procRoot = options.procRoot || '/proc';
  if (!options.procRoot && process.platform !== 'linux') return counts;
  const tasks = new Map();
  for (const { pid, sessionId } of liveSessionPids(options.sessionsDir || CLAUDE_SESSIONS, procRoot, options.sessionId)) {
    if (!tasks.has(sessionId)) tasks.set(sessionId, new Set());
    for (const child of descendantPids(pid, procRoot)) {
      for (const taskId of heldTaskOutputs(child, procRoot)) tasks.get(sessionId).add(taskId);
    }
  }
  for (const [sessionId, ids] of tasks) if (ids.size) counts.set(sessionId, ids.size);
  return counts;
}

// ~/.claude/sessions/<pid>.json of still-running CC processes (same process start).
export function liveSessionPids(dir, procRoot, onlySessionId) {
  const live = [];
  let files;
  try { files = fs.readdirSync(dir); } catch { return live; }
  for (const file of files) {
    const pid = /^(\d+)\.json$/.exec(file)?.[1];
    if (!pid) continue;
    try {
      const record = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      if (!record.sessionId || (onlySessionId && record.sessionId !== onlySessionId)) continue;
      const start = processStartTime(pid, procRoot);
      if (record.procStart !== undefined && start !== String(record.procStart)) continue;
      live.push({ pid, sessionId: record.sessionId });
    } catch {}
  }
  return live;
}

// Field 22 of /proc/<pid>/stat; the comm field before it may contain spaces.
function processStartTime(pid, procRoot) {
  const stat = fs.readFileSync(path.join(procRoot, pid, 'stat'), 'utf8');
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
}

// Children only, not the CC process itself. A task orphaned by a killed CC is
// reparented away and no longer counts.
export function descendantPids(pid, procRoot = '/proc') {
  const found = [];
  const queue = [String(pid)];
  const seen = new Set(queue);
  while (queue.length) {
    const current = queue.shift();
    let threads;
    try { threads = fs.readdirSync(path.join(procRoot, current, 'task')); } catch { continue; }
    for (const tid of threads) {
      let children;
      try { children = fs.readFileSync(path.join(procRoot, current, 'task', tid, 'children'), 'utf8'); } catch { continue; }
      for (const child of children.trim().split(/\s+/)) {
        if (!child || seen.has(child)) continue;
        seen.add(child);
        found.push(child);
        queue.push(child);
      }
    }
  }
  return found;
}

function heldTaskOutputs(pid, procRoot) {
  const ids = new Set();
  const fdDir = path.join(procRoot, pid, 'fd');
  let fds;
  try { fds = fs.readdirSync(fdDir); } catch { return ids; }
  for (const fd of fds) {
    let target;
    try { target = fs.readlinkSync(path.join(fdDir, fd)); } catch { continue; }
    const taskId = TASK_OUTPUT.exec(target)?.[1];
    if (taskId) ids.add(taskId);
  }
  return ids;
}

// A task's process exits a moment before CC starts the turn that reports it;
// keep the session Background that long so it does not flash Done (and alert) twice.
export const BACKGROUND_GRACE_MS = 10_000;
const lastSeen = new Map(); // sessionId → { backgroundTasks, at } of the last scan that found tasks

// Promote an idle session with pending background tasks to running; the count
// lets the app show it as Background rather than an active turn. A runningInfo
// from getRunningInfo() caches one scan for a batch of sessions.
export function withBackgroundTasks(status, sessionId, runningInfo = null, now = Date.now()) {
  if (status !== 'completed') {
    lastSeen.delete(sessionId); // a turn (or a question) has started; its own end decides
    return { status, backgroundTasks: 0 };
  }
  const backgroundTasks = runningInfo
    ? (runningInfo.backgroundTasks ??= liveBackgroundTasks()).get(sessionId) || 0
    : countBackgroundTasks(sessionId);
  if (backgroundTasks > 0) {
    lastSeen.set(sessionId, { backgroundTasks, at: now });
    return { status: 'running', backgroundTasks };
  }
  const recent = lastSeen.get(sessionId);
  if (recent && now - recent.at < BACKGROUND_GRACE_MS) {
    return { status: 'running', backgroundTasks: recent.backgroundTasks };
  }
  lastSeen.delete(sessionId);
  return { status, backgroundTasks: 0 };
}
