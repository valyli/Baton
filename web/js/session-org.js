// Session groups + archive. The server keeps one org record per device + project
// (see server/src/session_org.py); this module caches it and decides where each Session shows.
const DAY_MS = 86400000;
const REACTIVATE_GRACE_MS = 60000;
// Same rules as server/src/session_org.py is_unread.
const UNREAD_WINDOW_MS = 14 * DAY_MS;
const UNREAD_GRACE_MS = 3000;
export const GROUP_COLORS = ['blue', 'green', 'purple', 'pink', 'cyan', 'red', 'gray'];
const STORE_PREFIX = 'apeek_session_org:';
const OPEN_PREFIX = 'apeek_session_org_open:';
export const AUTO_ARCHIVE_CHOICES = [0, 1, 2, 7, 14];
export const DEFAULT_AUTO_ARCHIVE_DAYS = 14;

const memory = new Map();
const writtenAt = new Map(); // key → writeCount when its last write returned
let writeCount = 0;

function orgKey(device, project) {
  return device + ':' + project;
}

function normalize(payload, previous) {
  return {
    groups: Array.isArray(payload.groups) ? payload.groups : [],
    marks: payload.marks && typeof payload.marks === 'object' ? payload.marks : {},
    autoArchiveDays: AUTO_ARCHIVE_CHOICES.includes(payload.autoArchiveDays)
      ? payload.autoArchiveDays
      : (previous ? previous.autoArchiveDays : DEFAULT_AUTO_ARCHIVE_DAYS),
    unreadSince: Number(payload.unreadSince) || (previous ? previous.unreadSince : 0),
    pinnedSessions: Array.isArray(payload.pinnedSessions) ? payload.pinnedSessions.filter(s => s && s.sessionId) : [],
    rev: Number(payload.rev) || 0,
    // Cached copies carry the skew measured when they arrived; payload.now is stale by then.
    skew: typeof payload.skew === 'number' ? payload.skew : (payload.now ? payload.now - Date.now() : 0),
  };
}

function remember(device, project, payload, startedAt) {
  const key = orgKey(device, project);
  const previous = peekSessionOrg(device, project);
  // A GET that started before a write returned may land after it; keep the newer revision.
  if (previous && startedAt < (writtenAt.get(key) || 0) && (Number(payload.rev) || 0) < previous.rev) return previous;
  const org = normalize(payload, previous);
  memory.set(key, org);
  try { localStorage.setItem(STORE_PREFIX + key, JSON.stringify({ ...payload, skew: org.skew })); } catch (e) {}
  return org;
}

export function peekSessionOrg(device, project) {
  const key = orgKey(device, project);
  if (memory.has(key)) return memory.get(key);
  try {
    const raw = localStorage.getItem(STORE_PREFIX + key);
    if (raw) {
      const org = normalize(JSON.parse(raw));
      memory.set(key, org);
      return org;
    }
  } catch (e) {}
  return null;
}

export async function fetchSessionOrg(device, project) {
  const startedAt = writeCount;
  return remember(device, project, await window.api('/api/bridge/session-org', { device, project }), startedAt);
}

export async function updateSessionOrg(device, project, op, extra) {
  const payload = await window.apiPost('/api/bridge/session-org', { device, project, op, ...extra });
  localStorage.removeItem('apeek_home_cache');
  const org = remember(device, project, payload, Infinity);
  writtenAt.set(orgKey(device, project), ++writeCount);
  return org;
}

// Unread dots: record the view locally first, so the dot goes before the write returns.
export function markSessionSeen(device, project, sessionId, lastActive) {
  const org = peekSessionOrg(device, project);
  if (org && org.unreadSince) {
    const mark = org.marks[sessionId] || (org.marks[sessionId] = {});
    mark.r = Math.max(mark.r || 0, orgNow(org), Date.parse(lastActive) || 0);
  }
  return updateSessionOrg(device, project, 'seen', { sessionIds: [sessionId] });
}

export function isUnread(org, session, now) {
  if (!org || !org.unreadSince || isActiveStatus(session.status)) return false;
  const last = Date.parse(session.lastActive) || 0;
  if (!last || now - last > UNREAD_WINDOW_MS) return false;
  const mark = org.marks[session.sessionId] || {};
  return last > Math.max(mark.r || 0, org.unreadSince) + UNREAD_GRACE_MS;
}

// Home rows come from the server; this hides a dot for a view whose write has not landed yet.
export function seenLocally(device, project, sessionId, lastActive) {
  const org = peekSessionOrg(device, project);
  const seen = org && org.marks[sessionId] && org.marks[sessionId].r;
  return !!seen && (Date.parse(lastActive) || 0) <= seen + UNREAD_GRACE_MS;
}

// Mirrors server default_color for groups saved before colours existed.
export function groupColor(group) {
  if (group && GROUP_COLORS.includes(group.color)) return group.color;
  let sum = 0;
  for (const ch of String(group ? group.id : '')) sum += ch.charCodeAt(0);
  return GROUP_COLORS[sum % GROUP_COLORS.length];
}

export function orgNow(org) {
  return Date.now() + (org ? org.skew : 0);
}

function isActiveStatus(status) {
  return status === 'running' || status === 'needs_input';
}

// Mirrors CC's VS Code plugin: an archive mark lapses once the Session is active again;
// inactive, ungrouped, unflagged, finished Sessions archive themselves after autoArchiveDays.
export function sessionPlacement(org, session, now) {
  const mark = (org && org.marks[session.sessionId]) || {};
  const groups = org ? org.groups : [];
  const group = mark.g && groups.some(g => g.id === mark.g) ? mark.g : '';
  const last = Date.parse(session.lastActive) || 0;
  let archived = false;
  let auto = false;
  if (!isActiveStatus(session.status)) {
    if (mark.a && !(last > mark.a + REACTIVATE_GRACE_MS)) {
      archived = true;
    } else if (!group && !mark.f && org && org.autoArchiveDays > 0
        && now - Math.max(last, mark.u || 0) > org.autoArchiveDays * DAY_MS) {
      archived = true;
      auto = true;
    }
  }
  return { group, archived, auto, explicit: archived && !auto };
}

// Follow up flag: { at, note } or null. The flag stays until removed, archived or not.
export function sessionFlag(org, sessionId) {
  const mark = org && org.marks[sessionId];
  return mark && mark.f ? { at: mark.f, note: mark.n || '' } : null;
}

function newestFirst(a, b) {
  if (a.lastActive !== b.lastActive) return a.lastActive < b.lastActive ? 1 : -1;
  return a.sessionId < b.sessionId ? 1 : -1;
}

// Loaded pages plus the org's pinned rows (grouped / unarchived Sessions on later pages).
export function mergedSessions(org, sessions) {
  const byId = new Map();
  for (const s of sessions) byId.set(s.sessionId, s);
  for (const s of (org ? org.pinnedSessions : [])) {
    if (!byId.has(s.sessionId)) byId.set(s.sessionId, s);
  }
  return [...byId.values()].sort(newestFirst);
}

export function sessionSections(org, sessions, now) {
  const groups = (org ? org.groups : []).map(g => ({ id: g.id, name: g.name, color: groupColor(g), sessions: [] }));
  const byGroup = new Map(groups.map(g => [g.id, g]));
  const ungrouped = [];
  const archived = [];
  for (const s of mergedSessions(org, sessions)) {
    const place = sessionPlacement(org, s, now);
    if (place.archived) archived.push(s);
    else if (place.group) byGroup.get(place.group).sessions.push(s);
    else ungrouped.push(s);
  }
  return { groups, ungrouped, archived };
}

// Session page ∧ / ∨: the rows the list shows, top to bottom; Archived and collapsed sections are skipped.
export function navigableSessions(org, sessions, now, isOpen) {
  const sections = org ? sessionSections(org, sessions, now) : null;
  if (!sections || (!sections.groups.length && !sections.archived.length)) return sessions;
  const rows = [];
  for (const g of sections.groups) if (isOpen('g:' + g.id)) rows.push(...g.sessions);
  if (!sections.groups.length || isOpen('ungrouped')) rows.push(...sections.ungrouped);
  return rows;
}

// Pages are newest first, so once the last loaded Session is past the auto-archive age every
// later page lands in a collapsed Archived section; loading them would only cost requests.
export function shouldPausePreload(org, sessions, archivedOpen, now) {
  if (archivedOpen || !org || !(org.autoArchiveDays > 0) || !sessions.length) return false;
  const last = Date.parse(sessions[sessions.length - 1].lastActive) || 0;
  return now - last > org.autoArchiveDays * DAY_MS;
}

function openState(device, project) {
  try { return JSON.parse(localStorage.getItem(OPEN_PREFIX + orgKey(device, project)) || '{}'); } catch (e) { return {}; }
}

// Groups and the main list start expanded, Archived collapsed.
export function isSectionOpen(device, project, section) {
  const stored = openState(device, project)[section];
  return typeof stored === 'boolean' ? stored : section !== 'archived';
}

export function setSectionOpen(device, project, section, open) {
  const next = openState(device, project);
  next[section] = open;
  try { localStorage.setItem(OPEN_PREFIX + orgKey(device, project), JSON.stringify(next)); } catch (e) {}
}

export function mountSessionOrgSettings(root = document.getElementById('sessionOrgSettings')) {
  if (!root || root.dataset.mounted) return;
  root.dataset.mounted = '1';
  const buttons = [...root.querySelectorAll('[data-auto-archive]')];
  const status = root.querySelector('[role="status"]');
  const show = days => {
    for (const b of buttons) b.setAttribute('aria-pressed', String(Number(b.dataset.autoArchive) === days));
  };
  let current = DEFAULT_AUTO_ARCHIVE_DAYS;
  show(current);
  window.api('/api/bridge/session-org-settings').then(r => { current = r.autoArchiveDays; show(current); }, () => {});
  for (const button of buttons) {
    button.addEventListener('click', async () => {
      const days = Number(button.dataset.autoArchive);
      const previous = current;
      current = days;
      show(days);
      if (status) status.textContent = '';
      try {
        await window.apiPost('/api/bridge/session-org-settings', { autoArchiveDays: days });
        memory.clear();
        for (let i = localStorage.length - 1; i >= 0; i--) {
          const key = localStorage.key(i);
          if (key && key.startsWith(STORE_PREFIX)) localStorage.removeItem(key);
        }
      } catch (e) {
        current = previous;
        show(previous);
        if (status) status.textContent = 'Could not save: ' + (e.message || 'network error');
      }
    });
  }
}

// Deleted Sessions: drop their marks locally too, so pinned rows do not bring them back.
export function forgetSessionOrgIds(device, project, ids) {
  const org = peekSessionOrg(device, project);
  if (!org) return;
  const gone = new Set(ids);
  org.pinnedSessions = org.pinnedSessions.filter(s => !gone.has(s.sessionId));
  for (const id of gone) delete org.marks[id];
  try { localStorage.removeItem(STORE_PREFIX + orgKey(device, project)); } catch (e) {}
}
