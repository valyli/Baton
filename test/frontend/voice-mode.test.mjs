import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><div class="messages"></div>'
  + '<div id="input-bar"><div class="input-row"><textarea id="msg-input"></textarea></div></div>'
  + '<div id="voiceSettings" hidden><input id="voiceAutoRead" type="checkbox"><input id="voiceBriefDefault" type="checkbox">'
  + '<input id="voiceAutoSend" type="checkbox"><button data-brief-threshold="200"></button><button data-brief-threshold="500"></button>'
  + '<button data-voice-language="auto"></button><button data-voice-language="zh-CN"></button></div>',
{ url: 'https://baton.test/', pretendToBeVisual: true });
const { window } = dom;
let hidden = false;
Object.defineProperty(window.document, 'hidden', { get: () => hidden });
Object.assign(globalThis, {
  window, document: window.document, localStorage: window.localStorage, sessionStorage: window.sessionStorage,
});

globalThis.__VOICE_NO_AUTO_REFRESH__ = true;
const { state } = await import('../../web/js/state.js');
const voice = await import('../../web/js/voice-mode.js');

const posts = [];
const played = [];
class FakeAudio {
  constructor(url) { this.url = url; }
  play() { played.push(this.url); return Promise.resolve(); }
  pause() { this.paused = true; }
  removeAttribute() {}
}
window.Audio = FakeAudio;
globalThis.Audio = FakeAudio;
window.apiPost = async (path, body) => {
  posts.push({ path, body });
  return { url: 'https://audio/' + posts.length, mode: body.text.length > body.threshold && body.brief ? 'brief' : 'original' };
};

const configFetch = (enabled, mergeLanguage) => async (url, init) => {
  configCalls.push({ url, key: init.headers['x-api-key'] });
  return { ok: true, json: async () => (mergeLanguage === undefined ? { enabled } : { enabled, mergeLanguage }) };
};
const configCalls = [];

async function reset(session = 'session-a', { enabled = true } = {}) {
  localStorage.clear();
  state.SERVER = 'https://baton.test/v1';
  state.KEY = 'k';
  await voice.refreshVoiceAvailability(configFetch(enabled));
  sessionStorage.clear();
  posts.length = 0;
  played.length = 0;
  hidden = false;
  voice.stopVoicePlayback();
  state.appState = { device: 'd', project: { hash: 'p' }, session };
  state.rootSessionId = '';
  document.querySelector('.messages').innerHTML = '';
}

function reply(text, { preview = false } = {}) {
  document.querySelector('.messages').insertAdjacentHTML('beforeend',
    '<div class="msg-user"><div class="msg-text">问题</div></div>'
    + '<div class="assistant-turn' + (preview ? ' stream-preview' : '') + '">'
    + '<div class="tl-item assistant-text" data-message-text="先看一下。"></div>'
    + '<div class="tl-item tool-node"></div>'
    + '<div class="tl-item assistant-text" data-message-text="' + text + '"></div></div>');
}

const settle = () => new Promise(resolve => setImmediate(resolve));
async function endTurn(t) {
  window.onVoiceTurnEnd();
  for (let i = 0; i < 3; i++) { t.mock.timers.tick(400); await settle(); }
}

test('a stack without voice mode shows no voice controls', async () => {
  await reset('session-a', { enabled: false });
  assert.deepEqual(configCalls.at(-1), { url: 'https://baton.test/v1/api/voice/config', key: 'k' });
  localStorage.setItem('baton-voice:session-a', JSON.stringify({ on: true, brief: true }));
  assert.equal(voice.voiceAvailable(), false);
  assert.equal(voice.voiceModeControl(), '');
  assert.equal(voice.voiceModeActive(), false);
  window.toggleVoiceMode();
  assert.equal(JSON.parse(localStorage.getItem('baton-voice:session-a')).on, true, 'toggle is a no-op');
  const root = document.getElementById('voiceSettings');
  root.hidden = true;
  voice.mountVoiceSettings(root);
  assert.equal(root.hidden, true);
  assert.equal(await voice.refreshVoiceAvailability(async () => { throw new Error('offline'); }), false);
  assert.equal(await voice.refreshVoiceAvailability(async () => ({ ok: false, status: 404 })), false);
  assert.equal(await voice.refreshVoiceAvailability(configFetch(true)), true);
  assert.match(voice.voiceModeControl(), /voice-mode-toggle/);
});

test('sessions start in text mode with no voice bar', async () => {
  await reset();
  assert.equal(voice.voiceModeActive(), false);
  assert.match(voice.voiceModeControl(), /aria-pressed="false"/);
  window.refreshVoiceUi();
  assert.ok(document.getElementById('voice-bar')?.hidden ?? true);
});

test('voice mode is remembered per Session', async () => {
  await reset();
  window.toggleVoiceMode();
  assert.equal(voice.voiceModeActive(), true);
  assert.equal(document.getElementById('voice-bar').hidden, false);
  state.appState.session = 'session-b';
  assert.equal(voice.voiceModeActive(), false);
  window.refreshVoiceUi();
  assert.equal(document.getElementById('voice-bar').hidden, true);
  state.appState.session = 'session-a';
  assert.equal(voice.voiceModeActive(), true);
  window.toggleVoiceMode();
  assert.equal(voice.voiceModeActive(), false);
  assert.equal(localStorage.getItem('baton-voice:session-a'), null);
});

test('the New Session view never enters voice mode', async () => {
  await reset('__new__');
  window.toggleVoiceMode();
  assert.equal(voice.voiceModeActive(), false);
});

test('brief follows Settings for new Sessions and the chip per Session', async () => {
  await reset();
  voice.saveVoiceSettings({ brief: false });
  assert.equal(voice.sessionVoice().brief, false);
  window.toggleVoiceMode();
  window.toggleVoiceBrief();
  assert.equal(voice.sessionVoice().brief, true);
  assert.equal(voice.sessionVoice('other').brief, false);
});

test('latest reply is the last text of the latest completed turn', async () => {
  await reset();
  reply('全部测试通过。');
  assert.equal(voice.latestReplyText(), '全部测试通过。');
  reply('还在输出', { preview: true });
  assert.equal(voice.latestReplyText(), '');
  document.querySelector('.messages').insertAdjacentHTML('beforeend', '<div class="msg-user"></div>');
  assert.equal(voice.latestReplyText(), '');
});

test('a finished turn is read once in voice mode', async (t) => {
  await reset();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  window.toggleVoiceMode();
  reply('全部测试通过。');
  await endTurn(t);
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0], { path: '/api/voice/speak', body: { text: '全部测试通过。', brief: true, threshold: 300 } });
  assert.deepEqual(played, ['https://audio/1']);
  await endTurn(t);
  assert.equal(posts.length, 1);
});

test('text mode and auto-read off stay silent', async (t) => {
  await reset();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  reply('完成。');
  await endTurn(t);
  window.toggleVoiceMode();
  voice.saveVoiceSettings({ autoRead: false });
  await endTurn(t);
  assert.equal(posts.length, 0);
});

test('a reply that ends while hidden plays on return', async (t) => {
  await reset();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  window.toggleVoiceMode();
  reply('后台完成。');
  hidden = true;
  await endTurn(t);
  assert.equal(posts.length, 0);
  hidden = false;
  document.dispatchEvent(new window.Event('visibilitychange'));
  await settle();
  assert.equal(posts.length, 1);
});

test('the voice bar replays the latest reply and leaving voice mode stops it', async () => {
  await reset();
  window.toggleVoiceMode();
  reply('再读一遍。');
  window.refreshVoiceUi();
  document.querySelector('[data-voice-action="play"]').click();
  await settle();
  assert.equal(posts.at(-1).body.text, '再读一遍。');
  assert.match(document.getElementById('voice-bar').textContent, /Reading reply/);
  window.toggleVoiceMode();
  assert.equal(document.getElementById('voice-bar').hidden, true);
});

test('Settings switches persist voice preferences', async () => {
  await reset();
  voice.mountVoiceSettings();
  const root = document.getElementById('voiceSettings');
  assert.equal(root.hidden, false);
  assert.equal(root.querySelector('#voiceAutoRead').checked, true);
  assert.equal(root.querySelector('#voiceAutoSend').checked, false);
  root.querySelector('#voiceAutoSend').click();
  root.querySelector('[data-brief-threshold="500"]').click();
  assert.equal(voice.voiceSettings().autoSend, true);
  assert.equal(voice.voiceSettings().threshold, 500);
  assert.equal(root.querySelector('[data-brief-threshold="500"]').getAttribute('aria-pressed'), 'true');
  assert.equal(root.querySelector('[data-voice-language="auto"]').getAttribute('aria-pressed'), 'true');
  root.querySelector('[data-voice-language="zh-CN"]').click();
  assert.equal(voice.voiceSettings().language, 'zh-CN');
});

test('the AI fix-up language comes from the server and is cached per server', async () => {
  await reset();
  assert.equal(voice.voiceMergeLanguage(), '', 'older servers have no fix-up');
  await voice.refreshVoiceAvailability(configFetch(true, 'zh-CN'));
  assert.equal(voice.voiceMergeLanguage(), 'zh-CN');
  assert.equal(window.voiceMergeLanguage(), 'zh-CN');
  assert.deepEqual(JSON.parse(localStorage.getItem('baton-voice-merge')), { 'https://baton.test/v1': 'zh-CN' });
  await voice.refreshVoiceAvailability(configFetch(false, 'zh-CN'));
  assert.equal(voice.voiceMergeLanguage(), '');
  assert.equal(voice.voiceSettings().enhance, false, 'off until turned on in Settings');
  assert.equal(voice.voiceSettings().mergeModel, 'sonnet');
});

test('common words split on commas, Chinese commas and new lines', () => {
  assert.deepEqual(voice.parseVoiceWords('GMM, AI QA，测试栈、worktree\n\n Case Loop ;'), ['GMM', 'AI QA', '测试栈', 'worktree', 'Case Loop']);
  assert.deepEqual(voice.parseVoiceWords(''), []);
});

test('Settings turns on the AI fix-up, picks the model and saves common words', async () => {
  await reset();
  await voice.refreshVoiceAvailability(configFetch(true, 'zh-CN'));
  const root = document.createElement('div');
  root.hidden = true;
  root.innerHTML = '<div class="voice-enhance" hidden><input id="voiceEnhance" type="checkbox">'
    + '<button data-voice-merge-model="sonnet"></button><button data-voice-merge-model="haiku"></button>'
    + '<textarea id="voiceWords"></textarea></div>';
  document.body.append(root);
  const calls = [];
  window.api = async path => { calls.push(['get', path]); return { words: ['GMM', 'worktree'] }; };
  window.apiPost = async (path, body) => { calls.push(['post', path, body]); return { words: body.words.slice(0, 2) }; };
  voice.mountVoiceSettings(root);
  await settle();
  assert.equal(root.querySelector('.voice-enhance').hidden, false);
  assert.equal(root.querySelector('[data-voice-merge-model="sonnet"]').getAttribute('aria-pressed'), 'true');
  root.querySelector('#voiceEnhance').click();
  root.querySelector('[data-voice-merge-model="haiku"]').click();
  assert.equal(voice.voiceSettings().enhance, true);
  assert.equal(voice.voiceSettings().mergeModel, 'haiku');
  const area = root.querySelector('#voiceWords');
  assert.equal(area.value, 'GMM\nworktree');
  area.dispatchEvent(new window.Event('change'));
  assert.equal(calls.length, 1, 'unchanged words are not saved again');
  area.value = 'GMM、Baton, worktree';
  area.dispatchEvent(new window.Event('change'));
  await settle();
  assert.deepEqual(calls.at(-1), ['post', '/api/voice/words', { words: ['GMM', 'Baton', 'worktree'] }]);
  assert.equal(area.value, 'GMM\nBaton', 'shows what the server kept');
  root.remove();
});

test('common words are saved when typing pauses or the page goes away, without a blur', async (t) => {
  await reset();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await voice.refreshVoiceAvailability(configFetch(true, 'zh-CN'));
  const root = document.createElement('div');
  root.innerHTML = '<div class="voice-enhance" hidden><textarea id="voiceWords"></textarea></div>';
  document.body.append(root);
  const posts = [];
  window.api = async () => ({ words: [] });
  window.apiPost = async (path, body) => { posts.push(body.words); return { words: body.words }; };
  voice.mountVoiceSettings(root);
  await settle();
  const area = root.querySelector('#voiceWords');
  area.value = 'GMM，测试';
  area.dispatchEvent(new window.Event('input'));
  t.mock.timers.tick(1000);
  area.value = 'GMM，测试栈';
  area.dispatchEvent(new window.Event('input'));
  t.mock.timers.tick(1500);
  await settle();
  assert.deepEqual(posts, [['GMM', '测试栈']]);
  assert.equal(area.value, 'GMM，测试栈', 'typing is not rewritten');
  area.value = 'GMM，测试栈，Baton';
  area.dispatchEvent(new window.Event('input'));
  window.dispatchEvent(new window.Event('pagehide'));
  await settle();
  assert.deepEqual(posts.at(-1), ['GMM', '测试栈', 'Baton']);
  t.mock.timers.tick(1500);
  window.dispatchEvent(new window.Event('pagehide'));
  assert.equal(posts.length, 2, 'nothing pending, nothing sent again');
  root.remove();
});

test('Settings hides the AI fix-up on servers without it', async () => {
  await reset();
  const root = document.createElement('div');
  root.innerHTML = '<div class="voice-enhance" hidden><textarea id="voiceWords"></textarea></div>';
  window.api = async () => { throw new Error('should not load words'); };
  voice.mountVoiceSettings(root);
  assert.equal(root.querySelector('.voice-enhance').hidden, true);
});
