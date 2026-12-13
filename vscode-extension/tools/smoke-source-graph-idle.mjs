import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const compiledPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'commands', 'sourceGraph.js');
const source = await fs.readFile(compiledPath, 'utf8');
const sourceRequire = createRequire(compiledPath);
let action = 'close';
const vscode = { workspace: { getConfiguration: () => ({ get: (key, fallback) => key === 'sourceGraphIdleAction' ? action : fallback }) } };
const moduleObject = { exports: {} };
const sandbox = vm.createContext({ module: moduleObject, exports: moduleObject.exports, require: (id) => id === 'vscode' ? vscode : id.startsWith('../utils/') ? {} : sourceRequire(id), process, Buffer, setTimeout, clearTimeout, console });
vm.runInContext(source, sandbox, { filename: compiledPath });

vm.runInContext('sourceGraphPanel = { visible: true, webview: { html: "graph" }, dispose() { this.disposed = true; } }; releaseIdleSourceGraph();', sandbox);
assert.equal(vm.runInContext('sourceGraphPanel.disposed', sandbox), true, 'default idle action should close the Graph panel');

action = 'pause';
vm.runInContext('sourceGraphPanel = { visible: true, webview: { html: "graph" }, dispose() { this.disposed = true; } }; sourceGraphSleeping = false; releaseIdleSourceGraph();', sandbox);
assert.equal(vm.runInContext('sourceGraphSleeping', sandbox), true, 'pause action should enter sleeping state');
assert.match(vm.runInContext('sourceGraphPanel.webview.html', sandbox), /Resume Graph/, 'sleeping view should offer a resume button');
assert.equal(vm.runInContext('sourceGraphPanel.disposed || false', sandbox), false, 'pause action should keep the tab open');
const reopenedHtml = vm.runInContext('sourceGraphSavedState = { root: "C:/docs", selectedId: "doc-1" }; renderSourceGraphHtml({ root: "C:/docs", updatedAt: "2026-10-31T00:00:00Z", tables: { documents: [], links: [] }, graph: { nodes: [], edges: [] } }, { cspSource: "\'self\'" })', sandbox);
assert.match(reopenedHtml, /vscode\.getState\(\) \|\| \{"root":"C:\/docs","selectedId":"doc-1"\}/, 'reopened Graph should restore the saved focus state');
console.log('source graph idle smoke passed');
