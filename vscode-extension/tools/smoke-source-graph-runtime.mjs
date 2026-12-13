import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const extensionRoot = path.resolve(__dirname, '..');
const sourceGraphScript = path.join(extensionRoot, 'scripts', 'source-graph.mjs');
const queryScript = path.join(extensionRoot, 'scripts', 'source-graph-query.mjs');

const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mps-source-graph-smoke-'));

try {
  await fs.writeFile(
    path.join(workspaceRoot, 'README.md'),
    '# Smoke Test\n\nSee [Guide](guide.md).\n\nalpha beta smoke\n',
    'utf8',
  );
  await fs.writeFile(
    path.join(workspaceRoot, 'guide.md'),
    '# Guide\n\nBack to [Readme](README.md).\n',
    'utf8',
  );

  await runNode([sourceGraphScript, 'update', '--root', workspaceRoot]);
  const dbPath = path.join(workspaceRoot, '.mps', 'source-graph.sqlite');
  const webviewDb = JSON.parse(await runNode([queryScript, 'read', dbPath]));
  assert.equal(webviewDb.tables.documents.length, 2, 'isolated DB reader should return both documents');
  assert.equal(webviewDb.tables.searchIndex.length, 0, 'webview payload should omit full text index');
  const isolatedMatches = JSON.parse(await runNode([queryScript, 'search', dbPath, 'smoke', 'body', '5']));
  assert.equal(isolatedMatches[0]?.path, 'README.md', 'isolated search should retain body results');
  const onDemandMatches = JSON.parse(await runNode([sourceGraphScript, 'search', '--root', workspaceRoot, '--query', 'smoke', '--mode', 'body', '--limit', '5', '--include-copies', '--freshness-ms', '0']));
  assert.deepEqual(onDemandMatches.map(({ id, path }) => ({ id, path })), isolatedMatches.map(({ id, path }) => ({ id, path })), 'on-demand search should preserve VS Code search results');
  const searchOutput = await runNode([
    sourceGraphScript,
    'search',
    '--root',
    workspaceRoot,
    '--query',
    'smoke',
    '--include-links',
    '--links-depth',
    '1',
  ]);
  const results = JSON.parse(searchOutput);
  assert(Array.isArray(results), 'Source Graph search should return an array');
  assert.equal(results[0]?.path, 'README.md', 'Source Graph search should find README.md');
  assert.equal(results[0]?.linkedDocuments?.[0]?.path, 'guide.md', 'Source Graph should include linked documents');
  assert.equal(results[0]?.links?.length, 2, 'Source Graph should include inbound and outbound links');
  const originalDbStat = await fs.stat(dbPath);
  await runNode([sourceGraphScript, 'sync', '--root', workspaceRoot]);
  assert.equal((await fs.stat(dbPath)).mtimeMs, originalDbStat.mtimeMs, 'unchanged on-demand sync should not rewrite the DB');

  await fs.writeFile(path.join(workspaceRoot, 'guide.md'), '# Guide\n\nuniquedemandterm\n', 'utf8');
  await runNode([sourceGraphScript, 'sync', '--root', workspaceRoot]);
  let demandMatches = JSON.parse(await runNode([queryScript, 'search', dbPath, 'uniquedemandterm', 'body', '5']));
  assert.equal(demandMatches[0]?.path, 'guide.md', 'on-demand sync should index edited Markdown');

  await fs.writeFile(path.join(workspaceRoot, 'fresh.md'), '# Fresh\n\nnewdemandterm\n', 'utf8');
  await runNode([sourceGraphScript, 'sync', '--root', workspaceRoot]);
  demandMatches = JSON.parse(await runNode([queryScript, 'search', dbPath, 'newdemandterm', 'body', '5']));
  assert.equal(demandMatches[0]?.path, 'fresh.md', 'on-demand sync should index new Markdown');

  const ignorePath = path.join(workspaceRoot, '.mps', '.mpsignore');
  await fs.appendFile(ignorePath, '\nfresh.md\n', 'utf8');
  const future = new Date(Date.now() + 2000);
  await fs.utimes(ignorePath, future, future);
  await runNode([sourceGraphScript, 'sync', '--root', workspaceRoot]);
  demandMatches = JSON.parse(await runNode([queryScript, 'search', dbPath, 'newdemandterm', 'body', '5']));
  assert.equal(demandMatches.length, 0, 'on-demand sync should apply changed ignore rules');

  await fs.rm(path.join(workspaceRoot, 'guide.md'));
  await runNode([sourceGraphScript, 'sync', '--root', workspaceRoot]);
  demandMatches = JSON.parse(await runNode([queryScript, 'search', dbPath, 'uniquedemandterm', 'body', '5']));
  assert.equal(demandMatches.length, 0, 'on-demand sync should remove deleted Markdown');
  console.log('source graph runtime smoke passed');
} finally {
  await fs.rm(workspaceRoot, { recursive: true, force: true });
}

function runNode(args) {
  return new Promise((resolve, reject) => {
    const child = cp.spawn(process.execPath, args, {
      cwd: extensionRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve(stdout.trim());
        return;
      }
      reject(new Error(`node ${args.join(' ')} failed with ${code}\n${stderr || stdout}`));
    });
  });
}
