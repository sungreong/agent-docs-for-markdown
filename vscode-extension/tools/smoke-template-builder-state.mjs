import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const moduleRoot = process.env.MPS_PLAYWRIGHT_MODULE_ROOT;
const chromePath = process.env.MPS_CHROME_PATH;
if (!moduleRoot || !chromePath) throw new Error('Set MPS_PLAYWRIGHT_MODULE_ROOT and MPS_CHROME_PATH');
const { chromium } = await import(pathToFileURL(path.join(moduleRoot, 'playwright', 'index.mjs')).href);
const publicRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const browser = await chromium.launch({ executablePath: chromePath, headless: true });

async function openBuilder(state) {
  const page = await browser.newPage();
  await page.addInitScript((initialState) => {
    window.__builderState = initialState;
    window.acquireVsCodeApi = () => ({
      getState: () => window.__builderState,
      setState: (next) => { window.__builderState = next; },
      postMessage: () => {},
    });
  }, state);
  await page.route('http://mps.test/**', async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const target = path.resolve(publicRoot, `.${pathname}`);
    if (!target.startsWith(publicRoot + path.sep)) return route.fulfill({ status: 404 });
    const type = target.endsWith('.js') ? 'application/javascript' : target.endsWith('.css') ? 'text/css' : 'text/html';
    return route.fulfill({ body: await fs.readFile(target), contentType: type });
  });
  await page.goto('http://mps.test/template-builder-vscode.html');
  await page.locator('.palette-item').first().waitFor();
  return page;
}

try {
  const first = await openBuilder(null);
  await first.locator('.palette-item').first().dragTo(first.locator('#dropZone'));
  await first.locator('.canvas-item, .slide-group').first().waitFor();
  const itemCount = await first.locator('.canvas-item, .slide-group').count();
  await first.locator('.canvas-item .edit, .slide-group .edit').first().click();
  await first.locator('.item-textarea:visible').first().fill('Edited before hiding the panel');
  await first.locator('.preview-tab[data-tab="md"]').click();
  const saved = await first.evaluate(() => window.__builderState);
  assert.equal(saved.items.length, itemCount);
  assert.equal(saved.items[0].text, 'Edited before hiding the panel');
  assert.equal(saved.activeTab, 'md');
  await first.close();

  const restored = await openBuilder(saved);
  assert.equal(await restored.locator('.canvas-item, .slide-group').count(), itemCount);
  assert.equal(await restored.evaluate(() => window.__builderState.items.length), itemCount);
  assert.match(await restored.locator('#previewMd').innerText(), /Edited before hiding the panel/);
  assert.equal(await restored.locator('#previewMd').isVisible(), true);
  await restored.close();
  console.log('template builder state smoke passed');
} finally {
  await browser.close();
}
