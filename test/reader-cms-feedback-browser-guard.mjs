import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { launchChromium } from './helpers/chromium-cdp.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = process.env.MPS_READER_CMS_CLI ? path.resolve(process.env.MPS_READER_CMS_CLI) : path.join(root, 'scripts/md-to-html.mjs');
const run = promisify(execFile);
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mps-reader-fixtures-'));
const evidence = path.join(root, '.mps/reader-cms-feedback');
const screenshotPrefix = process.env.MPS_RENDER_FEEDBACK_SOURCE ? '' : 'synthetic-';
await fs.mkdir(evidence, { recursive: true });
const svg = (label) => 'data:image/svg+xml;base64,' + Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900"><rect width="1600" height="900" fill="#e9edf2"/><text x="80" y="160" font-size="60">${label}</text></svg>`).toString('base64');
const syntheticBody = `# 긴 한국어 기술 문서의 반응형 제목\n\n> 요약 인용문은 본문과 같은 왼쪽 시작선을 유지합니다.\n\n일반 기술 문단은 가용 폭의 82%를 사용하고 최대 960px를 넘지 않습니다.\n\n## 기술 자료\n\n모델 ID \`${'long-model-identifier-'.repeat(18)}\`와 URL https://example.test/${'model-'.repeat(24)} 을 포함합니다.\n\n| 모델 | 설명 |\n| --- | --- |\n| Kanana | 긴 기술 설명 |\n\n\`\`\`js\nconst model = '${'very-long-code-token-'.repeat(30)}';\n\`\`\`\n\n${Array.from({ length: 5 }, (_, i) => `![기술 그림 ${i + 1}](${svg('technical figure ' + (i + 1))})`).join('\n\n')}\n`;
const syntheticInput = path.join(tmp, 'reader.md');
await fs.writeFile(syntheticInput, '---\nappearance: reader\nappearanceRadius: none\nappearanceFrame: none\nviewerChrome: hidden\ntoc: false\n---\n\n' + syntheticBody);
const input = process.env.MPS_RENDER_FEEDBACK_SOURCE ? path.resolve(process.env.MPS_RENDER_FEEDBACK_SOURCE) : syntheticInput;
const sourceBytes = await fs.readFile(input);
const sourceSha256 = createHash('sha256').update(sourceBytes).digest('hex');
const expectedImages = sourceBytes.toString('utf8').match(/^!\[/gm)?.length || 0;
assert.equal(expectedImages, 5, 'feedback fixture must include all five real/synthetic source figures');

async function render(name, source = input, args = []) {
  const output = path.join(tmp, name + '.html');
  await run(process.execPath, [cli, source, '--out', output, ...args], { maxBuffer: 1 << 26 });
  return output;
}
const standalone = await render('standalone');
const embedded = await render('embedded', input, ['--export-target', 'blog-embed', '--host-provides-title']);
const defaultEmbed = await render('default-embed', input, ['--export-target', 'blog-embed', '--no-host-provides-title']);
const verifiedOutputs = [];
for (const [generated, expected] of [[standalone,process.env.MPS_EXPECTED_STANDALONE],[embedded,process.env.MPS_EXPECTED_BLOG_EMBED]]) {
  if (!expected) continue;
  const generatedHash = createHash('sha256').update(await fs.readFile(generated)).digest('hex');
  const expectedHash = createHash('sha256').update(await fs.readFile(expected)).digest('hex');
  assert.equal(generatedHash,expectedHash,'The tested file must match the actual project artifact: '+expected);
  verifiedOutputs.push({path:path.resolve(expected),sha256:generatedHash});
}
const modes = {};
for (const mode of ['full', 'minimal', 'hidden']) {
  const source = path.join(tmp, mode + '.md');
  await fs.writeFile(source, `---\nappearance: reader\nappearanceRadius: none\nappearanceFrame: none\nviewerChrome: ${mode}\ntoc: false\n---\n\n${syntheticBody}`);
  modes[mode] = await render(mode, source);
}
const pagedSource = path.join(tmp, 'hidden-paged.md');
await fs.writeFile(pagedSource, '---\nappearance: reader\nviewerChrome: hidden\ntoc: false\n---\n\n# First\n\nText\n\n---\n{: .page-break}\n\n# Second\n\nText\n');
const paged = await render('hidden-paged', pagedSource);

const embedHtml = await fs.readFile(embedded, 'utf8');
const hostShell = (fragment = '') => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>
body{margin:0;overflow-y:scroll}.cms-layout{width:min(720px,100%);margin:0 auto}.cms-post-header h1{font:700 36px/1.3 sans-serif;color:#24374b}.cms-post-header img{display:block;width:100%;height:auto}
.cms-content section{float:right;max-width:320px;margin-left:48px}.cms-content h1{float:right;width:190px;margin-left:80px}
.cms-content p{float:right;width:40%;max-width:180px;margin-left:58px;text-align:center;font-size:13px}
.cms-content blockquote{float:right;width:180px;max-width:180px;margin-left:64px;text-align:center}
.cms-content img{float:right;width:1600px;max-width:none;height:32px;margin-left:50px}
.cms-content table{width:1200px;margin-left:50px;float:right}.cms-content pre{width:1200px}
</style></head><body><main class="cms-layout"><header class="cms-post-header"><h1>CMS가 출력한 글 제목</h1><img alt="CMS 대표 이미지" src="${svg('CMS cover: distinct from technical figures')}"></header><article class="cms-content">${fragment}</article></main></body></html>`;
const cms = path.join(tmp, 'cms.html');
const cmsBaseline = path.join(tmp, 'cms-baseline.html');
await fs.writeFile(cms, hostShell(embedHtml));
await fs.writeFile(cmsBaseline, hostShell());
const server = http.createServer(async (req, res) => {
  const target = path.resolve(tmp, '.' + new URL(req.url, 'http://localhost').pathname);
  if (!target.startsWith(tmp + path.sep)) { res.writeHead(403).end(); return; }
  try { const data = await fs.readFile(target); res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(data); }
  catch { res.writeHead(404).end(); }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const localhost = `http://127.0.0.1:${server.address().port}`;
const browser = await launchChromium();
const rows = [];
const cases = [];
const record = (name, fn) => cases.push({ name, fn });
async function measure() {
  // Source images are intentionally lazy. Request/decode them before checking
  // all five figures, rather than mistaking off-screen deferral for breakage.
  await browser.evaluate(`Promise.all([...document.querySelectorAll('img')].map(async img=>{img.loading='eager';try{await img.decode();}catch{}}))`);
  return browser.evaluate(probe);
}
const probe = `(() => {
  const box = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return {left:b.left,right:b.right,top:b.top,width:b.width,height:b.height}; };
  const root = document.querySelector('.studio-document');
  const shell = root.querySelector('.document-shell');
  const first = (selector) => root.querySelector(selector);
  const bodyStyle = getComputedStyle(document.body);
  const ids = ['.section-heading.level-1','.md-blockquote','.md-section > .md-paragraph','.section-heading.level-2','.md-table-shell','.md-figure'];
  const images = [...root.querySelectorAll('.md-figure img')];
  return {width:innerWidth,dpr:devicePixelRatio,visualScale:visualViewport.scale,scheme:location.protocol,bodyClass:document.body.className,
    paddingLeft:parseFloat(bodyStyle.paddingLeft),paddingRight:parseFloat(bodyStyle.paddingRight),paddingTop:parseFloat(bodyStyle.paddingTop),paddingBottom:parseFloat(bodyStyle.paddingBottom),
    overflow:document.documentElement.scrollWidth>document.documentElement.clientWidth+1,
    root:box(root),rootClass:root.className,shell:box(shell),transform:getComputedStyle(root).transform,stackZoom:getComputedStyle(document.documentElement).getPropertyValue('--stacked-zoom'),
    tocCount:root.querySelectorAll('.md-toc').length,cornerRadius:getComputedStyle(first('.md-section')).borderRadius,tableBorder:getComputedStyle(first('.md-table-shell')).borderTopColor,
    axes:Object.fromEntries(ids.map((s)=>[s,box(first(s))])),
    ui:[...document.querySelectorAll('.export-style-menu,.export-outline,.export-slide-nav,.export-fallback-nav,.export-warning')].map((el)=>({className:el.className,display:getComputedStyle(el).display,box:box(el)})),
    images:images.map((img)=>({alt:img.alt,loaded:img.complete&&img.naturalWidth>0,naturalWidth:img.naturalWidth,box:box(img)})),
    figures:[...root.querySelectorAll('.md-figure')].map(box),
    tables:[...root.querySelectorAll('.md-table-shell')].map(box),
    codes:[...root.querySelectorAll('.md-code')].map(box),
    wideSurfaces:[...root.querySelectorAll('.md-section > .md-table-shell,.md-section > .md-figure,.md-section > .md-code')].filter(el=>getComputedStyle(el.parentElement).display==='block').map(el=>{const p=el.parentElement;const s=getComputedStyle(p);return {kind:el.className,width:el.getBoundingClientRect().width,parentContentWidth:p.clientWidth-parseFloat(s.paddingLeft)-parseFloat(s.paddingRight)};}),
    prose:box(first('.md-section > .md-paragraph')),
    font:getComputedStyle(first('.md-section > .md-paragraph')).fontSize,
  };
})()`;
const assertReader = (m) => {
  assert.equal(m.overflow, false, 'page overflow: ' + JSON.stringify(m));
  assert.ok(m.ui.every((el) => el.display === 'none' && el.box.width === 0), 'hidden UI takes no visible space');
  assert.ok(Math.abs(m.paddingLeft - m.paddingRight) < 1, 'body padding is symmetric');
  assert.ok(Math.abs(m.paddingTop - m.paddingBottom) < 1, 'hidden mode has no toolbar bottom spacer: '+JSON.stringify([m.width,m.paddingTop,m.paddingBottom]));
  assert.equal(m.transform, 'none', 'hidden reader must not be transformed');
  assert.equal(Number(m.stackZoom), 1);
  assert.match(m.rootClass,/appearance-reader/);
  assert.match(m.rootClass,/appearance-radius-none/);
  assert.match(m.rootClass,/appearance-frame-none/);
  assert.equal(m.cornerRadius,'0px');
  assert.equal(m.tableBorder,'rgba(0, 0, 0, 0)');
  assert.equal(m.tocCount,0,'explicit toc:false overrides profile defaults');
  const expected = Math.min(m.root.width * (m.width <= 820 ? 1 : 0.9), 1400);
  assert.ok(Math.abs(m.shell.width - expected) <= 1, `shell policy ${m.shell.width} vs ${expected}`);
  assert.ok(Math.abs(m.shell.left - m.root.left) <= 1, 'shell is left aligned');
  const axes = Object.values(m.axes).filter(Boolean);
  assert.ok(Math.max(...axes.map((b) => b.left)) - Math.min(...axes.map((b) => b.left)) <= 1, 'mixed content start lines: ' + JSON.stringify(m.axes));
  assert.ok(m.prose.width <= 961);
  if (m.width > 820) assert.ok(m.prose.width >= Math.min(m.shell.width * 0.8, 940), 'wide prose is fluid rather than 68ch');
  assert.equal(m.images.length, 5);
  for (const img of m.images) { assert.equal(img.loaded, true,'image failed: '+JSON.stringify(img)); assert.ok(img.box.width <= m.shell.width + 1); assert.ok(img.box.width <= img.naturalWidth * 2); }
  for (const table of m.tables) assert.ok(table.width <= m.shell.width + 1, 'tables scroll internally');
  for (const code of m.codes) assert.ok(code.width <= m.shell.width + 1, 'code stays in its own scroll surface');
  for (const surface of m.wideSurfaces) assert.ok(Math.abs(surface.width-surface.parentContentWidth)<=1,'wide surface uses the section width: '+JSON.stringify(surface));
};

for (const [mode, file] of Object.entries(modes)) record('viewer chrome: ' + mode, async () => {
  for (const width of [390, 1024, 1920]) {
    await browser.viewport(width);
    await browser.navigate(pathToFileURL(file).href + '?w=' + width);
    await browser.evaluate(`document.body.insertAdjacentHTML('beforeend','<aside class="export-warning">Conversion note fixture</aside>')`);
    const m = await measure();
    if (mode === 'hidden') assertReader(m);
    else {
      assert.equal(m.ui.find((el) => el.className.includes('export-style-menu')).display === 'none', false);
      if (width >= 980) assert.equal(m.ui.find((el) => el.className.includes('export-outline')).display === 'none', false);
    }
  }
});
record('hidden multi-page reader retains every page and native browser shortcuts', async () => {
  await browser.viewport(1440);
  await browser.navigate(pathToFileURL(paged).href);
  assert.equal(await browser.evaluate(`[...document.querySelectorAll('.doc-page')].every((el)=>getComputedStyle(el).display!=='none')`), true);
  const prevented = await browser.evaluate(`(() => { const e=new KeyboardEvent('keydown',{key:'-',ctrlKey:true,cancelable:true,bubbles:true}); return !window.dispatchEvent(e); })()`);
  assert.equal(prevented, false, 'hidden viewer must not hijack browser zoom');
});

for (const zoom of [1, 0.8, 1.25]) for (const scheme of ['file', 'http']) record(`actual reader ${scheme}: native browser zoom ${zoom}`, async () => {
  // Real Chrome zoom preference, not CSS zoom or pinch emulation. Only the
  // temporary profile is affected; DPR and visualViewport verify the distinction.
  await browser.navigate('chrome://settings/appearance');
  const set = await browser.evaluate(`new Promise(resolve=>chrome.settingsPrivate.setDefaultZoom(${zoom},success=>resolve(success)))`);
  assert.equal(set, true);
  await browser.send('Emulation.clearDeviceMetricsOverride');
  const url = scheme === 'file' ? pathToFileURL(standalone).href : localhost + '/standalone.html';
  await browser.navigate(url);
  for (const [width, height] of [[390,844],[768,900],[1024,900],[1440,1200],[1920,1080]]) {
    // Device dimensions are pre-zoom pixels. Multiplying by Chrome's genuine
    // zoom preserves the requested CSS viewport without its 500px window floor.
    await browser.viewport(Math.round(width * zoom), Math.round(height * zoom));
    await new Promise((resolve) => setTimeout(resolve, 150));
    const m = await measure();
    rows.push({ kind:'reader', requestedWidth:width, requestedHeight:height, zoom, ...m });
    assert.ok(Math.abs(m.dpr - zoom) < 0.03, 'native zoom actually applied');
    assert.ok(Math.abs(m.width - width) <= 2, 'requested CSS viewport actually applied: ' + m.width + ' vs ' + width);
    assert.equal(m.visualScale, 1, 'not pinch zoom');
    assertReader(m);
    if (zoom === 1 && scheme === 'file' && [390,1440,1920].includes(width)) {
      await browser.evaluate('scrollTo(0,0)');
      const screenshot = await browser.send('Page.captureScreenshot', { format:'png' });
      await fs.writeFile(path.join(evidence, screenshotPrefix + 'reader-' + width + '.png'), Buffer.from(screenshot.data, 'base64'));
    }
  }
});

record('host title option only removes the first H1 and keeps the figures and anchor', async () => {
  assert.equal((await fs.readFile(defaultEmbed, 'utf8')).match(/<h1\b/g)?.length, 1);
  assert.equal((embedHtml.match(/<h1\b/g)||[]).length, 0);
  assert.match(embedHtml, /data-host-provides-title="true"/);
  assert.match(embedHtml, /class="mps-host-title-anchor"/);
  assert.equal((embedHtml.match(/<figure\b/g)||[]).length, 5);
  assert.doesNotMatch(embedHtml, /@page\s*\{/);
});

for (const scriptsDisabled of [false, true]) record('CMS title, hostile theme and full column width; scripts disabled=' + scriptsDisabled, async () => {
  await browser.navigate('chrome://settings/appearance');
  await browser.evaluate('new Promise(resolve=>chrome.settingsPrivate.setDefaultZoom(1,resolve))');
  await browser.send('Emulation.setScriptExecutionDisabled', { value:scriptsDisabled });
  try {
    for (const width of [390,768,1024,1440,1920]) {
      await browser.viewport(width);
      await browser.navigate(pathToFileURL(cmsBaseline).href + '?width=' + width);
      const baseline = await browser.evaluate(`(() => {const h=document.querySelector('.cms-post-header');const b=h.getBoundingClientRect();return {left:b.left,width:b.width,height:b.height,color:getComputedStyle(h.querySelector('h1')).color};})()`);
      await browser.navigate(pathToFileURL(cms).href + '?width=' + width);
      const m = await measure();
      assert.equal(m.overflow,false);
      assert.equal(m.images.length,5);
      assert.ok(m.images.every((img)=>img.loaded));
      const cmsState = await browser.evaluate(`(() => {
        const r=document.querySelector('.mps-embed-root').getBoundingClientRect(); const a=document.querySelector('.cms-content').getBoundingClientRect();
        const header=document.querySelector('.cms-post-header');const b=header.getBoundingClientRect();
        const first=document.querySelector('.md-figure img');const cover=header.querySelector('img');
        const style=document.querySelector('style[data-md-studio-export-target]');
        const selectors=[];const visit=(rules)=>{for(const rule of rules){if(rule.selectorText)selectors.push(...rule.selectorText.split(/,(?![^()]*\\))/));else if(rule.cssRules)visit(rule.cssRules);}};visit(style.sheet.cssRules);
        return {root:{left:r.left,width:r.width},column:{left:a.left,width:a.width},h1s:[...document.querySelectorAll('h1')].filter(el=>getComputedStyle(el).display!=='none').length,
          header:{left:b.left,width:b.width,height:b.height,color:getComputedStyle(header.querySelector('h1')).color},
          distinctCover:first.src!==cover.src,globalSelectors:selectors.filter(s=>!s.includes('.mps-embed-root')),
          floats:[...document.querySelectorAll('.mps-embed-root .md-paragraph,.mps-embed-root .md-blockquote,.mps-embed-root .md-table,.mps-embed-root .md-figure img')].map(el=>getComputedStyle(el).float)};
      })()`);
      assert.equal(cmsState.h1s,1);
      assert.equal(cmsState.distinctCover,true,'representative image is distinct from retained technical figures');
      assert.deepEqual(cmsState.header,baseline,'embed CSS must not alter the host header');
      assert.deepEqual(cmsState.globalSelectors,[]);
      assert.ok(cmsState.floats.every((value)=>value==='none'));
      assert.ok(Math.abs(m.shell.width-cmsState.column.width)<=1,'no nested 90% or 920px cap in CMS');
      assert.ok(Math.abs(cmsState.root.width-cmsState.column.width)<=1);
      const lefts=Object.values(m.axes).filter(Boolean).map(b=>b.left);
      lefts.push(cmsState.root.left);
      assert.ok(Math.max(...lefts)-Math.min(...lefts)<=1,'CMS start lines: '+JSON.stringify(m.axes));
      assert.equal(m.ui.length,0);
      rows.push({kind:'cms',scriptsDisabled,...m,cms:cmsState});
      if (!scriptsDisabled && [390,1440].includes(width)) {
        const screenshot = await browser.send('Page.captureScreenshot',{format:'png'});
        await fs.writeFile(path.join(evidence,screenshotPrefix+'cms-'+width+'.png'),Buffer.from(screenshot.data,'base64'));
      }
    }
  } finally { await browser.send('Emulation.setScriptExecutionDisabled',{value:false}); }
});

let failed=0;
try {
  for (const test of cases) {
    try { await test.fn(); console.log('  ok   '+test.name); }
    catch(error) { failed++; console.log('  FAIL '+test.name+'\n       '+error.message); }
  }
  for (const width of [390,768,1024,1440,1920]) {
    const file=rows.find(r=>r.kind==='reader'&&r.scheme==='file:'&&r.zoom===1&&r.requestedWidth===width);
    const http=rows.find(r=>r.kind==='reader'&&r.scheme==='http:'&&r.zoom===1&&r.requestedWidth===width);
    if (file&&http) assert.ok(Math.abs(file.shell.width-http.shell.width)<=1,'file/localhost shell parity');
  }
} finally {
  assert.equal(createHash('sha256').update(await fs.readFile(input)).digest('hex'),sourceSha256,'Source changed during verification');
  await fs.writeFile(path.join(evidence,process.env.MPS_RENDER_FEEDBACK_SOURCE?'metrics-actual.json':'metrics-synthetic.json'),JSON.stringify({source:input,sourceSha256,rendererCli:cli,verifiedOutputs,synthetic:!process.env.MPS_RENDER_FEEDBACK_SOURCE,scenarios:cases.length,failed,rows},null,2));
  await browser.close();
  await new Promise(resolve=>server.close(resolve));
  if(path.dirname(path.resolve(tmp))!==path.resolve(os.tmpdir()))throw new Error('Unexpected fixture cleanup path');
  await fs.rm(tmp,{recursive:true,force:true,maxRetries:3,retryDelay:150});
}
if(failed)process.exitCode=1;
console.log(`reader/CMS feedback browser guard ${failed?'FAILED':'passed'} (${cases.length} scenarios, ${rows.length} measured states)`);
