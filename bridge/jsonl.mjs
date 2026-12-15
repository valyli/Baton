import fs from 'fs';
import { StringDecoder } from 'string_decoder';

const DEFAULT_CHUNK_SIZE = 64 * 1024;

export function scanJsonlLines(filePath, onLine, options = {}) {
  const chunkSize = options.chunkSize || DEFAULT_CHUNK_SIZE;
  const buffer = Buffer.allocUnsafe(chunkSize);
  const decoder = new StringDecoder('utf8');
  const fd = fs.openSync(filePath, 'r');
  let pending = [];
  let lineNumber = 0;

  try {
    while (true) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      const text = decoder.write(buffer.subarray(0, bytesRead));
      let start = 0;
      let newline;
      while ((newline = text.indexOf('\n', start)) !== -1) {
        pending.push(text.slice(start, newline));
        let line = pending.length === 1 ? pending[0] : pending.join('');
        if (line.endsWith('\r')) line = line.slice(0, -1);
        onLine(line, lineNumber++, true);
        pending = [];
        start = newline + 1;
      }
      if (start < text.length) pending.push(text.slice(start));
    }

    const tail = decoder.end();
    if (tail) pending.push(tail);
    if (pending.length > 0) {
      let line = pending.length === 1 ? pending[0] : pending.join('');
      if (line.endsWith('\r')) line = line.slice(0, -1);
      onLine(line, lineNumber++, false);
    }
    return lineNumber;
  } finally {
    fs.closeSync(fd);
  }
}

// CC appends one JSON record per line. A write cut short (disk full, crash) leaves a line
// that never parses, and CC's next append lands on the same line. Only a line without its
// newline can still be mid-write: `complete` lines that fail are skipped, keeping the whole
// record appended after the cut-off part.
export function parseJsonlLine(line, complete) {
  try { return { record: JSON.parse(line) }; } catch {}
  if (!complete) return { incomplete: true };
  return { record: recoverAppendedRecord(line), corrupt: true };
}

export function logCorruptLine(sessionId, index, recovered) {
  console.warn(`[sync] ${String(sessionId).slice(0, 8)}: line ${index + 1} was cut off mid-write, skipped`
    + (recovered ? ' (kept the record appended after it)' : ''));
}

const MAX_RECOVERY_TRIES = 2000;

// Rightmost first: a suffix starting inside the appended record still has that record's
// closing braces after it and fails, so the first suffix that parses is the record itself.
function recoverAppendedRecord(line) {
  let from = line.length;
  for (let tries = 0; tries < MAX_RECOVERY_TRIES; tries++) {
    const start = line.lastIndexOf('{"', from - 1);
    if (start <= 0) return null;
    try {
      const record = JSON.parse(line.slice(start));
      // CC's own records carry a sessionId or uuid; a nested block ({"type":"text"…}) does not.
      return record && typeof record === 'object' && typeof record.type === 'string'
        && (typeof record.sessionId === 'string' || typeof record.uuid === 'string') ? record : null;
    } catch {}
    from = start;
  }
  return null;
}

const SDK_ENTRYPOINT = Buffer.from('"entrypoint":"sdk-cli"');
const CLI_ENTRYPOINT = Buffer.from('"entrypoint":"cli"    ');
const RESUME_HEAD_BYTES = 64 * 1024;

// CC's /resume picker hides a session whose first head `entrypoint` is sdk-cli.
// Rewrite that one value in place at equal length; CC's O_APPEND writes are unaffected.
export function exposeToResumePicker(filePath) {
  const fd = fs.openSync(filePath, 'r+');
  try {
    const head = Buffer.alloc(RESUME_HEAD_BYTES);
    const bytesRead = fs.readSync(fd, head, 0, head.length, 0);
    const offset = head.subarray(0, bytesRead).indexOf('"entrypoint":"');
    if (offset < 0 || head.indexOf(SDK_ENTRYPOINT, offset) !== offset) return false;
    fs.writeSync(fd, CLI_ENTRYPOINT, 0, CLI_ENTRYPOINT.length, offset);
    return true;
  } finally {
    fs.closeSync(fd);
  }
}
