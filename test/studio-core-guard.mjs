import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseMarkdownDocument, assignPageHeadingIds } from '../public/core/engine.js';
import { buildSourceGraphIndex, updateSourceGraphDocuments } from '../public/core/source-graph.js';
import { patchSourceGraphSqlite, readSourceGraphSqlite, writeSourceGraphSqlite } from '../public/core/source-graph-sqlite.js';

const model = parseMarkdownDocument('# A\n[ref]: https://example.org\n# A\n# A-2\n# A');
assert.deepEqual(model.sections.map(({ line }) => line), [1, 3, 4, 5]);
assert.deepEqual(model.sections.map(({ id }) => id), ['a', 'a-2', 'a-2-2', 'a-3']);
const pages = ['# A', '# A', '# A-p2', '# A', '# Page-1'].map(parseMarkdownDocument);
assignPageHeadingIds(pages);
assert.deepEqual(pages.map((page) => page.sections[0].id), ['a', 'a-p3', 'a-p2', 'a-p4', 'page-1-p2']);

const original = buildSourceGraphIndex(['a.md', 'b.md', 'c.md'].map((path) => ({
  path, source: '### Shared\n[[a]]',
})));
for (const table of [original.tables.documents, original.tables.searchIndex]) {
  assert.deepEqual(table.map((doc) => doc.title), ['a.md', 'b.md', 'c.md']);
}
assert.equal(new Set(original.tables.headings.map((h) => h.id)).size, 3);
const next = updateSourceGraphDocuments(original, [
  { path: 'b.md', source: '# Updated\n[[c]]\n[[a]]' },
  { path: 'd.md', source: '# New\n[[b]]' },
]);
assert.deepEqual(next.tables.links.map((link) => link.id), ['link:1', 'link:3', 'link:4', 'link:5', 'link:6']);
assert.deepEqual(next.tables.citations.map((row) => row.linkId), next.tables.links.map((row) => row.id));

const root = await mkdtemp(path.join(tmpdir(), 'studio-graph-batch-'));
try {
  const dbPath = path.join(root, 'graph.sqlite');
  await writeSourceGraphSqlite(dbPath, original);
  const ids = next.tables.documents.filter((doc) => ['b.md', 'd.md'].includes(doc.path)).map((doc) => doc.id);
  // Put an existing changed document after the first delete batch.
  const filler = Array.from({ length: 901 }, (_, i) => 'absent-' + i);
  await patchSourceGraphSqlite(dbPath, next, [...filler, ...ids, ...ids]);
  const stored = await readSourceGraphSqlite(dbPath);
  for (const name of ['headings', 'links', 'citations', 'searchIndex']) {
    const sorted = (db) => db.tables[name].slice().sort((a, b) => (a.id || a.documentId).localeCompare(b.id || b.documentId));
    assert.deepEqual(sorted(stored), sorted(next), name);
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
console.log('Studio core guard passed');
