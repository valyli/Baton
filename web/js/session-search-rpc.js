// One search goes to every online Bridge (bridge/session-search.mjs); the server first says
// which devices it went to, then each device answers for itself in one or more frames.
import { requestUuid } from './ws-rpc.js';

const REPLY_TIMEOUT_MS = 15_000;
const requests = new Map();

export function searchTokens(query) {
  return [...new Set(String(query || '').toLowerCase().split(/\s+/).filter(Boolean))];
}

export function tokenPattern(query) {
  const tokens = searchTokens(query).sort((a, b) => b.length - a.length);
  if (!tokens.length) return null;
  return new RegExp(tokens.map(token => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'giu');
}

// `onUpdate(request, final)` runs after every device that answers and once at the end.
export function sendSessionSearch(payload, onUpdate) {
  const request = {
    id: requestUuid(),
    devices: null,
    replies: new Map(),
    error: '',
    done: false,
    timedOut: false,
    onUpdate,
    timer: 0,
  };
  requests.set(request.id, request);
  request.timer = setTimeout(() => finish(request, true), REPLY_TIMEOUT_MS);
  const send = () => window.wsSendReliable({ action: 'session_search', requestId: request.id, ...payload });
  // ws.js comes with the viewer libraries, which may still be loading right after a cold start.
  if (window.wsSendReliable) send();
  else void window.loadViewerLibs().then(() => { if (!request.done) send(); }, () => {});
  return request;
}

export function cancelSessionSearch(request) {
  if (!request || request.done) return;
  request.done = true;
  clearTimeout(request.timer);
  requests.delete(request.id);
}

function finish(request, timedOut) {
  if (request.done) return;
  request.done = true;
  request.timedOut = timedOut;
  clearTimeout(request.timer);
  requests.delete(request.id);
  request.onUpdate(request, true);
}

function replyFor(request, device) {
  let reply = request.replies.get(device);
  if (!reply) {
    reply = { frames: new Map(), done: false, error: '', items: [], total: 0, indexing: null };
    request.replies.set(device, reply);
  }
  return reply;
}

export function handleSessionSearchMessage(message) {
  const request = requests.get(message.requestId);
  if (!request) return false;
  if (message.dispatch) {
    request.devices = Array.isArray(message.devices) ? message.devices : [];
  } else if (!message.device) {
    request.error = message.error || 'Search failed.';
  } else {
    const reply = replyFor(request, message.device);
    if (message.ok === false) {
      reply.error = message.error || 'Search failed.';
      reply.outdated = message.outdated === true;
      reply.done = true;
    } else if (Number.isInteger(message.sequence) && Number.isInteger(message.chunkCount)) {
      reply.frames.set(message.sequence, message);
      if (reply.frames.size >= message.chunkCount) {
        const frames = [...reply.frames.values()].sort((a, b) => a.sequence - b.sequence);
        reply.items = frames.flatMap(frame => frame.sessions || frame.hits || []);
        reply.total = frames[0].total || 0;
        reply.indexing = frames[0].indexing || null;
        reply.done = true;
      }
    }
  }
  const answered = request.devices
    && request.devices.every(device => request.replies.get(device)?.done);
  if (request.error || answered) finish(request, false);
  else request.onUpdate(request, false);
  return true;
}

window.handleSessionSearchMessage = handleSessionSearchMessage;
