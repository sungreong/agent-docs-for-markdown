// Browser guard for the responsive table of contents.
// Drives Chrome/Edge over raw CDP (no extra dependency). When no browser can be
// launched the guard reports SKIPPED and exits 0 unless REQUIRE_BROWSER=1.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import vm from 'node:vm';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(repoRoot, 'scripts', 'md-to-html.mjs');
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mps-responsive-outline-'));
const port = 9333 + Math.floor(Math.random() * 500);

const candidates = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

async function findBrowser() {
  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // try next
    }
  }
  return '';
}

function skip(reason) {
  console.log(`responsive outline browser guard SKIPPED: ${reason}`);
  return fs.rm(tmp, { recursive: true, force: true }).then(() => process.exit(process.env.REQUIRE_BROWSER === '1' ? 1 : 0));
}

const browserPath = await findBrowser();
if (!browserPath) await skip('no Chrome/Edge executable found (set CHROME_PATH)');

// ---------- fixtures ----------
const filler = Array.from({ length: 24 }, (_, i) => `단락 ${i + 1}: 긴 한글 문장이 반복되어 본문 높이를 만들고 스크롤 이동을 검증합니다.`).join('\n\n');
const PB = '\n---\n{: .page-break}\n\n';
const sections = (n) =>
  Array.from({ length: n }, (_, i) => `## 같은 제목\n\n${filler}\n\n### 세부 항목 매우 긴 한글 제목이 좁은 화면에서 줄바꿈되어야 하는 경우 ${i}\n\n${filler}`).join('\n\n');
const singleMd = `---\ntitle: Single\ntoc: true\ntocDepth: 3\n---\n\n# 단일 페이지 문서\n\n${sections(3)}\n`;
const multiMd = `---\ntitle: Multi\ntoc: true\ntocDepth: 3\n---\n\n# 첫 장\n\n${sections(1)}${PB}# 둘째 장\n\n${sections(1)}${PB}# 셋째 장\n\n${sections(1)}\n`;
await fs.writeFile(path.join(tmp, 'single.md'), singleMd);
await fs.writeFile(path.join(tmp, 'multi.md'), multiMd);

async function convert(name, ...args) {
  const out = path.join(tmp, `${name}.html`);
  await execFileAsync(process.execPath, [cli, path.join(tmp, `${name.split('.')[0]}.md`), '--out', out, ...args], { cwd: repoRoot, maxBuffer: 1 << 26 });
  return out;
}
const singleStandalone = await convert('single.standalone', '--standalone');
const multiStandalone = await convert('multi.standalone', '--standalone');
const multiBlog = await convert('multi.blog', '--export-target', 'blog-embed');
const blogFragment = await fs.readFile(multiBlog, 'utf8');
const extensionRequire = createRequire(path.join(repoRoot, 'vscode-extension/package.json'));
const ts = extensionRequire('typescript');
const bridgeSource = await fs.readFile(path.join(repoRoot, 'vscode-extension/src/webview/previewEnhancements.ts'), 'utf8');
const bridgeModule = { exports: {} };
vm.runInNewContext(ts.transpileModule(bridgeSource, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, { exports: bridgeModule.exports });
const bridgedFiles = {};
for (const mode of ['auto', 'slides', 'stack']) {
  const file = path.join(tmp, 'preview-' + mode + '.html');
  await fs.writeFile(file, bridgeModule.exports.injectPreviewEnhancements(await fs.readFile(multiStandalone, 'utf8'), {
    preferredViewMode: mode, outlineCollapsed: false,
    appearance: { appearance: 'default', appearanceBackground: 'default', appearanceRadius: 'default', appearanceFrame: 'default', viewerChrome: 'full' },
  }));
  bridgedFiles[mode] = file;
}

const hostPath = path.join(tmp, 'host.html');
await fs.writeFile(
  hostPath,
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  body{margin:0;font-family:sans-serif}
  header.host{position:fixed;top:0;left:0;right:0;height:80px;background:#fde68a;z-index:1000}
  main{padding-top:96px;--mps-host-header-offset:80px}
  .col{width:360px;margin:0 0 40px;transform:translateZ(0);overflow:hidden}
</style></head><body>
<header class="host" id="host-header">HOST HEADER</header>
<main><div class="col" id="c1">${blogFragment}</div><div class="col" id="c2">${blogFragment}</div></main></body></html>`,
);

// ---------- CDP plumbing ----------
const userDataDir = path.join(tmp, 'profile');
const child = spawn(
  browserPath,
  [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--disable-crash-reporter',
    '--disable-breakpad',
    '--disable-extensions',
    'about:blank',
  ],
  { stdio: 'ignore' },
);
let browserExited = false;
child.on('exit', () => {
  browserExited = true;
});

async function waitForJson(url) {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    if (browserExited) throw new Error('browser exited during startup');
    try {
      const res = await fetch(url);
      if (res.ok) return res.json();
    } catch {
      // not ready
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`timed out waiting for ${url}`);
}

async function cleanup() {
  try {
    if (!browserExited) child.kill();
    child.unref();
  } catch {
    // ignore
  }
  await new Promise((r) => setTimeout(r, 300));
  await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
}

let targets;
try {
  targets = await waitForJson(`http://127.0.0.1:${port}/json/list`);
} catch (error) {
  await cleanup();
  await skip(`browser could not be started (${error.message})`);
}
const page = targets.find((t) => t.type === 'page') || targets[0];
// Node 18/20 have no global WebSocket, so use a tiny RFC 6455 client over http upgrade.
function connectWebSocket(url) {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const key = randomBytes(16).toString('base64');
    const req = http.request({
      host: target.hostname,
      port: target.port,
      path: target.pathname + target.search,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13' },
    });
    req.on('error', reject);
    req.on('upgrade', (_res, sock) => {
      const handlers = { message: [] };
      let buffer = Buffer.alloc(0);
      let fragments = [];
      sock.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        for (;;) {
          if (buffer.length < 2) return;
          const fin = (buffer[0] & 0x80) !== 0;
          const opcode = buffer[0] & 0x0f;
          let length = buffer[1] & 0x7f;
          let offset = 2;
          if (length === 126) {
            if (buffer.length < 4) return;
            length = buffer.readUInt16BE(2);
            offset = 4;
          } else if (length === 127) {
            if (buffer.length < 10) return;
            length = Number(buffer.readBigUInt64BE(2));
            offset = 10;
          }
          if (buffer.length < offset + length) return;
          const payload = buffer.subarray(offset, offset + length);
          buffer = buffer.subarray(offset + length);
          if (opcode === 0x8) return sock.end();
          if (opcode === 0x1 || opcode === 0x0) {
            fragments.push(payload);
            if (fin) {
              const text = Buffer.concat(fragments).toString('utf8');
              fragments = [];
              handlers.message.forEach((fn) => fn({ data: text }));
            }
          }
        }
      });
      resolve({
        addEventListener(type, fn) {
          if (type === 'message') handlers.message.push(fn);
        },
        send(text) {
          const payload = Buffer.from(text, 'utf8');
          const mask = randomBytes(4);
          let header;
          if (payload.length < 126) header = Buffer.from([0x81, 0x80 | payload.length]);
          else if (payload.length < 65536) {
            header = Buffer.alloc(4);
            header[0] = 0x81;
            header[1] = 0x80 | 126;
            header.writeUInt16BE(payload.length, 2);
          } else {
            header = Buffer.alloc(10);
            header[0] = 0x81;
            header[1] = 0x80 | 127;
            header.writeBigUInt64BE(BigInt(payload.length), 2);
          }
          const masked = Buffer.from(payload);
          for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i % 4];
          sock.write(Buffer.concat([header, mask, masked]));
        },
        close() {
          sock.destroy();
        },
      });
    });
    req.end();
  });
}
const socket = await connectWebSocket(page.webSocketDebuggerUrl);
let seq = 0;
const pending = new Map();
const loadWaiters = [];
socket.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
  } else if (msg.method === 'Page.loadEventFired') {
    loadWaiters.splice(0).forEach((fn) => fn());
  }
});
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
async function evaluate(expression) {
  const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
  return res.result.value;
}
async function setViewport(width, height = 800) {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await new Promise((r) => setTimeout(r, 120));
}
async function open(file, hash = '') {
  const loaded = new Promise((r) => loadWaiters.push(r));
  await send('Page.navigate', { url: (/^(https?|file):/.test(file) ? file : pathToFileURL(file).href) + hash });
  await loaded;
  await new Promise((r) => setTimeout(r, 200));
}
await send('Page.enable');
await send('Runtime.enable');

const results = [];
const record = (name, fn) => results.push({ name, fn });

const measure = `(() => {
  const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, width: b.width, height: b.height }; };
  const outline = document.querySelector('.export-outline');
  const inline = document.querySelector('.export-inline-toc');
  const summary = inline && inline.querySelector('summary');
  return {
    outlineDisplay: outline ? getComputedStyle(outline).display : 'none',
    outlineBox: r(outline),
    inlineDisplay: inline ? getComputedStyle(inline).display : 'none',
    inlineOpen: inline ? inline.open : null,
    summaryBox: r(summary),
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  };
})()`;

for (const [label, file] of [['single-page', singleStandalone], ['multi-page', multiStandalone]]) {
  record(`standalone ${label}: 979/980 boundary, narrow widths, resize sequence`, async () => {
    await setViewport(1280);
    await open(file);
    let m = await evaluate(measure);
    assert.notEqual(m.outlineDisplay, 'none', 'desktop keeps fixed outline');
    assert.equal(m.inlineDisplay, 'none', 'desktop hides inline TOC');

    await setViewport(979);
    m = await evaluate(measure);
    assert.equal(m.outlineDisplay, 'none', '979px hides the fixed outline');
    assert.equal(m.outlineBox.width, 0, 'hidden outline has no box');
    assert.notEqual(m.inlineDisplay, 'none', '979px shows inline TOC');
    assert.equal(m.inlineOpen, false, 'inline TOC starts collapsed');
    assert.ok(m.summaryBox.height >= 44, `summary touch target >= 44px (got ${m.summaryBox.height})`);
    const summaryReachable = await evaluate(`(() => {
      scrollTo(0, 0);
      const summary = document.querySelector('.export-inline-toc > summary');
      const b = summary.getBoundingClientRect();
      const hit = document.elementFromPoint(b.left + 24, b.top + b.height / 2);
      return hit && (summary === hit || summary.contains(hit));
    })()`);
    assert.equal(summaryReachable, true, 'Style menu must not cover the TOC summary');

    // open, jump, and verify the open panel pushes content instead of overlaying it
    await evaluate(`document.querySelector('.export-inline-toc summary').click()`);
    const open1 = await evaluate(`(() => {
      const inline = document.querySelector('.export-inline-toc');
      const box = inline.getBoundingClientRect();
      const link = inline.querySelector('.md-toc a');
      const lb = link.getBoundingClientRect();
      const hit = document.elementFromPoint(lb.left + 4, lb.top + lb.height / 2);
      const next = inline.nextElementSibling;
      return { open: inline.open, hitIsLink: hit === link || link.contains(hit), nextTop: next ? next.getBoundingClientRect().top : null, bottom: box.bottom };
    })()`);
    assert.equal(open1.open, true);
    assert.ok(open1.hitIsLink, 'TOC link is hit-testable (nothing overlays it)');
    if (open1.nextTop !== null) assert.ok(open1.nextTop >= open1.bottom - 1, 'content below starts after the open TOC');
    const jumped = await evaluate(`(() => {
      const links = [...document.querySelectorAll('.export-inline-toc .md-toc a')];
      const last = links[links.length - 1];
      last.click();
      const id = decodeURIComponent(last.getAttribute('href').slice(1));
      return { id, exists: Boolean(document.getElementById(id)), hash: decodeURIComponent(location.hash.slice(1)) };
    })()`);
    assert.ok(jumped.exists, 'last TOC target exists');
    assert.equal(jumped.hash, jumped.id, 'link navigation updates hash');

    await setViewport(980);
    m = await evaluate(measure);
    assert.notEqual(m.outlineDisplay, 'none', '980px shows fixed outline again');
    assert.equal(m.inlineDisplay, 'none', '980px hides inline TOC');
    for (const width of [768, 390, 320]) {
      await setViewport(width);
      m = await evaluate(measure);
      assert.equal(m.outlineDisplay, 'none', `${width}px hides fixed outline`);
      assert.notEqual(m.inlineDisplay, 'none', `${width}px shows inline TOC`);
      assert.ok(m.scrollWidth <= m.clientWidth + 1, `${width}px has no horizontal overflow (${m.scrollWidth} > ${m.clientWidth})`);
    }
  });
}

record('standalone: expanded desktop outline does not overlap body', async () => {
  await setViewport(1280);
  await open(singleStandalone);
  const m = await evaluate(`(() => {
    const outline = document.querySelector('.export-outline').getBoundingClientRect();
    const doc = document.querySelector('.studio-document').getBoundingClientRect();
    return { outlineLeft: outline.left, docRight: doc.right, collapsed: document.querySelector('.export-outline').classList.contains('is-collapsed') };
  })()`);
  if (!m.collapsed) assert.ok(m.docRight <= m.outlineLeft + 1, `document (${m.docRight}) must end before outline (${m.outlineLeft})`);
  const aria = await evaluate(`document.querySelector('[data-outline-toggle]').getAttribute('aria-expanded')`);
  assert.equal(aria, m.collapsed ? 'false' : 'true');
  await evaluate(`document.querySelector('[data-outline-toggle]').click()`);
  const after = await evaluate(`({ c: document.querySelector('.export-outline').classList.contains('is-collapsed'), a: document.querySelector('[data-outline-toggle]').getAttribute('aria-expanded') })`);
  assert.equal(after.a, after.c ? 'false' : 'true', 'aria-expanded tracks collapsed state');
});

record('standalone without JS: narrow summary opens and links are present', async () => {
  await send('Emulation.setScriptExecutionDisabled', { value: true });
  try {
    await setViewport(390);
    await open(multiStandalone);
    const m = await evaluate(measure).catch(() => null);
    // Runtime.evaluate still works with scripts disabled for the page.
    assert.ok(m, 'measure ran');
    assert.equal(m.outlineDisplay, 'none', 'fixed outline hidden before/without JS');
    assert.notEqual(m.inlineDisplay, 'none');
    assert.equal(m.inlineOpen, false);
    await evaluate(`document.querySelector('.export-inline-toc summary').click()`);
    assert.equal(await evaluate(`document.querySelector('.export-inline-toc').open`), true);
  } finally {
    await send('Emulation.setScriptExecutionDisabled', { value: false });
  }
});

const hostMeasure = `(() => {
  const roots = [...document.querySelectorAll('.mps-embed-root')];
  return roots.map((root) => {
    const d = root.querySelector('details.mps-embed-toc');
    return { width: root.getBoundingClientRect().width, open: d.open, outline: Boolean(root.querySelector('.export-outline')) };
  });
})()`;

record('blog-embed host fixture: container-width policy, user state, offset, multi-embed', async () => {
  await setViewport(1280);
  await open(hostPath);
  let roots = await evaluate(hostMeasure);
  assert.equal(roots.length, 2);
  assert.ok(roots.every((x) => x.width <= 361 && x.open === false), 'viewport 1280 with 360px column still collapses');
  assert.ok(roots.every((x) => !x.outline), 'no standalone outline in blog embed');

  // user opens in narrow bucket, then repeated observer-triggering resizes inside the same bucket
  await evaluate(`document.querySelector('#c1 details.mps-embed-toc summary').click()`);
  for (const w of [340, 380, 320, 360]) {
    await evaluate(`document.getElementById('c1').style.width='${w}px'`);
    await new Promise((r) => setTimeout(r, 120));
  }
  assert.equal(await evaluate(`document.querySelector('#c1 details.mps-embed-toc').open`), true, 'user-opened state survives same-bucket resizes');

  // widen -> default open, narrow again -> restores user's narrow choice (open)
  await evaluate(`document.getElementById('c2').style.width='1100px'`);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(await evaluate(`document.querySelector('#c2 details.mps-embed-toc').open`), true, 'wide container opens by default');
  await evaluate(`document.getElementById('c2').style.width='360px'`);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(await evaluate(`document.querySelector('#c2 details.mps-embed-toc').open`), false, 'back to narrow: collapsed default restored');

  // header offset: clicking a link in the second embed lands below the 80px header and inside embed 2
  await evaluate(`document.querySelector('#c2 details.mps-embed-toc').open = true`);
  const headerBefore = await evaluate(`JSON.stringify(document.getElementById('host-header').getBoundingClientRect())`);
  const landed = await evaluate(`(() => {
    const links = [...document.querySelectorAll('#c2 details.mps-embed-toc .md-toc a')];
    const link = links[Math.floor(links.length / 2)];
    link.click();
    const id = decodeURIComponent(link.getAttribute('href').slice(1));
    const target = [...document.querySelectorAll('#c2 [id]')].find((n) => n.id === id);
    const rect = target.getBoundingClientRect();
    return { top: rect.top, inSecond: document.getElementById('c2').contains(target), scrolled: window.scrollY };
  })()`);
  await new Promise((r) => setTimeout(r, 300));
  const landedAfter = await evaluate(`(() => {
    const links = [...document.querySelectorAll('#c2 details.mps-embed-toc .md-toc a')];
    const link = links[Math.floor(links.length / 2)];
    const id = decodeURIComponent(link.getAttribute('href').slice(1));
    const target = [...document.querySelectorAll('#c2 [id]')].find((n) => n.id === id);
    const rect = target.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + 5, rect.top + 5);
    return { top: rect.top, hitIsHeader: Boolean(hit && hit.closest('#host-header')) };
  })()`);
  assert.ok(landed.inSecond, 'link in second embed resolves inside the second embed');
  assert.ok(landedAfter.top >= 79, `target sits below the 80px host header (top=${landedAfter.top})`);
  assert.equal(landedAfter.hitIsHeader, false, 'target is not covered by the host header');
  const headerAfter = await evaluate(`JSON.stringify(document.getElementById('host-header').getBoundingClientRect())`);
  assert.equal(headerAfter, headerBefore, 'host header geometry unchanged');
});

record('blog-embed without JS: details TOC opens natively', async () => {
  await send('Emulation.setScriptExecutionDisabled', { value: true });
  try {
    await setViewport(1280);
    await open(hostPath);
    const state = await evaluate(`(() => { const d = document.querySelector('#c1 details.mps-embed-toc'); const s = d.querySelector('summary'); const open0 = d.open; s.click(); return { open0, open1: d.open, h: s.getBoundingClientRect().height, links: d.querySelectorAll('a[href^="#"]').length }; })()`);
    assert.equal(state.open0, false);
    assert.equal(state.open1, true);
    assert.ok(state.h >= 44);
    assert.ok(state.links > 0);
  } finally {
    await send('Emulation.setScriptExecutionDisabled', { value: false });
  }
});

// ---- extra edge cases: slide mode, viewerChrome, long titles / 200% zoom ----
const chromeMd = (chrome) => multiMd.replace('toc: true', `toc: true\nviewerChrome: ${chrome}`);
await fs.writeFile(path.join(tmp, 'multi-minimal.md'), chromeMd('minimal'));
await fs.writeFile(path.join(tmp, 'multi-hidden.md'), chromeMd('hidden'));
await fs.writeFile(path.join(tmp, 'single-minimal.md'), singleMd.replace('toc: true', 'toc: true\nviewerChrome: minimal'));
await fs.writeFile(path.join(tmp, 'single-hidden.md'), singleMd.replace('toc: true', 'toc: true\nviewerChrome: hidden'));
const edgeFiles = {};
for (const name of ['multi-minimal', 'multi-hidden', 'single-minimal', 'single-hidden']) {
  edgeFiles[name] = await convert(`${name}.standalone`, '--standalone');
}

const edgeMeasure = `(() => {
  const vis = (el) => { if (!el) return false; const cs = getComputedStyle(el); const b = el.getBoundingClientRect(); return cs.display !== 'none' && cs.visibility !== 'hidden' && b.width > 0 && b.height > 0; };
  const inline = document.querySelector('.export-inline-toc');
  const outline = document.querySelector('.export-outline');
  const pages = [...document.querySelectorAll('.doc-page')];
  const activePage = pages.find((p) => vis(p));
  const ab = activePage ? activePage.getBoundingClientRect() : null;
  const nav = document.querySelector('.export-slide-nav');
  const nb = nav ? nav.getBoundingClientRect() : null;
  const sum = inline && inline.querySelector('summary');
  return {
    bodyClass: document.body.className,
    inlineVisible: vis(inline), outlineVisible: vis(outline),
    summaryVisible: vis(sum), summaryHeight: sum ? sum.getBoundingClientRect().height : 0,
    slide: Boolean(ab), pageTop: ab && ab.top, pageBottom: ab && ab.bottom, pageRight: ab && ab.right,
    navVisible: vis(nav), navTop: nb && nb.top, innerHeight, innerWidth,
    scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth,
    inlineBottom: inline ? inline.getBoundingClientRect().bottom : null,
  };
})()`;

record('standalone slide mode (680-979px): TOC reachable, slide not overlapped by TOC', async () => {
  for (const width of [800, 700]) {
    await setViewport(width, 700);
    await open(multiStandalone);
    const initialScrollY = await evaluate('scrollY');
    // Slide mode scrolls the active slide into view on load; the TOC sits above it
    // and is reached by scrolling up. Measure from the top so overlap is real.
    await evaluate('scrollTo(0, 0)');
    let m = await evaluate(edgeMeasure);
    console.log(`       [info] ${width}px initialScrollY=${initialScrollY} body="${m.bodyClass}" slide=${m.slide} pageTop=${m.pageTop} pageBottom=${m.pageBottom} navTop=${m.navTop} inlineBottom=${m.inlineBottom}`);
    assert.equal(m.outlineVisible, false, `${width}px: fixed outline hidden`);
    assert.equal(m.inlineVisible, true, `${width}px: inline TOC visible`);
    assert.ok(m.summaryHeight >= 44);
    assert.ok(m.scrollWidth <= m.clientWidth + 1, `${width}px: no horizontal overflow`);
    if (m.slide) {
      assert.ok(m.pageTop >= m.inlineBottom - 1, `${width}px: slide starts below the TOC (pageTop ${m.pageTop} vs ${m.inlineBottom})`);
      // open TOC must still not cover the slide navigation controls
      await evaluate(`document.querySelector('.export-inline-toc summary').click()`);
      const open = await evaluate(`(() => { const nav = document.querySelector('.export-slide-nav'); const b = nav.getBoundingClientRect(); const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return { navReachable: nav.contains(hit), pageTop: [...document.querySelectorAll('.doc-page')].filter((p) => getComputedStyle(p).display !== 'none').map((p) => p.getBoundingClientRect().top)[0], tocBottom: document.querySelector('.export-inline-toc').getBoundingClientRect().bottom }; })()`);
      assert.ok(open.navReachable, `${width}px: slide navigation stays clickable with TOC open`);
    }
  }
});

for (const chrome of ['minimal', 'hidden']) {
  record(`standalone viewerChrome=${chrome}: narrow TOC reachable, outline hidden, desktop unchanged`, async () => {
    for (const key of [`single-${chrome}`, `multi-${chrome}`]) {
      await setViewport(390, 800);
      await open(edgeFiles[key]);
      const narrow = await evaluate(edgeMeasure);
      assert.equal(narrow.outlineVisible, false, `${key}@390: fixed outline hidden`);
      console.log(`       [info] ${key}@390 inlineVisible=${narrow.inlineVisible}`);
      assert.equal(narrow.inlineVisible, true, `${key}@390: explicitly requested TOC stays reachable`);
      assert.ok(narrow.scrollWidth <= narrow.clientWidth + 1);
      await setViewport(1280, 800);
      await open(edgeFiles[key]);
      const wide = await evaluate(edgeMeasure);
      assert.equal(wide.inlineVisible, false, `${key}@1280: inline TOC hidden`);
      if (chrome === 'hidden') assert.equal(wide.outlineVisible, false, `${key}@1280: hidden chrome hides outline`);
      else assert.equal(wide.outlineVisible, true, `${key}@1280: minimal chrome keeps outline`);
    }
  });
}

record('long Korean titles / ~200% zoom (160px & 320px css width): no clipping or overflow', async () => {
  for (const file of [singleStandalone, multiBlog]) {
    for (const width of [160, 320]) {
      await setViewport(width, 700);
      await open(file === multiBlog ? hostPath : file);
      await evaluate(`(() => { const d = document.querySelector('details.export-inline-toc, details.mps-embed-toc'); d.open = true; })()`);
      const m = await evaluate(`(() => {
        const d = document.querySelector('details.export-inline-toc, details.mps-embed-toc');
        const links = [...d.querySelectorAll('a')];
        const clipped = links.filter((a) => a.scrollWidth > a.clientWidth + 1 || a.getBoundingClientRect().right > d.getBoundingClientRect().right + 1).length;
        return { clipped, tocRight: d.getBoundingClientRect().right, vw: document.documentElement.clientWidth, sw: document.documentElement.scrollWidth };
      })()`);
      assert.equal(m.clipped, 0, `${width}px: TOC links wrap instead of clipping`);
      if (file !== multiBlog) assert.ok(m.sw <= m.vw + 1, `${width}px: no page overflow (${m.sw} > ${m.vw})`);
    }
  }
});

record('inline TOC selects hidden slides and hash navigation restores a heading', async () => {
  await setViewport(800, 800);
  await open(multiStandalone);
  await evaluate(`document.querySelector('.export-inline-toc').open = true`);
  const id = await evaluate(`(() => {
    const links = [...document.querySelectorAll('.export-inline-toc a')];
    const link = links[links.length - 1];
    link.click();
    return decodeURIComponent(link.hash.slice(1));
  })()`);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(await evaluate(`getComputedStyle(document.getElementById(${JSON.stringify(id)}).closest('.doc-page')).display !== 'none'`), true, 'inline TOC must activate the target slide, not just change the hash');
  await evaluate(`location.hash = document.querySelector('.export-inline-toc a').hash`);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(await evaluate(`document.querySelector('.doc-page.is-slide-active').dataset.pageNumber`), '1', 'hash navigation must restore the target slide');
  await open(singleStandalone);
  await open(multiStandalone, '#' + encodeURIComponent(id));
  assert.equal(await evaluate(`getComputedStyle(document.getElementById(${JSON.stringify(id)}).closest('.doc-page')).display !== 'none'`), true, 'opening a heading URL must activate its slide');
});

record('slide Fit reserves the expanded outline width and collapsed inline TOC height', async () => {
  await setViewport(1000, 1200);
  await open(multiStandalone);
  assert.equal(await evaluate(`document.querySelector('.export-outline').classList.contains('is-collapsed')`), true, 'slide outline starts collapsed');
  assert.equal(await evaluate(`document.querySelector('[data-outline-toggle]').getAttribute('aria-expanded')`), 'false');
  await evaluate(`document.querySelector('[data-outline-toggle]').click(); document.querySelector('[data-action="zoom-fit"]').click()`);
  assert.equal(await evaluate(`document.querySelector('.export-outline').classList.contains('is-collapsed')`), false, 'slide outline opens');
  const desktop = await evaluate(`(() => {
    const page = document.querySelector('.doc-page.is-slide-active').getBoundingClientRect();
    const outline = document.querySelector('.export-outline').getBoundingClientRect();
    return { pageRight: page.right, outlineLeft: outline.left };
  })()`);
  assert.ok(desktop.pageRight <= desktop.outlineLeft + 1, 'Fit must keep the actual slide clear of the expanded outline');
  await setViewport(800, 500);
  await open(multiStandalone);
  await evaluate(`scrollTo(0, 0)`);
  const narrow = await evaluate(`(() => {
    const page = document.querySelector('.doc-page.is-slide-active').getBoundingClientRect();
    const nav = document.querySelector('.export-slide-nav').getBoundingClientRect();
    return { bottom: page.bottom, navTop: nav.top };
  })()`);
  assert.ok(narrow.bottom <= narrow.navTop + 1, 'Fit must account for the inline TOC above the slide');
});

record('web studio downloads all three export targets with document-wide TOC', async () => {
  const publicRoot = path.join(repoRoot, 'public');
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    const file = path.resolve(publicRoot, '.' + (pathname === '/' ? '/index.html' : pathname));
    if (!file.startsWith(publicRoot + path.sep)) { res.writeHead(403).end(); return; }
    try {
      const type = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' }[path.extname(file)] || 'text/plain';
      const content = await fs.readFile(file);
      res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
      res.end(content);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  await send('Network.enable');
  await send('Network.setBlockedURLs', { urls: ['https://esm.sh/*'] });
  const setup = await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    localStorage.setItem('markdown-agent-docs:markdown', ${JSON.stringify(multiMd.replace('toc: true', 'toc: true\nhostProvidesTitle: true'))});
    const click = HTMLAnchorElement.prototype.click;
    URL.createObjectURL = (blob) => { window.savedExport = blob; return 'blob:test-export'; };
    HTMLAnchorElement.prototype.click = function () {
      if (this.download) { window.savedFilename = this.download; return; }
      return click.call(this);
    };
  ` });
  try {
    await setViewport(1280);
    await open(`http://127.0.0.1:${server.address().port}/`);
    await new Promise((r) => setTimeout(r, 3500));
    for (const [target, filename] of [['standalone', 'document.html'], ['blog-embed', 'document.blog-embed.html'], ['fragment', 'document.fragment.html']]) {
      await evaluate(`window.savedExport = null; document.getElementById('exportTargetSelect').value = ${JSON.stringify(target)}; document.getElementById('saveHtmlBtn').click()`);
      let ready = false;
      for (let i = 0; i < 50; i += 1) {
        if (await evaluate(`Boolean(window.savedExport)`)) { ready = true; break; }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(ready, target + ': download completed');
      const saved = await evaluate(`(async () => ({ name: window.savedFilename, html: await window.savedExport.text() }))()`);
      assert.equal(saved.name, filename);
      const ids = [...saved.html.matchAll(/id="([^"]+)" class="(?:section-heading|mps-host-title-anchor)/g)].map((m) => m[1]);
      assert.equal(new Set(ids).size, ids.length);
      const nav = saved.html.match(/<nav class="md-toc[^]*?<\/nav>/);
      assert.ok(nav, target + ': paginated TOC preserved');
      for (const link of nav[0].matchAll(/href="#([^"]+)"/g)) assert.ok(ids.includes(link[1]));
      if (target === 'standalone') assert.match(saved.html, /class="export-outline"/);
      else {
        assert.match(saved.html, new RegExp('data-md-studio-export-target="' + target + '"'));
        assert.doesNotMatch(saved.html, /class="export-outline"/);
      }
      if (target === 'fragment') assert.doesNotMatch(saved.html, /<script/i);
      if (target === 'blog-embed') {
        assert.match(saved.html,/data-host-provides-title="true"/);
        assert.match(saved.html,/<span[^>]*class="mps-host-title-anchor"/);
      }
    }
  } finally {
    await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: setup.identifier });
    await send('Network.setBlockedURLs', { urls: [] });
    await new Promise((resolve) => server.close(resolve));
  }
});

record('standalone restores its automatic wide mode after shrinking and preserves manual Stack', async () => {
  await setViewport(1600);
  await open(multiStandalone);
  await setViewport(390);
  assert.equal(await evaluate(`document.body.classList.contains('export-stacked')`), true);
  await setViewport(1600);
  assert.equal(await evaluate(`document.body.classList.contains('export-slides')`), true, 'widening must restore automatic slide mode');
  await evaluate(`document.querySelector('[data-action="toggle"]').click()`);
  await setViewport(390);
  await setViewport(1600);
  assert.equal(await evaluate(`document.body.classList.contains('export-stacked')`), true, 'explicit Stack choice must survive resizing');
});

record('VS Code preview auto/slides restore wide mode and retain manual choices', async () => {
  for (const mode of ['auto', 'slides']) {
    await setViewport(1600);
    await open(bridgedFiles[mode]);
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal(await evaluate(`document.body.classList.contains('export-slides')`), true, mode + ': initially wide');
    await setViewport(800);
    assert.equal(await evaluate(`document.body.classList.contains('export-stacked')`), true, mode + ': narrow stack');
    await setViewport(1600);
    assert.equal(await evaluate(`document.body.classList.contains('export-slides')`), true, mode + ': widening restores slides');
    assert.equal(await evaluate(`document.body.classList.contains('mps-narrow-preview')`), false, mode + ': narrow layout class cleared');
    await evaluate(`document.querySelector('[data-action="toggle"]').click()`);
    await new Promise((r) => setTimeout(r, 100));
    await setViewport(390);
    await setViewport(1600);
    assert.equal(await evaluate(`document.body.classList.contains('export-stacked')`), true, mode + ': manual Stack retained');
  }
  await setViewport(1600);
  await open(bridgedFiles.stack);
  await new Promise((r) => setTimeout(r, 1000));
  await setViewport(390);
  await setViewport(1600);
  assert.equal(await evaluate(`document.body.classList.contains('export-stacked')`), true, 'configured Stack stays Stack');
});

// Exercise the actual sources of every shipped writing profile, not a single
// hand-picked demo. Each output is reopened only once, then resized in place.
const typeManifest = JSON.parse(await fs.readFile(path.join(repoRoot, 'docs/samples/adaptive-styles/generated/manifest.json'), 'utf8'));
const typeMetrics = [];
const typeProbe = `(() => {
  const root = document.querySelector('.studio-document');
  const box = root.getBoundingClientRect();
  const elements = [...root.querySelectorAll('.section-heading,.md-paragraph,.md-blockquote,.md-callout,.md-list,.md-code,.md-table-shell')];
  const spills = elements.filter((el) => {
    const b = el.getBoundingClientRect();
    return b.width > 0 && (b.left < box.left - 2 || b.right > box.right + 2);
  }).map((el) => ({ className: el.className, left: el.getBoundingClientRect().left, right: el.getBoundingClientRect().right, rootLeft: box.left, rootRight: box.right })).slice(0, 6);
  return { viewport: innerWidth, rootWidth: box.width, documentWidth: document.documentElement.scrollWidth,
    spills, paragraphWidth: root.querySelector('.md-paragraph')?.getBoundingClientRect().width,
    tocCount: root.querySelectorAll('.md-toc a').length,
    grids: [...root.querySelectorAll('.multi-column-grid,.half-bleed-grid,.section-metrics-dashboard > .md-list,.section-contrast-pair')].map((el) => getComputedStyle(el).gridTemplateColumns.split(' ').length)
  };
})()`;
const componentMd = `---\ntitle: 기술 블로그 구성요소\ntoc: true\nappearance: reader\n---\n
# 좁고 넓은 컨테이너의 긴 한글 커버 제목 {.cover}

> 호스트 스킨이 인용문에 float나 폭을 지정해도 본문 흐름에서 읽을 수 있어야 합니다.

## 기술 블로그 본문

기술 블로그는 충분한 읽기 폭을 확보하고 표와 코드를 별도 스크롤 영역으로 유지해야 합니다.

## 비교 {.two-column}

### 이전

좁은 화면 내용입니다.

### 이후

넓은 화면 내용입니다.

## 지표 {.metrics-dashboard}

- 지표 하나
- 지표 둘
- 지표 셋
- 지표 넷

## 대조 {.contrast-pair}

첫 번째 설명입니다.

두 번째 설명입니다.

## 이미지와 본문 {.half-bleed}

![테스트 이미지](data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==)

작은 화면에서는 이미지와 설명을 위아래로 표시합니다.
`;
const componentInput = path.join(tmp, 'components.md');
await fs.writeFile(componentInput, componentMd);
const cases = [...typeManifest.profiles.map((profile) => ({ id: profile.id, input: path.join(repoRoot, 'docs/samples/adaptive-styles/generated', profile.id + '.md') })), { id: 'tech-blog-components', input: componentInput }];
for (const type of cases.filter((type) => !process.env.MPS_RESPONSIVE_TYPE_FILTER || type.id === process.env.MPS_RESPONSIVE_TYPE_FILTER)) {
  for (const target of ['standalone', 'blog-embed']) {
    const generated = path.join(tmp, type.id + '.' + target + '.matrix.html');
    await execFileAsync(process.execPath, [cli, type.input, '--out', generated, '--export-target', target, ...(target === 'standalone' ? ['--standalone'] : [])], { cwd: repoRoot, maxBuffer: 1 << 26 });
    const file = target === 'standalone' ? generated : path.join(tmp, type.id + '.matrix-host.html');
    if (target === 'blog-embed') {
      await fs.writeFile(file, '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}#article{width:100%;max-width:100%;margin:auto}</style></head><body><article id="article">' + await fs.readFile(generated, 'utf8') + '</article></body></html>');
    }
    record(type.id + ' ' + target + ': width round-trip and container reflow', async () => {
      await setViewport(1440);
      await open(file);
      const measurements = [];
      typeMetrics.push({ type: type.id, target, measurements });
      for (const width of [1440, 390, 1440, 768, 320, 1280]) {
        await setViewport(width);
        const details = await evaluate(`(() => { const d = document.querySelector('details[data-responsive-toc]'); if (d) d.open = true; return Boolean(d); })()`);
        const m = await evaluate(typeProbe);
        measurements.push(m);
        assert.ok(m.documentWidth <= width + 2, type.id + ' ' + target + ': page overflow at ' + width + ' (' + m.documentWidth + ')');
        assert.deepEqual(m.spills, [], type.id + ' ' + target + ': escaped content at ' + width + ': ' + JSON.stringify(m.spills));
        assert.ok(m.tocCount > 0, 'document navigation preserved');
        if (width < 980 && target === 'standalone') assert.ok(details, 'narrow document has its inline TOC');
      }
      assert.ok(measurements[2].rootWidth > measurements[1].rootWidth + 200, 'document grows again after widening');
      assert.ok(Math.abs(measurements[0].rootWidth - measurements[2].rootWidth) < 2, 'same wide width restores same document width');
      if (target === 'blog-embed') {
        await setViewport(1440);
        let wideContainerGrids = null;
        for (const width of [360, 1100, 360, 1100]) {
          await evaluate(`document.getElementById('article').style.width = '${width}px'`);
          await new Promise((r) => setTimeout(r, 120));
          const m = await evaluate(typeProbe);
          measurements.push(m);
          assert.ok(m.rootWidth <= width + 1);
          assert.deepEqual(m.spills, [], 'content fits narrow/wide host container');
          if (width === 360) assert.ok(m.grids.every((columns) => columns === 1), 'narrow host container collapses every multi-column layout');
          if (width === 1100) {
            if (wideContainerGrids == null) wideContainerGrids = m.grids;
            else assert.deepEqual(m.grids, wideContainerGrids, 'same host width restores the same column layout');
          }
        }
        // CMSes may strip scripts. Container reflow must remain CSS-driven.
        await send('Emulation.setScriptExecutionDisabled', { value: true });
        try {
          await open(pathToFileURL(file).href + '?without-js');
          for (const width of [360, 1100, 360]) {
            await evaluate(`document.getElementById('article').style.width = '${width}px'`);
            await new Promise((r) => setTimeout(r, 80));
            const m = await evaluate(typeProbe);
            measurements.push({ ...m, scriptsDisabled: true });
            assert.deepEqual(m.spills, [], 'CSS-only reflow keeps content inside the host container');
            if (width === 360) assert.ok(m.grids.every((columns) => columns === 1), 'CSS-only narrow layout collapses columns');
            if (width === 1100) assert.deepEqual(m.grids, wideContainerGrids, 'CSS-only widening restores desktop columns at the same host width');
          }
        } finally { await send('Emulation.setScriptExecutionDisabled', { value: false }); }
      }
      if (['technical-reference', 'editorial-blog', 'tech-blog-components'].includes(type.id)) {
        const imagesDir = path.join(repoRoot, '.mps/tistory-sidebar-analysis/responsive-screenshots');
        await fs.mkdir(imagesDir, { recursive: true });
        for (const width of [390, 1440]) {
          await setViewport(width);
          await evaluate(`(() => { const a = document.getElementById('article'); if (a) a.style.width = '100%'; const d = document.querySelector('details[data-responsive-toc]'); if (d) d.open = false; scrollTo(0, 0); })()`);
          const screenshot = await send('Page.captureScreenshot', { format: 'png' });
          await fs.writeFile(path.join(imagesDir, type.id + '-' + target + '-' + width + '.png'), Buffer.from(screenshot.data, 'base64'));
        }
      }
    });
  }
}

let failed = 0;
for (const { name, fn } of results) {
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL ${name}\n       ${error.message}`);
  }
}
socket.send(JSON.stringify({ id: 0, method: 'Browser.close' }));
await new Promise((resolve) => setTimeout(resolve, 400));
socket.close();
await fs.mkdir(path.join(repoRoot, '.mps/tistory-sidebar-analysis'), { recursive: true });
await fs.writeFile(path.join(repoRoot, '.mps/tistory-sidebar-analysis/responsive-type-matrix.json'), JSON.stringify({ scenarios: results.length, failed, types: typeMetrics }, null, 2));
await cleanup();
if (failed) {
  console.log(`responsive outline browser guard FAILED (${failed}/${results.length})`);
  process.exit(1);
}
console.log(`responsive outline browser guard passed (${results.length} scenarios)`);
