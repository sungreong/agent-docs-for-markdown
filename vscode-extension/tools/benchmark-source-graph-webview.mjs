import cp from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const extensionRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const moduleRoot = process.env.MPS_PLAYWRIGHT_MODULE_ROOT;
const chromePath = process.env.MPS_CHROME_PATH;
const dbPath = process.argv[2] ? path.resolve(process.argv[2]) : null;
if (!moduleRoot || !chromePath || !dbPath) throw new Error('Set MPS_PLAYWRIGHT_MODULE_ROOT, MPS_CHROME_PATH, and pass a Source Graph DB path');
const { chromium } = await import(pathToFileURL(path.join(moduleRoot, 'playwright', 'index.mjs')).href);
const compiledPath = path.join(extensionRoot, 'dist', 'commands', 'sourceGraph.js');
const compiled = await fs.readFile(compiledPath, 'utf8');
const sourceRequire = createRequire(compiledPath);
const moduleObject = { exports: {} };
const sandbox = { module: moduleObject, exports: moduleObject.exports, require: (id) => id === 'vscode' || id.startsWith('../utils/') ? {} : sourceRequire(id), process, Buffer, setTimeout, clearTimeout, console };
vm.runInNewContext(compiled, sandbox, { filename: compiledPath });
const db = JSON.parse(cp.execFileSync(process.execPath, [path.join(extensionRoot, 'scripts', 'source-graph-query.mjs'), 'read', dbPath], { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 }));
const graphHtml = sandbox.renderSourceGraphHtml(db, { cspSource: "'self'" });
const sleepingHtml = sandbox.renderSourceGraphSleepingHtml();
const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mps-graph-webview-bench-'));
const graphFile = path.join(tempRoot, 'graph.html');
const sleepingFile = path.join(tempRoot, 'sleeping.html');
await fs.writeFile(graphFile, graphHtml);
await fs.writeFile(sleepingFile, sleepingHtml);
const browser = await chromium.launch({ executablePath: chromePath, headless: true, args: ['--enable-precise-memory-info'] });

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.addInitScript(() => {
    window.acquireVsCodeApi = () => {
      let state = null;
      try { state = window.name.startsWith('MPS_STATE:') ? JSON.parse(window.name.slice(10)) : null; } catch { /* ignore invalid state */ }
      return {
        getState: () => state,
        setState: (next) => { state = next; window.name = 'MPS_STATE:' + JSON.stringify(next); },
        postMessage: (message) => { (window.__mpsMessages ||= []).push(message); },
      };
    };
  });
  const pageCdp = await page.context().newCDPSession(page);
  const browserCdp = await browser.newBrowserCDPSession();
  const samples = [];
  for (let i = 0; i < 3; i += 1) {
    const loadStart = performance.now();
    await page.goto(pathToFileURL(graphFile).href);
    await page.locator('#graph .node').first().waitFor({ timeout: 30000 });
    const graphLoadMs = performance.now() - loadStart;
    await pageCdp.send('HeapProfiler.collectGarbage');
    await page.waitForTimeout(500);
    const active = await measure(page, pageCdp, browserCdp);

    const sleepStart = performance.now();
    await page.goto(pathToFileURL(sleepingFile).href);
    await page.locator('#resume').waitFor();
    const sleepTransitionMs = performance.now() - sleepStart;
    await pageCdp.send('HeapProfiler.collectGarbage');
    await page.waitForTimeout(500);
    const sleeping = await measure(page, pageCdp, browserCdp);
    samples.push({ graphLoadMs: Math.round(graphLoadMs), sleepTransitionMs: Math.round(sleepTransitionMs), active, sleeping });
  }
  const closeStart = performance.now();
  await page.context().close();
  const closeMs = Math.round(performance.now() - closeStart);
  await new Promise((resolve) => setTimeout(resolve, 500));
  const { processInfo: afterCloseProcesses } = await browserCdp.send('SystemInfo.getProcessInfo');
  const rendererCountAfterClose = afterCloseProcesses.filter((item) => item.type === 'renderer').length;
  const result = {
    indexedMarkdownFiles: db.tables.documents.length,
    graphHtmlMiB: Math.round(Buffer.byteLength(graphHtml) / 1048576 * 10) / 10,
    sleepingHtmlKiB: Math.round(Buffer.byteLength(sleepingHtml) / 1024 * 10) / 10,
    closeMs,
    rendererCountAfterClose,
    samples,
    median: {
      graphLoadMs: median(samples.map((sample) => sample.graphLoadMs)),
      activeHeapMiB: median(samples.map((sample) => sample.active.heapMiB)),
      sleepingHeapMiB: median(samples.map((sample) => sample.sleeping.heapMiB)),
      activeRendererRssMiB: median(samples.map((sample) => sample.active.rendererRssMiB)),
      sleepingRendererRssMiB: median(samples.map((sample) => sample.sleeping.rendererRssMiB)),
    },
    note: 'Isolated Chromium renderer of the actual Graph HTML, not VS Code extension-host or whole-window RSS. Heap and RSS sampled after forced GC and 500 ms. Navigation simulates webview HTML replacement.',
  };
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} finally {
  await browser.close();
  await fs.rm(tempRoot, { recursive: true, force: true });
}

async function measure(page, pageCdp, browserCdp) {
  const { usedSize } = await pageCdp.send('Runtime.getHeapUsage');
  const { nodes } = await pageCdp.send('Memory.getDOMCounters');
  const { processInfo } = await browserCdp.send('SystemInfo.getProcessInfo');
  const rendererPids = processInfo.filter((item) => item.type === 'renderer').map((item) => item.id);
  let rendererRssBytes = 0;
  for (const pid of rendererPids) {
    try {
      const output = cp.execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).WorkingSet64`], { encoding: 'utf8' });
      rendererRssBytes += Number(output.trim());
    } catch { /* renderer may exit during navigation */ }
  }
  return {
    heapMiB: Math.round(usedSize / 1048576 * 10) / 10,
    rendererRssMiB: Math.round(rendererRssBytes / 1048576 * 10) / 10,
    domNodes: nodes,
    graphNodes: await page.locator('#graph .node').count(),
    stateBytes: await page.evaluate(() => window.name.length),
  };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}
