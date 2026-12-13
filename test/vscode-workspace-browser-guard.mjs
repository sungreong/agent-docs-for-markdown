import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { launchChromium } from './helpers/chromium-cdp.mjs';
import { buildSourceGraphIndex } from '../public/core/source-graph.js';

const root = process.env.MPS_EXTENSION_ROOT || fileURLToPath(new URL('../vscode-extension/', import.meta.url));
const compiled = path.join(root, 'dist/commands/sourceGraph.js');
const require = createRequire(compiled);
const extension = { exports: {} };
const sandbox = { module: extension, exports: extension.exports, require: id => id === 'vscode' || id.startsWith('../utils/') ? {} : require(id), process, Buffer, setTimeout, clearTimeout, console };
vm.runInNewContext(fs.readFileSync(compiled, 'utf8'), sandbox, { filename: compiled });
const documents = Array.from({ length: 80 }, (_, i) => ({
  path: 'planning-notes-' + i + '.md',
  source: '# 연구 계획 ' + i + '\n\n[Next](planning-notes-' + ((i + 1) % 80) + '.md)',
}));
const db = buildSourceGraphIndex(documents, { root: '/docs' });
const graph = sandbox.renderSourceGraphHtml(db, { cspSource: "'self'" });
const { injectPreviewEnhancements } = require('../webview/previewEnhancements.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mps-workspace-'));
const file = name => path.join(tmp, name);
const url = name => pathToFileURL(file(name)).href;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let browser;
try {
  fs.writeFileSync(file('graph.html'), graph);
  fs.writeFileSync(file('sample.md'), '---\ntitle: Demo\ntoc: true\n---\n\n# 첫 장\n\n내용입니다.\n\n---\n{: .page-break}\n\n# 둘째 장\n\nneedle one\n\nneedle two\n');
  execFileSync(process.execPath, [path.join(root, 'scripts/md-to-html.mjs'), file('sample.md'), '--out', file('out.html'), '--standalone']);
  fs.writeFileSync(file('preview.html'), injectPreviewEnhancements(fs.readFileSync(file('out.html'), 'utf8'), {
    preferredViewMode: 'slides', language: 'ko', outlineCollapsed: true,
    appearance: { appearance: 'default', appearanceBackground: 'default', appearanceFrame: 'default', appearanceRadius: 'default', viewerChrome: 'full' },
  }));
  browser = await launchChromium();
  const read = js => browser.evaluate(js);
  async function capture(name) {
    if (!process.env.MPS_CAPTURE_DIR) return;
    const { data } = await browser.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(process.env.MPS_CAPTURE_DIR, name + '.png'), Buffer.from(data, 'base64'));
  }
  await browser.send('Page.addScriptToEvaluateOnNewDocument', {
    source: 'window.sent=[]; window.acquireVsCodeApi=()=>({getState:()=>null,setState:()=>{},postMessage:m=>window.sent.push(m)});window.errors=[];window.onerror=m=>window.errors.push(m);',
  });
  await browser.viewport(1180, 760);
  await browser.navigate(url('graph.html'));
  for (let i = 0; i < 60 && !await read('window.sent.some(m=>m.type==="graphState") && !state.running'); i++) await sleep(100);
  for (const width of [1180, 390, 320]) {
    await browser.viewport(width, 760);
    await capture('graph-' + width);
    const info = await read(`(() => {
      const graph = document.querySelector('#graph');
      const labels = [...graph.querySelectorAll('.node:not(.label-muted) text')].map(el => el.getBoundingClientRect());
      return { width: document.body.scrollWidth, nodes: graph.querySelectorAll('.node').length, visible: labels.length,
        overlap: labels.some((a,i)=>labels.slice(i+1).some(b=>a.left<b.right && a.right>b.left && a.top<b.bottom && a.bottom>b.top)),
        height: graph.clientHeight, bottom: document.querySelector('aside').getBoundingClientRect().bottom,
        details: document.querySelector('aside').innerText.slice(0, 125), errors:window.errors };
    })()`);
    console.log(width, info);
    assert.deepEqual(info.errors, []);
    assert.ok(info.nodes >= 40 && info.visible > 0 && !info.overlap);
    assert.ok(info.width <= width && info.height > 190 && info.bottom <= 761);
  }
  await read("window.originalNode=document.querySelector('.node'); window.initialZoom=document.querySelector('#zoomLevel').textContent; document.querySelector('#zoomIn').click(); true");
  await sleep(150);
  assert.ok(await read("originalNode===document.querySelector('.node') && initialZoom!==document.querySelector('#zoomLevel').textContent"));
  const center = await read("(() => { const rect=document.querySelector('#graph').getBoundingClientRect();return {x:rect.left+12,y:rect.top+12}; })()");
  const beforePan = await read("document.querySelector('#graph > g').getAttribute('transform')");
  await browser.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...center, button: 'left', buttons: 1, clickCount: 1 });
  await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: center.x + 40, y: center.y, button: 'left', buttons: 1 });
  await browser.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: center.x + 40, y: center.y, button: 'left', clickCount: 1 });
  await sleep(150);
  assert.notEqual(await read("document.querySelector('#graph > g').getAttribute('transform')"), beforePan);
  assert.ok(await read("originalNode===document.querySelector('.node')"));
  await read("for(const key of ['ArrowRight','Enter']) document.querySelector('#graph').dispatchEvent(new KeyboardEvent('keydown',{key})); true");
  assert.ok(await read("window.sent.some(m=>m.type==='openPath')"));
  await browser.viewport(1280, 850);
  await browser.navigate(url('preview.html'));
  await read("window.postMessage({type:'mps-find'},'*');true");
  await sleep(120);
  await read("window.field=document.querySelector('#mps-search-input');field.value='needle';field.dispatchEvent(new Event('input'));true");
  await sleep(500);
  await capture('preview-search');
  const result = await read("({classes: document.body.className, active:!!document.querySelector('.doc-page.is-slide-active .mps-hit-active'), hits:document.querySelectorAll('mark.mps-hit').length, errors:window.errors})");
  console.log(result);
  assert.ok(result.classes.includes('export-slides') && result.active && result.hits===2);
  assert.deepEqual(result.errors, []);
  await read("document.querySelector('#mps-search-next').click();true");
  assert.equal(await read("document.querySelector('#mps-search-count').textContent"), '2 / 2');
  for (const width of [390, 280]) {
    await browser.viewport(width, 690);
    assert.ok(await read("document.querySelector('#mps-search-close').getBoundingClientRect().right <= innerWidth && field.clientWidth > 60"));
  }
  await read("field.value='장';field.dispatchEvent(new Event('input'));field.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape', bubbles:true}));true");
  await sleep(280);
  assert.equal(await read("document.querySelectorAll('mark.mps-hit').length"), 0);
  console.log('VS Code workspace webview guard passed');
} finally {
  await browser?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
