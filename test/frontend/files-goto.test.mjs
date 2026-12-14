import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!DOCTYPE html><body><section id="projectFilesPage"></section></body>', {
  url: 'https://test/', pretendToBeVisual: true,
});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.localStorage = dom.window.localStorage;
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
globalThis.requestAnimationFrame = callback => { callback(); return 1; };
globalThis.cancelAnimationFrame = () => {};

const { state } = await import('../../web/js/state.js');
const { handleWsRpcMessage } = await import('../../web/js/ws-rpc.js');
const goto = await import('../../web/js/project/goto.js');

const requests = [];
const opened = [];
const files = [];
window.loadViewerLibs = async () => {};
window.connectWs = () => {};
window.wsSendReliable = request => requests.push(request);
window.openProjectFilesAt = (context, path, options) => { opened.push({ context, path, options }); };
window.openFile = (...args) => { files.push(args); };
window.projectFilesProject = () => null;
state.appState.device = 'Linux';
state.appState.project = { hash: '-home-u-work-app', name: 'app' };

const settle = () => new Promise(resolve => setImmediate(resolve));

async function answer(operation, extra) {
  await settle();
  const request = requests.findLast(item => item.operation === operation);
  assert.ok(request, `no ${operation} request`);
  handleWsRpcMessage({ action: 'project_files', requestId: request.requestId, ok: true, ...extra });
  await settle();
  return request;
}

function reset() {
  requests.length = 0;
  opened.length = 0;
  files.length = 0;
}

test('pasted paths lose quotes, brackets and punctuation; line suffixes become the line', () => {
  const parse = value => goto.parseGotoInput(value);
  assert.deepEqual(parse('/home/u/research/review/REPORT.md'),
    { path: '/home/u/research/review/REPORT.md', line: '', looksLikePath: true });
  assert.equal(parse('`/home/u/research/review/REPORT.md`。').path, '/home/u/research/review/REPORT.md');
  assert.equal(parse('“~/notes/todo.md”，').path, '~/notes/todo.md');
  assert.equal(parse('「~/research」').path, '~/research');
  assert.equal(parse('(src/orders/list.ts)').path, 'src/orders/list.ts');
  assert.equal(parse('~/Downloads/report (1).pdf').path, '~/Downloads/report (1).pdf');
  assert.equal(parse('~/backup (copy)').path, '~/backup (copy)');
  assert.deepEqual(parse('src/orders/list.ts:3'), { path: 'src/orders/list.ts', line: '3', looksLikePath: true });
  assert.equal(parse('src/orders/list.ts:3:7').line, '3');
  assert.equal(parse('list.ts#L3-L9').line, '3-9');
  assert.equal(parse('list.ts:12-14.').line, '12-14');
  assert.equal(parse('file:///tmp/build%20report.html').path, '/tmp/build report.html');
  assert.equal(parse('C:\\work\\app').path, 'C:\\work\\app');
  assert.equal(parse('../').path, '../');
  assert.equal(parse('..').path, '..');
  assert.equal(parse(''), null);
  assert.equal(parse('two\nlines'), null);
  assert.equal(parse('hello there').looksLikePath, false);
  assert.equal(parse('https://example.com/a').looksLikePath, false);
  assert.equal(parse('README.md').looksLikePath, true);
  assert.equal(parse('word').looksLikePath, false);
});

test('a file under home opens over its folder in the home view and is remembered', async () => {
  reset();
  const going = goto.goToPath('`/home/u/research/review/REPORT.md`。');
  const locate = await answer('locate', {
    exists: true, type: 'file', target: '/home/u/research/review/REPORT.md', home: '/home/u',
    path: '/home/u/research/review/REPORT.md', fsRoot: '/', rootPath: 'home/u/research/review/REPORT.md',
    homePath: 'research/review/REPORT.md',
  });
  assert.equal(locate.path, '/home/u/research/review/REPORT.md');
  assert.equal(locate.projectHash, '-home-u-work-app');
  assert.equal(locate.device, 'Linux');
  await answer('browse', { path: '/home/u', exists: true, entries: [] });
  await going;
  assert.deepEqual(opened, [{
    context: { hash: '-home-u', name: '~' }, path: 'research/review', options: { highlight: 'REPORT.md' },
  }]);
  assert.deepEqual(files, [['/home/u/research/review/REPORT.md', 'REPORT.md', '', null, { projectHash: '-home-u', readOnly: true }]]);
  assert.deepEqual(goto.recentGotoPaths(), ['~/research/review/REPORT.md']);
});

test('project paths stay in the project view and keep the line; other paths open from /', async () => {
  reset();
  const going = goto.goToPath('src/orders/list.ts:3');
  await answer('locate', {
    exists: true, type: 'file', target: '/home/u/work/app/src/orders/list.ts', home: '/home/u',
    path: '/home/u/work/app/src/orders/list.ts', fsRoot: '/', rootPath: 'home/u/work/app/src/orders/list.ts',
    projectPath: 'src/orders/list.ts', homePath: 'work/app/src/orders/list.ts',
  });
  await going;
  assert.deepEqual(opened, [{ context: null, path: 'src/orders', options: { highlight: 'list.ts' } }]);
  assert.deepEqual(files[0].slice(2), ['3', null, { projectHash: '-home-u-work-app' }]);

  reset();
  const tmp = goto.goToPath('/tmp/build');
  await answer('locate', {
    exists: true, type: 'directory', target: '/tmp/build', home: '/home/u',
    path: '/tmp/build', fsRoot: '/', rootPath: 'tmp/build',
  });
  await tmp;
  assert.deepEqual(opened, [{ context: { hash: '-', name: '/' }, path: 'tmp/build', options: undefined }]);
  assert.equal(files.length, 0);
  assert.deepEqual(goto.recentGotoPaths(), ['/tmp/build', '~/work/app/src/orders/list.ts', '~/research/review/REPORT.md']);
});

test('recent paths keep the five newest without duplicates', async () => {
  for (const name of ['a', 'b', 'c', 'd', 'e', 'a']) {
    reset();
    const going = goto.goToPath(`/tmp/${name}`);
    await answer('locate', {
      exists: true, type: 'directory', target: `/tmp/${name}`, home: '/home/u',
      path: `/tmp/${name}`, fsRoot: '/', rootPath: `tmp/${name}`,
    });
    await going;
  }
  assert.deepEqual(goto.recentGotoPaths(), ['/tmp/a', '/tmp/e', '/tmp/d', '/tmp/c', '/tmp/b']);
});

test('the dialog explains a missing path and opens the nearest folder that exists', async () => {
  reset();
  goto.openGotoDialog();
  const overlay = document.querySelector('.goto-overlay');
  const input = overlay.querySelector('.goto-input');
  assert.equal(overlay.style.display, 'flex');
  assert.equal(document.activeElement, input);
  assert.equal(overlay.querySelectorAll('.goto-recent-item').length, 5);
  // Android Back clicks the first `.cancel`; it must be the Cancel button.
  assert.equal(overlay.querySelector('.cancel').textContent, 'Cancel');
  input.value = '~/research/reveiw/REPORT.md';
  overlay.querySelector('form').requestSubmit();
  await answer('locate', {
    exists: false, target: '/home/u/research/reveiw/REPORT.md', home: '/home/u',
    nearest: { path: '/home/u/research', fsRoot: '/', rootPath: 'home/u/research', homePath: 'research' },
  });
  assert.equal(overlay.style.display, 'flex');
  assert.equal(overlay.querySelector('.goto-error').textContent, 'Not found: ~/research/reveiw/REPORT.md');
  const nearest = overlay.querySelector('.goto-nearest');
  assert.equal(nearest.hidden, false);
  assert.equal(nearest.textContent, 'Open nearest folder: ~/research');
  assert.equal(input.disabled, false);
  nearest.click();
  await settle();
  assert.deepEqual(opened, [{ context: { hash: '-home-u', name: '~' }, path: 'research', options: undefined }]);
  assert.equal(overlay.style.display, 'none');
});

test('Escape closes only the dialog, and an old Bridge is named as the cause', async () => {
  reset();
  let pageEscape = 0;
  const onKey = event => { if (event.key === 'Escape') pageEscape++; };
  document.addEventListener('keydown', onKey);
  goto.openGotoDialog('/tmp/x');
  const overlay = document.querySelector('.goto-overlay');
  overlay.querySelector('.goto-input').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(overlay.style.display, 'none');
  assert.equal(pageEscape, 0);
  document.removeEventListener('keydown', onKey);

  goto.openGotoDialog('/tmp/x');
  overlay.querySelector('form').requestSubmit();
  await settle();
  const request = requests.findLast(item => item.operation === 'locate');
  handleWsRpcMessage({ action: 'project_files', requestId: request.requestId, ok: false, error: 'unsupported operation' });
  await settle();
  assert.equal(overlay.querySelector('.goto-error').textContent, 'Update this device’s Bridge to use Go to.');
  overlay.querySelector('.goto-cancel').click();
});

test('pasting on the files page jumps to a path and opens the dialog for other text', async () => {
  reset();
  state.projectFilesOpen = true;
  const paste = text => {
    const event = new window.Event('paste', { bubbles: true, cancelable: true });
    event.clipboardData = { getData: () => text };
    document.body.dispatchEvent(event);
    return event;
  };
  const event = paste('/tmp/build');
  assert.equal(event.defaultPrevented, true);
  await answer('locate', {
    exists: true, type: 'directory', target: '/tmp/build', home: '/home/u',
    path: '/tmp/build', fsRoot: '/', rootPath: 'tmp/build',
  });
  assert.equal(opened.length, 1);
  assert.equal(document.querySelector('.goto-overlay').style.display, 'none');

  reset();
  paste('just some words');
  await settle();
  assert.equal(requests.length, 0);
  const overlay = document.querySelector('.goto-overlay');
  assert.equal(overlay.style.display, 'flex');
  assert.equal(overlay.querySelector('.goto-input').value, 'just some words');
  overlay.querySelector('.goto-cancel').click();

  reset();
  const field = document.createElement('input');
  document.body.append(field);
  field.focus();
  const typed = paste('/tmp/build');
  assert.equal(typed.defaultPrevented, false);
  field.remove();

  reset();
  document.getElementById('projectFilesPage').hidden = true;
  assert.equal(paste('/tmp/build').defaultPrevented, false);
  document.getElementById('projectFilesPage').hidden = false;
  state.projectFilesOpen = false;
  await settle();
  assert.equal(requests.length, 0);
});

test('chat path links open in the Session project, and a missing path opens the dialog', async () => {
  reset();
  document.querySelector('.goto-overlay')?.style.setProperty('display', 'none');
  const message = document.createElement('div');
  message.innerHTML = '<p>见 <code><span class="path-link" role="link" tabindex="0" data-path="src/orders/list.ts:3">src/orders/list.ts:3</span></code>'
    + ' 和 <span class="path-link" data-path="~/research/reveiw">~/research/reveiw</span></p>';
  document.body.append(message);
  const [file, missing] = message.querySelectorAll('.path-link');
  file.click();
  file.click();
  assert.equal(file.getAttribute('aria-busy'), 'true');
  const locate = await answer('locate', {
    exists: true, type: 'file', target: '/home/u/work/app/src/orders/list.ts', home: '/home/u',
    path: '/home/u/work/app/src/orders/list.ts', projectPath: 'src/orders/list.ts',
  });
  assert.equal(requests.filter(request => request.operation === 'locate').length, 1);
  assert.equal(locate.path, 'src/orders/list.ts');
  assert.equal(locate.projectHash, '-home-u-work-app');
  await settle();
  assert.deepEqual(opened, [{ context: null, path: 'src/orders', options: { highlight: 'list.ts' } }]);
  assert.deepEqual(files, [['/home/u/work/app/src/orders/list.ts', 'list.ts', '3', null, { projectHash: '-home-u-work-app' }]]);
  assert.equal(file.hasAttribute('aria-busy'), false);

  reset();
  missing.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await answer('locate', {
    exists: false, target: '/home/u/research/reveiw', home: '/home/u',
    nearest: { path: '/home/u/research', fsRoot: '/', rootPath: 'home/u/research', homePath: 'research' },
  });
  await settle();
  const overlay = document.querySelector('.goto-overlay');
  assert.equal(overlay.style.display, 'flex');
  assert.equal(overlay.querySelector('.goto-input').value, '~/research/reveiw');
  assert.equal(overlay.querySelector('.goto-error').textContent, 'Not found: ~/research/reveiw');
  overlay.querySelector('.goto-cancel').click();

  // Selecting the link text (long press, drag) must not navigate.
  reset();
  window.getSelection().selectAllChildren(message);
  file.click();
  await settle();
  assert.equal(requests.length, 0);
  window.getSelection().removeAllRanges();

  // A long press is not a tap, even if the WebView sends a click when it ends.
  const touch = type => {
    const event = new window.Event(type, { bubbles: true });
    Object.defineProperty(event, 'touches', { value: type === 'touchstart' ? [{}] : [] });
    file.dispatchEvent(event);
  };
  const realNow = Date.now;
  let now = 1000;
  Date.now = () => now;
  try {
    touch('touchstart'); now += 800; touch('touchend'); file.click();
    await settle();
    assert.equal(requests.length, 0);
    touch('touchstart'); now += 120; touch('touchend'); file.click();
    await settle();
    assert.equal(requests.filter(request => request.operation === 'locate').length, 1);
  } finally {
    Date.now = realNow;
  }
  message.remove();
});
