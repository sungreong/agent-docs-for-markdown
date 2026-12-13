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
const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mps-toc-style-'));

async function render(inputPath, outputName, extraArgs = []) {
  const outputPath = path.join(tmpRoot, outputName);
  const result = await execFileAsync(process.execPath, [cliPath, inputPath, '--out', outputPath, '--standalone', ...extraArgs], {
    cwd: repoRoot,
    maxBuffer: 1024 * 1024 * 4,
  });
  return { ...result, html: await fs.readFile(outputPath, 'utf8') };
}

const defaultInputPath = path.join(tmpRoot, 'default.md');
const flatInputPath = path.join(tmpRoot, 'flat.md');
const body = `
# Top level

## Second level

### Third level
`;

await fs.writeFile(defaultInputPath, `---\ntoc: true\ntocDepth: 3\n---\n${body}`, 'utf8');
await fs.writeFile(flatInputPath, `---\ntoc: true\ntocDepth: 3\ntocStyle: flat\n---\n${body}`, 'utf8');

const defaultRender = await render(defaultInputPath, 'default.html');
assert.match(defaultRender.html, /<nav class="md-toc toc-style-indented"/);

const frontmatterRender = await render(flatInputPath, 'frontmatter-flat.html');
assert.match(frontmatterRender.html, /<nav class="md-toc toc-style-flat"/);
assert.match(frontmatterRender.html, /\.md-toc\.toc-style-flat li\s*\{\s*margin-left:\s*0;/);
assert.match(frontmatterRender.html, /\.md-toc\.toc-style-flat \.toc-depth-3,[\s\S]*font-size:\s*0\.86rem;/);

const cliFlatRender = await render(defaultInputPath, 'cli-flat.html', ['--toc-style', 'flat']);
assert.match(cliFlatRender.html, /<nav class="md-toc toc-style-flat"/);

const cliOverrideRender = await render(flatInputPath, 'cli-indented.html', ['--toc-style', 'indented']);
assert.match(cliOverrideRender.html, /<nav class="md-toc toc-style-indented"/);

const invalidRender = await render(defaultInputPath, 'invalid.html', ['--toc-style', 'nested']);
assert.match(invalidRender.html, /<nav class="md-toc toc-style-indented"/);
assert.match(invalidRender.stderr, /지원하지 않는 tocStyle "nested"; "indented"로 처리합니다\./);

await fs.rm(tmpRoot, { recursive: true, force: true });
