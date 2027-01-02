// Search what was said across this device's sessions (session-search-index.mjs).
// The index lives in a worker so reading transcripts never stalls the Bridge; the
// worker stops after a while without searches and picks up from disk next time.
import path from 'path';
import { Worker } from 'node:worker_threads';
import { BRIDGE_HOME } from './config.mjs';
import { listFrames } from './project/ws-frames.mjs';

const IDLE_MS = 10 * 60_000;
const MAX_QUERY_CHARS = 200;

let worker = null;
let indexing = false;
let idleTimer = null;
let sequence = 0;
const pending = new Map();
let workerOptions = { dir: path.join(BRIDGE_HOME, 'search-index') };

export function setSessionSearchOptionsForTest(options) {
  stopSessionSearch();
  workerOptions = options;
}

export function stopSessionSearch() {
  clearTimeout(idleTimer);
  idleTimer = null;
  const current = worker;
  worker = null;
  for (const request of pending.values()) request.reject(new Error('Session search stopped.'));
  pending.clear();
  return current ? current.terminate() : Promise.resolve();
}

function idleLater() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (pending.size || indexing) idleLater();
    else stopSessionSearch();
  }, IDLE_MS);
  idleTimer.unref?.();
}

function ensureWorker() {
  if (worker) return worker;
  const current = worker = new Worker(new URL('./session-search-worker.mjs', import.meta.url), {
    workerData: workerOptions,
    // Most of a large index is plain text; stay well clear of the machine's memory.
    resourceLimits: { maxOldGenerationSizeMb: 1536 },
  });
  const fail = error => {
    if (worker !== current) return;
    worker = null;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  };
  current.on('error', fail);
  current.on('exit', () => fail(new Error('Session search stopped.')));
  current.on('message', ({ id, result, error, idle }) => {
    if (idle) { indexing = false; return; }
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    if (error) request.reject(new Error(error));
    else request.resolve(result);
  });
  current.unref();
  return current;
}

function call(type, query) {
  const target = ensureWorker();
  indexing = true;
  idleLater();
  return new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    target.postMessage({ id, type, query });
  });
}

// Build the index in the background so the first search does not wait for it.
export function warmSessionSearch() {
  return call('warm').catch(error => {
    console.warn(`[search] index warm-up failed: ${error.message}`);
  });
}

export function searchSessions(query) {
  return call('search', query);
}

export async function handleSessionSearch(message, { send }) {
  const envelope = {
    action: 'session_search',
    requestId: message.requestId,
    replyConnectionId: message.replyConnectionId,
  };
  const query = typeof message.query === 'string' ? message.query.slice(0, MAX_QUERY_CHARS) : '';
  const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
  try {
    const result = await searchSessions({ query, role: message.role, sessionId });
    const head = { ...envelope, ok: true, ...(result.indexing ? { indexing: result.indexing } : {}) };
    const frames = sessionId
      ? listFrames({ ...head, sessionId }, 'hits', result.hits)
      : listFrames({ ...head, total: result.total }, 'sessions', result.sessions);
    for (const frame of frames) send(frame);
  } catch (error) {
    send({ ...envelope, ok: false, error: error.message });
  }
}
