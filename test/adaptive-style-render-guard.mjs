import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = path.join(repoRoot, 'scripts', 'md-to-html.mjs');
const skillRoot = path.join(repoRoot, 'ai_skills', 'shared', 'skills', 'markdown-writer');
const presetData = JSON.parse(await fs.readFile(path.join(skillRoot, 'assets', 'style-presets.json'), 'utf8'));
const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mps-adaptive-style-'));
const profileIds = ['technical-reference', 'code-review', 'editorial-blog', 'tutorial'];

const sharedBody = `# Shared adaptive style fixture

This exact Markdown body is rendered through multiple style profiles.

## Evidence

The content structure, heading order, table, and code stay unchanged.

| Signal | Value |
| --- | --- |
| Source | Same Markdown body |
| Variation | Frontmatter and CSS classes only |

### Example

\`\`\`js
const profile = "selected from the user request";
\`\`\`
`;

function resolvedFrontmatter(profile) {
  const frontmatter = { styleProfile: profile.id, ...profile.frontmatter };
  const font = frontmatter.appearanceFont;
  frontmatter.appearanceFont = typeof font === 'object' ? font.en : font;
  return frontmatter;
}

function serializeFrontmatter(values) {
  const lines = Object.entries(values).map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
  return `---\n${lines.join('\n')}\n---\n`;
}

function rootClass(html) {
  return html.match(/class="studio-document ([^"]+)"/)?.[1] || '';
}

const results = [];
try {
  for (const profileId of profileIds) {
    const profile = presetData.profiles.find((candidate) => candidate.id === profileId);
    assert(profile, `missing profile: ${profileId}`);
    const frontmatter = resolvedFrontmatter(profile);
    const inputPath = path.join(tempRoot, `${profileId}.md`);
    const outputPath = path.join(tempRoot, `${profileId}.html`);
    await fs.writeFile(inputPath, `${serializeFrontmatter(frontmatter)}${sharedBody}`, 'utf8');
    await execFileAsync(process.execPath, [cliPath, inputPath, '--out', outputPath, '--standalone'], {
      cwd: repoRoot,
      maxBuffer: 1024 * 1024 * 4,
    });
    const html = await fs.readFile(outputPath, 'utf8');
    const className = rootClass(html);
    assert.match(className, new RegExp(`theme-${profile.frontmatter.theme}`));
    assert.match(className, new RegExp(`intent-${profile.frontmatter.intent}`));
    assert.match(className, new RegExp(`profile-${profile.id}`));
    assert.match(html, new RegExp(`data-style-profile="${profile.id}"`));
    assert.match(html, /<nav class="md-toc toc-style-flat"/);
    // Standalone output carries the body TOC plus its narrow-screen in-flow copy; count one nav.
    const firstTocNav = html.match(/<nav class="md-toc[\s\S]*?<\/nav>/)[0];
    assert.equal((firstTocNav.match(/class="toc-depth-/g) || []).length, 3);
    assert.equal((html.match(/<details class="export-inline-toc"/g) || []).length, 1);
    assert.match(html, /Shared adaptive style fixture/);
    assert.match(html, /const profile = &quot;selected from the user request&quot;;/);
    results.push({ profile: profileId, rootClass: className, appearance: frontmatter.appearance, theme: frontmatter.theme });
  }

  assert.equal(new Set(results.map((result) => result.rootClass)).size, profileIds.length, 'profiles must produce distinct root classes');
  assert.match(results.find((result) => result.profile === 'editorial-blog').rootClass, /appearance-reader/);
  assert.doesNotMatch(results.find((result) => result.profile === 'code-review').rootClass, /appearance-reader/);
  console.log(JSON.stringify({ status: 'PASS', body: 'identical', profiles: results }, null, 2));
} finally {
  await fs.rm(tempRoot, { recursive: true, force: true });
}
