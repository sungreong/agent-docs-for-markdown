import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(testDir, '..');
const sampleDir = path.join(rootDir, 'docs', 'samples', 'adaptive-styles');
const generatedDir = path.join(sampleDir, 'generated');
const manifest = JSON.parse(await readFile(path.join(generatedDir, 'manifest.json'), 'utf8'));
const sharedBody = (await readFile(path.join(sampleDir, 'shared-body.md'), 'utf8')).replace(/^\uFEFF/, '').trimEnd() + '\n';
const expectedHash = createHash('sha256').update(sharedBody).digest('hex');

assert.equal(manifest.profiles.length, 12, 'comparison matrix must contain all 12 profiles');
assert.equal(manifest.bodySha256, expectedHash, 'manifest body hash must match shared-body.md');

for (const profile of manifest.profiles) {
  const markdown = await readFile(path.join(rootDir, 'docs', 'samples', 'adaptive-styles', profile.markdown), 'utf8');
  const html = await readFile(path.join(rootDir, 'docs', 'samples', 'adaptive-styles', profile.html), 'utf8');
  const frontmatterMatch = markdown.match(/^---\n[\s\S]*?\n---\n\n/);
  assert.ok(frontmatterMatch, `${profile.id} must have frontmatter`);
  const body = markdown.slice(frontmatterMatch[0].length);
  const hash = createHash('sha256').update(body).digest('hex');
  assert.equal(hash, expectedHash, `${profile.id} body must remain byte-identical`);
  assert.match(markdown, new RegExp(`styleProfile: ${profile.id}`), `${profile.id} must identify its profile`);
  assert.equal(profile.frontmatter.toc, true, `${profile.id} must enable navigation for the dense shared outline`);
  assert.equal(profile.frontmatter.tocDepth, 3, `${profile.id} must retain all shared heading levels`);
  assert(profile.signature?.id, `${profile.id} must expose its profile signature`);
  assert.match(html, new RegExp(`class="studio-document [^"]*profile-${profile.id}`), `${profile.id} must render its profile class`);
  assert.match(html, /하나의 Markdown, 열두 가지 읽기 경험/, `${profile.id} must preserve the shared title`);
}

for (const adaptedId of ['executive-report', 'decision-record', 'proposal-pitch', 'meeting-brief']) {
  const profile = manifest.profiles.find((candidate) => candidate.id === adaptedId);
  assert(profile.adaptations.length > 0, `${adaptedId} must record dense-outline adaptation`);
}

console.log(JSON.stringify({ status: 'PASS', profiles: manifest.profiles.length, bodySha256: expectedHash }, null, 2));
