import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(__filename), '..');
const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mps-blog-embed-'));
const inputPath = path.join(tmpDir, 'deck.md');
const blogOutputPath = path.join(tmpDir, 'deck.blog.html');
const fragmentOutputPath = path.join(tmpDir, 'deck.fragment.html');

await fs.writeFile(
  inputPath,
  `---
title: Blog Embed Guard
theme: report
---

# Cover {#cover .cover}

Intro text for the first page.

---
{: .page-break}

## Two Columns {: .two-column}

### Left

- Alpha
- Beta

### Right

\`\`\`js
console.log('copy me');
\`\`\`
`,
  'utf8',
);

await execFileAsync('node', [
  path.join(repoRoot, 'scripts', 'md-to-html.mjs'),
  inputPath,
  '--out',
  blogOutputPath,
  '--export-target',
  'blog-embed',
]);

await execFileAsync('node', [
  path.join(repoRoot, 'scripts', 'md-to-html.mjs'),
  inputPath,
  '--out',
  fragmentOutputPath,
  '--export-target',
  'fragment',
]);

const blogHtml = await fs.readFile(blogOutputPath, 'utf8');
const fragmentHtml = await fs.readFile(fragmentOutputPath, 'utf8');

assert.match(blogHtml, /data-md-studio-export-target="blog-embed"/);
assert.match(blogHtml.slice(0, 128), /<meta charset="UTF-8">/);
assert.match(blogHtml, /mps-embed-root mps-blog-embed/);
assert.match(blogHtml, /\.mps-embed-root \.studio-document/);
assert.match(blogHtml, /\.mps-embed-root\.mps-blog-embed \.document-shell\.is-paginated \.doc-page/);
assert.match(blogHtml, /\.mps-embed-root\.mps-blog-embed \.document-shell\.is-paginated \.section-heading\.level-1/);
assert.match(blogHtml, /padding:\s*clamp\(1\.25rem,\s*6cqi,\s*2rem\)\s*!important/);
assert.doesNotMatch(blogHtml.replace(/\/\*[\s\S]*?\*\//g, ''), /\.mps-embed-root\s*@(media|container)/, 'comments must not turn responsive at-rules into invalid selectors');
assert.match(blogHtml, /@container mps-embed \(max-width: 820px\)\s*\{\s*\.mps-embed-root \.document-shell/);
assert.match(blogHtml, /container: mps-embed \/ inline-size/);
assert.match(blogHtml, /data-copy-code/);
assert.doesNotMatch(blogHtml, /<!doctype html>/i);
assert.doesNotMatch(blogHtml, /<body/i);
assert.doesNotMatch(blogHtml, /\.export-slide-nav\s*\{/);
assert.doesNotMatch(blogHtml, /\.export-outline\s*\{/);
assert.doesNotMatch(blogHtml, /position:\s*fixed/i);
assert.doesNotMatch(blogHtml, /position\s*=\s*['"]fixed['"]/i);

assert.match(fragmentHtml, /data-md-studio-export-target="fragment"/);
assert.match(fragmentHtml.slice(0, 128), /<meta charset="UTF-8">/);
assert.match(fragmentHtml, /mps-embed-root mps-content-fragment/);
assert.doesNotMatch(fragmentHtml, /<script>/i);
assert.doesNotMatch(fragmentHtml, /position:\s*fixed/i);

// ---- Responsive body TOC (blog-embed / fragment / standalone) ----
async function renderTocCase(name, frontmatter, body, target, extraArgs = []) {
  const input = path.join(tmpDir, `${name}.md`);
  const output = path.join(tmpDir, `${name}.${target}.html`);
  await fs.writeFile(input, `---\n${frontmatter}\n---\n\n${body}`, 'utf8');
  const args = [path.join(repoRoot, 'scripts', 'md-to-html.mjs'), input, '--out', output];
  if (target === 'standalone') args.push('--standalone');
  else args.push('--export-target', target);
  args.push(...extraArgs);
  await execFileAsync('node', args);
  return fs.readFile(output, 'utf8');
}

function tocHrefs(html) {
  const nav = html.match(/<nav class="md-toc[^"]*"[\s\S]*?<\/nav>/);
  return nav ? [...nav[0].matchAll(/href="#([^"]+)"/g)].map((m) => m[1]) : [];
}

function headingIds(html) {
  return [...html.matchAll(/id="([^"]+)" class="section-heading/g)].map((m) => m[1]);
}

const PB = '\n---\n{: .page-break}\n\n';
const singleBody = '# 긴 한글 제목으로 시작하는 첫 번째 장\n\n## 같은 제목\n\n### 세부\n\n본문\n';
const multiBody = `# 첫 장\n\n## 같은 제목\n\n본문${PB}# 둘째 장\n\n## 같은 제목\n\n### 세부\n\n본문${PB}# 셋째 장\n\n## 같은 제목\n`;

for (const [label, body, expectedLinks] of [['single', singleBody, 2], ['multi', multiBody, 6]]) {
  const html = await renderTocCase(`toc-${label}`, 'title: T\ntoc: true\ntocDepth: 2\ntocStyle: flat', body, 'blog-embed');
  assert.equal((html.match(/<nav class="md-toc/g) || []).length, 1, `${label}: exactly one body TOC`);
  assert.equal((html.match(/<details class="mps-embed-toc"/g) || []).length, 1, `${label}: one collapsible TOC`);
  assert.doesNotMatch(html, /<details class="mps-embed-toc"[^>]*\sopen/, `${label}: collapsed without JS`);
  assert.match(html, /목차 펼치기/);
  assert.match(html, /toc-style-flat/);
  const hrefs = tocHrefs(html);
  assert.equal(hrefs.length, expectedLinks, `${label}: tocDepth 2 excludes H3`);
  const ids = headingIds(html);
  assert.equal(new Set(ids).size, ids.length, `${label}: heading ids are unique`);
  for (const href of hrefs) assert.ok(ids.includes(decodeURIComponent(href)), `${label}: ${href} resolves to a heading`);
  assert.doesNotMatch(html, /class="export-outline"|class="export-slide-nav"|class="export-style-menu"/);
  assert.doesNotMatch(html, /position:\s*fixed/i);
  assert.match(html, /--mps-host-header-offset/);
  assert.match(html, /ResizeObserver/);
}

const noTocHtml = await renderTocCase('toc-off', 'title: T\ntoc: false', multiBody, 'blog-embed');

const collisionHtml = await renderTocCase('toc-id-collision', 'toc: true', `# A\n\nText${PB}# A\n\n## A P2\n\nText`, 'blog-embed');
const collisionHeadings = new Map([...collisionHtml.matchAll(/id="([^"]+)" class="section-heading[^"\n]*">([^<]+)<\/h\d>/g)].map((m) => [m[1], m[2]]));
const collisionNav = collisionHtml.match(/<nav class="md-toc[^]*?<\/nav>/)[0];
for (const link of collisionNav.matchAll(/<a href="#([^"]+)">([^<]+)<\/a>/g)) {
  assert.equal(collisionHeadings.get(link[1]), link[2], 'TOC labels must match their actual heading even when generated ids collide');
}
assert.equal(collisionHeadings.get('a-p2'), 'A P2', 'existing heading ids take precedence over generated suffixes');
assert.doesNotMatch(noTocHtml, /<nav class="md-toc/);
assert.doesNotMatch(noTocHtml, /mps-embed-toc"/);

const fragmentTocHtml = await renderTocCase('toc-fragment', 'title: T\ntoc: true', multiBody, 'fragment');
assert.equal((fragmentTocHtml.match(/<nav class="md-toc/g) || []).length, 1);
assert.doesNotMatch(fragmentTocHtml, /<details class="mps-embed-toc"/);
assert.doesNotMatch(fragmentTocHtml, /<script/i);

const evilHtml = await renderTocCase('toc-evil', 'title: T\ntoc: true', '# <img src=x onerror=alert(1)> "quote" & </script>\n\n## ok\n', 'blog-embed');
assert.doesNotMatch(evilHtml.match(/<nav class="md-toc[\s\S]*?<\/nav>/)[0], /<img|<\/script/);

for (const [label, body] of [['single', singleBody], ['multi', multiBody]]) {
  const html = await renderTocCase(`toc-sa-${label}`, 'title: T\ntoc: true', body, 'standalone');
  assert.equal((html.match(/<details class="export-inline-toc"/g) || []).length, 1, `${label}: one inline TOC`);
  assert.match(html, /@media \(max-width: 979px\)\s*\{\s*\.export-outline\s*\{\s*display:\s*none;/);
  assert.match(html, /aria-controls="export-outline-links"/);
  const ids = headingIds(html);
  assert.equal(new Set(ids).size, ids.length);
  for (const href of tocHrefs(html)) assert.ok(ids.includes(decodeURIComponent(href)));
}
const saOff = await renderTocCase('toc-sa-off', 'title: T\ntoc: false', multiBody, 'standalone');
assert.doesNotMatch(saOff, /<details class="export-inline-toc"/);

const titleBody = '# CMS document title\n\nSummary.\n\n## Body\n\n# Later independent H1\n';
const hostTitle = await renderTocCase('host-title', 'toc: true\nhostProvidesTitle: true', titleBody, 'blog-embed');
assert.equal((hostTitle.match(/<h1\b/g)||[]).length, 1, 'only the leading H1 is omitted');
assert.match(hostTitle, /Later independent H1<\/h1>/);
assert.match(hostTitle, /id="cms-document-title" class="mps-host-title-anchor"/);
const overrideTitle = await renderTocCase('host-title-override', 'hostProvidesTitle: true', titleBody, 'blog-embed', ['--no-host-provides-title']);
assert.equal((overrideTitle.match(/<h1\b/g)||[]).length, 2, 'explicit CLI false overrides frontmatter true');
const standaloneTitle = await renderTocCase('standalone-title', 'hostProvidesTitle: true', titleBody, 'standalone');
assert.equal((standaloneTitle.match(/<h1\b/g)||[]).length, 2, 'CMS title policy must not remove standalone headings');
assert.doesNotMatch(hostTitle, /@page\s*\{/);

await fs.rm(tmpDir, { recursive: true, force: true });
console.log('blog embed export guard passed');
