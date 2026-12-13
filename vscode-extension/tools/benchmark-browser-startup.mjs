import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import fs from 'node:fs';
import vm from 'node:vm';

const root = process.argv[2] || process.env.MPS_EXTENSION_ROOT || fileURLToPath(new URL('..', import.meta.url));
const modules = new Map();
const commands = new Map();
const noop = () => ({ dispose() {} });
const uri = fsPath => ({ scheme: 'file', fsPath, toString: () => fsPath });
const base = fs.mkdtempSync(path.join((await import('node:os')).tmpdir(), 'mps-bench-'));
process.on('exit', () => fs.rmSync(base, { recursive: true, force: true }));
const workspaceFolders = [{ name: 'docs', uri: uri(base) }];
const context = { extensionPath: root, subscriptions: [], workspaceState: { get() {}, update() {} }, globalState: { get() {} } };
let view;
let scans = 0;
let reads = 0;
const files = Array.from({ length: 6000 }, (_, n) => uri(path.join(base, 'dir-' + (n % 60), 'note-' + n + '.md')));
const mock = {
  EventEmitter: class { event = noop; fire() {} dispose() {} },
  TreeItem: class { constructor(resourceUri) { this.resourceUri = resourceUri; } },
  ThemeIcon: class {}, TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  Uri: { file: uri, parse: uri },
  workspace: {
    workspaceFolders, getWorkspaceFolder: () => workspaceFolders[0], getConfiguration: () => ({ get: (_, d) => d }),
    onDidChangeConfiguration: noop, onDidSaveTextDocument: noop, onDidCloseTextDocument: noop, onWillSaveTextDocument: noop,
    onDidChangeWorkspaceFolders: noop, asRelativePath: u => path.relative(base, u.fsPath),
    findFiles: async pattern => { scans++; return String(pattern).includes('ignore') ? [] : files; },
    fs: { readFile: async () => { reads++; throw Error('missing'); } },
  },
  commands: { registerCommand: (id, fn) => { commands.set(id, fn); return noop(); }, executeCommand: async () => {} },
  window: {
    registerUriHandler: noop, registerWebviewViewProvider: noop, onDidChangeTextEditorSelection: noop,
    onDidChangeActiveTextEditor: noop, createTreeView: (_, options) => {
      view = options.treeDataProvider;
      return { visible: false, onDidChangeVisibility: noop, dispose() {} };
    },
  },
};

function load(file) {
  if (modules.has(file)) return modules.get(file).exports;
  const m = { exports: {} };
  modules.set(file, m);
  const req = createRequire(file);
  const local = id => id === 'vscode' ? mock : id.startsWith('.') ? load(req.resolve(id)) : req(id);
  const hooks = file === path.join(root, 'dist/extension.js') && !process.argv[2]
    ? '\nmodule.exports.testQueue = (render) => { previewDocument = render; return { sessions, queuePreview, renderQueue, pendingSaves }; };' : '';
  vm.compileFunction(fs.readFileSync(file, 'utf8') + hooks, ['require', 'module', 'exports', '__dirname', '__filename'], { filename: file })(local, m, m.exports, path.dirname(file), file);
  return m.exports;
}
const started = performance.now();
const ext = load(path.join(root, 'dist/extension.js'));
ext.activate(context);
const startupMs = performance.now() - started;
const startup = [...modules.keys()].map(f => path.relative(root, f).replaceAll('\\', '/'));
const startupBytes = [...modules.keys()].reduce((n, f) => n + fs.statSync(f).size, 0);
assert.equal(scans, 0);
const before = performance.now();
await commands.get('markdownAgentDocsFileBrowser.refresh')();
const roots = await view.getChildren();
assert.equal(roots.length, 60);
const indexed = performance.now();
for (const folder of roots) assert.equal((await view.getChildren(folder)).length, 100);
const expanded = performance.now();
console.log(JSON.stringify({ startup, startupBytes, startupMs, indexMs: indexed - before, expandMs: expanded - indexed, scans, reads }));
if (!process.argv[2]) {
  assert.ok(!startup.some(f => f.includes('markdownFileTreeProvider') || f.includes('sourceGraph.js')));
  assert.ok(commands.has('markdownAgentDocs.openSettings'));
  assert.equal(scans, 1);
  assert.equal(reads, 0);
  let shown;
  mock.window.showQuickPick = async items => {
    shown = items;
    return items.find(item => item.id === 'all');
  };
  let executed;
  mock.commands.executeCommand = async (...args) => { executed = args; };
  await commands.get('markdownAgentDocs.openSettings')();
  assert.ok(shown.some(item => item.id === 'autoOnSave' && item.description === 'On'));
  assert.deepEqual(executed, ['workbench.action.openSettings', '@ext:datanewbie-labs.markdown-agent-docs']);

  let picker;
  mock.window.createQuickPick = () => picker = {
    value: '', show() {}, dispose() {}, onDidAccept(fn) { this.accept = fn; },
    onDidChangeValue(fn) { this.change = fn; }, onDidHide(fn) { this.hide = fn; },
  };
  const search = commands.get('markdownAgentDocsFileBrowser.search')();
  for (let i = 0; i < 200 && (!picker || picker.busy); i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(picker.items.length, 100);
  picker.change('DIR-59 note-5999');
  assert.deepEqual(picker.items.map(i => i.label), ['note-5999.md']);
  picker.change('note-1');
  assert.equal(picker.items[0].label, 'note-1.md');
  picker.change('nothing-found');
  assert.equal(picker.items.length, 0);
  picker.hide();
  await search;

  const { MarkdownFileBrowserProvider } = load(path.join(root, 'dist/providers/markdownFileTreeProvider.js'));
  const provider = new MarkdownFileBrowserProvider(context);
  await provider.refresh();
  provider.clearHiddenCacheTimer();
  provider.viewVisible = true;
  const beforeRecent = scans;
  await provider.recordRecentFile(files[1]);
  await provider.recordRecentFile(files[2]);
  const [recentRoot] = provider.getChildren();
  assert.equal(recentRoot.contextValue, 'mdRecentRoot');
  assert.deepEqual(provider.getChildren(recentRoot).map(item => item.resourceUri), [files[2], files[1]]);
  assert.equal(scans, beforeRecent);
  assert.equal(provider.allUris.length, 6000);
  assert.equal(provider.folderSummaryByPath.size, 61);
  const initialRun = provider.refreshRun;
  provider.setViewVisible(false);
  assert.equal(provider.hiddenCacheTimer._idleTimeout, 60_000);
  provider.clearHiddenCacheTimer();
  provider.releaseHiddenCache();
  assert.equal(provider.allUris.length + provider.itemByPath.size + provider.folderSummaryByPath.size + provider.tree.size, 0);
  mock.workspace.fs.readFile = async () => Buffer.from('# 워크스페이스 점검 보고서\r\n\r\n본문');
  const analysis = await provider.getMarkdownAnalysis(files[0], { size: 45, mtime: 1 }, initialRun);
  assert.equal(analysis.title, '워크스페이스 점검 보고서');
  assert.equal(analysis.lineCount, 3);
  assert.equal(provider.lineCountCache.size, 0, 'late metadata must not repopulate an idle index');
  files.splice(0, files.length, ...['one.md', 'deep/sub/a.md', 'deep/sub/b.md', 'deep/two.md'].map(file => uri(path.join(base, file))));
  await provider.refresh();
  const top = provider.getChildren();
  assert.equal(top.length, 2);
  const children = provider.getChildren(top.find(item => item.isDirectory));
  assert.equal(children.length, 2);
  assert.equal(provider.getChildren(children.find(item => item.isDirectory)).length, 2);
  console.log('Recent items, nested folders, 6,000-file cache expiry and stale read passed');

  let release;
  let renders = 0;
  const queue = ext.testQueue(async () => {
    if (++renders === 1) await new Promise(resolve => { release = resolve; });
  });
  const doc = { uri: files[0] };
  await queue.queuePreview(doc, 'save');
  assert.equal(renders, 0);
  queue.sessions.set(doc.uri.toString(), {});
  const first = queue.queuePreview(doc, 'save');
  await new Promise(resolve => setImmediate(resolve));
  const saves = Array.from({ length: 100 }, () => queue.queuePreview(doc, 'save'));
  assert.equal(new Set(saves).size, 1);
  release();
  await Promise.all([first, ...saves]);
  assert.equal(renders, 2);
  assert.equal(queue.renderQueue.size + queue.pendingSaves.size, 0);
  queue.sessions.clear();
  console.log('Settings, ranked file search, and 100-save burst passed');

}
ext.deactivate();
context.subscriptions.forEach(d => d?.dispose());
