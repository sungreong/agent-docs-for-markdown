import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createStudioServer } from '../server.js';
import { launchChromium } from './helpers/chromium-cdp.mjs';

const server = createStudioServer();
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
let browser;
try {
  const css = await fetch(origin + '/document.css');
  assert.equal(css.status, 200);
  const etag = css.headers.get('etag');
  assert.ok(etag);
  await css.text();
  assert.equal((await fetch(origin + '/document.css', { headers: { 'If-None-Match': etag } })).status, 304);
  assert.equal((await fetch(origin + '/missing.md')).status, 404);
  assert.equal((await fetch(origin, { method: 'HEAD' })).status, 200);

  browser = await launchChromium();
  const { send, evaluate, navigate, viewport } = browser;
  async function waitUntil(expression) {
    const end = Date.now() + 12000;
    while (Date.now() < end) {
      if (await evaluate(expression)) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('Timed out waiting for ' + expression + ' · ' + await evaluate('statusText.textContent'));
  }

  await send('Network.enable');
  await send('Network.setBlockedURLs', { urls: ['https://*'] });
  await viewport(1366, 768);
  await navigate(origin);
  await waitUntil('!editorFallback.hidden && !!previewRoot.firstElementChild');
  assert.equal(await evaluate("performance.getEntriesByType('resource').some(r => r.name.endsWith('source-graph.js'))"), false);
  await evaluate(`
    window.editText = (text) => {
      editorFallback.value = text;
      editorFallback.dispatchEvent(new Event('input'));
    };
    window.writes = 0;
    const save = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key.endsWith(':markdown')) writes++;
      return save.call(this, key, value);
    };
    const source = Array.from({length:120}, (_,i) => '# Slide ' + i + '\\n\\n' + 'Hello world. '.repeat(30))
      .join('\\n\\n---\\n{: .page-break}\\n');
    for (let i=0; i<20; i++) editText(source + ' ' + i);
  `);
  await waitUntil("previewRoot.querySelectorAll('.doc-page').length === 120");
  assert.equal(await evaluate('writes'), 1);
  const metrics = await evaluate(`(() => {
    document.querySelector('[data-preview-mode=slides]').click();
    let checks = 0;
    const desc = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent');
    Object.defineProperty(Node.prototype, 'textContent', { ...desc, get() {
      if (this.classList?.contains('doc-page-inner')) checks++;
      return desc.get.call(this);
    }});
    const start = performance.now();
    for (let i = 0; i < 30; i++) nextSlideBtn.click();
    const ms = performance.now() - start;
    Object.defineProperty(Node.prototype, 'textContent', desc);
    return { checks, ms, count: slideMeta.textContent };
  })()`);
  console.log(metrics);
  assert.equal(metrics.checks, 0);
  assert.equal(metrics.count, '31 / 120');
  assert.equal(await evaluate("previewRoot.querySelectorAll('.is-slide-active').length"), 1);
  await evaluate(`editText('# Same\\n\\n---\\n{: .page-break}\\n\\n# Same\\n[출처](https://example.org)')`);
  await waitUntil("outlineList.children.length === 2");
  await evaluate('outlineList.lastElementChild.click()');
  assert.equal(await evaluate('slideMeta.textContent'), '2 / 2');
  assert.equal(await evaluate('cursorMeta.textContent'), 'Ln 6, Col 1');
  assert.equal(await evaluate("previewRoot.querySelector('.is-selected').dataset.sectionId"), 'same-p2');
  for (const width of [320, 390, 768, 1024, 1120, 1321, 1440]) {
    await viewport(width, 800);
    await evaluate("document.querySelector('.pane-switcher [data-pane=preview]').click()");
    assert.ok(await evaluate(`(() => {
      const pane = previewRoot.getBoundingClientRect();
      const page = previewRoot.querySelector('.is-slide-active').getBoundingClientRect();
      return pane.width > 0 && pane.right <= innerWidth && pane.bottom <= innerHeight &&
        page.width > 0 && page.right <= pane.right + 1 && document.documentElement.scrollWidth <= innerWidth;
    })()`), 'Slide fits at ' + width);
    await evaluate("document.querySelector('.appearance-controls').open = true");
    assert.ok(await evaluate(`(() => {
      const box = document.querySelector('.appearance-control-grid').getBoundingClientRect();
      return box.right <= innerWidth && box.bottom <= innerHeight;
    })()`), 'Style menu fits at ' + width);
    await evaluate("document.querySelector('.appearance-controls').open = false");
  }

  await viewport(390, 800);
  await evaluate('sourceGraphBtn.click()');
  await waitUntil("sourceGraphOverlay.open && !!sourceGraphSvg.querySelector('.node-external')");
  await evaluate(`sourceGraphSvg.querySelector('.node-external').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
  assert.equal(await evaluate("sourceGraphDetails.querySelector('[data-source-line]').dataset.sourceLine"), '7');
  await evaluate("sourceGraphDetails.querySelector('[data-source-line]').click()");
  assert.equal(await evaluate('sourceGraphOverlay.open'), false);
  assert.equal(await evaluate('cursorMeta.textContent'), 'Ln 7, Col 1');
  // Capture downloads in this isolated browser and count asset reads per export.
  await evaluate(`
    window.assetReads = 0;
    const originalFetch = window.fetch;
    window.fetch = (url, ...args) => {
      if (String(url).endsWith('local-kpi-card.svg')) assetReads++;
      return originalFetch(url, ...args);
    };
    URL.createObjectURL = (blob) => { window.saved = blob; return 'blob:studio-test'; };
    HTMLAnchorElement.prototype.click = function () { window.filename = this.download; };
    editText('# Images\\n\\n![First](examples/assets/local-kpi-card.svg)\\n\\n![Second](examples/assets/local-kpi-card.svg)');
  `);
  await waitUntil("previewRoot.querySelectorAll('img').length === 2");
  for (const [target, file] of [['standalone', 'document.html'], ['blog-embed', 'document.blog-embed.html'], ['fragment', 'document.fragment.html']]) {
    await evaluate(`window.saved = null; assetReads = 0; exportTargetSelect.value = '${target}'; saveHtmlBtn.click()`);
    await waitUntil('!!window.saved');
    assert.equal(await evaluate('window.filename'), file);
    assert.equal(await evaluate('assetReads'), 1);
    assert.equal(await evaluate("saved.text().then(html => new DOMParser().parseFromString(html, 'text/html').querySelectorAll('img[src^=data]').length)"), 2);
  }
  await waitUntil("saveHtmlBtn.textContent === 'HTML 저장'");
  await evaluate("editText(''); window.dispatchEvent(new Event('pagehide'))");
  await navigate(origin);
  await waitUntil('!editorFallback.hidden');
  assert.equal(await evaluate('editorFallback.value'), '');
  await evaluate(`
    Storage.prototype.setItem = () => { throw new Error('quota'); };
    editorFallback.value = '# Still editable';
    editorFallback.dispatchEvent(new Event('input'));
  `);
  await waitUntil("!storageWarning.hidden && previewRoot.textContent.includes('Still editable')");
  console.log('Studio browser guard passed');
} finally {
  server.close();
  server.closeAllConnections();
  await browser?.close();
}
