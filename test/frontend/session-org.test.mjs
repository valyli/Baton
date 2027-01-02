import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://baton.test/setup.html' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.localStorage = dom.window.localStorage;

const org = await import('../../web/js/session-org.js');

const DAY = 86400000;
const NOW = Date.UTC(2026, 11, 10);

function session(id, daysAgo, extra = {}) {
  return {
    sessionId: id,
    lastActive: new Date(NOW - daysAgo * DAY).toISOString(),
    status: 'completed',
    ...extra,
  };
}

function orgOf(fields = {}) {
  return { groups: [], marks: {}, autoArchiveDays: 14, pinnedSessions: [], skew: 0, ...fields };
}

test('explicit archive holds until the Session is active again', () => {
  const s = session('a', 3);
  const archivedAt = NOW - DAY;
  const o = orgOf({ marks: { a: { a: archivedAt } } });
  assert.deepEqual(org.sessionPlacement(o, s, NOW), { group: '', archived: true, auto: false, explicit: true });

  const resumed = session('a', 0, { lastActive: new Date(archivedAt + 120000).toISOString() });
  assert.equal(org.sessionPlacement(o, resumed, NOW).archived, false);

  assert.equal(org.sessionPlacement(o, { ...s, status: 'running' }, NOW).archived, false);
  assert.equal(org.sessionPlacement(o, { ...s, status: 'needs_input' }, NOW).archived, false);
});

test('auto-archive skips grouped, active and recently unarchived Sessions', () => {
  const o = orgOf({
    groups: [{ id: 'g1', name: 'Work' }],
    marks: { grouped: { g: 'g1' }, back: { u: NOW - 2 * DAY } },
  });
  assert.equal(org.sessionPlacement(o, session('old', 20), NOW).auto, true);
  assert.equal(org.sessionPlacement(o, session('fresh', 3), NOW).archived, false);
  assert.equal(org.sessionPlacement(o, session('grouped', 20), NOW).archived, false);
  assert.equal(org.sessionPlacement(o, session('grouped', 20), NOW).group, 'g1');
  assert.equal(org.sessionPlacement(o, session('back', 20), NOW).archived, false);
  assert.equal(org.sessionPlacement(o, session('old', 20, { status: 'running' }), NOW).archived, false);
  assert.equal(org.sessionPlacement({ ...o, autoArchiveDays: 0 }, session('old', 400), NOW).archived, false);
});

test('a flagged Session never auto-archives but can still be archived explicitly', () => {
  const old = session('old', 40);
  const flagged = orgOf({ marks: { old: { f: NOW - 30 * DAY, n: 'Come back' } } });
  assert.equal(org.sessionPlacement(flagged, old, NOW).archived, false);
  assert.deepEqual(org.sessionFlag(flagged, 'old'), { at: NOW - 30 * DAY, note: 'Come back' });
  assert.equal(org.sessionFlag(flagged, 'other'), null);
  assert.equal(org.sessionFlag(null, 'old'), null);
  const both = orgOf({ marks: { old: { f: NOW - DAY, a: NOW - DAY } } });
  assert.equal(org.sessionPlacement(both, old, NOW).explicit, true);
  assert.deepEqual(org.sessionFlag(both, 'old'), { at: NOW - DAY, note: '' });
});

test('a mark naming a deleted group falls back to the main list', () => {
  const o = orgOf({ marks: { a: { g: 'gone' } } });
  assert.equal(org.sessionPlacement(o, session('a', 1), NOW).group, '');
});

test('sections merge pinned rows from later pages, newest first, without duplicates', () => {
  const o = orgOf({
    groups: [{ id: 'g1', name: 'Release' }, { id: 'g2', name: 'Empty' }],
    marks: { b: { g: 'g1' }, far: { g: 'g1' }, c: { a: NOW - 1000 } },
    pinnedSessions: [session('far', 40), session('b', 2)],
  });
  const loaded = [session('a', 1), session('b', 2), session('c', 3), session('d', 30)];
  const sections = org.sessionSections(o, loaded, NOW);
  assert.deepEqual(sections.groups.map(g => [g.name, g.sessions.map(s => s.sessionId)]), [
    ['Release', ['b', 'far']],
    ['Empty', []],
  ]);
  assert.deepEqual(sections.ungrouped.map(s => s.sessionId), ['a']);
  assert.deepEqual(sections.archived.map(s => s.sessionId), ['c', 'd']);
});

test('preloading pauses only while Archived is collapsed and the tail is past the cutoff', () => {
  const o = orgOf();
  const recent = [session('a', 1), session('b', 5)];
  const reachesOld = [...recent, session('c', 15)];
  assert.equal(org.shouldPausePreload(o, recent, false, NOW), false);
  assert.equal(org.shouldPausePreload(o, reachesOld, false, NOW), true);
  assert.equal(org.shouldPausePreload(o, reachesOld, true, NOW), false);
  assert.equal(org.shouldPausePreload({ ...o, autoArchiveDays: 0 }, reachesOld, false, NOW), false);
  assert.equal(org.shouldPausePreload(null, reachesOld, false, NOW), false);
});

test('section open state defaults to collapsed Archived and persists per project', () => {
  assert.equal(org.isSectionOpen('D', 'P', 'archived'), false);
  assert.equal(org.isSectionOpen('D', 'P', 'g:x'), true);
  org.setSectionOpen('D', 'P', 'archived', true);
  org.setSectionOpen('D', 'P', 'g:x', false);
  assert.equal(org.isSectionOpen('D', 'P', 'archived'), true);
  assert.equal(org.isSectionOpen('D', 'P', 'g:x'), false);
  assert.equal(org.isSectionOpen('D', 'Q', 'archived'), false);
});

test('fetch and update cache the org, correct clock skew and drop the home cache', async () => {
  const posts = [];
  window.api = async (path, params) => {
    assert.equal(path, '/api/bridge/session-org');
    assert.deepEqual(params, { device: 'D', project: 'P' });
    return { groups: [], marks: {}, autoArchiveDays: 7, pinnedSessions: [{ sessionId: 'x' }, null], now: Date.now() + 5000 };
  };
  window.apiPost = async (path, body) => {
    posts.push({ path, body });
    return { groups: [{ id: 'g', name: 'N' }], marks: { s1: { g: 'g' } }, autoArchiveDays: 7, pinnedSessions: [] };
  };
  const fetched = await org.fetchSessionOrg('D', 'P');
  assert.equal(fetched.autoArchiveDays, 7);
  assert.deepEqual(fetched.pinnedSessions, [{ sessionId: 'x' }]);
  assert.ok(org.orgNow(fetched) - Date.now() > 4000);
  assert.equal(org.peekSessionOrg('D', 'P'), fetched);

  localStorage.setItem('apeek_home_cache', '{}');
  const updated = await org.updateSessionOrg('D', 'P', 'move', { groupId: 'g', sessionIds: ['s1'] });
  assert.deepEqual(posts, [{ path: '/api/bridge/session-org', body: { device: 'D', project: 'P', op: 'move', groupId: 'g', sessionIds: ['s1'] } }]);
  assert.equal(updated.groups[0].name, 'N');
  assert.equal(localStorage.getItem('apeek_home_cache'), null);

  org.forgetSessionOrgIds('D', 'P', ['s1']);
  assert.deepEqual(org.peekSessionOrg('D', 'P').marks, {});
});

test('a read that started before a write cannot undo it, and cached skew stays put', async () => {
  let release;
  window.api = () => new Promise(resolve => { release = resolve; });
  window.apiPost = async () => ({ groups: [], marks: { s: { u: 1 } }, rev: 4, autoArchiveDays: 14, pinnedSessions: [] });
  const reading = org.fetchSessionOrg('D', 'R');
  await org.updateSessionOrg('D', 'R', 'unarchive', { sessionIds: ['s'] });
  release({ groups: [], marks: { s: { a: 1 } }, rev: 3, autoArchiveDays: 14, pinnedSessions: [], now: Date.now() });
  assert.deepEqual((await reading).marks, { s: { u: 1 } });

  // A later read is trusted even with a lower rev (the record may have been recreated).
  window.api = async () => ({ groups: [], marks: {}, rev: 1, autoArchiveDays: 14, pinnedSessions: [], now: Date.now() + 60000 });
  assert.equal((await org.fetchSessionOrg('D', 'R')).rev, 1);

  const stored = JSON.parse(localStorage.getItem('apeek_session_org:D:R'));
  stored.now -= 3 * DAY; // what an old cache looks like
  localStorage.setItem('apeek_session_org:D:S', JSON.stringify(stored));
  assert.ok(Math.abs(org.orgNow(org.peekSessionOrg('D', 'S')) - (Date.now() + 60000)) < 1000);
});

test('settings buttons reflect the server value and roll back a failed save', async () => {
  document.body.innerHTML = '<div id="sessionOrgSettings">'
    + [0, 1, 2, 7, 14].map(d => `<button data-auto-archive="${d}"></button>`).join('')
    + '<p role="status"></p></div>';
  let fail = false;
  const saved = [];
  window.api = async () => ({ autoArchiveDays: 2 });
  window.apiPost = async (path, body) => {
    if (fail) throw new Error('offline');
    saved.push(body);
    return body;
  };
  localStorage.setItem('apeek_session_org:D:P', '{}');
  org.mountSessionOrgSettings();
  await new Promise(resolve => setTimeout(resolve, 0));
  const pressed = () => [...document.querySelectorAll('[aria-pressed="true"]')].map(b => b.dataset.autoArchive);
  assert.deepEqual(pressed(), ['2']);

  document.querySelector('[data-auto-archive="0"]').click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(saved, [{ autoArchiveDays: 0 }]);
  assert.deepEqual(pressed(), ['0']);
  assert.equal(localStorage.getItem('apeek_session_org:D:P'), null);

  fail = true;
  document.querySelector('[data-auto-archive="7"]').click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(pressed(), ['0']);
  assert.match(document.querySelector('[role="status"]').textContent, /offline/);
});

test('group colours: saved colour wins, older groups get the same colour as the server', () => {
  assert.equal(org.groupColor({ id: 'g1', color: 'pink' }), 'pink');
  // server default_color: sum of char codes % 7 → 'g1' = 152 % 7 = 5 → red
  assert.equal(org.groupColor({ id: 'g1' }), 'red');
  assert.equal(org.groupColor({ id: 'g1', color: 'orange' }), 'red');
  const sections = org.sessionSections(orgOf({ groups: [{ id: 'g1', name: 'A' }, { id: 'g2', name: 'B', color: 'cyan' }] }), [], NOW);
  assert.deepEqual(sections.groups.map(g => g.color), ['red', 'cyan']);
});

test('unread: finished after the last view and after unreadSince, within 14 days, not while active', () => {
  const o = orgOf({ unreadSince: NOW - 5 * DAY, marks: { seen: { r: NOW - DAY }, late: { r: NOW - DAY } } });
  assert.equal(org.isUnread(o, session('new', 1), NOW), true);
  assert.equal(org.isUnread(o, session('new', 1, { status: 'running' }), NOW), false);
  assert.equal(org.isUnread(o, session('new', 1, { status: 'needs_input' }), NOW), false);
  assert.equal(org.isUnread(o, session('old', 6), NOW), false, 'finished before unread dots existed');
  assert.equal(org.isUnread(o, session('seen', 1), NOW), false, 'seen at the same moment');
  const within = new Date(NOW - DAY + 2000).toISOString();
  assert.equal(org.isUnread(o, session('seen', 0, { lastActive: within }), NOW), false, 'within the clock grace');
  assert.equal(org.isUnread(o, session('late', 0.5), NOW), true, 'active again after the view');
  assert.equal(org.isUnread({ ...o, unreadSince: NOW - 30 * DAY }, session('x', 15), NOW), false, 'past the window');
  assert.equal(org.isUnread(orgOf(), session('new', 1), NOW), false, 'no unreadSince yet');
  assert.equal(org.isUnread(null, session('new', 1), NOW), false);
});

test('∧ / ∨ order follows the visible list: groups in order, then the main list; collapsed and Archived skipped', () => {
  const o = orgOf({
    groups: [{ id: 'g2', name: 'Second' }, { id: 'g1', name: 'First' }, { id: 'g3', name: 'Shut' }],
    marks: { a: { g: 'g1' }, b: { g: 'g2' }, c: { g: 'g3' }, z: { a: NOW } },
  });
  const rows = [session('a', 1), session('b', 2), session('c', 3), session('m', 4), session('n', 5), session('z', 6), session('old', 30)];
  const open = { 'g:g3': false };
  const isOpen = key => open[key] !== false;
  assert.deepEqual(org.navigableSessions(o, rows, NOW, isOpen).map(s => s.sessionId), ['b', 'a', 'm', 'n']);
  open.ungrouped = false;
  assert.deepEqual(org.navigableSessions(o, rows, NOW, isOpen).map(s => s.sessionId), ['b', 'a']);
  const flat = [session('p', 1), session('q', 2)];
  assert.equal(org.navigableSessions(orgOf({ autoArchiveDays: 0 }), flat, NOW, () => false), flat);
  assert.equal(org.navigableSessions(null, flat, NOW, () => false), flat);
});

test('marking seen clears the dot at once and syncs through the server', async () => {
  const posts = [];
  window.api = async () => ({ groups: [], marks: {}, autoArchiveDays: 14, unreadSince: 1000, pinnedSessions: [], now: Date.now() });
  let finish;
  window.apiPost = (path, body) => {
    posts.push(body);
    return new Promise(resolve => { finish = () => resolve({ groups: [], marks: { s: { r: Date.now() } }, autoArchiveDays: 14, unreadSince: 1000, pinnedSessions: [] }); });
  };
  const o = await org.fetchSessionOrg('D', 'Seen');
  const s = { sessionId: 's', status: 'completed', lastActive: new Date(Date.now() - 60000).toISOString() };
  assert.equal(org.isUnread(o, s, Date.now()), true);
  assert.equal(org.seenLocally('D', 'Seen', 's', s.lastActive), false);
  const write = org.markSessionSeen('D', 'Seen', 's', s.lastActive);
  assert.equal(org.isUnread(org.peekSessionOrg('D', 'Seen'), s, Date.now()), false);
  assert.equal(org.seenLocally('D', 'Seen', 's', s.lastActive), true);
  assert.deepEqual(posts, [{ device: 'D', project: 'Seen', op: 'seen', sessionIds: ['s'] }]);
  finish();
  const saved = await write;
  assert.equal(saved.unreadSince, 1000);
});
