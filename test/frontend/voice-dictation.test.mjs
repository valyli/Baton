import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { decodeEvent, encodeEvent } from '../../web/js/components/voice-stream.js';

const dom = new JSDOM('<!doctype html><div id="input-bar"><div class="input-row">'
  + '<textarea id="msg-input" placeholder="Send a message..."></textarea>'
  + '<button id="mic-btn" style="display:none"></button></div></div>',
{ url: 'https://baton.test/', pretendToBeVisual: true });
const { window } = dom;
Object.assign(globalThis, { window, document: window.document, navigator: window.navigator, Event: window.Event });

const sockets = [];
class FakeSocket {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
  send(data) { this.sent.push(decodeEvent(data)); }
  close() { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.(); }
  open() { this.readyState = 1; this.onopen?.(); }
  result(text, partial) {
    const body = JSON.stringify({ Transcript: { Results: [{ IsPartial: partial, Alternatives: [{ Transcript: text }] }] } });
    this.onmessage?.({ data: encodeEvent({ ':message-type': 'event', ':event-type': 'TranscriptEvent' }, new TextEncoder().encode(body)).buffer });
  }
}
let processor;
class FakeAudioContext {
  sampleRate = 48000; state = 'running'; destination = {};
  createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
  createGain() { return { gain: {}, connect() {} }; }
  createScriptProcessor() { processor = { connect() {}, disconnect() {} }; return processor; }
  close() { this.state = 'closed'; return Promise.resolve(); }
}
const tracks = [];
let micError = null;
Object.defineProperty(window.navigator, 'mediaDevices', { value: {
  getUserMedia: async () => {
    if (micError) throw micError;
    const track = { stopped: false, stop() { this.stopped = true; } };
    tracks.push(track);
    return { getTracks: () => [track] };
  },
} });
Object.assign(window, { WebSocket: FakeSocket, AudioContext: FakeAudioContext });
globalThis.WebSocket = FakeSocket;
const posts = [];
let mergeReply = null;  // (body) => promise for /api/voice/merge
window.apiPost = async (path, body) => {
  posts.push({ path, body });
  if (path === '/api/voice/merge') return mergeReply(body);
  return { url: 'wss://transcribe.test/' + body.language };
};
let voiceOn = true;
let settings = { autoSend: false };
let mergeLanguage = 'zh-CN';
window.voiceModeActive = () => voiceOn;
window.voiceSettings = () => settings;
window.voiceMergeLanguage = () => mergeLanguage;
const sends = [];
window.onSendBtnClick = () => sends.push(document.getElementById('msg-input').value);

await import('../../web/js/components/voice.js');
const input = document.getElementById('msg-input');
const mic = document.getElementById('mic-btn');
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
const press = type => mic.dispatchEvent(new window.MouseEvent(type, { bubbles: true, cancelable: true, button: 0 }));
window.PointerEvent ??= window.MouseEvent;

function reset() {
  sockets.length = 0; posts.length = 0; sends.length = 0; tracks.length = 0;
  micError = null; voiceOn = true; settings = { autoSend: false }; mergeLanguage = 'zh-CN';
  mergeReply = () => new Promise(noop => noop);
  input.value = '';
  window.initVoiceButton();
}

test('the mic works without initVoiceButton when the bar was shown before this module loaded', async () => {
  press('pointerdown');
  await settle();
  assert.ok(posts.some(post => post.path === '/api/voice/stt-url'));
  press('pointerdown');
  await settle();
});

test('the mic shows only in voice mode outside iOS', () => {
  reset();
  voiceOn = false;
  window.initVoiceButton();
  assert.equal(mic.style.display, 'none');
  voiceOn = true;
  window.updateMicButton();
  assert.equal(mic.style.display, 'flex');
});

test('dictation asks for automatic language identification by default', async () => {
  reset();
  press('pointerdown');
  await settle();
  assert.deepEqual(posts[0], { path: '/api/voice/stt-url', body: { language: 'auto' } });
  press('pointerdown');
  sockets[0].close();
});

test('hold to talk streams PCM and fills the composer without sending', async (t) => {
  reset();
  settings = { autoSend: false, language: 'zh-CN' };
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  input.value = '前缀 ';
  press('pointerdown');
  await settle();
  assert.deepEqual(posts, [{ path: '/api/voice/stt-url', body: { language: 'zh-CN' } }]);
  assert.equal(input.placeholder, 'Listening…');
  assert.ok(mic.classList.contains('recording'));
  const socket = sockets[0];
  socket.open();
  await settle();
  processor.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(6000).fill(0.1) } });
  assert.equal(socket.sent.length, 1);
  assert.equal(socket.sent[0].headers[':event-type'], 'AudioEvent');
  socket.result('帮我看', true);
  assert.equal(input.value, '前缀 帮我看');
  socket.result('帮我看一下。', false);
  socket.result('然后', true);
  assert.equal(input.value, '前缀 帮我看一下。然后');
  t.mock.timers.tick(800);
  press('pointerup');
  assert.equal(mic.classList.contains('recording'), false);
  assert.equal(socket.sent.at(-1).body, '');
  assert.ok(tracks[0].stopped);
  socket.result('然后跑测试。', false);
  socket.close();
  assert.equal(input.value, '前缀 帮我看一下。然后跑测试。');
  assert.equal(input.placeholder, 'Send a message...');
  assert.deepEqual(sends, []);
});

test('a quick tap keeps listening until the next tap, then can auto-send', async (t) => {
  reset();
  settings = { autoSend: true, language: 'en-US' };
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  press('pointerdown');
  t.mock.timers.tick(100);
  press('pointerup');
  await settle();
  assert.ok(mic.classList.contains('recording'));
  const socket = sockets[0];
  socket.open();
  await settle();
  socket.result('提交吧。', false);
  press('pointerdown');
  press('pointerup');
  socket.close();
  t.mock.timers.tick(0);
  assert.deepEqual(sends, ['提交吧。']);
});

test('auto language starts a fresh stream after each utterance and keeps the order', async (t) => {
  reset();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  press('pointerdown');
  await settle();
  assert.equal(posts.length, 2, 'first URL plus a spare for the next utterance');
  const first = sockets[0];
  first.open();
  const audio = () => processor.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(6000).fill(0.1) } });
  audio();
  assert.equal(first.sent.length, 1);
  first.result('先说中文', true);
  first.result('先说中文。', false);
  await settle();
  assert.equal(first.sent.at(-1).body, '', 'the finished utterance ends its stream');
  const second = sockets[1];
  assert.ok(second, 'next utterance connects with the spare URL');
  audio();
  assert.equal(second.sent.length, 0, 'audio waits while the new stream connects');
  second.open();
  assert.equal(second.sent.length, 1, 'queued audio is sent once it opens');
  first.close();
  second.result('Then English', true);
  assert.equal(input.value, '先说中文。Then English');
  t.mock.timers.tick(800);
  press('pointerup');
  assert.equal(second.sent.at(-1).body, '');
  second.result('Then English.', false);
  second.close();
  assert.equal(input.value, '先说中文。Then English.');
  assert.equal(mic.classList.contains('recording'), false);
});

test('a fixed language keeps one stream across utterances', async (t) => {
  reset();
  settings = { autoSend: false, language: 'zh-CN' };
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  press('pointerdown');
  await settle();
  sockets[0].open();
  sockets[0].result('第一句。', false);
  sockets[0].result('第二句。', false);
  await settle();
  assert.equal(sockets.length, 1);
  assert.equal(posts.length, 1);
  press('pointerdown');
  sockets[0].close();
  assert.equal(input.value, '第一句。第二句。');
});

test('a chosen dictation language overrides the device locale', async () => {
  reset();
  settings = { autoSend: false, language: 'zh-CN' };
  press('pointerdown');
  await settle();
  assert.deepEqual(posts[0].body, { language: 'zh-CN' });
  press('pointerdown');
  sockets[0].close();
});

test('System follows the device locale', async () => {
  reset();
  settings = { autoSend: false, language: 'system' };
  press('pointerdown');
  await settle();
  assert.deepEqual(posts[0].body, { language: 'en-US' });
  press('pointerdown');
  sockets[0].close();
});

test('microphone permission denial stops cleanly', async () => {
  reset();
  micError = Object.assign(new Error('denied'), { name: 'NotAllowedError' });
  press('pointerdown');
  await settle();
  assert.equal(mic.classList.contains('recording'), false);
  assert.match(document.querySelector('.toast').textContent, /Microphone permission/);
  assert.equal(sockets.length, 0);
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}
const audioBlock = () => processor.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(6000).fill(0.1) } });

const timersOn = new WeakSet();
// Main-stream results stay partial in these tests so the Auto stream does not rotate.
async function enhancedDictation(t, extra = {}, prefix = '') {
  reset();
  input.value = prefix;
  settings = { autoSend: false, language: 'auto', enhance: true, mergeModel: 'haiku', ...extra };
  if (!timersOn.has(t)) { t.mock.timers.enable({ apis: ['setTimeout', 'Date'] }); timersOn.add(t); }
  const reply = deferred();
  mergeReply = () => reply.promise;
  press('pointerdown');
  await settle();
  const [main, shadow] = sockets;
  main.open();
  shadow.open();
  return { main, shadow, reply };
}

async function stopTalking(t, main, shadow) {
  t.mock.timers.tick(800);
  press('pointerup');
  main.close();
  shadow.close();
  await settle();
}

test('enhanced dictation also streams the same audio to a hidden Chinese stream', async (t) => {
  const { main, shadow } = await enhancedDictation(t);
  assert.deepEqual(posts.slice(0, 2).map(post => post.body.language), ['auto', 'zh-CN']);
  assert.equal(shadow.url, 'wss://transcribe.test/zh-CN');
  audioBlock();
  assert.equal(main.sent.length, 1);
  assert.deepEqual(shadow.sent, main.sent);
  shadow.result('把这个分支直到妹', true);
  assert.equal(input.value, '', 'the hidden stream never writes to the composer');
  main.result('把这个分支直到妹', true);
  assert.equal(input.value, '把这个分支直到妹');
  press('pointerdown');
  main.close();
  shadow.close();
});

test('the fix-up replaces the dictated text and sending waits for it', async (t) => {
  const { main, shadow, reply } = await enhancedDictation(t, { autoSend: true });
  main.result('把这个分支直到妹，然后推送到gtk。', true);
  shadow.result('把这个分支mer到妹然后推送到get。', false);
  press('pointerdown');
  press('pointerup');
  assert.equal(shadow.sent.at(-1).body, '', 'the hidden stream is ended too');
  main.close();
  assert.equal(posts.filter(post => post.path === '/api/voice/merge').length, 0, 'waits for both streams');
  shadow.close();
  await settle();
  assert.deepEqual(posts.at(-1), { path: '/api/voice/merge', body: {
    auto: '把这个分支直到妹，然后推送到gtk。', zh: '把这个分支mer到妹然后推送到get。', model: 'haiku' } });
  assert.ok(mic.classList.contains('merging'));
  t.mock.timers.tick(0);
  assert.deepEqual(sends, [], 'not sent before the fix-up');
  reply.resolve({ text: '把这个分支merge到main，然后推送到GitHub。', changed: true });
  await settle();
  assert.equal(input.value, '把这个分支merge到main，然后推送到GitHub。');
  assert.equal(mic.classList.contains('merging'), false);
  t.mock.timers.tick(0);
  assert.deepEqual(sends, ['把这个分支merge到main，然后推送到GitHub。']);
});

test('the fix-up keeps text around the dictation and leaves the field alone after an edit', async (t) => {
  let run = await enhancedDictation(t, {}, '前缀 ');
  run.main.result('跑一下测试站', true);
  run.shadow.result('跑一下测试站', false);
  await stopTalking(t, run.main, run.shadow);
  assert.equal(input.value, '前缀 跑一下测试站');
  run.reply.resolve({ text: '跑一下测试栈', changed: true });
  await settle();
  assert.equal(input.value, '前缀 跑一下测试栈');

  run = await enhancedDictation(t);
  run.main.result('改一下', true);
  await stopTalking(t, run.main, run.shadow);
  input.value = '改一下这里';  // typed while the fix-up was on its way
  run.reply.resolve({ text: '改一下。', changed: true });
  await settle();
  assert.equal(input.value, '改一下这里');
});

test('a rewrite flagged for review replaces the text but is not sent', async (t) => {
  const { main, shadow, reply } = await enhancedDictation(t, { autoSend: true });
  main.result('要不要先看一下日志', true);
  press('pointerdown');
  press('pointerup');
  await stopTalking(t, main, shadow);
  reply.resolve({ text: '可以，先看日志再决定', changed: true, review: true });
  await settle();
  t.mock.timers.tick(0);
  assert.equal(input.value, '可以，先看日志再决定');
  assert.deepEqual(sends, []);
});

test('when only the hidden stream heard something, its text goes where dictation started', async (t) => {
  let run = await enhancedDictation(t, {}, '前缀 ');
  run.shadow.result('测试站', false);
  await stopTalking(t, run.main, run.shadow);
  assert.equal(posts.at(-1).body.zh, '测试站');
  run.reply.resolve({ text: '测试栈', changed: true });
  await settle();
  assert.equal(input.value, '前缀 测试栈');

  run = await enhancedDictation(t, {}, '前缀 ');
  run.shadow.result('测试站', false);
  input.value = '前缀 自己打的字';  // typed while speaking; nothing was dictated into the field
  const before = posts.length;
  await stopTalking(t, run.main, run.shadow);
  assert.equal(posts.slice(before).filter(post => post.path === '/api/voice/merge').length, 0);
  assert.equal(input.value, '前缀 自己打的字');
});

test('a failed fix-up keeps the dictated text and still sends', async (t) => {
  const { main, shadow, reply } = await enhancedDictation(t, { autoSend: true });
  main.result('Deploy it.', true);
  press('pointerdown');
  press('pointerup');
  await stopTalking(t, main, shadow);
  reply.reject(new Error('502'));
  await settle();
  t.mock.timers.tick(0);
  assert.equal(input.value, 'Deploy it.');
  assert.deepEqual(sends, ['Deploy it.']);
});

test('a slow fix-up gives up after a few seconds', async (t) => {
  const { main, shadow, reply } = await enhancedDictation(t);
  main.result('先这样。', true);
  await stopTalking(t, main, shadow);
  t.mock.timers.tick(8000);
  assert.equal(mic.classList.contains('merging'), false);
  reply.resolve({ text: '晚到的结果', changed: true });
  await settle();
  assert.equal(input.value, '先这样。');
});

test('losing the hidden stream is silent and the fix-up sees one transcript', async (t) => {
  const { main, shadow, reply } = await enhancedDictation(t);
  document.querySelectorAll('.toast').forEach(toast => toast.remove());
  shadow.onmessage({ data: encodeEvent({ ':message-type': 'exception', ':exception-type': 'LimitExceededException' },
    new TextEncoder().encode('{}')).buffer });
  assert.equal(shadow.readyState, 3);
  audioBlock();
  assert.equal(shadow.sent.length, 0);
  assert.ok(mic.classList.contains('recording'), 'dictation keeps going');
  main.result('还在说', true);
  t.mock.timers.tick(800);
  press('pointerup');
  main.close();
  await settle();
  assert.equal(document.querySelector('.toast'), null);
  assert.deepEqual(posts.at(-1).body, { auto: '还在说', zh: '', model: 'haiku' });
  reply.resolve({ text: '还在说', changed: false });
  await settle();
  assert.equal(input.value, '还在说');
});

test('a new dictation cancels a pending fix-up', async (t) => {
  const run = await enhancedDictation(t);
  run.main.result('第一句', true);
  await stopTalking(t, run.main, run.shadow);
  const reply = run.reply;
  press('pointerdown');
  await settle();
  assert.equal(mic.classList.contains('merging'), false);
  reply.resolve({ text: '改过的第一句', changed: true });
  await settle();
  assert.equal(input.value, '第一句');
  press('pointerdown');
  sockets.forEach(socket => socket.close());
});

test('no hidden stream without the setting, with a fixed language, or on servers without fix-up', async (t) => {
  for (const [extra, language] of [[{ enhance: false }, 'zh-CN'], [{ enhance: true, language: 'en-US' }, 'zh-CN'], [{ enhance: true }, '']]) {
    reset();
    settings = { autoSend: false, language: 'auto', ...extra };
    mergeLanguage = language;
    press('pointerdown');
    await settle();
    assert.equal(sockets.length, 1, JSON.stringify(extra) + language);
    sockets[0].open();
    sockets[0].result('好的。', false);
    press('pointerdown');
    sockets[0].close();
    await settle();
    assert.equal(posts.some(post => post.path === '/api/voice/merge'), false);
    assert.equal(input.value, '好的。');
  }
});

test('the fix-up covers every utterance of an Auto dictation', async (t) => {
  const { main, shadow, reply } = await enhancedDictation(t);
  main.result('先改代码。', false);
  await settle();
  const next = sockets[2];
  assert.ok(next, 'Auto rotates to a fresh stream; the hidden one keeps going');
  next.open();
  main.close();
  next.result('然后推送到gtk', true);
  shadow.result('先改代码。然后推送到get', true);
  t.mock.timers.tick(800);
  press('pointerup');
  next.close();
  shadow.close();
  await settle();
  assert.deepEqual(posts.at(-1).body, { auto: '先改代码。然后推送到gtk', zh: '先改代码。然后推送到get', model: 'haiku' });
  reply.resolve({ text: '先改代码。然后推送到GitHub', changed: true });
  await settle();
  assert.equal(input.value, '先改代码。然后推送到GitHub');
});
