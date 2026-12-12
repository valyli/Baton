import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import hljs from 'highlight.js';
import { Marked } from 'marked';

const source = fs.readFileSync(
  new URL('../../web/js/components/markdown.js', import.meta.url),
  'utf8',
);

function setupMarkdown() {
  const dom = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only' });
  if (!hljs.getLanguage('mermaid')) hljs.registerLanguage('mermaid', () => ({ contains: [] }));
  dom.window.marked = new Marked();
  dom.window.hljs = hljs;
  dom.window.eval(source);
  return dom.window;
}

const window = setupMarkdown();

function render(markdown) {
  const host = window.document.createElement('div');
  host.innerHTML = window.renderAssistantText(markdown);
  return host;
}

const links = markdown => [...render(markdown).querySelectorAll('.path-link')]
  .map(link => link.dataset.path);

test('full, home, dot and relative file paths in replies become path links', () => {
  assert.deepEqual(links('报告在 /home/u/research/review/REPORT.md'), ['/home/u/research/review/REPORT.md']);
  assert.deepEqual(links('目录 ~/work/shop-app/test-results/ 里有截图'), ['~/work/shop-app/test-results/']);
  assert.deepEqual(links('see ./scripts/run.sh and ../shared/config'), ['./scripts/run.sh', '../shared/config']);
  assert.deepEqual(links('改了 src/orders/list.ts 和 docs/api.md'), ['src/orders/list.ts', 'docs/api.md']);
  assert.deepEqual(links('/tmp/build/report.html'), ['/tmp/build/report.html']);
  assert.deepEqual(links('C:\\Users\\me\\notes.txt'), ['C:\\Users\\me\\notes.txt']);
  assert.deepEqual(links('.github/workflows/ci.yml'), ['.github/workflows/ci.yml']);
});

test('line suffixes stay in the link; quotes, brackets and trailing punctuation do not', () => {
  assert.deepEqual(links('看 src/orders/list.ts:3。'), ['src/orders/list.ts:3']);
  assert.deepEqual(links('at src/a.ts:3:7, then'), ['src/a.ts:3:7']);
  assert.deepEqual(links('range src/a.ts#L3-L9.'), ['src/a.ts#L3-L9']);
  assert.deepEqual(links('“/home/u/a/b.md”，'), ['/home/u/a/b.md']);
  assert.deepEqual(links('(see /home/u/a/b.md)'), ['/home/u/a/b.md']);
  assert.deepEqual(links('（/home/u/a/b.md）'), ['/home/u/a/b.md']);
  assert.deepEqual(links('「~/research」'), ['~/research']);
  assert.deepEqual(links('文件在/tmp/build/report.html里'), ['/tmp/build/report.html']);
  assert.deepEqual(links('app/(auth)/login/page.tsx'), ['app/(auth)/login/page.tsx']);
  const host = render('报告在 /home/u/a/REPORT.md。');
  assert.equal(host.textContent.trim(), '报告在 /home/u/a/REPORT.md。');
  assert.equal(host.querySelector('.path-link').textContent, '/home/u/a/REPORT.md');
});

test('ordinary slashes, URLs, links and math stay as they are', () => {
  assert.deepEqual(links('前端/后端、A/B 测试、and/or、12/12、1/2、TCP/IP、N/A'), []);
  assert.deepEqual(links('一级目录 /tmp 和 /'), []);
  assert.deepEqual(links('https://example.com/a/b.md and www.example.com/x/y.md'), []);
  assert.deepEqual(links('github.com/owner/repo/README.md'), []);
  assert.deepEqual(links('[报告](/home/u/a/REPORT.md) 和 [docs](docs/api.md)'), []);
  assert.deepEqual(links('http://localhost:3000/app/index.html'), []);
  assert.deepEqual(links('user@host:/srv/a/b.txt 和 src/**/*.ts 和 src/{a,b}.ts'), []);
  assert.deepEqual(links('$a/b.c$'), []);
  assert.equal(render('[报告](/home/u/a/REPORT.md)').querySelectorAll('.file-link').length, 1);
});

test('API-shaped paths are linked and simply fail to resolve when clicked', () => {
  assert.deepEqual(links('调用 /api/bridge/devices'), ['/api/bridge/devices']);
});

test('inline code links any relative path; code blocks link only / and ~ paths', () => {
  const host = render('改动在 `src/orders` 和 `src/orders/list.ts:3`，运行 `npm test`');
  const codes = [...host.querySelectorAll('code')];
  assert.equal(codes[0].querySelector('.path-link').dataset.path, 'src/orders');
  assert.equal(codes[1].querySelector('.path-link').dataset.path, 'src/orders/list.ts:3');
  assert.equal(codes[2].querySelector('.path-link'), null);
  assert.deepEqual(links('`cat src/a.ts | head`'), ['src/a.ts']);
  assert.deepEqual(links('`~/研究/报告.md`'), ['~/研究/报告.md']);
  assert.deepEqual(links('`origin/main`'), ['origin/main']);
  assert.deepEqual(links('`@tauri-apps/api/core` 和 `a/b c`'), []);

  const block = render('```bash\ncd ~/work/shop-app\nnpm test -- src/orders/list.test.ts\ncat "/tmp/build/report.html"\ncurl https://example.com/a/b\n```');
  assert.deepEqual([...block.querySelectorAll('pre .path-link')].map(link => link.dataset.path),
    ['~/work/shop-app', '/tmp/build/report.html']);
  assert.equal(block.querySelector('pre code').textContent,
    'cd ~/work/shop-app\nnpm test -- src/orders/list.test.ts\ncat "/tmp/build/report.html"\ncurl https://example.com/a/b');
  assert.equal(block.querySelector('.code-block-head .path-link'), null);
});

test('Mermaid sources and documents are not linkified', () => {
  assert.equal(render('```mermaid\nflowchart LR\nA[/home/u/a/b.md]-->B\n```').querySelector('.path-link'), null);
  const documentHtml = window.renderMdDocument('see /home/u/a/b.md', html => {
    const root = window.document.createElement('div');
    root.innerHTML = html;
    return root;
  });
  assert.doesNotMatch(documentHtml, /path-link/);
});

test('path links are escaped text and stable while a reply streams', () => {
  const host = window.document.createElement('div');
  window.renderStreamMd(host, '结果在 /home/u/a/RE');
  assert.equal(host.querySelector('.path-link').dataset.path, '/home/u/a/RE');
  window.renderStreamMd(host, '结果在 /home/u/a/REPORT.md');
  window.renderStreamMd(host, '结果在 /home/u/a/REPORT.md，另见 `src/x.ts`');
  assert.deepEqual([...host.querySelectorAll('.path-link')].map(link => link.dataset.path),
    ['/home/u/a/REPORT.md', 'src/x.ts']);
  assert.equal(host.innerHTML, window.renderAssistantText('结果在 /home/u/a/REPORT.md，另见 `src/x.ts`'));
  assert.equal(render('`/tmp/a/"onclick="x.md`').querySelector('[onclick]'), null);
});
