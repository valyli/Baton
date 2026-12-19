import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><body></body>');
globalThis.window = dom.window;
globalThis.document = dom.window.document;

globalThis.renderAssistantText = (text) => `<p>${text}</p>`;
globalThis.renderThinking = () => '';
globalThis.renderToolNode = () => '';
globalThis.renderSystemEvent = () => '';

await import('../../web/js/components/message.js');
for (const name of [
  'renderUserBubble',
  'renderSummary',
  'renderInterrupt',
  'isInterruptMsg',
  'isToolResultOnly',
  'isLocalCommandStdout',
  'renderLocalCommandStdout',
]) {
  globalThis[name] = window[name];
}
await import('../../web/js/render.js');

test('a Claude compaction summary stored as a user row renders as "Context compacted", not a user bubble', () => {
  const root = document.createElement('div');
  root.innerHTML = window.renderMessages([
    { uuid: 'u1', type: 'user', content: 'first ask' },
    { uuid: 's1', type: 'user', content: 'This session is being continued from a previous conversation that ran out of context. Summary: did X.' },
    { uuid: 'u2', type: 'user', content: 'next ask' },
  ], 'claude');
  assert.deepEqual([...root.querySelectorAll('.msg-user .msg-text')].map(node => node.textContent), ['first ask', 'next ask']);
  const summary = root.querySelector('.summary-block');
  assert.equal(summary?.querySelector('summary').textContent, 'Context compacted›');
  assert.match(summary.querySelector('.summary-body').textContent, /ran out of context\. Summary: did X\./);
});
