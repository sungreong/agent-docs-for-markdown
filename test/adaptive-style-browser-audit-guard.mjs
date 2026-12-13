import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const body = (await readFile(path.join(rootDir, 'docs', 'samples', 'adaptive-styles', 'shared-body.md'), 'utf8'))
  .replace(/^\uFEFF/, '')
  .trimEnd() + '\n';
const bodySha256 = createHash('sha256').update(body).digest('hex');
const report = JSON.parse(await readFile(path.join(rootDir, 'docs', 'qa', 'adaptive-style-browser-metrics.json'), 'utf8'));

assert.equal(report.sourceBodySha256, bodySha256, 'browser audit must describe the current shared body');
assert.equal(report.summary.profiles, 12);
assert.equal(report.summary.pass, 12);
assert.equal(report.summary.review, 0);
assert.equal(report.summary.block, 0);

for (const result of report.results) {
  assert.equal(result.verdict, 'PASS', `${result.id} browser verdict must pass`);
  assert.deepEqual(result.issues, [], `${result.id} must have no browser audit issues`);
  for (const viewportName of ['desktop', 'mobile']) {
    const metrics = result.measurements[viewportName];
    assert.equal(metrics.document.horizontalOverflow, false, `${result.id} ${viewportName} must not overflow`);
    assert.equal(metrics.toc.present, true, `${result.id} ${viewportName} must retain navigation`);
    assert.equal(metrics.toc.count, metrics.content.headings, `${result.id} ${viewportName} TOC must cover the outline`);
    assert.equal(metrics.toc.aligned, true, `${result.id} ${viewportName} flat TOC must align`);
    assert.equal(metrics.hierarchy.borderLeftWidth, '0px', `${result.id} ${viewportName} nested subsection must not be a card`);
    assert.equal(metrics.hierarchy.borderRadius, '0px', `${result.id} ${viewportName} nested subsection must stay square`);
  }
}

console.log(JSON.stringify({ status: 'PASS', profiles: report.results.length, viewports: ['desktop', 'mobile'] }, null, 2));
