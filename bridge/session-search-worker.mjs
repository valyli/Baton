import { parentPort, workerData } from 'node:worker_threads';
import { createSessionSearchIndex } from './session-search-index.mjs';

const SLICE_MS = 50;
const SEARCH_BUDGET_MS = 1500;
const RESCAN_MS = 1000;
const SAVE_MS = 5000;

const index = createSessionSearchIndex(workerData);
index.load();
let scannedAt = 0;
let savedAt = Date.now();
let timer = null;

function rescan() {
  index.scan();
  scannedAt = Date.now();
}

// Index in short slices so searches that arrive meanwhile are answered from what is ready.
function background() {
  timer = null;
  const done = index.work(SLICE_MS);
  if (done || Date.now() - savedAt > SAVE_MS) { index.save(); savedAt = Date.now(); }
  if (!done) timer = setTimeout(background, 0);
  else parentPort.postMessage({ idle: true });
}

function keepIndexing() {
  if (!timer) timer = setTimeout(background, 0);
}

parentPort.on('message', ({ id, type, query }) => {
  try {
    if (type === 'warm') {
      rescan();
      keepIndexing();
      parentPort.postMessage({ id, result: index.progress() });
      return;
    }
    // New messages and sessions since the last look, newest first, then the answer.
    if (Date.now() - scannedAt > RESCAN_MS) rescan();
    index.work(SEARCH_BUDGET_MS);
    keepIndexing();
    parentPort.postMessage({ id, result: index.search(query) });
  } catch (error) {
    parentPort.postMessage({ id, error: error.message });
  }
});
