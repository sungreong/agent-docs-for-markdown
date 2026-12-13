import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const skillRoot = path.join(repoRoot, 'ai_skills', 'shared', 'skills', 'markdown-writer');
const profilePath = path.join(skillRoot, 'assets', 'style-presets.json');
const helperPath = path.join(skillRoot, 'scripts', 'style-profile.mjs');

const data = JSON.parse(await fs.readFile(profilePath, 'utf8'));
assert.equal(data.schemaVersion, 1);
assert(data.profiles.length >= 12, `expected at least 12 profiles, got ${data.profiles.length}`);
assert.equal(new Set(data.profiles.map((profile) => profile.id)).size, data.profiles.length, 'profile ids must be unique');
assert.equal(new Set(data.profiles.map((profile) => profile.signature.id)).size, data.profiles.length, 'profile signatures must be unique');

for (const profile of data.profiles) {
  assert(profile.useWhen && profile.signals.length >= 5, `profile needs routing evidence: ${profile.id}`);
  assert.equal(profile.frontmatter.tocStyle, 'flat', `profile must opt into aligned TOC: ${profile.id}`);
  assert(profile.signature.cue && profile.signature.recommendedClasses.length >= 2, `profile needs a reusable signature: ${profile.id}`);
  await fs.access(path.join(skillRoot, profile.template));
}

const validation = await execFileAsync(process.execPath, [helperPath, 'validate'], { cwd: repoRoot });
assert.match(validation.stdout, /Valid style profiles: 12/);

const suggestion = await execFileAsync(
  process.execPath,
  [helperPath, 'suggest', '--text', '한국어 기술 블로그 아티클과 사례 이야기', '--language', 'ko'],
  { cwd: repoRoot },
);
const suggestionData = JSON.parse(suggestion.stdout);
assert.equal(suggestionData.candidates[0].id, 'editorial-blog');

const tutorial = await execFileAsync(process.execPath, [helperPath, 'show', 'tutorial', '--language', 'ko', '--frontmatter'], {
  cwd: repoRoot,
});
assert.match(tutorial.stdout, /styleProfile: tutorial/);
assert.match(tutorial.stdout, /appearanceFont: noto-kr/);
assert.match(tutorial.stdout, /tocStyle: flat/);

const resolvedPitch = await execFileAsync(
  process.execPath,
  [helperPath, 'resolve', 'proposal-pitch', '--source', 'docs/samples/adaptive-styles/shared-body.md', '--language', 'ko'],
  { cwd: repoRoot },
);
const resolvedPitchData = JSON.parse(resolvedPitch.stdout);
assert.equal(resolvedPitchData.frontmatter.toc, true);
assert.equal(resolvedPitchData.frontmatter.tocDepth, 3);
assert.equal(resolvedPitchData.analysis.headingCount, 18);
assert.equal(resolvedPitchData.signature.id, 'persuasion-arc');

const skill = await fs.readFile(path.join(skillRoot, 'SKILL.md'), 'utf8');
assert.match(skill, /## Adaptive Style Selection/);
assert.match(skill, /references\/style-routing\.md/);
assert.match(skill, /assets\/style-presets\.json/);

const css = await fs.readFile(path.join(repoRoot, 'public', 'document.css'), 'utf8');
assert.match(css, /--reader-measure:\s*min\(82%,\s*960px\)/);
assert.match(css, /\.studio-document\.appearance-reader \.document-shell:not\(\.is-paginated\)\s*\{\s*width:\s*90%;\s*max-width:\s*1400px;\s*margin-left:\s*0;/);
assert.match(css, /text-wrap:\s*balance/);
assert.match(css, /text-wrap:\s*pretty/);
assert.match(css, /\.md-toc a:focus-visible/);
assert.match(css, /--scan-prose-measure:\s*76ch/);
assert.match(css, /Nested level-3\+ sections are subsections/);
assert.match(css, /profile-proposal-pitch/);
