import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const extensionRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const graphScript = path.join(extensionRoot, 'scripts', 'source-graph.mjs');
const queryScript = path.join(extensionRoot, 'scripts', 'source-graph-query.mjs');
const sourceRoot = process.argv[2] ? path.resolve(process.argv[2]) : null;
const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mps-demand-bench-'));
const preloadPath = path.join(workspaceRoot, 'measure-rss.cjs');
const samples = { queryOnly: [], sync: [], syncQuery: [], fusedSearch: [], oldSaveUpdate: [], oldSaveQuery: [], newSaveFused: [], fullUpdate: [], cachedRead: [] };

try {
  await fs.writeFile(preloadPath, `let peak = process.memoryUsage().rss;
const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 5);
timer.unref();
process.on('exit', () => { peak = Math.max(peak, process.memoryUsage().rss); process.stderr.write('__MPS_RSS__' + peak + '\\n'); });\n`);
  if (sourceRoot) await copyMarkdownFixture(sourceRoot, workspaceRoot);
  else await generateMarkdownFixture(workspaceRoot);
  const initial = await run(graphScript, ['update', '--root', workspaceRoot]);
  const dbPath = path.join(workspaceRoot, '.mps', 'source-graph.sqlite');
  const db = JSON.parse((await run(queryScript, ['read', dbPath])).stdout);
  const indexedFiles = db.tables.documents.map((doc) => doc.path);
  assert(indexedFiles.length > 0, 'fixture must contain indexed Markdown files');
  const editedFile = indexedFiles.find((item) => item.toLowerCase().endsWith('readme.md')) || indexedFiles[0];
  const query = 'markdown';
  const searchArgs = ['search', dbPath, query, 'body', '80'];

  for (let i = 0; i < 5; i += 1) {
    const queryOnly = await run(queryScript, searchArgs);
    samples.queryOnly.push(queryOnly);
    const sync = await run(graphScript, ['sync', '--root', workspaceRoot]);
    samples.sync.push(sync);
    const queryAfterSync = await run(queryScript, searchArgs);
    samples.syncQuery.push({ ms: sync.ms + queryAfterSync.ms, rssMiB: Math.max(sync.rssMiB, queryAfterSync.rssMiB) });
    samples.fusedSearch.push(await run(graphScript, ['search', '--root', workspaceRoot, '--query', query, '--mode', 'body', '--limit', '80', '--include-copies', '--freshness-ms', '0']));
  }

  for (let i = 0; i < 5; i += 1) {
    await fs.appendFile(path.join(workspaceRoot, editedFile), `\nbenchmark old save ${i}\n`);
    samples.oldSaveUpdate.push(await run(graphScript, ['update-file', '--root', workspaceRoot, '--path', editedFile]));
    samples.oldSaveQuery.push(await run(queryScript, searchArgs));
    await fs.appendFile(path.join(workspaceRoot, editedFile), `\nbenchmark new save ${i}\n`);
    samples.newSaveFused.push(await run(graphScript, ['search', '--root', workspaceRoot, '--query', query, '--mode', 'body', '--limit', '80', '--include-copies', '--freshness-ms', '0']));
  }

  for (let i = 0; i < 5; i += 1) {
    samples.cachedRead.push(await run(queryScript, ['read', dbPath]));
    samples.fullUpdate.push(await run(graphScript, ['update', '--root', workspaceRoot]));
    samples.sync.push(await run(graphScript, ['sync', '--root', workspaceRoot]));
  }

  const summary = Object.fromEntries(Object.entries(samples).map(([name, values]) => [name, summarize(values)]));
  const results = {
    fixture: sourceRoot || 'generated',
    indexedMarkdownFiles: indexedFiles.length,
    dbMiB: Math.round((await fs.stat(dbPath)).size / 1048576 * 10) / 10,
    initialBuild: summarize([initial]),
    query,
    samplesPerScenario: 5,
    summary,
    notes: ['Timings include Node process startup and OS file cache.', 'RSS is sampled inside each child process every 5 ms; it excludes the VS Code host and renderer.', 'The old save path is update-file then query. The new path is no background work, then a single search command that checks freshness.'],
  };
  process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
} finally {
  await fs.rm(workspaceRoot, { recursive: true, force: true });
}

async function copyMarkdownFixture(from, to) {
  async function walk(relative = '') {
    for (const entry of await fs.readdir(path.join(from, relative), { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const next = path.join(relative, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== '.mps') await walk(next);
        continue;
      }
      if (!/\.(?:md|mdx|markdown|mdown|mkd|mkdn)$/i.test(entry.name)) continue;
      await fs.mkdir(path.dirname(path.join(to, next)), { recursive: true });
      await fs.copyFile(path.join(from, next), path.join(to, next));
    }
  }
  await walk();
  const ignoreSource = path.join(from, '.mps', '.mpsignore');
  const ignoreDest = path.join(to, '.mps', '.mpsignore');
  try {
    await fs.mkdir(path.dirname(ignoreDest), { recursive: true });
    await fs.copyFile(ignoreSource, ignoreDest);
  } catch { /* the CLI creates its default ignore file */ }
}

async function generateMarkdownFixture(root) {
  for (let i = 0; i < 240; i += 1) {
    await fs.mkdir(path.join(root, 'docs'), { recursive: true });
    await fs.writeFile(path.join(root, 'docs', `page-${String(i).padStart(3, '0')}.md`), `# Markdown page ${i}\n\n${'Markdown source graph test content. '.repeat(150)}\n`);
  }
}

function run(script, args) {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const child = cp.spawn(process.execPath, ['--require', preloadPath, script, ...args], { cwd: extensionRoot, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      const ms = performance.now() - start;
      const match = stderr.match(/__MPS_RSS__(\d+)/);
      if (code !== 0 || !match) return reject(new Error(`${path.basename(script)} ${args[0]} failed: ${stderr || stdout}`));
      resolve({ ms, rssMiB: Number(match[1]) / 1048576, stdout });
    });
  });
}

function summarize(values) {
  const times = values.map((item) => item.ms).sort((a, b) => a - b);
  const rss = values.map((item) => item.rssMiB).sort((a, b) => a - b);
  return {
    medianMs: Math.round(times[Math.floor(times.length / 2)]),
    minMs: Math.round(times[0]),
    maxMs: Math.round(times.at(-1)),
    medianPeakRssMiB: Math.round(rss[Math.floor(rss.length / 2)] * 10) / 10,
  };
}
