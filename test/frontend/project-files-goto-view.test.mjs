import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import { JSDOM } from 'jsdom';

register('data:text/javascript,' + encodeURIComponent(
  'export async function load(url, context, next) {'
  + " return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context); }",
));

test('Go to switches a project to the home view, marks the landed row, and saves both owners', async () => {
  const dom = new JSDOM('<!DOCTYPE html><body><div id="content"></div></body>', {
    url: 'https://test/', pretendToBeVisual: true,
  });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.sessionStorage = dom.window.sessionStorage;
  globalThis.requestAnimationFrame = callback => { callback(); return 1; };
  const { state } = await import('../../web/js/state.js');
  const { handleWsRpcMessage } = await import('../../web/js/ws-rpc.js');
  const browser = await import('../../web/js/project/browser.js');
  const requests = [];
  const scrolled = [];
  const settle = () => new Promise(resolve => setImmediate(resolve));
  window.loadViewerLibs = async () => {};
  window.connectWs = () => {};
  window.wsSendReliable = request => requests.push(request);
  window.HTMLElement.prototype.scrollIntoView = function () { scrolled.push(this.dataset.name); };
  state.appState.device = 'Test device';
  state.appState.project = { hash: '-home-u-work-app', name: 'app' };
  const reply = (request, entries) => handleWsRpcMessage({
    action: 'project_files', requestId: request.requestId, ok: true, entries,
  });
  try {
    const project = browser.openProjectFilesPath('');
    await settle();
    reply(requests[0], [{ name: 'src', type: 'directory' }]);
    await project;
    const bar = () => document.querySelector('.project-files-page-breadcrumb');
    assert.ok(bar().querySelector('[aria-label="Go to path"]'));
    assert.ok(bar().querySelector('[aria-label="Git changes"]'));
    assert.equal(bar().querySelector('[aria-label="Go to path"] + [aria-label="Git changes"]') !== null, true);

    const home = browser.openProjectFilesAt({ hash: '-home-u', name: '~' }, 'research/review', { highlight: 'REPORT.md' });
    await settle();
    assert.equal(requests[1].projectHash, '-home-u');
    assert.equal(requests[1].path, 'research/review');
    reply(requests[1], [{ name: 'notes', type: 'directory' }, { name: 'REPORT.md', type: 'file' }]);
    await home;
    await settle();
    assert.equal(document.querySelector('.project-file-row.located')?.dataset.name, 'REPORT.md');
    assert.deepEqual(scrolled, ['REPORT.md']);
    assert.equal(bar().querySelector('[aria-label="Git changes"]'), null);
    assert.ok(bar().querySelector('[aria-label="Go to path"]'));
    assert.match(bar().textContent, /~/);
    const saved = JSON.parse(sessionStorage.getItem('baton-project-files-view'));
    assert.equal(saved.home, true);
    assert.equal(saved.projectHash, '-home-u');
    assert.equal(saved.homeName, '~');
    assert.equal(saved.owner, '-home-u-work-app');
    assert.equal(saved.path, 'research/review');

    const up = browser.openProjectFilesPath('research');
    await settle();
    reply(requests.at(-1), [{ name: 'review', type: 'directory' }]);
    await up;
    assert.equal(document.querySelector('.project-file-row.located'), null);

    const back = browser.openProjectFilesAt(null, 'src');
    await settle();
    assert.equal(requests.at(-1).projectHash, '-home-u-work-app');
    reply(requests.at(-1), []);
    await back;
    assert.ok(bar().querySelector('[aria-label="Git changes"]'));
  } finally {
    browser.deactivateProjectFiles(true);
    state.appState.project = null;
    dom.window.close();
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.sessionStorage;
    delete globalThis.requestAnimationFrame;
  }
});
