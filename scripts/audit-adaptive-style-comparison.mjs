import { spawn } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(scriptDir, '..');
const manifestPath = path.join(rootDir, 'docs', 'samples', 'adaptive-styles', 'generated', 'manifest.json');
const outputPath = path.join(rootDir, 'docs', 'qa', 'adaptive-style-browser-metrics.json');
const baseUrl = process.argv[2] || 'http://127.0.0.1:8766';
const browserCandidates = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean);

async function firstExisting(paths) {
  for (const candidate of paths) {
    try {
      await readFile(candidate);
      return candidate;
    } catch {
      // Continue to the next installed browser candidate.
    }
  }
  throw new Error('Chrome or Edge executable was not found. Set CHROME_PATH to run the browser audit.');
}

async function waitForJson(url, attempts = 80) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(url);
      if (response.ok) return response.json();
    } catch {
      // Browser startup is asynchronous.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function createCdpClient(webSocketUrl) {
  const socket = new WebSocket(webSocketUrl);
  const pending = new Map();
  const listeners = new Map();
  let sequence = 0;

  const ready = new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });

  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
      return;
    }
    const waiting = listeners.get(message.method);
    if (waiting?.length) waiting.shift()(message.params);
  });

  return {
    ready,
    send(method, params = {}) {
      const id = ++sequence;
      socket.send(JSON.stringify({ id, method, params }));
      return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    },
    once(method) {
      return new Promise((resolve) => {
        const waiting = listeners.get(method) || [];
        waiting.push(resolve);
        listeners.set(method, waiting);
      });
    },
    close() {
      socket.close();
    },
  };
}

const metricExpression = `(() => {
  const round = (value) => Math.round(Number(value || 0) * 100) / 100;
  const rect = (element) => element ? element.getBoundingClientRect() : null;
  const style = (element) => element ? getComputedStyle(element) : null;
  const parseColor = (value) => {
    const match = String(value || '').match(/rgba?\\(([^)]+)\\)/);
    if (!match) return null;
    const parts = match[1].split(',').map(Number);
    return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
  };
  const backgroundFor = (element) => {
    let current = element;
    while (current) {
      const color = parseColor(style(current).backgroundColor);
      if (color && color.a > 0) return color;
      current = current.parentElement;
    }
    return { r: 255, g: 255, b: 255, a: 1 };
  };
  const luminance = ({ r, g, b }) => {
    const channel = (value) => {
      const normalized = value / 255;
      return normalized <= 0.03928 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
  };
  const contrast = (element) => {
    if (!element) return 0;
    const foreground = parseColor(style(element).color);
    const background = backgroundFor(element);
    if (!foreground) return 0;
    const light = Math.max(luminance(foreground), luminance(background));
    const dark = Math.min(luminance(foreground), luminance(background));
    return round((light + 0.05) / (dark + 0.05));
  };
  const root = document.querySelector('.studio-document');
  const shell = document.querySelector('.document-shell');
  const paragraph = document.querySelector('.md-section > .md-paragraph')
    || document.querySelector('.document-intro > .md-paragraph')
    || document.querySelector('.md-paragraph');
  const tableShell = document.querySelector('.md-table-shell');
  const codeShell = document.querySelector('.md-code-shell, .md-code-block, pre');
  const nestedSection = document.querySelector('.md-section.level-2 > .md-section');
  const inlineCode = document.querySelector('.md-paragraph code');
  const headings = [...document.querySelectorAll('.section-heading')];
  const tocItems = [...document.querySelectorAll('.md-toc li')];
  const tocDepths = [1, 2, 3].map((depth) => {
    const item = tocItems.find((candidate) => candidate.classList.contains('toc-depth-' + depth));
    const link = item?.querySelector('a');
    return link ? { depth, x: round(rect(link).x), fontSize: style(link).fontSize, color: style(link).color } : null;
  }).filter(Boolean);
  const firstByDepth = (depth) => headings.find((heading) => heading.classList.contains('level-' + depth));
  const headingMetric = (depth) => {
    const heading = firstByDepth(depth);
    return heading ? { depth, fontSize: style(heading).fontSize, lineHeight: style(heading).lineHeight, contrast: contrast(heading) } : null;
  };
  const viewportWidth = document.documentElement.clientWidth;
  const overflowingElements = [...document.body.querySelectorAll('*')]
    .map((element) => ({
      element,
      box: rect(element),
    }))
    .filter(({ box }) => box && box.width > 0 && (box.right > viewportWidth + 1 || box.left < -1))
    .slice(0, 12)
    .map(({ element, box }) => ({
      tag: element.tagName.toLowerCase(),
      className: typeof element.className === 'string' ? element.className : '',
      left: round(box.left),
      right: round(box.right),
      width: round(box.width),
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
      overflowX: style(element).overflowX,
    }));
  return {
    viewport: { width: innerWidth, height: innerHeight },
    document: {
      clientWidth: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
      height: document.documentElement.scrollHeight,
      horizontalOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    },
    rootClass: root?.className || '',
    shellWidth: round(rect(shell)?.width),
    paragraph: paragraph ? {
      width: round(rect(paragraph).width),
      fontSize: style(paragraph).fontSize,
      lineHeight: style(paragraph).lineHeight,
      fontFamily: style(paragraph).fontFamily,
      contrast: contrast(paragraph),
    } : null,
    headings: [1, 2, 3].map(headingMetric).filter(Boolean),
    toc: {
      present: Boolean(document.querySelector('.md-toc')),
      count: tocItems.length,
      depths: tocDepths,
      aligned: tocDepths.length < 2 || Math.max(...tocDepths.map((entry) => entry.x)) - Math.min(...tocDepths.map((entry) => entry.x)) <= 1,
    },
    table: tableShell ? {
      width: round(rect(tableShell).width),
      clientWidth: tableShell.clientWidth,
      scrollWidth: tableShell.scrollWidth,
      overflowX: style(tableShell).overflowX,
    } : null,
    code: codeShell ? {
      width: round(rect(codeShell).width),
      clientWidth: codeShell.clientWidth,
      scrollWidth: codeShell.scrollWidth,
      overflowX: style(codeShell).overflowX,
    } : null,
    hierarchy: nestedSection ? {
      borderTopWidth: style(nestedSection).borderTopWidth,
      borderLeftWidth: style(nestedSection).borderLeftWidth,
      borderRadius: style(nestedSection).borderRadius,
      backgroundColor: style(nestedSection).backgroundColor,
    } : null,
    inlineCode: inlineCode ? {
      borderRadius: style(inlineCode).borderRadius,
      paddingLeft: style(inlineCode).paddingLeft,
      paddingRight: style(inlineCode).paddingRight,
    } : null,
    content: {
      headings: headings.length,
      tables: document.querySelectorAll('table').length,
      codeBlocks: document.querySelectorAll('pre').length,
    },
    overflowingElements,
  };
})()`;

const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
const browserPath = await firstExisting(browserCandidates);
const port = 9400 + Math.floor(Math.random() * 400);
const profileDir = path.join(os.tmpdir(), `mps-adaptive-style-audit-${process.pid}`);
await mkdir(profileDir, { recursive: true });

const browser = spawn(browserPath, [
  '--headless=new',
  '--disable-gpu',
  '--no-first-run',
  '--no-default-browser-check',
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${profileDir}`,
  'about:blank',
], { stdio: 'ignore' });

try {
  await waitForJson(`http://127.0.0.1:${port}/json/version`);
  const target = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' }).then((response) => response.json());
  const cdp = createCdpClient(target.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');

  const results = [];
  const viewports = [
    { name: 'desktop', width: 1280, height: 900, mobile: false },
    { name: 'mobile', width: 390, height: 844, mobile: true },
  ];

  for (const profile of manifest.profiles) {
    const measurements = {};
    for (const viewport of viewports) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: 1,
        mobile: viewport.mobile,
      });
      const loaded = cdp.once('Page.loadEventFired');
      await cdp.send('Page.navigate', { url: `${baseUrl}/generated/${profile.id}.html` });
      await loaded;
      const evaluated = await cdp.send('Runtime.evaluate', {
        expression: metricExpression,
        returnByValue: true,
        awaitPromise: true,
      });
      measurements[viewport.name] = evaluated.result.value;
    }

    const issues = [];
    for (const [viewportName, metrics] of Object.entries(measurements)) {
      if (metrics.document.horizontalOverflow) issues.push(`${viewportName}: page horizontal overflow`);
      if (metrics.paragraph?.contrast && metrics.paragraph.contrast < 4.5) issues.push(`${viewportName}: paragraph contrast below 4.5`);
      if (metrics.toc.present && !metrics.toc.aligned) issues.push(`${viewportName}: flat TOC start lines differ`);
      if (metrics.hierarchy && (metrics.hierarchy.borderLeftWidth !== '0px' || metrics.hierarchy.borderRadius !== '0px')) {
        issues.push(`${viewportName}: nested subsection still renders as a card`);
      }
      if (viewportName === 'desktop' && metrics.paragraph?.width > 850) issues.push('desktop: prose measure is too wide for sustained reading');
      if (viewportName === 'mobile' && metrics.paragraph?.width < 240) issues.push('mobile: prose measure is unusually narrow');
    }
    if (!measurements.desktop.toc.present && measurements.desktop.content.headings > 12) {
      issues.push('long document has no table of contents');
    }
    if (measurements.desktop.toc.present && measurements.desktop.toc.count < measurements.desktop.content.headings) {
      issues.push('TOC depth omits lower-level headings');
    }

    results.push({
      id: profile.id,
      label: profile.label,
      bodySha256: profile.bodySha256,
      frontmatter: profile.frontmatter,
      verdict: issues.length ? 'REVIEW' : 'PASS',
      issues,
      measurements,
    });
  }

  const report = {
    auditedAt: new Date().toISOString(),
    browser: browserPath,
    sourceBodySha256: manifest.bodySha256,
    summary: {
      profiles: results.length,
      pass: results.filter((entry) => entry.verdict === 'PASS').length,
      review: results.filter((entry) => entry.verdict === 'REVIEW').length,
      block: 0,
    },
    results,
  };

  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({ outputPath, summary: report.summary, results: results.map(({ id, verdict, issues }) => ({ id, verdict, issues })) }, null, 2));
  cdp.close();
} finally {
  browser.kill();
  await new Promise((resolve) => {
    if (browser.exitCode !== null) return resolve();
    browser.once('exit', resolve);
    setTimeout(resolve, 2000);
  });
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rm(profileDir, { recursive: true, force: true });
      break;
    } catch (error) {
      if (attempt === 4) console.warn(`Temporary browser profile cleanup deferred: ${error.message}`);
      else await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}
