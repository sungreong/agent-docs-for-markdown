import { readSourceGraphWebviewSqlite, searchSourceGraphSqlite } from '../public/core/source-graph-sqlite.js';

const [action, dbPath, query, mode, limit] = process.argv.slice(2);

try {
  const result = action === 'read'
    ? await readSourceGraphWebviewSqlite(dbPath)
    : action === 'search'
      ? await searchSourceGraphSqlite(dbPath, query, { mode, limit: Number(limit) })
      : null;
  if (result === null) throw new Error(`Unknown Source Graph query: ${action}`);
  process.stdout.write(JSON.stringify(result));
} catch (error) {
  process.stderr.write(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
