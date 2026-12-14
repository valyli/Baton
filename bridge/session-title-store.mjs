import fs from 'fs';
import path from 'path';
import { BRIDGE_HOME } from './config.mjs';

// Titles Baton generated for CC sessions that have none. Kept here, never in the
// CC transcript, so Baton cannot race a running CC writing the same file.
let storePath = path.join(BRIDGE_HOME, 'session-titles.json');
let titles = null;

function load() {
  if (titles) return titles;
  try {
    titles = new Map(Object.entries(JSON.parse(fs.readFileSync(storePath, 'utf-8')).titles || {}));
  } catch {
    titles = new Map();
  }
  return titles;
}

export function getAutoTitle(sessionId) {
  return load().get(sessionId)?.title || '';
}

export function setAutoTitle(sessionId, title) {
  load().set(sessionId, { title, at: new Date().toISOString() });
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  const tmp = `${storePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ titles: Object.fromEntries(titles) }), { mode: 0o600 });
  fs.renameSync(tmp, storePath);
}

export function setTitleStorePathForTest(filePath) {
  storePath = filePath;
  titles = null;
}
