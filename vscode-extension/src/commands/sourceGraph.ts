import * as vscode from 'vscode';
import * as cp from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { getUriFromCommandArg, isMarkdownFileUri } from '../utils/markdownFiles.js';
import { MPS_IGNORE_FILE, MPS_IGNORE_FILES, isSourceIgnoredUri } from '../utils/sourceIgnore.js';

interface SourceGraphDb {
  updatedAt: string;
  root: string;
  tables: {
    documents: SourceGraphDocument[];
    searchIndex?: SourceGraphSearchIndexEntry[];
    links: SourceGraphLink[];
  };
  graph: {
    nodes: SourceGraphNode[];
    edges: SourceGraphEdge[];
  };
}

interface SourceGraphDocument {
  id: string;
  path: string;
  title: string;
  incomingCount: number;
  outgoingCount: number;
  headingCount: number;
  wordCount: number;
  snippet: string;
}

interface SourceGraphLink {
  id: string;
  sourceDocumentId: string;
  targetDocumentId: string;
  sourcePath: string;
  targetPath: string;
  href: string;
  label: string;
  type: string;
  line: number;
  status: string;
}

interface SourceGraphNode {
  id: string;
  path: string;
  label: string;
  kind: string;
  weight: number;
}

interface SourceGraphEdge {
  id: string;
  source: string;
  target: string;
  label: string;
  type: string;
  status: string;
  line: number;
}

interface SourceGraphSearchIndexEntry {
  documentId: string;
  path: string;
  title: string;
  text: string;
}

interface SourceGraphSearchRow extends SourceGraphDocument {
  score: number;
}

interface SourceGraphWebviewMessage {
  type?: unknown;
  state?: unknown;
  path?: unknown;
  href?: unknown;
  query?: unknown;
  mode?: unknown;
  requestId?: unknown;
  text?: unknown;
  pattern?: unknown;
  patterns?: unknown;
}

interface OpenSourceGraphOptions {
  workspaceFolder?: vscode.WorkspaceFolder;
  initialFocusPath?: string;
}

interface SourceGraphAuditResult {
  root: string;
  updatedAt: string;
  summary: {
    markdownFiles: number;
    indexedDocuments: number;
    ignoredMarkdownFiles: number;
    unresolvedInternalLinks: number;
    duplicateCopyGroups: number;
    orphanDocuments: number;
  };
  ignore: {
    defaultPatterns: string[];
    userPatterns: string[];
    activePatterns: string[];
    recommendations: SourceGraphIgnoreRecommendation[];
    reviewItems: SourceGraphIgnoreReviewItem[];
  };
  graph: {
    entryDocuments: SourceGraphDocument[];
    orphanDocuments: SourceGraphDocument[];
    unresolvedLinks: Array<{
      sourcePath: string;
      href: string;
      label: string;
      line: number;
      type: string;
      status: string;
    }>;
    duplicateCopyGroups: Array<{
      key: string;
      count: number;
      paths: string[];
    }>;
  };
  notes: string[];
}

interface SourceGraphIgnoreRecommendation {
  pattern: string;
  kind: string;
  confidence: string;
  status: 'candidate' | 'mixed' | 'already-ignored';
  reason: string;
  indexedCount: number;
  ignoredCount: number;
  totalMatches: number;
  examples: string[];
}

interface SourceGraphIgnoreReviewItem {
  path: string;
  kind: string;
  confidence: string;
  suggestedPattern: string;
  reason: string;
}

const DB_RELATIVE_PATH = path.join('.mps', 'source-graph.sqlite');
let sourceGraphPanel: vscode.WebviewPanel | null = null;
let sourceGraphAuditPanel: vscode.WebviewPanel | null = null;
let sourceGraphLauncherWebview: vscode.Webview | null = null;
let sourceGraphWorkspaceFolder: vscode.WorkspaceFolder | null = null;
let sourceGraphAuditWorkspaceFolder: vscode.WorkspaceFolder | null = null;
let sourceGraphLatestAudit: SourceGraphAuditResult | null = null;
let sourceGraphRenderGeneration = 0;
let sourceGraphCurrentInitialFocusPath = '';
let sourceGraphRenderedDbRevision: string | null = null;
let sourceGraphSleeping = false;
let sourceGraphSavedState: Record<string, unknown> | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let openRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let sourceGraphIdleTimer: ReturnType<typeof setTimeout> | null = null;
let graphWatcherDisposables: vscode.Disposable[] = [];
let graphWatcherWorkspaceFolder: vscode.WorkspaceFolder | null = null;
let sourceGraphDbCache: { path: string; mtimeMs: number; size: number; db: SourceGraphDb } | null = null;
let sourceGraphDbCacheTimer: ReturnType<typeof setTimeout> | null = null;
const visibleGraphReads = new Set<AbortController>();
const OPEN_REFRESH_DELAY_MS = 1200;
export function resolveSourceGraphLauncher(context: vscode.ExtensionContext, webviewView: vscode.WebviewView): void {
  sourceGraphLauncherWebview = webviewView.webview;
  renderSourceGraphLauncherView(webviewView);
  void refreshSourceGraphLauncherStatus(webviewView.webview);
  webviewView.webview.onDidReceiveMessage((message: SourceGraphWebviewMessage) => {
            if (!message || typeof message !== 'object') return;
            if (message.type === 'openGraph') void vscode.commands.executeCommand('markdownAgentDocs.openSourceGraph');
            if (message.type === 'initializeGraphGuided') void runGuidedSourceGraphSetup(context, webviewView.webview);
            if (message.type === 'initializeGraph') void vscode.commands.executeCommand('markdownAgentDocs.initializeSourceGraphWorkspace');
            if (message.type === 'updateGraph') void vscode.commands.executeCommand('markdownAgentDocs.updateSourceGraph');
            if (message.type === 'launcherSearch') {
              void respondToLauncherSourceGraphSearch(context, webviewView.webview, message);
            }
            if (message.type === 'runAudit') void respondToLauncherAudit(context, webviewView.webview);
            if (message.type === 'openAuditManager') void openSourceGraphAuditManager(context);
            if (message.type === 'addIgnorePattern' && typeof message.pattern === 'string') {
              void addIgnorePatternFromLauncher(context, webviewView.webview, message.pattern);
            }
            if (message.type === 'addIgnorePatterns' && Array.isArray(message.patterns)) {
              void addIgnorePatternsFromLauncher(context, webviewView.webview, message.patterns);
            }
            if (message.type === 'openPath' && typeof message.path === 'string') {
              void openLauncherGraphPath(message.path, false);
            }
            if (message.type === 'openEditorPath' && typeof message.path === 'string') {
              void openLauncherGraphPath(message.path, true);
            }
            if (message.type === 'editIgnore') void vscode.commands.executeCommand('markdownAgentDocs.openSourceIgnoreFile');
  });
}

export async function runSourceGraphAction(context: vscode.ExtensionContext, command: string, commandArg?: unknown): Promise<void> {
  try {
    if (command === 'markdownAgentDocs.openSourceGraph') return await openSourceGraphPanel(context);
    if (command === 'markdownAgentDocs.focusSourceGraph') return await focusSourceGraphFile(context, commandArg);
    if (command === 'markdownAgentDocs.initializeSourceGraphWorkspace' || command === 'markdownAgentDocs.updateSourceGraph') {
      const workspaceFolder = await pickWorkspaceFolder();
      if (!workspaceFolder) return;
      await runSourceGraphIndexUpdate(context, workspaceFolder);
      void refreshSourceGraphLauncherStatus(sourceGraphLauncherWebview);
      const verb = command === 'markdownAgentDocs.initializeSourceGraphWorkspace' ? 'initialized' : 'updated';
      void vscode.window.showInformationMessage(`Agent Docs source graph ${verb}: ${getDbPath(workspaceFolder)}`);
      return;
    }
    if (command === 'markdownAgentDocs.searchSourceGraph') return await searchSourceGraph(context);
    if (command === 'markdownAgentDocs.openSourceGraphAudit') return await openSourceGraphAuditManager(context);
    if (command === 'markdownAgentDocs.openSourceIgnoreFile') return await openSourceIgnoreFile();
  } catch (error) {
    await showSourceGraphError(command, error);
  }
}

export function disposeSourceGraphResources(): void {
  cancelVisibleGraphReads();
  deactivateSourceGraphWatchers();
  clearSourceGraphIdleTimer();
  clearSourceGraphDbCache();
}

function clearSourceGraphIdleTimer(): void {
  if (sourceGraphIdleTimer) clearTimeout(sourceGraphIdleTimer);
  sourceGraphIdleTimer = null;
}

function resetSourceGraphIdleTimer(): void {
  clearSourceGraphIdleTimer();
  if (!sourceGraphPanel?.visible || sourceGraphSleeping) return;
  const configured = vscode.workspace.getConfiguration('markdownAgentDocs').get<number>('sourceGraphIdleMinutes', 5);
  const minutes = Number(configured);
  if (!Number.isFinite(minutes) || minutes <= 0) return;
  sourceGraphIdleTimer = setTimeout(releaseIdleSourceGraph, Math.max(0.1, minutes) * 60_000);
}

function releaseIdleSourceGraph(): void {
  if (!sourceGraphPanel?.visible) return;
  const action = vscode.workspace.getConfiguration('markdownAgentDocs').get<string>('sourceGraphIdleAction', 'close');
  if (action === 'pause') sleepSourceGraph();
  else sourceGraphPanel.dispose();
}

function sleepSourceGraph(): void {
  clearSourceGraphIdleTimer();
  if (!sourceGraphPanel?.visible || sourceGraphSleeping) return;
  sourceGraphSleeping = true;
  sourceGraphRenderGeneration += 1;
  cancelVisibleGraphReads();
  if (openRefreshTimer) clearTimeout(openRefreshTimer);
  openRefreshTimer = null;
  deactivateSourceGraphWatchers();
  clearSourceGraphDbCache();
  sourceGraphPanel.webview.html = renderSourceGraphSleepingHtml();
}

function activateSourceGraphWatchers(context: vscode.ExtensionContext, workspaceFolder: vscode.WorkspaceFolder): void {
  if (graphWatcherDisposables.length && graphWatcherWorkspaceFolder && sameWorkspaceFolder(graphWatcherWorkspaceFolder, workspaceFolder)) return;
  deactivateSourceGraphWatchers();
  graphWatcherWorkspaceFolder = workspaceFolder;
  const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(workspaceFolder, '**/*.{md,mdx,markdown,mdown,mkd,mkdn}'));
  const ignoreWatchers = MPS_IGNORE_FILES.map((ignoreFile) => vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(workspaceFolder, ignoreFile)));
  graphWatcherDisposables = [
    watcher,
    watcher.onDidCreate((uri) => scheduleWorkspaceGraphRefresh(context, uri, 'file')),
    watcher.onDidChange((uri) => scheduleWorkspaceGraphRefresh(context, uri, 'file')),
    watcher.onDidDelete((uri) => scheduleWorkspaceGraphRefresh(context, uri, 'full')),
    ...ignoreWatchers.flatMap((ignoreWatcher) => [
      ignoreWatcher,
      ignoreWatcher.onDidCreate((uri) => scheduleWorkspaceGraphRefresh(context, uri, 'full', true)),
      ignoreWatcher.onDidChange((uri) => scheduleWorkspaceGraphRefresh(context, uri, 'full', true)),
      ignoreWatcher.onDidDelete((uri) => scheduleWorkspaceGraphRefresh(context, uri, 'full', true)),
    ]),
  ];
}

function deactivateSourceGraphWatchers(): void {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = null;
  for (const disposable of graphWatcherDisposables) disposable.dispose();
  graphWatcherDisposables = [];
  graphWatcherWorkspaceFolder = null;
}

function renderSourceGraphLauncherView(webviewView: vscode.WebviewView): void {
  const nonce = createNonce();
  webviewView.webview.options = { enableScripts: true };
  webviewView.webview.html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <style>
    :root { color-scheme: dark; }
    body { margin: 0; padding: 10px; font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-sideBar-background); }
    .stack { display: grid; gap: 10px; }
    .head { display: grid; gap: 4px; padding-bottom: 8px; border-bottom: 1px solid var(--vscode-sideBarSectionHeader-border, rgba(128,128,128,.25)); }
    .head strong { font-size: 13px; }
    .head span { color: var(--vscode-descriptionForeground); font-size: 11px; line-height: 1.4; }
    .status-card { display: grid; gap: 6px; padding: 9px; border: 1px solid var(--vscode-sideBarSectionHeader-border, rgba(128,128,128,.25)); border-radius: 5px; background: var(--vscode-editorWidget-background, rgba(128,128,128,.07)); }
    .status-card strong { font-size: 12px; }
    .status-card span { color: var(--vscode-descriptionForeground); font-size: 11px; line-height: 1.4; }
    button { width: 100%; min-height: 28px; border: 1px solid var(--vscode-button-border, transparent); border-radius: 3px; padding: 5px 7px; text-align: left; color: var(--vscode-button-foreground); background: var(--vscode-button-background); cursor: pointer; font: inherit; font-size: 12px; line-height: 1.25; }
    button:hover { background: var(--vscode-button-hoverBackground); }
    button[disabled] { cursor: default; opacity: .6; }
    .secondary { color: var(--vscode-foreground); background: var(--vscode-button-secondaryBackground); }
    .secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
    .group { display: grid; gap: 6px; }
    .group-title { color: var(--vscode-descriptionForeground); font-size: 10px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; }
    .button-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
    .toolbar-grid { display: grid; grid-template-columns: 1fr; gap: 7px; }
    .toolbar-grid button { min-height: 30px; }
    .search-panel, .search-panel.is-open { display: grid; gap: 7px; padding: 8px; border: 1px solid var(--vscode-sideBarSectionHeader-border, rgba(128,128,128,.25)); border-radius: 5px; background: var(--vscode-editorWidget-background, rgba(128,128,128,.07)); }
    .audit-panel { display: none; gap: 8px; padding: 8px; border: 1px solid var(--vscode-sideBarSectionHeader-border, rgba(128,128,128,.25)); border-radius: 5px; background: var(--vscode-editorWidget-background, rgba(128,128,128,.07)); }
    .audit-panel.is-open { display: grid; }
    .audit-summary { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
    .audit-metric { padding: 7px; border-radius: 4px; background: var(--vscode-sideBar-background); border: 1px solid var(--vscode-sideBarSectionHeader-border, rgba(128,128,128,.22)); }
    .audit-metric strong { display: block; font-size: 15px; line-height: 1.1; }
    .audit-metric span { display: block; margin-top: 3px; color: var(--vscode-descriptionForeground); font-size: 10px; line-height: 1.35; }
    .audit-copy { color: var(--vscode-descriptionForeground); font-size: 11px; line-height: 1.4; }
    .audit-meta { color: var(--vscode-descriptionForeground); font-size: 10px; line-height: 1.35; text-transform: uppercase; letter-spacing: .03em; }
    .audit-section-title { color: var(--vscode-descriptionForeground); font-size: 10px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; }
    .audit-cta { display: grid; gap: 6px; }
    .search-row { display: grid; grid-template-columns: 1fr auto; gap: 6px; align-items: center; }
    .search-input { width: 100%; min-width: 0; height: 28px; border: 1px solid var(--vscode-input-border, rgba(128,128,128,.35)); border-radius: 3px; padding: 4px 7px; color: var(--vscode-input-foreground); background: var(--vscode-input-background); font: inherit; font-size: 12px; }
    .mode-tabs { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; }
    .mode-tabs button { min-height: 24px; padding: 4px 6px; text-align: center; color: var(--vscode-descriptionForeground); background: transparent; border-color: var(--vscode-button-border, rgba(128,128,128,.25)); }
    .mode-tabs button[aria-pressed="true"] { color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
    .icon-button { width: 28px; min-height: 28px; padding: 0; text-align: center; }
    .search-meta { color: var(--vscode-descriptionForeground); font-size: 11px; line-height: 1.35; }
    .results { display: grid; gap: 5px; max-height: 360px; overflow: auto; }
    .result { display: grid; gap: 4px; padding: 7px; border: 1px solid var(--vscode-sideBarSectionHeader-border, rgba(128,128,128,.22)); border-radius: 4px; background: var(--vscode-sideBar-background); cursor: pointer; }
    .result:hover { border-color: var(--vscode-focusBorder); background: var(--vscode-list-hoverBackground); }
    .result-title { display: flex; justify-content: space-between; gap: 6px; color: var(--vscode-foreground); font-size: 12px; font-weight: 600; }
    .badge { color: var(--vscode-badge-foreground); background: var(--vscode-badge-background); border-radius: 999px; padding: 1px 6px; font-size: 10px; font-weight: 700; }
    .result-path, .result-snippet { color: var(--vscode-descriptionForeground); font-size: 11px; line-height: 1.35; overflow-wrap: anywhere; }
    .result-actions { display: grid; grid-template-columns: 1fr 1fr; gap: 5px; }
    .result-actions button { min-height: 24px; padding: 4px 6px; text-align: center; font-size: 11px; }
    .hint { color: var(--vscode-descriptionForeground); font-size: 11px; line-height: 1.45; }
  </style>
</head>
<body>
  <div class="stack">
    <div class="head">
      <strong>Source Graph</strong>
      <span>Explore Markdown links and sources from the Agent Docs.</span>
    </div>
    <div id="searchPanel" class="search-panel is-open" aria-live="polite">
      <div class="group-title">Search Indexed Docs</div>
      <div class="mode-tabs" role="group" aria-label="Search mode">
        <button id="launcherSearchBody" type="button" aria-pressed="true">Body</button>
        <button id="launcherSearchFile" type="button" aria-pressed="false">File</button>
      </div>
      <div class="search-row">
        <input id="launcherSearchInput" class="search-input" type="search" placeholder="Search Markdown body..." aria-label="Search Markdown body text" />
        <button id="launcherSearchRun" class="icon-button secondary" type="button" title="Run search" aria-label="Run search">↵</button>
      </div>
      <div id="launcherSearchMeta" class="search-meta">Type a query, then press Enter to search indexed Markdown files.</div>
      <div id="launcherSearchResults" class="results"></div>
    </div>
    <div class="status-card" aria-live="polite">
      <strong id="graphStatusTitle">Checking graph status...</strong>
      <span id="graphStatusDetail">Looking for .mps/source-graph.sqlite in this workspace.</span>
    </div>
    <div class="group">
      <div class="group-title">Workspace Controls</div>
      <div class="toolbar-grid">
        <button id="primaryGraphAction" type="button" data-action="initializeGraphGuided">Start Graph</button>
        <button id="auditAction" type="button" class="secondary" data-action="runAudit" disabled>Run Workspace Audit</button>
        <button type="button" class="secondary" data-action="editIgnore">Open .mps/.mpsignore</button>
      </div>
    </div>
    <div id="auditPanel" class="audit-panel" aria-live="polite">
      <div id="auditMeta" class="search-meta">Review the search corpus before asking agents to update Markdown documents.</div>
      <div id="auditSummary" class="audit-summary"></div>
      <div class="audit-cta">
        <div class="audit-section-title">Cleanup Audit</div>
        <div id="auditSelectionCopy" class="audit-copy">Review ignore suggestions, broken links, and unlinked docs before handing this workspace to an agent.</div>
        <button id="openAuditManager" type="button" class="secondary" data-action="openAuditManager">Open Cleanup Audit</button>
      </div>
      <div id="auditRecommendations" class="audit-copy"></div>
      <div id="auditReviewItems" class="audit-copy"></div>
    </div>
    <div class="group">
      <div class="group-title">Maintenance</div>
      <div class="button-grid">
        <button type="button" class="secondary" data-action="updateGraph">Update Index</button>
        <button type="button" class="secondary" data-action="initializeGraph">Rebuild Graph</button>
      </div>
    </div>
  </div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const searchPanel = document.getElementById('searchPanel');
    const searchInput = document.getElementById('launcherSearchInput');
    const searchRun = document.getElementById('launcherSearchRun');
    const searchMeta = document.getElementById('launcherSearchMeta');
    const searchResults = document.getElementById('launcherSearchResults');
    const bodyMode = document.getElementById('launcherSearchBody');
    const fileMode = document.getElementById('launcherSearchFile');
    const graphStatusTitle = document.getElementById('graphStatusTitle');
    const graphStatusDetail = document.getElementById('graphStatusDetail');
    const primaryGraphAction = document.getElementById('primaryGraphAction');
    const auditAction = document.getElementById('auditAction');
    const auditPanel = document.getElementById('auditPanel');
    const auditMeta = document.getElementById('auditMeta');
    const auditSummary = document.getElementById('auditSummary');
    const auditRecommendations = document.getElementById('auditRecommendations');
    const auditReviewItems = document.getElementById('auditReviewItems');
    const auditSelectionCopy = document.getElementById('auditSelectionCopy');
    const restored = vscode.getState && vscode.getState() || {};
    let mode = restored.mode === 'file' ? 'file' : 'body';
    let requestId = Number(restored.requestId || 0);
    let lastResults = Array.isArray(restored.results) ? restored.results : [];
    let lastQuery = String(restored.query || '');
    let lastMeta = String(restored.meta || '');
    let lastAudit = restored.audit || null;
    function escapeHtml(value) {
      return String(value || '').replace(/[&<>"']/g, (ch) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[ch]));
    }
    function saveSearchState() {
      vscode.setState({
        open: searchPanel.classList.contains('is-open'),
        mode,
        query: searchInput.value,
        requestId,
        results: lastResults,
        meta: searchMeta.textContent || '',
        audit: lastAudit,
      });
    }
    function applyModeChrome() {
      bodyMode.setAttribute('aria-pressed', String(mode === 'body'));
      fileMode.setAttribute('aria-pressed', String(mode === 'file'));
      searchInput.placeholder = mode === 'body' ? 'Search Markdown body...' : 'Search file name or path...';
      searchInput.setAttribute('aria-label', mode === 'body' ? 'Search Markdown body text' : 'Search Markdown file names and paths');
    }
    function defaultSearchMeta() {
      return mode === 'body' ? 'Search body text across indexed Markdown files.' : 'Search titles, file names, and paths.';
    }
    function promptSearchMeta() {
      return mode === 'body'
        ? 'Press Enter to search indexed Markdown body text.'
        : 'Press Enter to search indexed file names and paths.';
    }
    function setMode(nextMode) {
      mode = nextMode;
      applyModeChrome();
      lastResults = [];
      lastQuery = '';
      searchResults.innerHTML = '';
      searchMeta.textContent = searchInput.value.trim() ? promptSearchMeta() : defaultSearchMeta();
      saveSearchState();
    }
    function openSearchPanel(focus = true) {
      searchPanel.classList.add('is-open');
      saveSearchState();
      if (focus) searchInput.focus();
    }
    function openAuditPanel() {
      auditPanel.classList.add('is-open');
      saveSearchState();
    }
    function metricCard(value, label) {
      return '<div class="audit-metric"><strong>' + escapeHtml(String(value || 0)) + '</strong><span>' + escapeHtml(label) + '</span></div>';
    }
    function renderAudit(message) {
      const audit = message.audit || null;
      lastAudit = audit ? {
        summary: audit.summary,
        ignore: {
          recommendations: (audit.ignore?.recommendations || []).map((item) => ({ status: item.status })),
        },
      } : null;
      openAuditPanel();
      if (message.error) {
        auditMeta.textContent = 'Audit failed. Check Source Graph status and try again.';
        auditSummary.innerHTML = '';
        auditRecommendations.innerHTML = '<div class="hint">' + escapeHtml(message.error) + '</div>';
        auditReviewItems.innerHTML = '';
        if (auditSelectionCopy) auditSelectionCopy.textContent = 'The cleanup audit could not be prepared.';
        saveSearchState();
        return;
      }
      if (!audit) {
        auditMeta.textContent = 'No audit data is available yet.';
        auditSummary.innerHTML = '';
        auditRecommendations.innerHTML = '<div class="hint">Run Workspace Audit to inspect ignore candidates and graph quality.</div>';
        auditReviewItems.innerHTML = '';
        if (auditSelectionCopy) auditSelectionCopy.textContent = 'Open Cleanup Audit to review ignore suggestions, broken links, and unlinked docs.';
        saveSearchState();
        return;
      }
      const summary = audit.summary || {};
      auditMeta.textContent = 'Recommended first: review the search corpus before asking an agent to write, analyze, or reorganize Markdown documents.';
      auditSummary.innerHTML = [
        metricCard(summary.markdownFiles, 'Markdown files'),
        metricCard(summary.duplicateCopyGroups, 'Duplicate groups'),
        metricCard(summary.unresolvedInternalLinks, 'Broken Markdown links'),
        metricCard(summary.orphanDocuments, 'Review unlinked docs'),
      ].join('');
      const recommendations = Array.isArray(audit.ignore && audit.ignore.recommendations) ? audit.ignore.recommendations : [];
      const visibleRecommendations = recommendations.filter((item) => item && item.status !== 'already-ignored');
      const hiddenCount = Math.max(0, recommendations.length - visibleRecommendations.length);
      auditRecommendations.innerHTML = visibleRecommendations.length
        ? escapeHtml(visibleRecommendations.length + ' ignore suggestions are ready in Cleanup Audit.')
        : '<span class="hint">No visible ignore candidates remain.</span>';
      auditReviewItems.innerHTML = hiddenCount > 0
        ? escapeHtml(hiddenCount + ' already-applied recommendations are hidden automatically.')
        : '<span class="hint">Open Cleanup Audit for the full review queue.</span>';
      if (auditSelectionCopy) auditSelectionCopy.textContent = 'Open Cleanup Audit for ignore suggestions, link review, pagination, and batch apply.';
      saveSearchState();
    }
    function runSearch() {
      const query = searchInput.value.trim();
      if (!query) {
        searchResults.innerHTML = '';
        lastResults = [];
        lastQuery = '';
        searchMeta.textContent = defaultSearchMeta();
        saveSearchState();
        return;
      }
      const id = ++requestId;
      searchMeta.textContent = 'Searching...';
      saveSearchState();
      vscode.postMessage({ type: 'launcherSearch', mode, query, requestId: id });
    }
    function handleSearchInput() {
      const query = searchInput.value.trim();
      if (!query) {
        searchResults.innerHTML = '';
        lastResults = [];
        lastQuery = '';
        searchMeta.textContent = defaultSearchMeta();
        saveSearchState();
        return;
      }
      if (query === lastQuery && lastResults.length) {
        searchMeta.textContent = lastMeta || (lastResults.length + ' result' + (lastResults.length === 1 ? '' : 's') + ' for "' + escapeHtml(lastQuery) + '"');
        saveSearchState();
        return;
      }
      searchResults.innerHTML = '';
      lastResults = [];
      searchMeta.textContent = promptSearchMeta();
      saveSearchState();
    }
    function renderResults(message) {
      if (Number(message.requestId || 0) !== requestId) return;
      const results = Array.isArray(message.results) ? message.results : [];
      if (message.error) {
        searchMeta.textContent = 'Search failed. Check Source Graph status.';
        searchResults.innerHTML = '<div class="hint">' + escapeHtml(message.error) + '</div>';
        lastResults = [];
        lastQuery = String(message.query || '');
        saveSearchState();
        return;
      }
      searchMeta.textContent = results.length + ' result' + (results.length === 1 ? '' : 's') + ' for "' + escapeHtml(message.query || '') + '"';
      lastResults = results;
      lastQuery = String(message.query || '');
      searchResults.innerHTML = results.length ? results.map((item) => {
        return '<div class="result" data-open-path="' + escapeHtml(item.path) + '">' +
          '<div class="result-title"><span>' + escapeHtml(item.title || item.path) + '</span><span class="badge">' + escapeHtml(item.score) + '</span></div>' +
          '<div class="result-path">' + escapeHtml(item.path) + '</div>' +
          '<div class="result-snippet">' + escapeHtml(item.snippet || '') + '</div>' +
          '<div class="result-actions"><button type="button" class="secondary" data-open-path="' + escapeHtml(item.path) + '">View</button><button type="button" class="secondary" data-open-editor-path="' + escapeHtml(item.path) + '">Edit</button></div>' +
        '</div>';
      }).join('') : '<div class="hint">No matching Markdown files.</div>';
      saveSearchState();
    }
    function renderLauncherStatus(message) {
      const status = message.status || {};
      if (status.allowPrimary === false) primaryGraphAction.setAttribute('disabled', 'disabled');
      else primaryGraphAction.removeAttribute('disabled');
      if (status.exists) {
        graphStatusTitle.textContent = status.title || 'Graph ready';
        graphStatusDetail.textContent = status.detail || 'Open the graph or search indexed Markdown files.';
        primaryGraphAction.textContent = status.primaryLabel || 'Open Graph';
        primaryGraphAction.setAttribute('data-action', status.primaryAction || 'openGraph');
      } else {
        graphStatusTitle.textContent = status.title || 'Graph not started';
        graphStatusDetail.textContent = status.detail || 'Start Graph to index Markdown links and sources for this workspace.';
        primaryGraphAction.textContent = status.primaryLabel || 'Start Graph';
        primaryGraphAction.setAttribute('data-action', status.primaryAction || 'initializeGraphGuided');
      }
      if (status.allowAudit === false) auditAction.setAttribute('disabled', 'disabled');
      else auditAction.removeAttribute('disabled');
    }
    function restoreSearchState() {
      applyModeChrome();
      searchInput.value = String(restored.query || '');
      if (lastAudit) renderAudit({ audit: lastAudit });
      if (lastResults.length) {
        renderResults({ requestId, query: restored.query || '', results: lastResults });
        return;
      }
      searchMeta.textContent = lastMeta || (searchInput.value.trim() ? promptSearchMeta() : defaultSearchMeta());
    }
    bodyMode.addEventListener('click', () => setMode('body'));
    fileMode.addEventListener('click', () => setMode('file'));
    searchRun.addEventListener('click', runSearch);
    searchInput.addEventListener('input', handleSearchInput);
    searchInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') runSearch();
    });
    window.addEventListener('message', (event) => {
      const message = event.data || {};
      if (message.type === 'launcherSearchResults') renderResults(message);
      if (message.type === 'launcherStatus') renderLauncherStatus(message);
      if (message.type === 'launcherAuditResults') renderAudit(message);
    });
    document.addEventListener('click', (event) => {
      const button = event.target.closest && event.target.closest('[data-action]');
      if (button) {
        const action = button.getAttribute('data-action');
        if (action === 'runAudit') {
          openAuditPanel();
          auditMeta.textContent = 'Reviewing the workspace...';
          auditSummary.innerHTML = '';
          auditRecommendations.innerHTML = '<div class="hint">Checking ignore candidates, duplicate copies, and graph weak spots.</div>';
          auditReviewItems.innerHTML = '';
          vscode.postMessage({ type: 'runAudit' });
          return;
        }
        if (action === 'initializeGraphGuided') {
          openAuditPanel();
          auditMeta.textContent = 'Creating the graph, opening .mpsignore, and reviewing ignore candidates...';
          auditSummary.innerHTML = '';
          auditRecommendations.innerHTML = '<div class="hint">Building the first index, then opening the ignore file so you can review the managed patterns immediately.</div>';
          auditReviewItems.innerHTML = '';
          vscode.postMessage({ type: 'initializeGraphGuided' });
          return;
        }
        vscode.postMessage({ type: action });
        return;
      }
      const ignoreButton = event.target.closest && event.target.closest('[data-add-ignore-pattern]');
      if (ignoreButton && !ignoreButton.disabled) {
        openAuditPanel();
        auditMeta.textContent = 'Updating .mpsignore and refreshing the audit...';
        vscode.postMessage({ type: 'addIgnorePattern', pattern: ignoreButton.getAttribute('data-add-ignore-pattern') });
        return;
      }
      const editor = event.target.closest && event.target.closest('[data-open-editor-path]');
      if (editor) {
        event.stopPropagation();
        vscode.postMessage({ type: 'openEditorPath', path: editor.getAttribute('data-open-editor-path') });
        return;
      }
      const opener = event.target.closest && event.target.closest('[data-open-path]');
      if (opener) {
        vscode.postMessage({ type: 'openPath', path: opener.getAttribute('data-open-path') });
      }
    });
    restoreSearchState();
  </script>
</body>
</html>`;
}

async function refreshSourceGraphLauncherStatus(webview: vscode.Webview | null): Promise<void> {
  if (!webview) return;
  const workspaceFolder = vscode.workspace.workspaceFolders?.[0] ?? null;
  if (!workspaceFolder) {
    await webview.postMessage({
      type: 'launcherStatus',
      status: {
        title: 'Open a workspace folder',
        exists: false,
        detail: 'Open a workspace folder to start a Source Graph.',
        primaryLabel: 'Start Graph',
        primaryAction: 'initializeGraphGuided',
        allowPrimary: false,
        allowAudit: false,
      },
    });
    return;
  }

  try {
    const dbPath = getDbPath(workspaceFolder);
    const stat = await fs.stat(dbPath);
    await webview.postMessage({
      type: 'launcherStatus',
      status: {
        title: 'Graph ready',
        exists: true,
        detail: `Indexed DB found. Last updated ${formatLauncherTimestamp(stat.mtime)}. Recommended next: run Workspace Audit, then batch-apply ignore candidates before asking an agent to update or reorganize Markdown documents.`,
        primaryLabel: 'Open Graph',
        primaryAction: 'openGraph',
        allowPrimary: true,
        allowAudit: true,
      },
    });
  } catch {
    await webview.postMessage({
      type: 'launcherStatus',
      status: {
        title: 'Graph not started',
        exists: false,
        detail: 'No graph DB yet. Start Graph will build the first index, open .mpsignore, and then show ignore candidates so you can clean the corpus immediately.',
        primaryLabel: 'Start Graph',
        primaryAction: 'initializeGraphGuided',
        allowPrimary: true,
        allowAudit: true,
      },
    });
  }
}

function formatLauncherTimestamp(value: Date): string {
  return value.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

async function respondToLauncherSourceGraphSearch(
  context: vscode.ExtensionContext,
  webview: vscode.Webview,
  message: SourceGraphWebviewMessage,
): Promise<void> {
  const query = String(message.query || '').trim();
  const requestId = Number(message.requestId || 0);
  const mode = message.mode === 'file' ? 'file' : 'body';
  if (!query) {
    await webview.postMessage({ type: 'launcherSearchResults', mode, query, requestId, results: [] });
    return;
  }
  try {
    const workspaceFolder = await pickWorkspaceFolder();
    if (!workspaceFolder) {
      await webview.postMessage({ type: 'launcherSearchResults', mode, query, requestId, results: [] });
      return;
    }
    const results = await searchDb(context, workspaceFolder, query, mode, 80);
    await webview.postMessage({
      type: 'launcherSearchResults',
      mode,
      query,
      requestId,
      results: results.map((item) => ({
        path: item.path,
        title: item.title || path.basename(item.path),
        snippet: item.snippet,
        score: item.score,
        incomingCount: item.incomingCount,
        outgoingCount: item.outgoingCount,
        wordCount: item.wordCount,
      })),
    });
  } catch (error) {
    await webview.postMessage({
      type: 'launcherSearchResults',
      mode,
      query,
      requestId,
      results: [],
      error: stringifyError(error),
    });
  }
}

async function respondToLauncherAudit(
  context: vscode.ExtensionContext,
  webview: vscode.Webview,
): Promise<void> {
  try {
    const workspaceFolder = await pickWorkspaceFolder();
    if (!workspaceFolder) {
      await webview.postMessage({
        type: 'launcherAuditResults',
        error: 'Open a workspace folder before running a workspace audit.',
      });
      return;
    }
    await ensureSourceWorkspaceFiles(workspaceFolder);
    const audit = await runSourceGraphAudit(context, workspaceFolder);
    sourceGraphLatestAudit = audit;
    sourceGraphAuditWorkspaceFolder = workspaceFolder;
    await openSourceGraphAuditPanel(context, workspaceFolder, audit);
    await refreshSourceGraphLauncherStatus(webview);
    await webview.postMessage({ type: 'launcherAuditResults', audit });
  } catch (error) {
    await webview.postMessage({
      type: 'launcherAuditResults',
      error: stringifyError(error),
    });
  }
}

async function runGuidedSourceGraphSetup(
  context: vscode.ExtensionContext,
  webview: vscode.Webview,
): Promise<void> {
  try {
    const workspaceFolder = await pickWorkspaceFolder();
    if (!workspaceFolder) {
      await webview.postMessage({
        type: 'launcherAuditResults',
        error: 'Open a workspace folder before starting the Source Graph setup.',
      });
      return;
    }
    await ensureSourceWorkspaceFiles(workspaceFolder);
    await runSourceGraphIndexUpdate(context, workspaceFolder);
    const ignorePath = await ensureSourceWorkspaceFiles(workspaceFolder);
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(ignorePath));
    await vscode.window.showTextDocument(document, { preview: false, preserveFocus: true });
    const audit = await runSourceGraphAudit(context, workspaceFolder);
    sourceGraphLatestAudit = audit;
    sourceGraphAuditWorkspaceFolder = workspaceFolder;
    await openSourceGraphAuditPanel(context, workspaceFolder, audit);
    await refreshSourceGraphLauncherStatus(webview);
    await webview.postMessage({ type: 'launcherAuditResults', audit });
    void vscode.window.showInformationMessage('Source Graph is ready. Review .mpsignore and apply the ignore candidates you want.');
  } catch (error) {
    await webview.postMessage({
      type: 'launcherAuditResults',
      error: stringifyError(error),
    });
  }
}

async function runSourceGraphAudit(
  context: vscode.ExtensionContext,
  workspaceFolder: vscode.WorkspaceFolder,
): Promise<SourceGraphAuditResult> {
  await ensureSourceWorkspaceFiles(workspaceFolder);
  const scriptPath = resolveSourceGraphScriptPath(context);
  await assertSourceGraphPreflight(scriptPath, workspaceFolder);
  const output = await spawnCapture(
    readNodePath(),
    [scriptPath, 'audit', '--root', workspaceFolder.uri.fsPath],
    workspaceFolder.uri.fsPath,
  );
  return JSON.parse(output) as SourceGraphAuditResult;
}

async function openSourceGraphAuditManager(context: vscode.ExtensionContext): Promise<void> {
  const workspaceFolder = await pickWorkspaceFolder();
  if (!workspaceFolder) return;
  await ensureSourceWorkspaceFiles(workspaceFolder);
  const cachedAudit = sourceGraphLatestAudit && sourceGraphAuditWorkspaceFolder && sameWorkspaceFolder(sourceGraphAuditWorkspaceFolder, workspaceFolder)
    ? sourceGraphLatestAudit
    : null;
  if (cachedAudit) {
    await openSourceGraphAuditPanel(context, workspaceFolder, cachedAudit);
    return;
  }
  const panel = ensureSourceGraphAuditPanel(context, workspaceFolder);
  panel.webview.html = renderSourceGraphAuditLoadingHtml('Opening Cleanup Audit', 'Checking ignore suggestions, duplicate copies, broken links, and unlinked docs...');
  let audit: SourceGraphAuditResult;
  try {
    audit = await runSourceGraphAudit(context, workspaceFolder);
  } catch (error) {
    panel.webview.html = renderSourceGraphAuditLoadingHtml('Audit failed', stringifyError(error));
    return;
  }
  await openSourceGraphAuditPanel(context, workspaceFolder, audit);
}

function ensureSourceGraphAuditPanel(
  context: vscode.ExtensionContext,
  workspaceFolder: vscode.WorkspaceFolder,
): vscode.WebviewPanel {
  sourceGraphAuditWorkspaceFolder = workspaceFolder;
  if (!sourceGraphAuditPanel) {
    sourceGraphAuditPanel = vscode.window.createWebviewPanel(
      'markdownAgentDocsSourceGraphAudit',
      'MPS Cleanup Audit',
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: false,
        localResourceRoots: [workspaceFolder.uri],
      },
    );
    sourceGraphAuditPanel.onDidDispose(() => {
      sourceGraphAuditPanel = null;
      sourceGraphAuditWorkspaceFolder = null;
      sourceGraphLatestAudit = null;
    });
    sourceGraphAuditPanel.onDidChangeViewState((event) => {
      if (!event.webviewPanel.visible) sourceGraphLatestAudit = null;
    });
    sourceGraphAuditPanel.webview.onDidReceiveMessage((message: SourceGraphWebviewMessage) => {
      if (!message || typeof message !== 'object') return;
      const activeWorkspaceFolder = sourceGraphAuditWorkspaceFolder || workspaceFolder;
      if (message.type === 'refreshAuditPanel') {
        void refreshSourceGraphAuditPanel(context, activeWorkspaceFolder);
      }
      if (message.type === 'applyAuditPatterns' && Array.isArray(message.patterns)) {
        void applyAuditPatternsFromPanel(context, activeWorkspaceFolder, message.patterns);
      }
      if (message.type === 'editIgnore') void vscode.commands.executeCommand('markdownAgentDocs.openSourceIgnoreFile');
      if (message.type === 'openPath' && typeof message.path === 'string') {
        void openGraphPathInViewer(activeWorkspaceFolder, message.path);
      }
      if (message.type === 'openEditorPath' && typeof message.path === 'string') {
        void openGraphPathInEditor(activeWorkspaceFolder, message.path);
      }
    });
  } else {
    sourceGraphAuditPanel.reveal(vscode.ViewColumn.Beside, false);
  }
  sourceGraphAuditPanel.title = `MPS Cleanup Audit: ${workspaceFolder.name}`;
  return sourceGraphAuditPanel;
}

async function openSourceGraphAuditPanel(
  context: vscode.ExtensionContext,
  workspaceFolder: vscode.WorkspaceFolder,
  audit: SourceGraphAuditResult,
): Promise<void> {
  sourceGraphLatestAudit = audit;
  const panel = ensureSourceGraphAuditPanel(context, workspaceFolder);
  panel.webview.html = renderSourceGraphAuditHtml(audit, panel.webview);
}

async function refreshSourceGraphAuditPanel(
  context: vscode.ExtensionContext,
  workspaceFolder: vscode.WorkspaceFolder,
): Promise<void> {
  if (sourceGraphAuditPanel) {
    sourceGraphAuditPanel.webview.html = renderSourceGraphAuditLoadingHtml('Refreshing Audit', 'Rechecking ignore candidates, duplicate copies, and graph weak spots...');
  }
  const audit = await runSourceGraphAudit(context, workspaceFolder);
  sourceGraphLatestAudit = audit;
  if (sourceGraphAuditPanel) {
    sourceGraphAuditPanel.webview.html = renderSourceGraphAuditHtml(audit, sourceGraphAuditPanel.webview);
  }
  if (sourceGraphLauncherWebview) {
    await refreshSourceGraphLauncherStatus(sourceGraphLauncherWebview);
    await sourceGraphLauncherWebview.postMessage({ type: 'launcherAuditResults', audit });
  }
}

async function applyAuditPatternsFromPanel(
  context: vscode.ExtensionContext,
  workspaceFolder: vscode.WorkspaceFolder,
  patterns: readonly unknown[],
): Promise<void> {
  const audit = await applyIgnorePatternsToWorkspace(context, workspaceFolder, patterns);
  sourceGraphLatestAudit = audit;
  if (sourceGraphAuditPanel) {
    sourceGraphAuditPanel.webview.html = renderSourceGraphAuditHtml(audit, sourceGraphAuditPanel.webview);
  }
  if (sourceGraphLauncherWebview) {
    await refreshSourceGraphLauncherStatus(sourceGraphLauncherWebview);
    await sourceGraphLauncherWebview.postMessage({ type: 'launcherAuditResults', audit });
  }
}

async function addIgnorePatternFromLauncher(
  context: vscode.ExtensionContext,
  webview: vscode.Webview,
  pattern: string,
): Promise<void> {
  await addIgnorePatternsFromLauncher(context, webview, [pattern]);
}

async function addIgnorePatternsFromLauncher(
  context: vscode.ExtensionContext,
  webview: vscode.Webview,
  patterns: readonly unknown[],
): Promise<void> {
  try {
    const workspaceFolder = await pickWorkspaceFolder();
    if (!workspaceFolder) {
      await webview.postMessage({
        type: 'launcherAuditResults',
        error: 'Open a workspace folder before editing .mpsignore.',
      });
      return;
    }
    const audit = await applyIgnorePatternsToWorkspace(context, workspaceFolder, patterns);
    sourceGraphLatestAudit = audit;
    sourceGraphAuditWorkspaceFolder = workspaceFolder;
    await openSourceGraphAuditPanel(context, workspaceFolder, audit);
    await refreshSourceGraphLauncherStatus(webview);
    await webview.postMessage({ type: 'launcherAuditResults', audit });
  } catch (error) {
    await webview.postMessage({
      type: 'launcherAuditResults',
      error: stringifyError(error),
    });
  }
}


async function openLauncherGraphPath(relativePath: string, inEditor: boolean): Promise<void> {
  const workspaceFolder = await pickWorkspaceFolder();
  if (!workspaceFolder) return;
  if (inEditor) await openGraphPathInEditor(workspaceFolder, relativePath);
  else await openGraphPathInViewer(workspaceFolder, relativePath);
}

async function openSourceGraphPanel(context: vscode.ExtensionContext, options: OpenSourceGraphOptions = {}): Promise<void> {
  const workspaceFolder = options.workspaceFolder ?? await pickWorkspaceFolder();
  if (!workspaceFolder) return;
  sourceGraphSleeping = false;
  if (!sourceGraphWorkspaceFolder || !sameWorkspaceFolder(sourceGraphWorkspaceFolder, workspaceFolder)) {
    sourceGraphRenderedDbRevision = null;
  }
  const initialFocusPath = normalizeInitialSourceGraphFocusPath(options.initialFocusPath);
  sourceGraphCurrentInitialFocusPath = initialFocusPath;
  sourceGraphWorkspaceFolder = workspaceFolder;
  const generation = ++sourceGraphRenderGeneration;

  const createdPanel = !sourceGraphPanel;
  if (!sourceGraphPanel) {
    sourceGraphPanel = vscode.window.createWebviewPanel(
      'markdownAgentDocsSourceGraph',
      'MPS Source Graph',
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: false,
        localResourceRoots: [workspaceFolder.uri],
      },
    );
    sourceGraphPanel.onDidDispose(() => {
      sourceGraphRenderGeneration += 1;
      cancelVisibleGraphReads();
      clearSourceGraphIdleTimer();
      sourceGraphSleeping = false;
      deactivateSourceGraphWatchers();
      if (openRefreshTimer) {
        clearTimeout(openRefreshTimer);
        openRefreshTimer = null;
      }
      sourceGraphPanel = null;
      sourceGraphWorkspaceFolder = null;
      sourceGraphCurrentInitialFocusPath = '';
      sourceGraphRenderedDbRevision = null;
      clearSourceGraphDbCache();
    });
    sourceGraphPanel.onDidChangeViewState((event) => {
      if (event.webviewPanel.visible) {
        if (sourceGraphSleeping) {
          if (sourceGraphWorkspaceFolder) void openSourceGraphPanel(context, { workspaceFolder: sourceGraphWorkspaceFolder, initialFocusPath: sourceGraphCurrentInitialFocusPath });
          return;
        }
        if (sourceGraphWorkspaceFolder) activateSourceGraphWatchers(context, sourceGraphWorkspaceFolder);
        resetSourceGraphIdleTimer();
        if (sourceGraphWorkspaceFolder) {
          scheduleOpenSourceGraphRefresh(
            context,
            sourceGraphWorkspaceFolder,
            sourceGraphRenderGeneration,
            true,
            sourceGraphCurrentInitialFocusPath,
          );
        }
      }
      else {
        sourceGraphRenderGeneration += 1;
        cancelVisibleGraphReads();
        clearSourceGraphIdleTimer();
        deactivateSourceGraphWatchers();
        if (openRefreshTimer) clearTimeout(openRefreshTimer);
        openRefreshTimer = null;
        clearSourceGraphDbCache();
      }
    });
    sourceGraphPanel.webview.onDidReceiveMessage((message: SourceGraphWebviewMessage) => {
      if (!message || typeof message !== 'object') return;
      const activeWorkspaceFolder = sourceGraphWorkspaceFolder || workspaceFolder;
      if (message.type === 'graphActivity') {
        resetSourceGraphIdleTimer();
        return;
      }
      if (message.type === 'graphState' && message.state && typeof message.state === 'object') {
        const nextState = message.state as Record<string, unknown>;
        if (typeof nextState.root === 'string' &&
          normalizeComparePath(nextState.root) === normalizeComparePath(activeWorkspaceFolder.uri.fsPath) &&
          JSON.stringify(nextState).length < 10_000) sourceGraphSavedState = nextState;
        return;
      }
      if (message.type === 'resumeGraph') {
        void openSourceGraphPanel(context, { workspaceFolder: activeWorkspaceFolder, initialFocusPath: sourceGraphCurrentInitialFocusPath });
        return;
      }
      if (message.type === 'openPath' && typeof message.path === 'string') {
        void openGraphPathInViewer(activeWorkspaceFolder, message.path);
      }
      if (message.type === 'openEditorPath' && typeof message.path === 'string') {
        void openGraphPathInEditor(activeWorkspaceFolder, message.path);
      }
      if (message.type === 'openUrl' && typeof message.href === 'string') {
        void openGraphUrl(message.href);
      }
      if (message.type === 'searchGraph' && typeof message.query === 'string') {
        void respondToSourceGraphSearch(context, activeWorkspaceFolder, sourceGraphPanel?.webview, message);
      }
      if (message.type === 'refresh') {
        void openSourceGraphPanel(context, { workspaceFolder: activeWorkspaceFolder, initialFocusPath });
      }
    });
  } else {
    sourceGraphPanel.reveal(vscode.ViewColumn.Beside, false);
  }
  activateSourceGraphWatchers(context, workspaceFolder);
  resetSourceGraphIdleTimer();
  if (createdPanel) {
    sourceGraphPanel.webview.html = renderSourceGraphLoadingHtml(
      sourceGraphPanel.webview,
      'Opening cached graph',
      'Agent Docs is loading the existing Source Graph first. A background refresh may run after the panel becomes responsive.',
    );
  }

  let renderedCachedDb = false;
  try {
    const db = await readVisibleGraphDb(context, workspaceFolder);
    if (!sourceGraphPanel?.visible || generation !== sourceGraphRenderGeneration) return;
    renderedCachedDb = true;
    sourceGraphPanel.webview.html = renderSourceGraphHtml(db, sourceGraphPanel.webview, initialFocusPath);
    const revision = await getSourceGraphDbRevision(workspaceFolder);
    if (!sourceGraphPanel?.visible || generation !== sourceGraphRenderGeneration) return;
    sourceGraphRenderedDbRevision = revision;
    resetSourceGraphIdleTimer();
  } catch {
    if (!sourceGraphPanel?.visible || generation !== sourceGraphRenderGeneration) return;
    sourceGraphPanel.webview.html = renderSourceGraphLoadingHtml(
      sourceGraphPanel.webview,
      'Source Graph DB missing',
      'No .mps/source-graph.sqlite exists for this workspace yet. Agent Docs is creating it automatically now; if this fails, run Agent Docs: Initialize Source Graph.',
    );
  }

  scheduleOpenSourceGraphRefresh(context, workspaceFolder, generation, renderedCachedDb, initialFocusPath);
}

async function focusSourceGraphFile(context: vscode.ExtensionContext, commandArg?: unknown): Promise<void> {
  const uri = getUriFromCommandArg(commandArg) ?? vscode.window.activeTextEditor?.document.uri;
  if (!uri || !isMarkdownFileUri(uri)) {
    void vscode.window.showErrorMessage('Choose a Markdown file to focus in Source Graph.');
    return;
  }

  const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
  if (!workspaceFolder) {
    void vscode.window.showErrorMessage('Source Graph can only focus Markdown files inside the current workspace.');
    return;
  }

  const initialFocusPath = toWorkspaceRelativeGraphPath(workspaceFolder, uri);
  if (!initialFocusPath) {
    void vscode.window.showErrorMessage('Source Graph could not resolve the selected file inside the current workspace.');
    return;
  }

  try {
    await runSourceGraphFileUpdate(context, workspaceFolder, uri);
  } catch {
    await runSourceGraphIndexUpdate(context, workspaceFolder);
  }
  await openSourceGraphPanel(context, { workspaceFolder, initialFocusPath });
}

function scheduleOpenSourceGraphRefresh(
  context: vscode.ExtensionContext,
  workspaceFolder: vscode.WorkspaceFolder,
  generation: number,
  renderedCachedDb: boolean,
  initialFocusPath = '',
): void {
  if (openRefreshTimer) clearTimeout(openRefreshTimer);
  openRefreshTimer = setTimeout(() => {
    openRefreshTimer = null;
    if (!sourceGraphPanel?.visible || generation !== sourceGraphRenderGeneration) return;
    void syncSourceGraphIndex(context, workspaceFolder)
      .then(async (revision) => {
        if (!sourceGraphPanel?.visible || sourceGraphSleeping || generation !== sourceGraphRenderGeneration) return;
        if (renderedCachedDb && revision === sourceGraphRenderedDbRevision) return;
        const db = await readVisibleGraphDb(context, workspaceFolder);
        if (!sourceGraphPanel?.visible || generation !== sourceGraphRenderGeneration) return;
        sourceGraphPanel.webview.html = renderSourceGraphHtml(db, sourceGraphPanel.webview, initialFocusPath);
        sourceGraphRenderedDbRevision = revision;
        resetSourceGraphIdleTimer();
      })
      .catch((error) => {
        if (!sourceGraphPanel || generation !== sourceGraphRenderGeneration) return;
        if (!renderedCachedDb) {
          sourceGraphPanel.webview.html = renderSourceGraphLoadingHtml(
            sourceGraphPanel.webview,
            'Source Graph update failed',
            'The graph DB could not be created for this workspace. Run Agent Docs: Initialize Source Graph, then confirm Node.js is available.',
          );
        }
        void showSourceGraphError('openSourceGraph', error);
      });
  }, renderedCachedDb ? OPEN_REFRESH_DELAY_MS : 150);
}

async function searchSourceGraph(context: vscode.ExtensionContext): Promise<void> {
  const workspaceFolder = await pickWorkspaceFolder();
  if (!workspaceFolder) return;
  const mode = await vscode.window.showQuickPick(
    [
      {
        label: 'Body text',
        description: 'Search inside Markdown content',
        mode: 'body' as const,
      },
      {
        label: 'File name / path',
        description: 'Search titles, filenames, and paths',
        mode: 'file' as const,
      },
    ],
    { title: 'Search Source Graph', placeHolder: 'Choose what to search' },
  );
  if (!mode) return;
  const query = await vscode.window.showInputBox({
    title: mode.mode === 'body' ? 'Search Markdown Body Text' : 'Search File Names And Paths',
    prompt: mode.mode === 'body'
      ? 'Search inside indexed Markdown files.'
      : 'Search Markdown titles, filenames, and paths.',
    placeHolder: mode.mode === 'body' ? 'revenue forecast, decision memo, ...' : 'README.md, docs/source, ...',
  });
  if (!query) return;
  const documents = await searchDb(context, workspaceFolder, query, mode.mode, 50);

  const picked = await vscode.window.showQuickPick(
    documents.map((document) => ({
      label: document.title || path.basename(document.path),
      description: document.path,
      detail: `${document.incomingCount} in · ${document.outgoingCount} out · ${document.wordCount} words`,
      document,
    })),
    { matchOnDescription: true, matchOnDetail: true, placeHolder: `Source graph results for "${query}"` },
  );
  if (!picked) return;
  await openGraphPathInViewer(workspaceFolder, picked.document.path);
}

async function respondToSourceGraphSearch(
  context: vscode.ExtensionContext,
  workspaceFolder: vscode.WorkspaceFolder,
  webview: vscode.Webview | undefined,
  message: SourceGraphWebviewMessage,
): Promise<void> {
  if (!webview) return;
  const query = String(message.query || '').trim();
  const requestId = Number(message.requestId || 0);
  const mode = message.mode === 'file' ? 'file' : 'body';
  try {
    const results = await searchDb(context, workspaceFolder, query, mode, 80);
    await webview.postMessage({
      type: 'searchGraphResults',
      mode,
      query,
      requestId,
      ids: results.map((item) => item.id),
    });
  } catch (error) {
    await webview.postMessage({
      type: 'searchGraphResults',
      mode,
      query,
      requestId,
      ids: [],
      error: stringifyError(error),
    });
  }
}

async function searchDb(
  context: vscode.ExtensionContext,
  workspaceFolder: vscode.WorkspaceFolder,
  query: string,
  mode: 'body' | 'file',
  limit: number,
): Promise<SourceGraphSearchRow[]> {
  if (!query.trim()) return [];
  if (!sourceGraphPanel?.visible || sourceGraphSleeping || !sourceGraphWorkspaceFolder || !sameWorkspaceFolder(sourceGraphWorkspaceFolder, workspaceFolder)) {
    const dbPath = getDbPath(workspaceFolder);
    const before = await fs.stat(dbPath).catch(() => null);
    const output = await spawnCapture(
      readNodePath(),
      [resolveSourceGraphScriptPath(context), 'search', '--root', workspaceFolder.uri.fsPath,
        '--query', query, '--mode', mode, '--limit', String(limit), '--include-copies', '--freshness-ms', '0'],
      workspaceFolder.uri.fsPath,
    );
    const after = await fs.stat(dbPath);
    if (!before || before.mtimeMs !== after.mtimeMs || before.size !== after.size) clearSourceGraphDbCache();
    return JSON.parse(output) as SourceGraphSearchRow[];
  }
  try {
    return await runSourceGraphQuery<SourceGraphSearchRow[]>(context, workspaceFolder, 'search', query, mode, limit);
  } catch {
    await runSourceGraphIndexUpdate(context, workspaceFolder);
    return runSourceGraphQuery<SourceGraphSearchRow[]>(context, workspaceFolder, 'search', query, mode, limit);
  }
}

function searchFileDocuments(
  db: SourceGraphDb,
  query: string,
  limit: number,
): Array<{ document: SourceGraphDocument; score: number }> {
  const terms = normalizeSourceGraphSearchText(query).split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  return db.tables.documents
    .map((document) => {
      const haystack = normalizeSourceGraphSearchText(`${document.title} ${document.path}`);
      const score = terms.reduce((sum, term) => sum + (haystack.includes(term) ? 1 : 0), 0);
      return { document, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.document.path.localeCompare(b.document.path))
    .slice(0, limit);
}

function searchIndexedDocuments(
  db: SourceGraphDb,
  query: string,
  mode: 'body' | 'file',
  limit: number,
): Array<{ document: SourceGraphDocument; score: number }> {
  const terms = normalizeSourceGraphSearchText(query).split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const documents = new Map((db.tables.documents || []).map((document) => [document.id, document]));
  const searchEntries = Array.isArray(db.tables.searchIndex) ? db.tables.searchIndex : [];
  if (!searchEntries.length) {
    return searchFileDocuments(db, query, limit);
  }
  return searchEntries
    .map((entry) => {
      const document = documents.get(entry.documentId);
      if (!document) return null;
      const title = normalizeSourceGraphSearchText(entry.title || '');
      const filePath = normalizeSourceGraphSearchText(entry.path || '');
      const text = mode === 'body' ? normalizeSourceGraphSearchText(entry.text || '') : '';
      let score = 0;
      for (const term of terms) {
        if (title.includes(term)) score += mode === 'body' ? 8 : 10;
        if (filePath.includes(term)) score += mode === 'body' ? 5 : 9;
        if (mode === 'body' && text.includes(term)) score += 1;
      }
      if (mode === 'file' && score > 0) {
        // File mode should not match only body text; it needs a path/title hit.
        const fileOnlyScore = terms.reduce((sum, term) => sum + (title.includes(term) ? 10 : 0) + (filePath.includes(term) ? 9 : 0), 0);
        score = fileOnlyScore;
      }
      if (score <= 0) return null;
      return { document, score };
    })
    .filter((item): item is { document: SourceGraphDocument; score: number } => Boolean(item))
    .sort((a, b) => b.score - a.score || compareSearchPathPriority(a.document.path, b.document.path))
    .slice(0, limit);
}

async function searchBodyDocuments(
  workspaceFolder: vscode.WorkspaceFolder,
  db: SourceGraphDb,
  query: string,
  limit: number,
): Promise<Array<{ document: SourceGraphDocument; score: number }>> {
  const terms = normalizeSourceGraphSearchText(query).split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const root = workspaceFolder.uri.fsPath;
  const results: Array<{ document: SourceGraphDocument; score: number }> = [];
  for (const document of db.tables.documents) {
    const fullPath = resolveWorkspaceFilePath(root, document.path);
    if (!fullPath) continue;
    try {
      const source = await fs.readFile(fullPath, 'utf8');
      const haystack = normalizeSourceGraphSearchText(source);
      const score = terms.reduce((sum, term) => sum + (haystack.includes(term) ? 1 : 0), 0);
      if (score > 0) results.push({ document, score });
    } catch {
      // A stale index entry should not break the search UI.
    }
  }
  return results
    .sort((a, b) => b.score - a.score || a.document.path.localeCompare(b.document.path))
    .slice(0, limit);
}

function compareSearchPathPriority(aPath: string, bPath: string): number {
  const priorityDelta = searchPathPriority(bPath) - searchPathPriority(aPath);
  if (priorityDelta) return priorityDelta;
  return aPath.localeCompare(bPath);
}

function searchPathPriority(value: string): number {
  const normalizedPath = String(value || '').replace(/\\/g, '/');
  if (normalizedPath === 'README.md') return 80;
  if (/^README(?:\.[^.]+)?\.md$/i.test(normalizedPath)) return 75;
  if (!normalizedPath.includes('/') && !normalizedPath.startsWith('.')) return 70;
  if (!normalizedPath.startsWith('.')) return 50;
  return 30;
}

function resolveWorkspaceFilePath(root: string, relativePath: string): string {
  const resolved = path.resolve(root, relativePath);
  const relative = path.relative(root, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return '';
  return resolved;
}

function normalizeSourceGraphSearchText(value: string): string {
  return String(value || '').toLowerCase().replace(/[^\p{L}\p{N}._/-]+/gu, ' ').trim();
}

async function openSourceIgnoreFile(): Promise<void> {
  const workspaceFolder = await pickWorkspaceFolder();
  if (!workspaceFolder) return;
  const ignorePath = await ensureSourceWorkspaceFiles(workspaceFolder);
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(ignorePath));
  await vscode.window.showTextDocument(document, { preview: false, preserveFocus: false });
}

async function ensureSourceWorkspaceFiles(workspaceFolder: vscode.WorkspaceFolder): Promise<string> {
  return ensureSourceIgnoreFile(workspaceFolder);
}

async function ensureSourceIgnoreFile(workspaceFolder: vscode.WorkspaceFolder): Promise<string> {
  const ignorePath = path.join(workspaceFolder.uri.fsPath, MPS_IGNORE_FILE);
  await fs.mkdir(path.dirname(ignorePath), { recursive: true });
  if (!await pathExists(ignorePath)) {
    await fs.writeFile(ignorePath, buildSourceIgnoreTemplate(), 'utf8');
  }
  return ignorePath;
}

function buildSourceIgnoreTemplate(): string {
  return [
    '# Agent Docs ignore rules',
    '# One glob per line. Run `node scripts/source-graph.mjs audit --root .` first when you want recommendations.',
    '# Common document-focused examples:',
    '# .codex/**',
    '# .agents/**',
    '# .claude/**',
    '# .gemini/**',
    '# .cursor/**',
    '# ai_skills/**',
    '# vscode-extension/ai_skills/**',
    '# test/**',
    '# raw/**',
    '# **/drafts/**',
    '# *.draft.md',
    '',
  ].join('\n');
}

function normalizeIgnorePattern(value: string): string {
  return String(value || '').trim().replace(/\\/g, '/');
}

function hasIgnorePattern(source: string, pattern: string): boolean {
  return source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .some((line) => line === pattern);
}

async function appendIgnorePattern(ignorePath: string, currentSource: string, pattern: string): Promise<void> {
  await appendIgnorePatterns(ignorePath, currentSource, [pattern]);
}

async function applyIgnorePatternsToWorkspace(
  context: vscode.ExtensionContext,
  workspaceFolder: vscode.WorkspaceFolder,
  patterns: readonly unknown[],
): Promise<SourceGraphAuditResult> {
  const normalizedPatterns = patterns
    .map((value) => normalizeIgnorePattern(String(value || '')))
    .filter(Boolean);
  if (!normalizedPatterns.length) {
    return runSourceGraphAudit(context, workspaceFolder);
  }
  const ignorePath = await ensureSourceIgnoreFile(workspaceFolder);
  const current = await readTextIfExists(ignorePath);
  const nextPatterns = normalizedPatterns.filter((pattern) => !hasIgnorePattern(current, pattern));
  if (nextPatterns.length) {
    await appendIgnorePatterns(ignorePath, current, nextPatterns);
  }
  return runSourceGraphAudit(context, workspaceFolder);
}

async function appendIgnorePatterns(ignorePath: string, currentSource: string, patterns: readonly string[]): Promise<void> {
  const normalizedSource = currentSource.replace(/\r\n/g, '\n');
  const suffix = normalizedSource.endsWith('\n') || normalizedSource.length === 0 ? '' : '\n';
  const uniquePatterns = Array.from(new Set(patterns.map((pattern) => normalizeIgnorePattern(pattern)).filter(Boolean)));
  if (!uniquePatterns.length) return;
  await fs.writeFile(ignorePath, `${normalizedSource}${suffix}${uniquePatterns.join('\n')}\n`, 'utf8');
}

function sameWorkspaceFolder(a: vscode.WorkspaceFolder, b: vscode.WorkspaceFolder): boolean {
  return normalizeComparePath(a.uri.fsPath) === normalizeComparePath(b.uri.fsPath);
}

function normalizeComparePath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function updateSourceGraphIndex(
  context: vscode.ExtensionContext,
  workspaceFolder: vscode.WorkspaceFolder,
): Promise<SourceGraphDb> {
  await runSourceGraphIndexUpdate(context, workspaceFolder);
  return readDb(context, workspaceFolder);
}

async function runSourceGraphIndexUpdate(
  context: vscode.ExtensionContext,
  workspaceFolder: vscode.WorkspaceFolder,
): Promise<void> {
  await ensureSourceWorkspaceFiles(workspaceFolder);
  const scriptPath = resolveSourceGraphScriptPath(context);
  await assertSourceGraphPreflight(scriptPath, workspaceFolder);
  await spawnNodeScript(readNodePath(), [scriptPath, 'update', '--root', workspaceFolder.uri.fsPath], workspaceFolder.uri.fsPath);
  clearSourceGraphDbCache();
}

async function syncSourceGraphIndex(
  context: vscode.ExtensionContext,
  workspaceFolder: vscode.WorkspaceFolder,
): Promise<string> {
  const scriptPath = resolveSourceGraphScriptPath(context);
  const dbPath = getDbPath(workspaceFolder);
  const before = await fs.stat(dbPath).catch(() => null);
  await assertSourceGraphPreflight(scriptPath, workspaceFolder);
  await spawnNodeScript(readNodePath(), [scriptPath, 'sync', '--root', workspaceFolder.uri.fsPath], workspaceFolder.uri.fsPath);
  const after = await fs.stat(dbPath);
  const changed = !before || before.mtimeMs !== after.mtimeMs || before.size !== after.size;
  if (changed) clearSourceGraphDbCache();
  return `${after.mtimeMs}:${after.size}`;
}

async function getSourceGraphDbRevision(workspaceFolder: vscode.WorkspaceFolder): Promise<string> {
  const stat = await fs.stat(getDbPath(workspaceFolder));
  return `${stat.mtimeMs}:${stat.size}`;
}

async function runSourceGraphFileUpdate(
  context: vscode.ExtensionContext,
  workspaceFolder: vscode.WorkspaceFolder,
  uri: vscode.Uri,
): Promise<void> {
  await ensureSourceWorkspaceFiles(workspaceFolder);
  const scriptPath = resolveSourceGraphScriptPath(context);
  await assertSourceGraphPreflight(scriptPath, workspaceFolder);
  const relativePath = vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/');
  await spawnNodeScript(
    readNodePath(),
    [scriptPath, 'update-file', '--root', workspaceFolder.uri.fsPath, '--path', relativePath],
    workspaceFolder.uri.fsPath,
  );
  clearSourceGraphDbCache();
}

async function loadOrUpdateDb(
  context: vscode.ExtensionContext,
  workspaceFolder: vscode.WorkspaceFolder,
): Promise<SourceGraphDb> {
  try {
    return await readDb(context, workspaceFolder);
  } catch {
    return updateSourceGraphIndex(context, workspaceFolder);
  }
}

async function readVisibleGraphDb(context: vscode.ExtensionContext, workspaceFolder: vscode.WorkspaceFolder): Promise<SourceGraphDb> {
  const controller = new AbortController();
  visibleGraphReads.add(controller);
  try {
    return await readDb(context, workspaceFolder, controller.signal);
  } finally {
    visibleGraphReads.delete(controller);
  }
}

function cancelVisibleGraphReads(): void {
  for (const controller of visibleGraphReads) controller.abort();
  visibleGraphReads.clear();
}

async function readDb(context: vscode.ExtensionContext, workspaceFolder: vscode.WorkspaceFolder, signal?: AbortSignal): Promise<SourceGraphDb> {
  const dbPath = getDbPath(workspaceFolder);
  const cacheKey = normalizeSourceGraphCachePath(dbPath);
  const stat = await fs.stat(dbPath);
  const cached = sourceGraphDbCache;
  if (cached?.path === cacheKey && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.db;
  const db = await runSourceGraphQuery<SourceGraphDb>(context, workspaceFolder, 'read', '', 'body', 80, signal);
  if (sourceGraphPanel?.visible && sourceGraphWorkspaceFolder && sameWorkspaceFolder(sourceGraphWorkspaceFolder, workspaceFolder)) {
    clearSourceGraphDbCache();
    sourceGraphDbCache = { path: cacheKey, mtimeMs: stat.mtimeMs, size: stat.size, db };
    sourceGraphDbCacheTimer = setTimeout(clearSourceGraphDbCache, 30_000);
  }
  return db;
}

function clearSourceGraphDbCache(): void {
  if (sourceGraphDbCacheTimer) clearTimeout(sourceGraphDbCacheTimer);
  sourceGraphDbCacheTimer = null;
  sourceGraphDbCache = null;
}

function getDbPath(workspaceFolder: vscode.WorkspaceFolder): string {
  return path.join(workspaceFolder.uri.fsPath, DB_RELATIVE_PATH);
}

async function runSourceGraphQuery<T>(
  context: vscode.ExtensionContext,
  workspaceFolder: vscode.WorkspaceFolder,
  action: 'read' | 'search',
  query = '',
  mode: 'body' | 'file' = 'body',
  limit = 80,
  signal?: AbortSignal,
): Promise<T> {
  const scriptPath = path.join(context.extensionPath, 'scripts', 'source-graph-query.mjs');
  const output = await spawnCapture(readNodePath(), [scriptPath, action, getDbPath(workspaceFolder), query, mode, String(limit)], workspaceFolder.uri.fsPath, signal);
  return JSON.parse(output) as T;
}

function normalizeSourceGraphCachePath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function resolveSourceGraphScriptPath(context: vscode.ExtensionContext): string {
  const bundled = path.join(context.extensionPath, 'scripts', 'source-graph.mjs');
  return bundled;
}

function readNodePath(): string {
  const raw = vscode.workspace.getConfiguration('markdownAgentDocs').get<string>('nodePath', 'node');
  return String(raw || 'node').trim() || 'node';
}

class SourceGraphUserError extends Error {
  constructor(
    message: string,
    readonly causeText: string,
    readonly fixText: string,
    readonly detailText = '',
  ) {
    super(message);
  }
}

async function assertSourceGraphPreflight(scriptPath: string, workspaceFolder: vscode.WorkspaceFolder): Promise<void> {
  if (!await pathExists(scriptPath)) {
    throw new SourceGraphUserError(
      'Bundled Source Graph CLI script is missing.',
      `The extension could not find scripts/source-graph.mjs at ${scriptPath}.`,
      'Reinstall the latest VSIX. If you are running from source, run npm run build in vscode-extension so the bundled scripts are copied.',
    );
  }
  try {
    await spawnCapture(readNodePath(), ['--version'], workspaceFolder.uri.fsPath);
  } catch (error) {
    throw new SourceGraphUserError(
      'Node.js is not available to run Source Graph.',
      `The configured Node command "${readNodePath()}" could not be executed.`,
      'Install Node.js, or set VS Code setting markdownAgentDocs.nodePath to the absolute path of node.exe, then retry the command.',
      stringifyError(error),
    );
  }
}

async function showSourceGraphError(command: string, error: unknown): Promise<void> {
  const diagnosis = diagnoseSourceGraphError(command, error);
  const action = await vscode.window.showErrorMessage(
    `${diagnosis.title}: ${diagnosis.cause}`,
    'Show Details',
    'Update Index',
  );
  if (action === 'Update Index') {
    await vscode.commands.executeCommand('markdownAgentDocs.updateSourceGraph');
    return;
  }
  if (action !== 'Show Details') return;
  const document = await vscode.workspace.openTextDocument({
    language: 'markdown',
    content: [
      '# Agent Docs Source Graph Error',
      '',
      `- Command: \`${command}\``,
      `- Cause: ${diagnosis.cause}`,
      `- Fix: ${diagnosis.fix}`,
      '',
      '## Technical Details',
      '',
      '```text',
      diagnosis.detail || '(no additional details)',
      '```',
      '',
      '## Next Checks',
      '',
      '- Run `Agent Docs: Update Source Graph`.',
      '- Confirm Node.js is installed and `markdownAgentDocs.nodePath` is correct.',
      '- Run `Agent Docs: Install or Export Skills`, then choose `Install recommended Markdown Manager skill` if agent skills are missing.',
      '',
    ].join('\n'),
  });
  await vscode.window.showTextDocument(document, { preview: true, viewColumn: vscode.ViewColumn.Beside });
}

function diagnoseSourceGraphError(command: string, error: unknown): { title: string; cause: string; fix: string; detail: string } {
  if (error instanceof SourceGraphUserError) {
    return { title: 'Source Graph setup failed', cause: error.causeText, fix: error.fixText, detail: error.detailText || error.stack || error.message };
  }
  const detail = stringifyError(error);
  const lower = detail.toLowerCase();
  if (lower.includes('enoent') && (lower.includes('node') || lower.includes('spawn'))) {
    return {
      title: 'Source Graph setup failed',
      cause: 'Node.js could not be found or launched.',
      fix: 'Install Node.js, or set markdownAgentDocs.nodePath to the absolute path of node.exe, then retry.',
      detail,
    };
  }
  if (lower.includes('eacces') || lower.includes('eperm') || lower.includes('permission')) {
    return {
      title: 'Source Graph setup failed',
      cause: 'VS Code does not have permission to write the graph DB or agent skill files.',
      fix: 'Check workspace folder permissions, close apps locking the file, then retry `Agent Docs: Install or Export Skills`.',
      detail,
    };
  }
  if (lower.includes('json') || lower.includes('unexpected token')) {
    return {
      title: 'Source Graph setup failed',
      cause: 'The existing source graph database appears to be corrupt or partially written.',
      fix: 'Delete `.mps/source-graph.sqlite` and run `Agent Docs: Update Source Graph` again.',
      detail,
    };
  }
  return {
    title: 'Source Graph command failed',
    cause: 'The command did not complete successfully.',
    fix: 'Run `Agent Docs: Update Source Graph`, review the technical details, then retry the command.',
    detail,
  };
}


async function readTextIfExists(filePath: string): Promise<string> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return '';
  }
}

async function firstExistingDirectory(candidates: string[]): Promise<string | null> {
  for (const candidate of candidates) {
    try {
      const stat = await fs.stat(candidate);
      if (stat.isDirectory()) return path.normalize(candidate);
    } catch {
      // Try the next bundled location.
    }
  }
  return null;
}

async function isFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

function assertInsideDirectory(parentPath: string, candidatePath: string): void {
  if (!isSameOrInside(candidatePath, parentPath)) {
    throw new Error(`Refusing to write outside target skill root: ${candidatePath}`);
  }
}

function isSameOrInside(candidatePath: string, parentPath: string): boolean {
  const normalizedCandidate = normalizeForCompare(candidatePath);
  const normalizedParent = normalizeForCompare(parentPath);
  const relative = path.relative(normalizedParent, normalizedCandidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function normalizeForCompare(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function checkNodeAvailable(): Promise<string> {
  try {
    const output = await spawnCapture(readNodePath(), ['--version'], process.cwd());
    return output.trim() || 'available';
  } catch (error) {
    return `not available: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function spawnCapture(command: string, args: string[], cwd: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = cp.spawn(command, args, { cwd, shell: false, windowsHide: true, signal });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(stdout || stderr);
      else reject(new Error((stderr || stdout).trim() || `${command} exited with ${code}`));
    });
  });
}

function hashText(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function timestampForPath(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function escapeRegExp(value: string): string {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stringifyError(error: unknown): string {
  if (error instanceof Error) return error.stack || error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error, null, 2);
  } catch {
    return String(error);
  }
}

function errorToShortText(error: unknown): string {
  const text = stringifyError(error).replace(/\s+/g, ' ').trim();
  return text ? `Details: ${text.slice(0, 220)}` : '';
}

function spawnNodeScript(command: string, args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = cp.spawn(command, args, { cwd, shell: false, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error((stderr || stdout).trim() || `source graph exited with ${code}`));
    });
  });
}

async function pickWorkspaceFolder(): Promise<vscode.WorkspaceFolder | null> {
  const folders = vscode.workspace.workspaceFolders || [];
  if (!folders.length) {
    void vscode.window.showErrorMessage('Open a workspace folder before using Source Graph.');
    return null;
  }
  if (folders.length === 1) return folders[0];
  const picked = await vscode.window.showQuickPick(
    folders.map((folder) => ({ label: folder.name, description: folder.uri.fsPath, folder })),
    { placeHolder: 'Choose a workspace for the source graph.' },
  );
  return picked?.folder ?? null;
}

function toWorkspaceRelativeGraphPath(workspaceFolder: vscode.WorkspaceFolder, uri: vscode.Uri): string {
  const relativePath = path.relative(workspaceFolder.uri.fsPath, uri.fsPath);
  if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) return '';
  return normalizeInitialSourceGraphFocusPath(relativePath);
}

function normalizeInitialSourceGraphFocusPath(value: unknown): string {
  return String(value || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/').replace(/\/$/, '');
}

function resolveWorkspaceRelativeFile(workspaceFolder: vscode.WorkspaceFolder, relativePath: string): vscode.Uri | null {
  const cleanPath = String(relativePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleanPath || /^[a-z][a-z0-9+.-]*:/i.test(cleanPath)) return null;
  const targetPath = path.normalize(path.join(workspaceFolder.uri.fsPath, cleanPath));
  const relative = path.relative(workspaceFolder.uri.fsPath, targetPath);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    void vscode.window.showWarningMessage(`Refusing to open path outside workspace: ${relativePath}`);
    return null;
  }
  return vscode.Uri.file(targetPath);
}

async function openGraphPathInViewer(workspaceFolder: vscode.WorkspaceFolder, relativePath: string): Promise<void> {
  const uri = resolveWorkspaceRelativeFile(workspaceFolder, relativePath);
  if (!uri) return;
  await vscode.commands.executeCommand('markdownAgentDocs.openFileInViewer', uri);
}

async function openGraphPathInEditor(workspaceFolder: vscode.WorkspaceFolder, relativePath: string): Promise<void> {
  const uri = resolveWorkspaceRelativeFile(workspaceFolder, relativePath);
  if (!uri) return;
  const document = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(document, { preview: false, preserveFocus: false });
}

async function openGraphUrl(href: string): Promise<void> {
  const value = href.trim();
  if (!value) return;
  let uri: vscode.Uri;
  try {
    uri = vscode.Uri.parse(value);
  } catch {
    void vscode.window.showWarningMessage(`Could not open Source Graph URL: ${href}`);
    return;
  }
  if (!['http', 'https'].includes(uri.scheme.toLowerCase())) {
    void vscode.window.showWarningMessage(`Source Graph only opens http/https URLs: ${href}`);
    return;
  }
  try {
    await vscode.commands.executeCommand('simpleBrowser.show', value);
  } catch {
    await vscode.env.openExternal(uri);
  }
}

async function scheduleWorkspaceGraphRefresh(
  context: vscode.ExtensionContext,
  uri: vscode.Uri,
  mode: 'file' | 'full',
  force = false,
): Promise<void> {
  const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
  if (!workspaceFolder) return;
  if (!sourceGraphPanel?.visible || sourceGraphSleeping || !sourceGraphWorkspaceFolder || !sameWorkspaceFolder(sourceGraphWorkspaceFolder, workspaceFolder)) return;
  if (!force && await isSourceIgnoredUri(uri)) return;
  try {
    await fs.access(getDbPath(workspaceFolder));
  } catch {
    return;
  }
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    if (!sourceGraphPanel?.visible || sourceGraphSleeping || !sourceGraphWorkspaceFolder || !sameWorkspaceFolder(sourceGraphWorkspaceFolder, workspaceFolder)) return;
    const update =
      mode === 'file'
        ? runSourceGraphFileUpdate(context, workspaceFolder, uri).catch(() => runSourceGraphIndexUpdate(context, workspaceFolder))
        : runSourceGraphIndexUpdate(context, workspaceFolder);
    void update.then(async () => {
      if (!sourceGraphPanel?.visible || sourceGraphSleeping || !sourceGraphWorkspaceFolder || !sameWorkspaceFolder(sourceGraphWorkspaceFolder, workspaceFolder)) return;
      const db = await readDb(context, workspaceFolder);
      if (sourceGraphPanel?.visible && !sourceGraphSleeping && sourceGraphWorkspaceFolder && sameWorkspaceFolder(sourceGraphWorkspaceFolder, workspaceFolder)) {
        sourceGraphPanel.webview.html = renderSourceGraphHtml(db, sourceGraphPanel.webview, sourceGraphCurrentInitialFocusPath);
        sourceGraphRenderedDbRevision = await getSourceGraphDbRevision(workspaceFolder);
      }
    });
  }, 600);
}

function toAuditManagerViewModel(audit: SourceGraphAuditResult) {
  const recommendations = Array.isArray(audit.ignore?.recommendations) ? audit.ignore.recommendations : [];
  const reviewItems = Array.isArray(audit.ignore?.reviewItems) ? audit.ignore.reviewItems : [];
  const unresolved = Array.isArray(audit.graph?.unresolvedLinks) ? audit.graph.unresolvedLinks : [];
  const duplicateGroups = Array.isArray(audit.graph?.duplicateCopyGroups) ? audit.graph.duplicateCopyGroups : [];
  const orphans = Array.isArray(audit.graph?.orphanDocuments) ? audit.graph.orphanDocuments : [];
  const visibleRecommendations = recommendations
    .filter((item) => item && item.status !== 'already-ignored')
    .map((item) => ({
      pattern: item.pattern,
      kind: item.kind,
      confidence: item.confidence,
      status: item.status,
      reason: item.reason,
      indexedCount: item.indexedCount,
      totalMatches: item.totalMatches,
      examples: Array.isArray(item.examples) ? item.examples.slice(0, 2) : [],
    }));
  const reviewRows = [
    ...reviewItems.map((item) => ({
      path: item.path,
      category: item.kind || 'review',
      reason: item.reason || '',
      suggestedPattern: item.suggestedPattern || '',
    })),
    ...unresolved.map((item) => ({
      path: item.sourcePath,
      category: 'broken-link',
      reason: `Broken link: ${String(item.href || item.label || '')}`,
      suggestedPattern: '',
    })),
  ];
  const weakSpots = [
    ...duplicateGroups.slice(0, 2).map((item) => ({
      title: item.key,
      detail: `${item.count} copies need a canonical decision.`,
    })),
    ...orphans.slice(0, 2).map((item) => ({
      title: item.path,
      detail: 'Unlinked document. Review whether it belongs in the Markdown graph.',
    })),
    ...unresolved.slice(0, 2).map((item) => ({
      title: item.sourcePath,
      detail: `Broken link: ${String(item.href || item.label || '')}`,
    })),
  ];
  return {
    root: audit.root,
    summary: audit.summary,
    recommendations: visibleRecommendations,
    reviewRows,
    weakSpots,
  };
}

function renderSourceGraphAuditLoadingHtml(title: string, detail: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';" />
  <style>
    :root { color-scheme: dark; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); }
    .card { width: min(520px, calc(100vw - 40px)); display: grid; gap: 10px; padding: 18px; border: 1px solid var(--vscode-panel-border, rgba(128,128,128,.24)); border-radius: 12px; background: var(--vscode-editorWidget-background, rgba(128,128,128,.06)); }
    .kicker { color: var(--vscode-textLink-foreground); font-size: 11px; font-weight: 800; text-transform: uppercase; }
    strong { display: block; font-size: 18px; }
    small { display: block; color: var(--vscode-descriptionForeground); line-height: 1.45; }
    .bar { height: 4px; overflow: hidden; border-radius: 999px; background: rgba(128,128,128,.18); }
    .bar i { display: block; width: 38%; height: 100%; border-radius: 999px; background: var(--vscode-progressBar-background, var(--vscode-textLink-foreground)); animation: loadSlide 1.1s ease-in-out infinite alternate; }
    @keyframes loadSlide { from { transform: translateX(-18%); opacity: .65; } to { transform: translateX(180%); opacity: 1; } }
  </style>
</head>
<body>
  <div class="card">
    <span class="kicker">Workspace Cleanup Audit</span>
    <strong>${escapeHtmlText(title)}</strong>
    <small>${escapeHtmlText(detail)}</small>
    <div class="bar"><i></i></div>
  </div>
</body>
</html>`;
}

function renderSourceGraphAuditHtml(audit: SourceGraphAuditResult, webview: vscode.Webview): string {
  const nonce = createNonce();
  const json = JSON.stringify(toAuditManagerViewModel(audit)).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); }
    .page { display: grid; gap: 16px; padding: clamp(10px, 2vw, 18px); max-width: 1180px; margin: 0 auto; container-type: inline-size; }
    .hero { display: grid; gap: 6px; }
    .hero h1 { margin: 0; font-size: 22px; }
    .hero p { margin: 0; color: var(--vscode-descriptionForeground); line-height: 1.45; }
    .guidance { display: grid; gap: 5px; padding: 12px 14px; border: 1px solid var(--vscode-panel-border, rgba(128,128,128,.2)); border-radius: 10px; background: color-mix(in srgb, var(--vscode-editorWidget-background, #1f2430) 78%, transparent); }
    .guidance strong { font-size: 13px; }
    .guidance span { color: var(--vscode-descriptionForeground); font-size: 12px; line-height: 1.45; }
    .toolbar { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px; }
    button { min-height: 32px; border: 1px solid var(--vscode-button-border, transparent); border-radius: 6px; padding: 7px 10px; color: var(--vscode-button-foreground); background: var(--vscode-button-background); cursor: pointer; font: inherit; }
    button:hover { background: var(--vscode-button-hoverBackground); }
    button.secondary { color: var(--vscode-foreground); background: var(--vscode-button-secondaryBackground); }
    button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
    button[disabled] { opacity: .55; cursor: default; }
    .summary { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }
    .metric { padding: 12px; border: 1px solid var(--vscode-panel-border, rgba(128,128,128,.2)); border-radius: 10px; background: var(--vscode-editorWidget-background, rgba(128,128,128,.06)); }
    .metric strong { display: block; font-size: 22px; }
    .metric span { display: block; margin-top: 4px; color: var(--vscode-descriptionForeground); font-size: 12px; }
    .section { display: grid; gap: 10px; padding: 14px; border: 1px solid var(--vscode-panel-border, rgba(128,128,128,.2)); border-radius: 12px; background: var(--vscode-editorWidget-background, rgba(128,128,128,.05)); }
    .section-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
    .section-head h2 { margin: 0; font-size: 15px; }
    .section-head span { color: var(--vscode-descriptionForeground); font-size: 12px; }
    .queue-controls { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
    .tab-row, .batch-actions { display: flex; gap: 8px; flex-wrap: wrap; }
    .tab-row button[aria-pressed="true"] { outline: 1px solid var(--vscode-focusBorder); }
    .batch-actions button { min-height: 28px; padding: 5px 8px; }
    .selection-meta { color: var(--vscode-descriptionForeground); font-size: 12px; }
    .table-wrap { max-width: 100%; border: 1px solid var(--vscode-panel-border, rgba(128,128,128,.2)); border-radius: 10px; overflow: auto; }
    table { width: 100%; min-width: 760px; border-collapse: collapse; table-layout: auto; }
    th, td { padding: 10px 9px; border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,.15)); vertical-align: top; text-align: left; font-size: 12px; line-height: 1.4; overflow-wrap: anywhere; }
    th { color: var(--vscode-descriptionForeground); background: rgba(128,128,128,.06); font-weight: 700; }
    tr:last-child td { border-bottom: none; }
    .compact th, .compact td { padding-top: 7px; padding-bottom: 7px; font-size: 11px; }
    .compact .example { display: none; }
    .pattern { font-weight: 700; overflow-wrap: anywhere; }
    .muted { color: var(--vscode-descriptionForeground); }
    .pick-cell input { width: 16px; height: 16px; margin: 0; }
    .signal-cell { white-space: nowrap; }
    .signal-cell .tag + .tag { margin-left: 4px; }
    .reason-cell { max-width: 52ch; color: var(--vscode-foreground); }
    .match-cell { white-space: nowrap; }
    .action-cell button { width: 100%; white-space: nowrap; }
    .row-actions { display: flex; gap: 6px; flex-wrap: wrap; }
    .tag { display: inline-flex; width: max-content; max-width: 100%; align-items: center; border-radius: 999px; padding: 1px 7px; font-size: 11px; font-weight: 700; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }
    .tag.subtle { background: transparent; border: 1px solid var(--vscode-panel-border, rgba(128,128,128,.25)); color: var(--vscode-descriptionForeground); }
    .pager { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
    .pager-actions { display: flex; gap: 8px; }
    .empty { padding: 18px; color: var(--vscode-descriptionForeground); }
    .mini-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
    .mini-card { padding: 10px; border: 1px solid var(--vscode-panel-border, rgba(128,128,128,.18)); border-radius: 10px; background: var(--vscode-editor-background); }
    .mini-card strong { display: block; margin-bottom: 4px; overflow-wrap: anywhere; }
    .mini-card span { color: var(--vscode-descriptionForeground); font-size: 12px; line-height: 1.45; }
    body.auto-compact .page { gap: 10px; }
    body.auto-compact .hero, body.auto-compact .guidance { display: none; }
    body.auto-compact .section { padding: 10px; }
    body.auto-compact .metric { padding: 8px 10px; }
    body.auto-compact .metric strong { font-size: 18px; }
    @media (max-width: 980px) { .mini-grid { grid-template-columns: 1fr; } }
    @media (max-width: 900px) {
      .table-wrap { overflow: visible; border: 0; border-radius: 0; }
      table, tbody, tr, td { display: block; width: 100%; min-width: 0; }
      table { min-width: 0; border-collapse: separate; }
      thead { display: none; }
      tbody { display: grid; gap: 8px; }
      tr { display: grid; grid-template-columns: minmax(0, 1fr) auto; grid-template-areas: "pattern pick" "signal action" "reason reason" "match match"; gap: 8px 10px; padding: 10px; border: 1px solid var(--vscode-panel-border, rgba(128,128,128,.18)); border-radius: 8px; background: var(--vscode-editor-background); }
      tr:last-child { border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,.18)); }
      td { padding: 0; border-bottom: 0; }
      td::before { display: none; }
      .pick-cell { grid-area: pick; justify-self: end; }
      .pattern-cell { grid-area: pattern; }
      .signal-cell { grid-area: signal; white-space: normal; }
      .reason-cell { max-width: none; }
      .match-cell { grid-area: match; white-space: normal; font-size: 11px; color: var(--vscode-descriptionForeground); }
      .action-cell { grid-area: action; justify-self: end; }
      .action-cell button { width: auto; }
      .review-table tr { grid-template-areas: "pattern action" "signal signal" "reason reason"; }
    }
    @media (max-width: 560px) {
      .toolbar, .summary, .mini-grid { grid-template-columns: 1fr; }
      .section-head, .pager { flex-direction: column; align-items: stretch; }
      .queue-controls { align-items: stretch; }
      .tab-row, .batch-actions { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
      tr { grid-template-columns: 1fr; grid-template-areas: "pick" "pattern" "signal" "reason" "match" "action"; }
      .pick-cell, .action-cell { justify-self: stretch; }
      .action-cell button, .row-actions button { width: 100%; }
    }
  </style>
</head>
<body>
  <div class="page">
    <div class="hero">
      <h1>Workspace Cleanup Audit</h1>
      <p>Review what should be hidden, repaired, or inspected before asking an AI agent to search, rewrite, or reorganize this Markdown workspace.</p>
    </div>
    <div class="guidance">
      <strong>What this screen does</strong>
      <span>Ignore suggestions add patterns to <code>.mps/.mpsignore</code> so duplicate skill copies, generated folders, and support files stop crowding Source Graph search. Review items point at broken Markdown links and unlinked documents that may need a human decision.</span>
    </div>
    <div class="toolbar">
      <button type="button" data-action="refreshAuditPanel">Refresh Audit</button>
      <button type="button" class="secondary" data-action="editIgnore">Open .mps/.mpsignore</button>
      <button id="toggleCompact" type="button" class="secondary" data-action="toggleCompact" aria-pressed="false">Compact View</button>
      <button id="applySelected" type="button" class="secondary" data-action="applySelected" disabled>Apply Selected</button>
    </div>
    <div class="summary">
      <div class="metric"><strong>${audit.summary.markdownFiles}</strong><span>Markdown files</span></div>
      <div class="metric"><strong>${audit.summary.duplicateCopyGroups}</strong><span>Duplicate copy groups</span></div>
      <div class="metric"><strong>${audit.summary.unresolvedInternalLinks}</strong><span>Broken Markdown links</span></div>
      <div class="metric"><strong>${audit.summary.orphanDocuments}</strong><span>Unlinked Markdown docs</span></div>
    </div>
    <div class="section">
      <div class="section-head">
        <h2>Cleanup Queue</h2>
        <span id="queueMeta"></span>
      </div>
      <div class="queue-controls">
        <div class="tab-row">
          <button type="button" class="secondary" data-tab="ignore" aria-pressed="true">Ignore Suggestions</button>
          <button type="button" class="secondary" data-tab="review" aria-pressed="false">Link/File Review</button>
        </div>
        <div class="batch-actions">
          <button id="selectPage" type="button" class="secondary" data-action="selectPage">Select Page</button>
          <button id="selectAll" type="button" class="secondary" data-action="selectAll">Select All</button>
          <button id="clearSelection" type="button" class="secondary" data-action="clearSelection">Clear</button>
        </div>
      </div>
      <span id="selectionMeta" class="selection-meta"></span>
      <div id="tableMount" class="table-wrap"></div>
      <div class="pager">
        <span id="pageMeta" class="muted"></span>
        <div class="pager-actions">
          <button type="button" class="secondary" data-action="prevPage">Previous</button>
          <button type="button" class="secondary" data-action="nextPage">Next</button>
        </div>
      </div>
    </div>
    <div class="section">
      <div class="section-head">
        <h2>Follow-up Review</h2>
        <span>High-signal items from the graph audit</span>
      </div>
      <div id="weakSpots" class="mini-grid"></div>
    </div>
  </div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const auditView = ${json};
    const previousAuditState = vscode.getState() || {};
    const savedAuditState = previousAuditState.root === auditView.root ? previousAuditState : {};
    const tableMount = document.getElementById('tableMount');
    const queueMeta = document.getElementById('queueMeta');
    const pageMeta = document.getElementById('pageMeta');
    const weakSpots = document.getElementById('weakSpots');
    const applySelected = document.getElementById('applySelected');
    const compactToggle = document.getElementById('toggleCompact');
    const selectPageButton = document.getElementById('selectPage');
    const selectAllButton = document.getElementById('selectAll');
    const clearSelectionButton = document.getElementById('clearSelection');
    const selectionMeta = document.getElementById('selectionMeta');
    const pageSize = 20;
    let activeTab = savedAuditState.activeTab === 'review' ? 'review' : 'ignore';
    let page = Math.max(0, Number(savedAuditState.page) || 0);
    let userCompact = Boolean(savedAuditState.userCompact);
    let autoCompact = false;
    let selectedPatterns = new Set(Array.isArray(savedAuditState.selectedPatterns)
      ? savedAuditState.selectedPatterns.filter((pattern) => auditView.recommendations.some((item) => item.pattern === pattern))
      : []);
    function saveAuditState() {
      vscode.setState({ root: auditView.root, activeTab, page, userCompact, selectedPatterns: [...selectedPatterns] });
    }
    function escapeHtml(value) {
      return String(value || '').replace(/[&<>"']/g, (ch) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[ch]));
    }
    function visibleRecommendations() {
      return Array.isArray(auditView.recommendations) ? auditView.recommendations : [];
    }
    function reviewRows() {
      return Array.isArray(auditView.reviewRows) ? auditView.reviewRows : [];
    }
    function currentRows() { return activeTab === 'ignore' ? visibleRecommendations() : reviewRows(); }
    function pagedRows() { const rows = currentRows(); const start = page * pageSize; return rows.slice(start, start + pageSize); }
    function pagePatterns() { return pagedRows().map((item) => String(item.pattern || '')).filter(Boolean); }
    function allPatterns() { return visibleRecommendations().map((item) => String(item.pattern || '')).filter(Boolean); }
    function isCompact() { return userCompact || autoCompact; }
    function applySelectedPatterns() {
      const patterns = Array.from(selectedPatterns).filter(Boolean);
      if (!patterns.length) return;
      applySelected.disabled = true;
      vscode.postMessage({ type: 'applyAuditPatterns', patterns });
    }
    function updateDensity(width) {
      const nextAutoCompact = Number.isFinite(width) && width < 760;
      if (nextAutoCompact === autoCompact) return;
      autoCompact = nextAutoCompact;
      document.body.classList.toggle('auto-compact', autoCompact);
      renderTable();
    }
    function renderWeakSpots() {
      const cards = Array.isArray(auditView.weakSpots) ? auditView.weakSpots : [];
      weakSpots.innerHTML = cards.map((item) => '<div class="mini-card"><strong>' + escapeHtml(item.title) + '</strong><span>' + escapeHtml(item.detail) + '</span></div>').join('') || '<div class="empty">No high-signal follow-up items were found.</div>';
    }
    function renderTable() {
      const rows = currentRows();
      const totalPages = Math.max(1, Math.ceil(rows.length / pageSize));
      if (page >= totalPages) page = totalPages - 1;
      saveAuditState();
      const visible = pagedRows();
      const compact = isCompact();
      const selectedCount = selectedPatterns.size;
      queueMeta.textContent = activeTab === 'ignore' ? rows.length + ' ignore suggestions to review' : rows.length + ' link/file review items';
      pageMeta.textContent = rows.length ? 'Page ' + (page + 1) + ' of ' + totalPages + ' • ' + rows.length + ' total' : 'Nothing to review';
      selectionMeta.textContent = activeTab === 'ignore'
        ? (selectedCount ? selectedCount + ' selected for .mps/.mpsignore' : 'Select page or all suggestions, then apply once.')
        : 'Review rows open files; ignore patterns are applied from the Ignore Suggestions tab.';
      applySelected.disabled = !(activeTab === 'ignore' && selectedCount > 0);
      applySelected.textContent = selectedCount ? 'Apply ' + selectedCount : 'Apply Selected';
      selectPageButton.disabled = activeTab !== 'ignore' || !pagePatterns().length;
      selectAllButton.disabled = activeTab !== 'ignore' || !allPatterns().length;
      clearSelectionButton.disabled = selectedCount === 0;
      compactToggle.setAttribute('aria-pressed', String(compact));
      compactToggle.textContent = autoCompact && !userCompact ? 'Auto Compact' : (userCompact ? 'Compact On' : 'Compact View');
      if (!rows.length) {
        tableMount.innerHTML = '<div class="empty">' + (activeTab === 'ignore' ? 'No visible ignore candidates remain. Already applied entries are hidden automatically.' : 'No review rows remain.') + '</div>';
        return;
      }
      if (activeTab === 'ignore') {
        tableMount.innerHTML = '<table class="ignore-table ' + (compact ? 'compact' : '') + '"><thead><tr><th style="width:48px;">Pick</th><th style="width:190px;">Pattern</th><th style="width:120px;">Signal</th><th>Why suggested</th><th style="width:120px;">Matched</th><th style="width:112px;">Action</th></tr></thead><tbody>' + visible.map((item) => {
          const pattern = String(item.pattern || '');
          const checked = selectedPatterns.has(pattern) ? ' checked' : '';
          return '<tr><td data-label="Pick" class="pick-cell"><input type="checkbox" aria-label="Select ' + escapeHtml(pattern) + '" data-pattern="' + escapeHtml(pattern) + '"' + checked + ' /></td><td data-label="Pattern" class="pattern-cell"><div class="pattern">' + escapeHtml(pattern) + '</div><div class="muted">' + escapeHtml(item.kind || '') + '</div></td><td data-label="Signal" class="signal-cell"><span class="tag">' + escapeHtml(item.confidence || 'review') + '</span><span class="tag subtle">' + escapeHtml(item.status || 'candidate') + '</span></td><td data-label="Why" class="reason-cell">' + escapeHtml(item.reason || '') + '<div class="muted example">' + escapeHtml(Array.isArray(item.examples) && item.examples[0] ? 'Example: ' + item.examples[0] : '') + '</div></td><td data-label="Matched" class="match-cell">' + escapeHtml(String(item.indexedCount || 0)) + ' indexed<br /><span class="muted">' + escapeHtml(String(item.totalMatches || 0)) + ' matched</span></td><td data-label="Action" class="action-cell"><div class="row-actions"><button type="button" class="secondary" data-apply-one="' + escapeHtml(pattern) + '">Apply</button></div></td></tr>';
        }).join('') + '</tbody></table>';
        return;
      }
      tableMount.innerHTML = '<table class="review-table ' + (compact ? 'compact' : '') + '"><thead><tr><th style="width:260px;">Path</th><th style="width:120px;">Category</th><th>Why review</th><th style="width:128px;">Action</th></tr></thead><tbody>' + visible.map((item) => '<tr><td data-label="Path" class="pattern-cell"><div class="pattern">' + escapeHtml(item.path) + '</div><div class="muted">' + escapeHtml(item.suggestedPattern || '') + '</div></td><td data-label="Category" class="signal-cell"><span class="tag subtle">' + escapeHtml(item.category || 'review') + '</span></td><td data-label="Why" class="reason-cell">' + escapeHtml(item.reason || '') + '</td><td data-label="Action" class="action-cell"><div class="row-actions"><button type="button" class="secondary" data-open-path="' + escapeHtml(item.path) + '">View</button><button type="button" class="secondary" data-open-editor-path="' + escapeHtml(item.path) + '">Edit</button></div></td></tr>').join('') + '</tbody></table>';
    }
    function setTab(nextTab) {
      activeTab = nextTab;
      page = 0;
      Array.from(document.querySelectorAll('[data-tab]')).forEach((button) => button.setAttribute('aria-pressed', String(button.getAttribute('data-tab') === nextTab)));
      renderTable();
    }
    document.addEventListener('click', (event) => {
      const action = event.target.closest && event.target.closest('[data-action]');
      if (action) {
        const type = action.getAttribute('data-action');
        if (type === 'refreshAuditPanel') vscode.postMessage({ type: 'refreshAuditPanel' });
        if (type === 'editIgnore') vscode.postMessage({ type: 'editIgnore' });
        if (type === 'toggleCompact') { userCompact = !userCompact; renderTable(); }
        if (type === 'selectPage') { pagePatterns().forEach((pattern) => selectedPatterns.add(pattern)); renderTable(); }
        if (type === 'selectAll') { allPatterns().forEach((pattern) => selectedPatterns.add(pattern)); renderTable(); }
        if (type === 'clearSelection') { selectedPatterns.clear(); renderTable(); }
        if (type === 'applySelected') applySelectedPatterns();
        if (type === 'prevPage') { page = Math.max(0, page - 1); renderTable(); }
        if (type === 'nextPage') { page += 1; renderTable(); }
        return;
      }
      const tab = event.target.closest && event.target.closest('[data-tab]');
      if (tab) { setTab(tab.getAttribute('data-tab')); return; }
      const applyOne = event.target.closest && event.target.closest('[data-apply-one]');
      if (applyOne) { vscode.postMessage({ type: 'applyAuditPatterns', patterns: [applyOne.getAttribute('data-apply-one')] }); return; }
      const openPath = event.target.closest && event.target.closest('[data-open-path]');
      if (openPath) { vscode.postMessage({ type: 'openPath', path: openPath.getAttribute('data-open-path') }); return; }
      const openEditorPath = event.target.closest && event.target.closest('[data-open-editor-path]');
      if (openEditorPath) { vscode.postMessage({ type: 'openEditorPath', path: openEditorPath.getAttribute('data-open-editor-path') }); return; }
    });
    document.addEventListener('change', (event) => {
      const input = event.target.closest && event.target.closest('[data-pattern]');
      if (!input) return;
      const pattern = input.getAttribute('data-pattern');
      if (!pattern) return;
      if (input.checked) selectedPatterns.add(pattern);
      else selectedPatterns.delete(pattern);
      renderTable();
    });
    renderWeakSpots();
    Array.from(document.querySelectorAll('[data-tab]')).forEach((button) => button.setAttribute('aria-pressed', String(button.getAttribute('data-tab') === activeTab)));
    renderTable();
    const densityRoot = document.querySelector('.page');
    if ('ResizeObserver' in window && densityRoot) {
      updateDensity(densityRoot.getBoundingClientRect().width);
      new ResizeObserver((entries) => updateDensity(entries[0]?.contentRect?.width || window.innerWidth)).observe(densityRoot);
    } else {
      window.addEventListener('resize', () => updateDensity(window.innerWidth));
      updateDensity(window.innerWidth);
    }
  </script>
</body>
</html>`;
}

function renderSourceGraphSleepingHtml(): string {
  const nonce = createNonce();
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <title>MPS Source Graph paused</title>
  <style>
    body { min-height:100vh; margin:0; display:grid; place-items:center; background:var(--vscode-editor-background); color:var(--vscode-editor-foreground); font-family:var(--vscode-font-family); }
    main { max-width:420px; padding:24px; text-align:center; }
    h1 { font-size:18px; }
    p { color:var(--vscode-descriptionForeground); line-height:1.5; }
    button { padding:9px 16px; border:0; border-radius:5px; background:var(--vscode-button-background); color:var(--vscode-button-foreground); cursor:pointer; }
    button:hover { background:var(--vscode-button-hoverBackground); }
  </style>
</head>
<body>
  <main><h1>Source Graph paused</h1><p>The graph was released after a period of inactivity to reduce memory use.</p><button id="resume" type="button">Resume Graph</button></main>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const saved = vscode.getState();
    if (saved) vscode.setState(saved);
    document.getElementById('resume').addEventListener('click', () => vscode.postMessage({ type: 'resumeGraph' }));
  </script>
</body>
</html>`;
}

function renderSourceGraphLoadingHtml(webview: vscode.Webview, title: string, detail: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';" />
  <title>MPS Source Graph</title>
  <style>
    :root { color-scheme: dark; --bg:#080c13; --panel:#101827; --line:rgba(154,171,195,.18); --text:#e8eef9; --muted:#9aabc3; --accent:#7ea0ff; }
    * { box-sizing: border-box; }
    body { margin:0; min-height:100vh; display:grid; place-items:center; background:var(--bg); color:var(--text); font-family:ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif; }
    .card { width:min(460px, calc(100vw - 32px)); display:grid; gap:10px; padding:18px; border:1px solid var(--line); border-radius:8px; background:rgba(16,24,39,.82); }
    .kicker { color:var(--accent); font-size:11px; font-weight:800; text-transform:uppercase; }
    strong { display:block; }
    small { display:block; color:var(--muted); line-height:1.45; }
    .bar { height:4px; overflow:hidden; border-radius:999px; background:rgba(154,171,195,.14); }
    .bar i { display:block; width:38%; height:100%; border-radius:999px; background:var(--accent); animation:loadSlide 1.1s ease-in-out infinite alternate; }
    @keyframes loadSlide { from { transform:translateX(-18%); opacity:.65; } to { transform:translateX(180%); opacity:1; } }
  </style>
</head>
<body>
  <div class="card">
    <span class="kicker">Source Graph</span>
    <strong>${escapeHtmlText(title)}</strong>
    <small>${escapeHtmlText(detail)}</small>
    <div class="bar"><i></i></div>
  </div>
</body>
</html>`;
}

function renderSourceGraphHtml(db: SourceGraphDb, webview: vscode.Webview, initialFocusPath = ''): string {
  const nonce = createNonce();
  const json = JSON.stringify(toWebviewSourceGraphDb(db)).replace(/</g, '\\u003c');
  const focusPathJson = JSON.stringify(normalizeInitialSourceGraphFocusPath(initialFocusPath)).replace(/</g, '\\u003c');
  const savedStateJson = JSON.stringify(sourceGraphSavedState).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <title>MPS Source Graph</title>
  <style>
    :root { color-scheme: dark; --bg:#080c13; --panel:#101827; --line:rgba(154,171,195,.18); --text:#e8eef9; --muted:#9aabc3; --accent:#7ea0ff; }
    * { box-sizing: border-box; }
    body { margin:0; overflow:hidden; background:var(--bg); color:var(--text); font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif; }
    .shell { height:100vh; display:grid; grid-template-rows:auto minmax(0,1fr); }
    header { display:grid; grid-template-columns:minmax(220px,1fr) minmax(360px,auto); align-items:center; gap:12px; padding:12px 14px; border-bottom:1px solid var(--line); background:rgba(16,24,39,.94); }
    .titlebar { min-width:0; display:grid; gap:3px; }
    strong, small { display:block; }
    small { margin-top:3px; color:var(--muted); }
    #meta { min-width:0; max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .actions { display:flex; gap:8px; align-items:center; flex-wrap:wrap; justify-content:flex-end; }
    .search-tools { display:flex; gap:6px; align-items:center; min-width:min(520px,52vw); }
    .search-mode { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:2px; padding:2px; border:1px solid var(--line); border-radius:8px; background:#0b111c; }
    .search-mode button { min-width:52px; padding:6px 8px; border-color:transparent; border-radius:6px; color:var(--muted); background:transparent; }
    .search-mode button[aria-pressed="true"] { color:var(--text); border-color:rgba(126,160,255,.55); background:rgba(126,160,255,.16); }
    .search-status:empty { display:none; }
    .search-status { min-width:70px; color:var(--muted); font-size:11px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    input { width:min(320px,42vw); min-width:160px; padding:8px 10px; border:1px solid var(--line); border-radius:8px; background:#0b111c; color:var(--text); outline:none; }
    button { border:1px solid var(--line); border-radius:8px; padding:8px 10px; background:rgba(255,255,255,.04); color:var(--text); cursor:pointer; }
    .icon-button { display:inline-flex; align-items:center; justify-content:center; gap:6px; }
    .control-icon { display:inline-grid; place-items:center; min-width:22px; height:16px; padding:0 4px; border:1px solid var(--line); border-radius:999px; color:var(--muted); background:rgba(255,255,255,.035); font-size:9px; font-weight:800; line-height:1; letter-spacing:0; }
    .control-icon.url { color:#5fc4a8; border-color:rgba(95,196,168,.55); background:rgba(95,196,168,.11); }
    .control-icon.image { color:#c69cff; border-color:rgba(198,156,255,.55); background:rgba(198,156,255,.11); }
    .control-icon.missing { color:#ff8f8f; border-color:rgba(255,143,143,.55); background:rgba(255,143,143,.10); }
    .control-icon.group { color:#f6d67a; border-color:rgba(246,214,122,.48); background:rgba(246,214,122,.10); }
    .actions .control-icon.action { display:none; }
    .actions .control-icon:not(.action) { font-size:0; min-width:8px; width:8px; height:8px; padding:0; background:currentColor; }
    @media (min-width:861px) and (max-width:1320px) { header { grid-template-columns:minmax(0,1fr); gap:8px; } .titlebar { display:flex; align-items:center; gap:16px; } .titlebar strong { white-space:nowrap; } .actions .search-tools { min-width:220px; flex:1; } .actions .search-tools input { width:100%; min-width:90px; } .actions button { padding:7px; } }
    .control-icon.action { color:#dbe6ff; border-color:rgba(126,160,255,.45); background:rgba(126,160,255,.10); }
    button:hover { border-color:var(--accent); }
    button[aria-pressed="true"] { border-color:var(--accent); background:rgba(126,160,255,.16); }
    .layer-toggle[aria-pressed="true"] { border-color:var(--accent); background:rgba(126,160,255,.16); }
    .layer-toggle.url[aria-pressed="true"] { border-color:#5fc4a8; background:rgba(95,196,168,.15); }
    .layer-toggle.image[aria-pressed="true"] { border-color:#c69cff; background:rgba(198,156,255,.15); }
    .layer-toggle.missing[aria-pressed="true"] { border-color:#ff8f8f; background:rgba(255,143,143,.14); }
    .button-row { display:grid; grid-template-columns:1fr 1fr; gap:8px; }
    .button-row.three { grid-template-columns:repeat(3,minmax(0,1fr)); }
    .button-row button { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .button-row .wide { grid-column:1 / -1; }
    .link-toolbar { display:grid; gap:8px; }
    .link-direction-tabs { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:6px; }
    .link-direction-tab { display:grid; gap:2px; padding:7px 8px; text-align:left; }
    .link-direction-tab strong { font-size:11px; line-height:1.15; }
    .link-direction-tab small { margin:0; font-size:10px; line-height:1.2; color:var(--muted); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .link-direction-tab[aria-pressed="true"] { border-color:var(--accent); background:rgba(126,160,255,.16); }
    .link-tabs { display:grid; grid-template-columns:repeat(5,minmax(0,1fr)); gap:6px; align-items:center; }
    .link-tab, .link-action { padding:5px 7px; border-radius:7px; font-size:11px; line-height:1.1; }
    .link-tab { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .link-tab { color:var(--muted); }
    .link-tab[aria-pressed="true"] { color:var(--text); }
    .link-controls { display:grid; grid-template-columns:minmax(74px,auto) minmax(0,1fr); gap:8px; align-items:center; }
    .link-action { color:var(--muted); }
    .link-pager { display:grid; grid-template-columns:auto minmax(0,1fr) auto; align-items:center; gap:8px; color:var(--muted); font-size:11px; }
    .link-pager span { min-width:0; text-align:center; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .link-pager button { padding:5px 7px; border-radius:7px; font-size:11px; }
    .link-pager button:disabled { opacity:.45; cursor:default; }
    .link-summary { color:var(--muted); font-size:11px; }
    .row.compact { grid-template-columns:minmax(0,1fr) auto; gap:6px; align-items:center; }
    .row.compact small { text-align:right; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    main { min-height:0; min-width:0; display:grid; grid-template-columns:minmax(0,1fr) 330px; grid-template-rows:minmax(0,1fr); }
    .canvas { position:relative; min-height:0; min-width:0; overflow:hidden; }
    .zoom { display:flex; align-items:center; position:absolute; right:10px; bottom:10px; border:1px solid var(--line); border-radius:8px; background:var(--panel); }
    .zoom button { font-size:17px; width:30px; padding:4px; border-color:transparent; }
    .zoom output { min-width:46px; text-align:center; font-size:12px; font-variant-numeric:tabular-nums; }
    :focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
    #graph { display:block; }
    g.node.label-muted:not(:hover) text { visibility:hidden; }
    g.node:hover text, g.node.selected text { fill:#fff; }
    @media (prefers-reduced-motion: reduce) { #graph .pulse, #graph .pulse circle { animation:none; } }
    svg { width:100%; height:100%; cursor:grab; touch-action:none; background:linear-gradient(rgba(154,171,195,.035) 1px,transparent 1px),linear-gradient(90deg,rgba(154,171,195,.035) 1px,transparent 1px); background-size:34px 34px; }
    svg.dragging { cursor:grabbing; }
    aside { min-width:0; overflow:auto; border-left:1px solid var(--line); background:rgba(16,24,39,.72); padding:12px; display:grid; align-content:start; gap:12px; }
    .block { display:grid; gap:8px; padding-bottom:12px; border-bottom:1px solid var(--line); }
    .block:last-child { border-bottom:0; }
    .kicker { color:var(--accent); font-size:11px; font-weight:800; text-transform:uppercase; }
    .row { display:grid; gap:3px; padding:8px; border:1px solid var(--line); border-radius:8px; background:rgba(255,255,255,.025); }
    .row[data-open-path], .row[data-open-url] { cursor:pointer; }
    .row[data-open-path]:hover, .row[data-open-url]:hover { border-color:var(--accent); background:rgba(126,160,255,.08); }
    .row[data-pick-node] { cursor:pointer; }
    .row[data-pick-node]:hover { border-color:var(--accent); background:rgba(126,160,255,.08); }
    .row[data-pick-group] { cursor:pointer; }
    .row[data-pick-group]:hover, .row.group-active { border-color:#f6d67a; background:rgba(246,214,122,.10); }
    .row.is-focused { border-color:#dbe6ff; background:rgba(126,160,255,.14); box-shadow:0 0 0 1px rgba(126,160,255,.28) inset; }
    .row span, .row small, .block strong, .block small { overflow-wrap:anywhere; }
    .group-directory { min-width:0; gap:6px; padding-bottom:8px; }
    .group-directory-head { display:flex; align-items:center; justify-content:space-between; gap:8px; }
    .group-directory-head small { margin:0; color:var(--muted); font-size:10px; white-space:nowrap; }
    .group-directory input { width:100%; min-width:0; padding:6px 8px; font-size:11px; }
    .group-row { gap:0; padding:6px 8px; }
    .group-row-head { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; gap:8px; }
    .group-row-head span { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .group-count { border:1px solid rgba(246,214,122,.42); border-radius:999px; padding:1px 5px; color:#f6d67a; background:rgba(246,214,122,.08); font-size:9px; font-weight:800; white-space:nowrap; }
    .node-row { gap:7px; padding:9px; }
    .node-title { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; gap:8px; }
    .node-title strong { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:13px; }
    .node-meta { display:flex; flex-wrap:wrap; gap:5px; align-items:center; }
    .meta-chip, .type-chip { display:inline-flex; align-items:center; gap:5px; min-width:0; border:1px solid var(--line); border-radius:999px; padding:3px 7px; background:rgba(255,255,255,.035); color:var(--muted); font-size:10px; font-weight:700; line-height:1.1; }
    .meta-chip.direct { color:#dbe6ff; border-color:rgba(126,160,255,.42); background:rgba(126,160,255,.10); }
    .meta-chip.hop { color:#f6d67a; border-color:rgba(246,214,122,.42); background:rgba(246,214,122,.10); }
    .type-chip.file { color:#b8c7e6; border-color:rgba(126,160,255,.42); background:rgba(126,160,255,.08); }
    .type-chip.url { color:#5fc4a8; border-color:rgba(95,196,168,.5); background:rgba(95,196,168,.10); }
    .type-chip.image { color:#c69cff; border-color:rgba(198,156,255,.5); background:rgba(198,156,255,.10); }
    .type-chip.missing { color:#ff8f8f; border-color:rgba(255,143,143,.5); background:rgba(255,143,143,.10); }
    .node-preview { display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; color:var(--muted); line-height:1.35; }
    line { stroke:rgba(154,171,195,.52); stroke-width:1.2; }
    line.layer-file { stroke:rgba(154,171,195,.58); }
    line.layer-url { stroke:rgba(95,196,168,.62); stroke-dasharray:6 4; }
    line.layer-image { stroke:rgba(198,156,255,.68); stroke-dasharray:3 4; }
    line.layer-missing { stroke:rgba(255,143,143,.75); stroke-dasharray:7 5; }
    line.highlighted { stroke:#dbe6ff; stroke-width:2.8; filter:drop-shadow(0 0 5px rgba(126,160,255,.75)); }
    line.pulse { animation: edgePulse .7s ease-in-out infinite alternate; }
    line.unresolved { stroke-dasharray:5 5; }
    circle.edge-cue { fill:rgba(220,230,248,.78); stroke:rgba(8,12,19,.9); stroke-width:1.4; pointer-events:none; }
    circle.edge-cue.layer-url { fill:#5fc4a8; }
    circle.edge-cue.layer-image { fill:#c69cff; }
    circle.edge-cue.layer-missing { fill:#ff8f8f; }
    circle.edge-cue.highlighted { fill:#f6d67a; filter:drop-shadow(0 0 5px rgba(246,214,122,.72)); }
    g.node { cursor:pointer; }
    g.node circle { fill:#182237; stroke:rgba(126,160,255,.7); stroke-width:1.4; }
    g.node.external circle { fill:#1c2e2e; stroke:rgba(95,196,168,.72); }
    g.node.unresolved circle { fill:#382226; stroke:rgba(255,143,143,.7); }
    g.node.url circle { fill:#102b28; stroke:#5fc4a8; }
    g.node.image circle { fill:#241934; stroke:#c69cff; }
    g.node.missing circle { fill:#382226; stroke:#ff8f8f; }
    g.node.selected circle, g.node:hover circle { fill:#36528f; stroke:#dbe6ff; }
    g.node.related circle { stroke:#f6d67a; stroke-width:2.2; filter:drop-shadow(0 0 7px rgba(246,214,122,.72)); }
    g.node.pulse circle { animation: nodePulse .7s ease-in-out infinite alternate; }
    g.node text { fill:#dce6f8; font-size:10.5px; paint-order:stroke; stroke:rgba(8,12,19,.86); stroke-width:3px; stroke-linejoin:round; }
    .hint { color:var(--muted); font-size:11px; }
    .legend { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:6px 10px; color:var(--muted); font-size:11px; }
    .legend span { display:flex; align-items:center; gap:6px; min-width:0; }
    .node-badge { display:inline-flex; width:max-content; align-items:center; border-radius:999px; padding:2px 7px; font-size:10px; font-weight:800; color:var(--muted); border:1px solid var(--line); background:rgba(255,255,255,.035); }
    .stage { display:grid; gap:7px; color:var(--muted); }
    .stage strong { color:var(--text); }
    .stage .bar { height:4px; overflow:hidden; border-radius:999px; background:rgba(154,171,195,.14); }
    .stage .bar i { display:block; width:38%; height:100%; border-radius:999px; background:var(--accent); animation: loadSlide 1.1s ease-in-out infinite alternate; }
    .stage-list { display:grid; gap:6px; }
    .stage-item { display:grid; grid-template-columns:72px minmax(0,1fr) auto; gap:7px; align-items:center; color:var(--muted); font-size:11px; }
    .stage-item .dot { width:7px; height:7px; border-radius:50%; background:rgba(154,171,195,.45); }
    .stage-item strong { color:var(--text); font-size:11px; }
    .stage-item.done .dot { background:#5fc4a8; }
    .stage-item.running .dot { background:var(--accent); animation: nodePulse .7s ease-in-out infinite alternate; }
    .stage-item.pending .dot { background:rgba(154,171,195,.32); }
    .stage-item span:last-child { text-transform:uppercase; font-weight:800; letter-spacing:0; }
    .swatch { width:10px; height:10px; border-radius:50%; border:1px solid rgba(255,255,255,.24); flex:0 0 auto; }
    .swatch.file { background:#182237; border-color:rgba(126,160,255,.7); }
    .swatch.url { background:#102b28; border-color:#5fc4a8; }
    .swatch.image { background:#241934; border-color:#c69cff; }
    .swatch.missing { background:#382226; border-color:#ff8f8f; }
    .cluster-fill { fill:color-mix(in srgb, var(--cluster) 11%, transparent); stroke:color-mix(in srgb, var(--cluster) 68%, transparent); stroke-width:1.5; cursor:zoom-in; }
    .cluster-hull.active .cluster-fill,
    .cluster-hull:hover .cluster-fill { fill:color-mix(in srgb, var(--cluster) 18%, transparent); stroke:var(--cluster); stroke-width:2.2; }
    .cluster-label { fill:var(--cluster); font-size:11px; font-weight:750; paint-order:stroke; stroke:rgba(8,12,19,.9); stroke-width:4px; stroke-linejoin:round; pointer-events:none; }
    @keyframes nodePulse { from { stroke-width:2; filter:drop-shadow(0 0 3px rgba(246,214,122,.45)); } to { stroke-width:3.2; filter:drop-shadow(0 0 12px rgba(246,214,122,.95)); } }
    @keyframes edgePulse { from { stroke-opacity:.72; } to { stroke-opacity:1; filter:drop-shadow(0 0 10px rgba(126,160,255,1)); } }
    @keyframes loadSlide { from { transform:translateX(-18%); opacity:.65; } to { transform:translateX(180%); opacity:1; } }
    @media (max-width: 1120px) { header { grid-template-columns:minmax(0,1fr); align-items:start; } .actions { width:100%; justify-content:flex-start; } .actions .search-tools { flex:1 1 100%; min-width:0; } .actions .search-tools input { width:100%; } }
    @media (max-width: 860px) { main { grid-template-columns:minmax(0,1fr); grid-template-rows:minmax(0,3fr) minmax(0,2fr); } aside { border-left:0; border-top:1px solid var(--line); } input { width:100%; } .actions { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); } .actions button { min-width:0; padding:7px 8px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; } .icon-button span:last-child { min-width:0; overflow:hidden; text-overflow:ellipsis; } .search-tools { grid-column:1 / -1; width:100%; min-width:0; display:grid; grid-template-columns:auto minmax(0,1fr) auto; } .search-tools input { min-width:0; width:100%; } .search-status { min-width:0; max-width:78px; } }
    @media (max-width: 520px) { aside { padding:8px; gap:8px; } }
    @media (max-width: 660px) {
      header { padding:8px; gap:6px; grid-template-columns:minmax(0,1fr); }
      .actions { gap:4px; }
      .actions button { padding:7px 3px; font-size:12px; }
      .control-icon { display:none; }
      .search-tools { grid-template-columns:auto minmax(0,1fr); gap:4px; }
      .search-status { grid-column:1 / -1; max-width:100%; }
      .titlebar strong { font-size:14px; }
      .titlebar small { margin:0; font-size:11px; }
      .zoom { bottom:5px; right:5px; }
      .node-title { grid-template-columns:1fr; gap:5px; } .type-chip { width:max-content; } }
  </style>
</head>
<body>
  <div class="shell">
    <header>
      <div class="titlebar">
        <strong>Markdown Source Graph</strong>
        <small id="meta"></small>
      </div>
      <div class="actions">
        <div class="search-tools" role="search">
          <div class="search-mode" role="group" aria-label="Search mode">
            <button id="searchBodyMode" type="button" aria-pressed="true" title="Search inside Markdown body text">Body</button>
            <button id="searchFileMode" type="button" aria-pressed="false" title="Search titles, file names, and paths">File</button>
          </div>
          <input id="search" type="search" placeholder="Search body text..." aria-label="Search Source Graph body text" />
          <span id="searchStatus" class="search-status" aria-live="polite"></span>
        </div>
        <button id="layerUrl" class="layer-toggle url icon-button" type="button" aria-pressed="false" title="Show external URL references" aria-label="Show external URL references"><span class="control-icon url" aria-hidden="true">URL</span><span>URLs</span></button>
        <button id="layerImage" class="layer-toggle image icon-button" type="button" aria-pressed="false" title="Show image and asset references" aria-label="Show image and asset references"><span class="control-icon image" aria-hidden="true">IMG</span><span>Images</span></button>
        <button id="layerMissing" class="layer-toggle missing icon-button" type="button" aria-pressed="false" title="Show broken or unresolved Markdown links" aria-label="Show broken or unresolved Markdown links"><span class="control-icon missing" aria-hidden="true">BRK</span><span>Broken</span></button>
        <button id="toggleGroups" class="icon-button" type="button" aria-pressed="false" title="Show folder group regions" aria-label="Show folder group regions"><span class="control-icon group" aria-hidden="true">GRP</span><span>Groups</span></button>
        <button id="toggleAllNodes" class="icon-button" type="button" aria-pressed="false" title="Show all Markdown files, including files without links" aria-label="Show all Markdown files, including files without links"><span class="control-icon action" aria-hidden="true">ALL</span><span>All nodes</span></button>
        <button id="fit" class="icon-button" type="button" title="Fit visible graph to the panel" aria-label="Fit visible graph to the panel"><span class="control-icon action" aria-hidden="true">FIT</span><span>Fit</span></button>
        <button id="settle" class="icon-button" type="button" title="Re-arrange visible nodes" aria-label="Re-arrange visible nodes"><span class="control-icon action" aria-hidden="true">LAY</span><span>Layout</span></button>
        <button id="refresh" class="icon-button" type="button" title="Refresh Source Graph index" aria-label="Refresh Source Graph index"><span class="control-icon action" aria-hidden="true">REF</span><span>Refresh</span></button>
      </div>
    </header>
    <main>
      <div class="canvas">
        <svg id="graph" tabindex="0" role="group" aria-label="Markdown source graph. Arrow keys select a file, Enter opens it, plus and minus zoom, 0 fits."></svg>
        <div class="zoom" role="group" aria-label="Graph zoom">
          <button id="zoomOut" title="Zoom out (−)" aria-label="Zoom out">−</button>
          <output id="zoomLevel" aria-label="Zoom level">100%</output>
          <button id="zoomIn" title="Zoom in (+)" aria-label="Zoom in">+</button>
        </div>
      </div>
      <aside id="details"><div class="block stage"><span class="kicker">Booting cached graph</span><strong>Preparing Markdown files...</strong><small>Opening document-to-document links first. Turn on URLs, Images, Broken, or Groups when you need extra context.</small><div class="bar"><i></i></div></div></aside>
    </main>
  </div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    let lastGraphActivityMessage = 0;
    function reportGraphActivity() {
      const now = Date.now();
      if (now - lastGraphActivityMessage < 5_000) return;
      lastGraphActivityMessage = now;
      vscode.postMessage({ type: 'graphActivity' });
    }
    for (const eventName of ['pointermove', 'pointerdown', 'keydown', 'wheel']) {
      document.addEventListener(eventName, reportGraphActivity, { passive: true });
    }
    function showEarlyBootFailure(error) {
      const detailsEl = document.getElementById('details');
      const graphEl = document.getElementById('graph');
      const message = error && (error.stack || error.message || String(error)) || 'Unknown webview error';
      if (detailsEl) detailsEl.innerHTML = '<div class="block stage"><span class="kicker">Source Graph failed</span><strong>Webview initialization stopped</strong><small>' + String(message).replace(/[&<>"']/g, (ch) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[ch])) + '</small><div class="hint">Close this tab and run Agent Docs: Open Source Graph again. If it repeats, run Agent Docs: Update Source Graph.</div></div>';
      if (graphEl) graphEl.innerHTML = '';
    }
    window.addEventListener('error', (event) => showEarlyBootFailure(event.error || event.message));
    window.addEventListener('unhandledrejection', (event) => showEarlyBootFailure(event.reason));
    const db = ${json};
    const initialFocusPath = ${focusPathJson};
    const documentNodeIds = new Set((db.tables.documents || []).map((doc) => doc.id));
    const docById = new Map((db.tables.documents || []).map((doc) => [doc.id, doc]));
    const documentNodes = (db.graph.nodes || []).filter((node) => documentNodeIds.has(node.id)).map((node) => ({ ...node, kind: 'document', layer: 'file' }));
    const rawFileEdges = (db.graph.edges || []).filter((edge) => documentNodeIds.has(edge.source) && documentNodeIds.has(edge.target));
    const allFileEdges = Array.from(rawFileEdges.reduce((map, edge) => {
      const key = edge.source + '->' + edge.target;
      const existing = map.get(key);
      if (existing) existing.count = (existing.count || 1) + 1;
      else map.set(key, { ...edge, count: 1, layer: 'file' });
      return map;
    }, new Map()).values());
    const fileEdges = allFileEdges.filter(isMeaningfulDocumentEdge);
    const localAnchorEdgeCount = allFileEdges.length - fileEdges.length;
    const linksBySource = groupByKey(db.tables.links || [], 'sourceDocumentId');
    const linksByTarget = groupByKey(db.tables.links || [], 'targetDocumentId');
    const layerControls = {
      url: document.getElementById('layerUrl'),
      image: document.getElementById('layerImage'),
      missing: document.getElementById('layerMissing'),
    };
    let visualGraphCacheKey = '';
    let visualGraphCache = null;
    const connectedNodeIds = new Set(fileEdges.flatMap((edge) => [edge.source, edge.target]));
    const largeGraphThreshold = 1000;
    const largeGraphPreviewBudget = 42;
    const previousGraphState = vscode.getState() || ${savedStateJson} || {};
    const savedGraphState = previousGraphState.root === db.root ? previousGraphState : {};
    let selectedId = String(savedGraphState.selectedId || '');
    const graph = document.getElementById('graph');
    const details = document.getElementById('details');
    const search = document.getElementById('search');
    const searchBodyMode = document.getElementById('searchBodyMode');
    const searchFileMode = document.getElementById('searchFileMode');
    const searchStatus = document.getElementById('searchStatus');
    const state = {
      nodes: [],
      edges: [],
      pos: new Map(),
      velocity: new Map(),
      transform: { x: 0, y: 0, scale: 1 },
      pointer: null,
      pointerStart: null,
      clickSuppressed: false,
      highlightedEdge: null,
      highlightedNodeIds: new Set(),
      pulseUntil: 0,
      layers: { url: false, image: false, missing: false, ...savedGraphState.layers },
      groupsEnabled: Boolean(savedGraphState.groupsEnabled),
      showAllNodes: Boolean(savedGraphState.showAllNodes),
      activeGroupKey: String(savedGraphState.activeGroupKey || ''),
      activeGroupLabel: String(savedGraphState.activeGroupLabel || ''),
      focusNodeId: '',
      focusDepth: 1,
      focusVisibleIds: new Set(),
      focusNewNodeIds: new Set(),
      focusBranchNodeId: '',
      focusLayoutReady: false,
      activeLinkPanel: 'outbound',
      linkFilters: { outbound: 'all', inbound: 'all' },
      linkPages: { outbound: 0, inbound: 0 },
      overviewPage: 0,
      overviewSort: 'direct',
      compactLinks: false,
      groupListQuery: '',
      groupListPage: 0,
      draggingNode: null,
      running: false,
      frame: 0,
      booting: true,
      searchMode: 'body',
      searchRequestId: 0,
      searchMatchCount: 0,
      fullGraphConfirmed: Boolean(savedGraphState.fullGraphConfirmed) || db.tables.documents.length <= largeGraphThreshold,
      bodySearch: { query: '', ids: null, pending: false, error: '' },
    };
    const groupToggle = document.getElementById('toggleGroups');
    const allNodesToggle = document.getElementById('toggleAllNodes');
    groupToggle.setAttribute('aria-pressed', String(state.groupsEnabled));
    allNodesToggle.setAttribute('aria-pressed', String(state.showAllNodes));
    for (const [layer, button] of Object.entries(layerControls)) button.setAttribute('aria-pressed', String(state.layers[layer]));
    search.value = String(savedGraphState.query || '');
    state.searchMode = savedGraphState.searchMode === 'file' ? 'file' : 'body';
    updateMeta();
    updateSearchChrome();
    document.getElementById('refresh').addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
    document.getElementById('fit').addEventListener('click', () => { fitGraph(); paint({ details: false }); });
    document.getElementById('settle').addEventListener('click', () => settleLayout(160, { defer: true }));
    searchBodyMode.addEventListener('click', () => setSearchMode('body'));
    searchFileMode.addEventListener('click', () => setSearchMode('file'));
    groupToggle.addEventListener('click', (event) => {
      state.groupsEnabled = !state.groupsEnabled;
      event.currentTarget.setAttribute('aria-pressed', String(state.groupsEnabled));
      rebuildGraphState();
      paint();
      updateMeta();
    });
    allNodesToggle.addEventListener('click', (event) => {
      state.showAllNodes = !state.showAllNodes;
      event.currentTarget.setAttribute('aria-pressed', String(state.showAllNodes));
      rebuildGraphState();
      settleLayout(autoSettleIterations(80), { defer: true });
      updateMeta();
    });
    search.addEventListener('input', handleSearchInput);
    search.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') requestGraphSearch();
    });
    window.addEventListener('message', (event) => {
      const message = event.data || {};
      if (message.type !== 'searchGraphResults') return;
      applySearchResponse(message);
    });
    for (const [layer, button] of Object.entries(layerControls)) {
      button.addEventListener('click', () => {
        state.layers[layer] = !state.layers[layer];
        button.setAttribute('aria-pressed', String(state.layers[layer]));
        rebuildGraphState();
        settleLayout(autoSettleIterations(100), { defer: true });
        updateMeta();
      });
    }
    function updateMeta() {
      const active = Object.entries(state.layers).filter(([, enabled]) => enabled).map(([layer]) => layer);
      const layerSummary = active.length ? 'Layers: ' + active.join(', ') : 'Markdown files only';
      const groupSummary = state.activeGroupKey ? 'Group: ' + state.activeGroupLabel : (state.groupsEnabled ? 'Groups on' : 'Groups off');
      const nodeVisibilitySummary = state.showAllNodes ? ' · All nodes' : ' · Linked nodes only';
      const focusNode = state.focusNodeId ? currentNodeById().get(state.focusNodeId) : null;
      const focusSummary = focusNode ? ' · Focus: ' + compact(fileLabel(focusNode)) + ' · ' + state.focusVisibleIds.size + ' visible' : '';
      const localAnchorSummary = localAnchorEdgeCount ? ' · ' + localAnchorEdgeCount + ' local anchors separate' : '';
      const previewSummary = isLargeGraphPreview() ? ' · Preview mode' : '';
      document.getElementById('meta').textContent = db.tables.documents.length + ' docs · ' + fileEdges.length + ' doc-to-doc links' + localAnchorSummary + ' · ' + connectedNodeIds.size + ' connected' + nodeVisibilitySummary + ' · ' + layerSummary + ' · ' + groupSummary + focusSummary + previewSummary + ' · Updated ' + new Date(db.updatedAt).toLocaleString();
      document.getElementById('meta').title = document.getElementById('meta').textContent;
    }
    function setSearchMode(mode) {
      if (state.searchMode === mode) return;
      state.searchMode = mode;
      state.bodySearch.query = '';
      state.bodySearch.ids = null;
      state.bodySearch.pending = false;
      state.bodySearch.error = '';
      updateSearchChrome();
      rebuildGraphState();
      settleLayout(autoSettleIterations(80), { defer: true });
    }
    function handleSearchInput() {
      const query = search.value.trim();
      state.bodySearch.pending = false;
      state.bodySearch.error = '';
      if (!query) {
        state.bodySearch.query = '';
        state.bodySearch.ids = null;
        rebuildGraphState();
        settleLayout(autoSettleIterations(80), { defer: true });
      }
      updateSearchChrome();
    }
    function requestGraphSearch() {
      const query = search.value.trim();
      state.bodySearch.query = query;
      state.bodySearch.ids = null;
      state.bodySearch.pending = Boolean(query);
      state.bodySearch.error = '';
      if (!query) {
        rebuildGraphState();
        updateSearchChrome();
        return;
      }
      const requestId = ++state.searchRequestId;
      vscode.postMessage({ type: 'searchGraph', mode: state.searchMode, query, requestId });
      updateSearchChrome();
    }
    function applySearchResponse(message) {
      if (message.mode !== state.searchMode || Number(message.requestId || 0) !== state.searchRequestId) return;
      state.bodySearch.query = String(message.query || '');
      state.bodySearch.ids = new Set(Array.isArray(message.ids) ? message.ids : []);
      state.bodySearch.pending = false;
      state.bodySearch.error = String(message.error || '');
      rebuildGraphState();
      settleLayout(autoSettleIterations(80), { defer: true });
      updateSearchChrome();
    }
    function updateSearchChrome() {
      const bodyMode = state.searchMode === 'body';
      searchBodyMode.setAttribute('aria-pressed', String(bodyMode));
      searchFileMode.setAttribute('aria-pressed', String(!bodyMode));
      search.placeholder = bodyMode ? 'Search body text...' : 'Search file name or path...';
      search.setAttribute('aria-label', bodyMode ? 'Search Source Graph body text' : 'Search Source Graph file names and paths');
      const query = search.value.trim();
      if (!query) {
        searchStatus.textContent = '';
        return;
      }
      if (state.bodySearch.query !== query) {
        searchStatus.textContent = 'Press Enter';
        return;
      }
      if (state.bodySearch.pending) {
        searchStatus.textContent = 'Searching';
        return;
      }
      if (state.bodySearch.error) {
        searchStatus.textContent = 'Failed';
        return;
      }
      searchStatus.textContent = state.searchMatchCount + ' matches';
    }
    function progressBlock() {
      if (isLargeGraphPreview()) {
        return '<div class="block stage"><span class="kicker">Performance preview</span><strong>Large workspace detected</strong><small>This workspace has ' + escapeHtml(String(db.tables.documents.length)) + ' indexed Markdown files, so Source Graph opened a smaller preview first. Load the fuller graph only when you need the broader map.</small><button data-show-full-graph type="button" title="Load the fuller graph view" aria-label="Load the fuller graph view">Show Full Graph</button></div>';
      }
      const active = Object.entries(state.layers).filter(([, enabled]) => enabled).map(([layer]) => layer);
      if (state.showAllNodes) {
        return '<div class="block stage"><span class="kicker">All Markdown files</span><strong>Linked and unlinked files are visible</strong><small>Turn off All nodes to return to the smaller linked-only graph.</small></div>';
      }
      if (active.length || state.groupsEnabled || state.activeGroupKey) return '';
      if (!fileEdges.length) {
        const suffix = localAnchorEdgeCount ? ' Local anchor jumps stay in the link details instead of counting as document-to-document connections.' : '';
        return '<div class="block stage"><span class="kicker">Markdown files only</span><strong>No document-to-document links yet</strong><small>Showing Markdown files as a starting map. Turn on URLs, Images, Broken, or Groups when you need extra references.' + suffix + '</small></div>';
      }
      if (selectedId) return '';
      return '<div class="block stage"><span class="kicker">Markdown files only</span><strong>Extra layers are off</strong><small>The canvas starts with Markdown files and document-to-document links. Turn on URLs, Images, Broken, or Groups when you need those layers.</small></div>';
    }
    function isMeaningfulDocumentEdge(edge) {
      return Boolean(edge && edge.source && edge.target && edge.source !== edge.target && edge.status !== 'local-anchor');
    }
    function supplementalGraph() {
      const nodes = new Map();
      const edges = new Map();
      const addNode = (layer, key, label, path) => {
        const id = layer + ':' + key;
        const current = nodes.get(id);
        if (current) {
          current.weight += 1;
          current.incomingCount += 1;
          return id;
        }
        nodes.set(id, {
          id,
          path,
          label,
          title: path,
          kind: layer,
          layer,
          weight: 2,
          incomingCount: 1,
          outgoingCount: 0,
        });
        return id;
      };
      const addEdge = (link, layer, targetId) => {
        if (!link.sourceDocumentId || !documentNodeIds.has(link.sourceDocumentId)) return;
        const key = link.sourceDocumentId + '->' + targetId;
        const existing = edges.get(key);
        if (existing) {
          existing.count = (existing.count || 1) + 1;
          return;
        }
        edges.set(key, {
          id: layer + ':' + key,
          source: link.sourceDocumentId,
          target: targetId,
          label: link.label || link.href,
          type: link.type,
          status: link.status,
          line: link.line,
          layer,
          count: 1,
        });
      };
      for (const link of db.tables.links || []) {
        const href = String(link.href || link.targetPath || '').trim();
        if (!href || link.targetDocumentId) continue;
        if (state.layers.image && link.type === 'image') {
          addEdge(link, 'image', addNode('image', href, fileNameFromPath(href), href));
          continue;
        }
        if (state.layers.url && (link.status === 'external' || link.type === 'url')) {
          const host = labelForUrl(href);
          addEdge(link, 'url', addNode('url', href, host, href));
          continue;
        }
        if (state.layers.missing && link.status !== 'external' && link.type !== 'image') {
          addEdge(link, 'missing', addNode('missing', href, fileNameFromPath(href), href));
        }
      }
      return { nodes: [...nodes.values()], edges: [...edges.values()] };
    }
    function visualGraph() {
      const key = JSON.stringify(state.layers);
      if (visualGraphCache && visualGraphCacheKey === key) return visualGraphCache;
      const supplemental = supplementalGraph();
      const nodes = [...documentNodes, ...supplemental.nodes];
      const edges = [...fileEdges, ...supplemental.edges];
      visualGraphCacheKey = key;
      visualGraphCache = { nodes, edges, ...buildGraphIndexes(nodes, edges) };
      return visualGraphCache;
    }
    function currentNodes() {
      return visualGraph().nodes;
    }
    function currentNodesByRank() {
      return visualGraph().nodesByRank;
    }
    function currentEdges() {
      return visualGraph().edges;
    }
    function currentEdgesByNode() {
      return visualGraph().edgesByNode;
    }
    function edgesForNode(id) {
      return currentEdgesByNode().get(id) || [];
    }
    function currentNodeById() {
      return visualGraph().nodeById;
    }
    function currentConnectedNodeIds() {
      return visualGraph().connectedNodeIds;
    }
    function currentGroupNodeIds() {
      return visualGraph().groupNodeIds;
    }
    function currentGroupEntries() {
      return visualGraph().groupEntries;
    }
    function buildGraphIndexes(nodes, edges) {
      const nodeById = new Map(nodes.map((node) => [node.id, node]));
      const degreeByNode = new Map();
      const edgesByNode = new Map();
      const connectedNodeIds = new Set();
      const groupNodeIds = new Map();
      for (const edge of edges) {
        degreeByNode.set(edge.source, (degreeByNode.get(edge.source) || 0) + 1);
        degreeByNode.set(edge.target, (degreeByNode.get(edge.target) || 0) + 1);
        connectedNodeIds.add(edge.source);
        connectedNodeIds.add(edge.target);
        const sourceEdges = edgesByNode.get(edge.source) || [];
        sourceEdges.push(edge);
        edgesByNode.set(edge.source, sourceEdges);
        const targetEdges = edgesByNode.get(edge.target) || [];
        targetEdges.push(edge);
        edgesByNode.set(edge.target, targetEdges);
      }
      for (const node of nodes) {
        const key = groupKeyForNode(node);
        if (!key) continue;
        const ids = groupNodeIds.get(key) || new Set();
        ids.add(node.id);
        groupNodeIds.set(key, ids);
      }
      const groupEntries = [...groupNodeIds.keys()]
        .map((key) => [key, groupLabel(key)])
        .sort((a, b) => a[1].localeCompare(b[1]));
      const nodesByRank = nodes.slice().sort((a, b) =>
        (degreeByNode.get(b.id) || 0) - (degreeByNode.get(a.id) || 0) ||
        (a.path || a.label || '').localeCompare(b.path || b.label || '')
      );
      return { nodeById, degreeByNode, edgesByNode, connectedNodeIds, groupNodeIds, groupEntries, nodesByRank };
    }
    function groupByKey(items, key) {
      const grouped = new Map();
      for (const item of items) {
        const value = item && item[key];
        if (!value) continue;
        const list = grouped.get(value) || [];
        list.push(item);
        grouped.set(value, list);
      }
      return grouped;
    }
    function labelForUrl(value) {
      try {
        const url = new URL(value);
        return url.hostname.replace(/^www\\./, '');
      } catch {
        return fileNameFromPath(value);
      }
    }
    graph.addEventListener('click', (event) => {
      if (state.clickSuppressed) {
        state.clickSuppressed = false;
        return;
      }
      const node = event.target.closest && event.target.closest('[data-node]');
      const group = event.target.closest && event.target.closest('[data-group-key]');
      if (!node && group) {
        selectGroup(group.getAttribute('data-group-key') || '', group.getAttribute('data-group-label') || '');
        return;
      }
      if (!node) return;
      selectedId = node.getAttribute('data-node') || selectedId;
      highlightNeighborhood(selectedId, true);
      const selectedNode = currentNodeById().get(selectedId);
      paint();
      if (selectedNode?.kind === 'document' && selectedNode.path) {
        vscode.postMessage({ type: 'openPath', path: selectedNode.path });
      }
    });
    details.addEventListener('click', (event) => {
      const groupPage = event.target.closest && event.target.closest('[data-group-page]');
      if (groupPage) {
        const delta = Number(groupPage.getAttribute('data-group-page') || 0);
        if (delta) {
          state.groupListPage = Math.max(0, state.groupListPage + delta);
          updateGroupDirectory();
        }
        return;
      }
      const direction = event.target.closest && event.target.closest('[data-link-direction]');
      if (direction) {
        const panel = direction.getAttribute('data-link-direction') || 'outbound';
        if (panel === 'outbound' || panel === 'inbound') {
          state.activeLinkPanel = panel;
          state.linkPages[panel] = 0;
          paintDetails();
        }
        return;
      }
      const filter = event.target.closest && event.target.closest('[data-link-filter]');
      if (filter) {
        const panel = filter.getAttribute('data-link-panel') || '';
        const value = filter.getAttribute('data-link-filter') || 'all';
        if (state.linkFilters[panel] !== undefined) {
          state.linkFilters[panel] = value;
          state.linkPages[panel] = 0;
          paintDetails();
        }
        return;
      }
      const page = event.target.closest && event.target.closest('[data-link-page]');
      if (page) {
        const panel = page.getAttribute('data-link-panel') || '';
        const delta = Number(page.getAttribute('data-link-page') || 0);
        if (state.linkPages[panel] !== undefined && delta) {
          state.linkPages[panel] = Math.max(0, state.linkPages[panel] + delta);
          paintDetails();
        }
        return;
      }
      const compact = event.target.closest && event.target.closest('[data-toggle-link-compact]');
      if (compact) {
        state.compactLinks = !state.compactLinks;
        paintDetails();
        return;
      }
      const overview = event.target.closest && event.target.closest('[data-show-overview]');
      if (overview) {
        showGraphOverview();
        return;
      }
      const focusSelected = event.target.closest && event.target.closest('[data-focus-selected]');
      if (focusSelected) {
        focusSelectedNode();
        return;
      }
      const focusHop = event.target.closest && event.target.closest('[data-focus-hop]');
      if (focusHop) {
        expandFocusedNode();
        return;
      }
      const fullGraph = event.target.closest && event.target.closest('[data-show-full-graph]');
      if (fullGraph) {
        showFullGraph();
        return;
      }
      const overviewPage = event.target.closest && event.target.closest('[data-overview-page]');
      if (overviewPage) {
        const delta = Number(overviewPage.getAttribute('data-overview-page') || 0);
        if (delta) {
          state.overviewPage = Math.max(0, state.overviewPage + delta);
          paintDetails();
        }
        return;
      }
      const overviewSort = event.target.closest && event.target.closest('[data-overview-sort]');
      if (overviewSort) {
        const sort = overviewSort.getAttribute('data-overview-sort') || 'direct';
        const nextSort = sort === 'links' ? 'direct' : sort;
        if (['direct', 'hop2', 'name', 'path'].includes(nextSort)) {
          state.overviewSort = nextSort;
          state.overviewPage = 0;
          paintDetails();
        }
        return;
      }
      const openUrl = event.target.closest && event.target.closest('[data-open-url]');
      if (openUrl) {
        const nodeId = openUrl.getAttribute('data-focus-node') || '';
        const edgeKey = openUrl.getAttribute('data-focus-edge') || '';
        focusGraphRelation(nodeId, edgeKey, true);
        vscode.postMessage({ type: 'openUrl', href: openUrl.getAttribute('data-open-url') });
        return;
      }
      const open = event.target.closest && event.target.closest('[data-open-path]');
      if (open) {
        const nodeId = open.getAttribute('data-focus-node') || '';
        const edgeKey = open.getAttribute('data-focus-edge') || '';
        focusGraphRelation(nodeId, edgeKey, true);
        vscode.postMessage({ type: 'openPath', path: open.getAttribute('data-open-path') });
        return;
      }
      const openEditor = event.target.closest && event.target.closest('[data-open-editor-path]');
      if (openEditor) {
        vscode.postMessage({ type: 'openEditorPath', path: openEditor.getAttribute('data-open-editor-path') });
        return;
      }
      const pick = event.target.closest && event.target.closest('[data-pick-node]');
      if (pick) {
        selectedId = pick.getAttribute('data-pick-node');
        highlightNeighborhood(selectedId, true);
        paint();
        return;
      }
      const clearGroup = event.target.closest && event.target.closest('[data-clear-group]');
      if (clearGroup) {
        clearGroupFilter();
        return;
      }
      const pickGroup = event.target.closest && event.target.closest('[data-pick-group]');
      if (pickGroup) selectGroup(pickGroup.getAttribute('data-pick-group') || '', pickGroup.getAttribute('data-pick-group-label') || '');
    });
    details.addEventListener('input', (event) => {
      const groupSearch = event.target.closest && event.target.closest('#groupListSearch');
      if (!groupSearch) return;
      state.groupListQuery = groupSearch.value || '';
      state.groupListPage = 0;
      updateGroupDirectory();
    });
    function highlightNeighborhood(nodeId, pulse) {
      const ids = new Set([nodeId].filter(Boolean));
      for (const edge of edgesForNode(nodeId)) {
        if (edge.source === nodeId) ids.add(edge.target);
        if (edge.target === nodeId) ids.add(edge.source);
      }
      state.highlightedNodeIds = ids;
      state.highlightedEdge = null;
      state.pulseUntil = pulse ? Date.now() + 1400 : 0;
    }
    function focusGraphRelation(nodeId, edgeKey, center) {
      state.highlightedEdge = edgeKey || null;
      state.highlightedNodeIds = new Set([selectedId, nodeId].filter(Boolean));
      state.pulseUntil = Date.now() + 1400;
      if (nodeId) selectedId = nodeId;
      if (center && nodeId) centerNode(nodeId);
      paint();
    }
    let viewportFrame = 0;
    let pulseTimer;
    let labels = [];
    const labelMeasure = document.createElement('canvas').getContext('2d');
    labelMeasure.font = '12px system-ui';
    const zoomLevel = document.getElementById('zoomLevel');
    function viewportTransform() {
      const { x, y, scale } = state.transform;
      return 'translate(' + x.toFixed(2) + ' ' + y.toFixed(2) + ') scale(' + scale.toFixed(4) + ')';
    }
    function updateLabels(width, height) {
      const { x, y, scale } = state.transform;
      zoomLevel.textContent = Math.round(scale * 100) + '%';
      const occupied = labels.map(item => {
        const cx = x + item.pos.x * scale, cy = y + item.pos.y * scale;
        const r = item.radius * scale + 1;
        return { left: cx - r, right: cx + r, top: cy - r, bottom: cy + r };
      });
      for (const item of labels) {
        const cx = x + item.pos.x * scale, cy = y + item.pos.y * scale;
        const r = item.radius * scale;
        const positions = [[0, r + 16], [0, -r - 8], [item.half + r + 2, 4], [-item.half - r - 2, 4]];
        const choice = positions.findIndex(([dx, dy]) => {
          const left = cx + dx - item.half, right = cx + dx + item.half;
          const top = cy + dy - 13, bottom = cy + dy + 5;
          if (left < 0 || right > width || top < 0 || bottom > height ||
              (right > width - 122 && bottom > height - 46) ||
              occupied.some(b => left < b.right && right > b.left && top < b.bottom && bottom > b.top)) return false;
          occupied.push({ left, right, top, bottom });
          return true;
        });
        item.el.classList.toggle('label-muted', choice === -1);
        if (item.scale !== scale || item.choice !== choice) {
          const [dx, dy] = positions[Math.max(0, choice)];
          item.text.style.fontSize = (12 / scale) + 'px';
          item.text.style.strokeWidth = (3 / scale) + 'px';
          item.text.setAttribute('x', dx / scale);
          item.text.setAttribute('y', dy / scale);
          item.scale = scale;
          item.choice = choice;
        }
      }
    }
    function queueViewport() {
      if (viewportFrame) return;
      viewportFrame = requestAnimationFrame(() => {
        viewportFrame = 0;
        const width = graph.clientWidth, height = graph.clientHeight;
        graph.firstElementChild?.setAttribute('transform', viewportTransform());
        updateLabels(width, height);
      });
    }
    function zoomAt(nextScale, mx = graph.clientWidth / 2, my = graph.clientHeight / 2) {
      const before = screenToWorld(mx, my);
      state.transform.scale = nextScale;
      state.transform.x = mx - before.x * nextScale;
      state.transform.y = my - before.y * nextScale;
      queueViewport();
    }
    function zoomBy(factor) {
      zoomAt(clamp(state.transform.scale * factor, 0.06, 2.8));
    }
    document.getElementById('zoomIn').onclick = () => zoomBy(1.25);
    document.getElementById('zoomOut').onclick = () => zoomBy(0.8);
    graph.addEventListener('keydown', event => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === '+' || event.key === '=') zoomBy(1.25);
      else if (event.key === '-') zoomBy(0.8);
      else if (event.key === '0') { fitGraph(); paint({ details: false }); }
      else if (event.key === 'Enter') {
        const node = currentNodeById().get(selectedId);
        if (node?.kind === 'document' && node.path) vscode.postMessage({ type: 'openPath', path: node.path });
      } else if (event.key.startsWith('Arrow') && state.nodes.length) {
        const delta = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1;
        const index = state.nodes.findIndex(n => n.id === selectedId);
        selectedId = state.nodes[(index + delta + state.nodes.length) % state.nodes.length].id;
        highlightNeighborhood(selectedId, true);
        centerNode(selectedId);
        paint();
      } else return;
      event.preventDefault();
    });
    graph.addEventListener('wheel', (event) => {
      event.preventDefault();
      const nextScale = clamp(state.transform.scale * (event.deltaY > 0 ? 0.9 : 1.1), 0.06, 2.8);
      const rect = graph.getBoundingClientRect();
      zoomAt(nextScale, event.clientX - rect.left, event.clientY - rect.top);
    }, { passive: false });
    graph.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      graph.classList.add('dragging');
      state.pointerStart = { x: event.clientX, y: event.clientY };
      state.clickSuppressed = false;
      const nodeEl = event.target.closest && event.target.closest('[data-node]');
      const start = { x: event.clientX, y: event.clientY };
      if (nodeEl) {
        const id = nodeEl.getAttribute('data-node');
        state.draggingNode = id;
        const pos = state.pos.get(id);
        if (pos) {
          const world = pointerToWorld(event);
          state.pointer = { mode: 'node', id, dx: pos.x - world.x, dy: pos.y - world.y };
        }
      } else {
        state.pointer = { mode: 'pan', x: start.x, y: start.y, tx: state.transform.x, ty: state.transform.y };
      }
    });
    graph.addEventListener('pointermove', (event) => {
      if (!state.pointer) return;
      if (state.pointerStart) {
        const dx = event.clientX - state.pointerStart.x;
        const dy = event.clientY - state.pointerStart.y;
        if (!state.clickSuppressed && dx * dx + dy * dy <= 16) return;
        if (!state.clickSuppressed) {
          graph.setPointerCapture(event.pointerId);
          state.clickSuppressed = true;
        }
      }
      if (state.pointer.mode === 'node') {
        const world = pointerToWorld(event);
        state.pos.set(state.pointer.id, { x: world.x + state.pointer.dx, y: world.y + state.pointer.dy, fixed: true });
        state.velocity.set(state.pointer.id, { x: 0, y: 0 });
        tickLayout(3);
        paint({ details: false });
        return;
      }
      state.transform.x = state.pointer.tx + event.clientX - state.pointer.x;
      state.transform.y = state.pointer.ty + event.clientY - state.pointer.y;
      queueViewport();
    });
    graph.addEventListener('pointerleave', event => {
      if (state.pointer && !graph.hasPointerCapture(event.pointerId)) endPointer(event);
    });
    graph.addEventListener('pointerup', endPointer);
    graph.addEventListener('pointercancel', endPointer);
    graph.addEventListener('dblclick', (event) => {
      const nodeEl = event.target.closest && event.target.closest('[data-node]');
      if (!nodeEl) return;
      const pos = state.pos.get(nodeEl.getAttribute('data-node'));
      if (!pos) return;
      centerNode(nodeEl.getAttribute('data-node'));
      paint({ details: false });
    });
    function centerNode(nodeId) {
      const pos = state.pos.get(nodeId);
      if (!pos) return;
      const rect = graph.getBoundingClientRect();
      state.transform.x = rect.width / 2 - pos.x * state.transform.scale;
      state.transform.y = rect.height / 2 - pos.y * state.transform.scale;
    }
    function escapeHtml(value) {
      return String(value || '').replace(/[&<>"']/g, (ch) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[ch]));
    }
    function pickInitialNodeId() {
      const nodes = state.nodes.length ? state.nodes : currentNodesByRank();
      return (nodes.find((node) => node.kind === 'document' && graphDegree(node.id) > 0) ||
        nodes.find((node) => node.kind === 'document') || nodes[0] || {}).id || '';
    }
    function pickInitialFocusNodeId() {
      const targetPath = normalizeGraphPath(initialFocusPath).toLowerCase();
      if (!targetPath) return '';
      const match = documentNodes.find((node) => normalizeGraphPath(node.path).toLowerCase() === targetPath);
      return match?.id || '';
    }
    function graphDegree(id) {
      return visualGraph().degreeByNode.get(id) || 0;
    }
    function nodeRelationStats(nodeId) {
      const direct = new Set();
      for (const edge of edgesForNode(nodeId)) {
        const other = edge.source === nodeId ? edge.target : edge.source;
        if (other && other !== nodeId) direct.add(other);
      }
      const hop2 = new Set();
      for (const directId of direct) {
        for (const edge of edgesForNode(directId)) {
          const other = edge.source === directId ? edge.target : edge.source;
          if (other && other !== nodeId && !direct.has(other)) hop2.add(other);
        }
      }
      return { direct: direct.size, hop2: hop2.size };
    }
    function graphNodeBudget(kind = 'default') {
      const previewActive = typeof state !== 'undefined' && db.tables.documents.length > 1000 && !state.fullGraphConfirmed && !state.activeGroupKey;
      if (previewActive) return kind === 'search' ? 60 : 42;
      if (kind === 'search') return 120;
      const docs = db.tables.documents.length;
      if (docs > 5000) return 80;
      if (docs > 1000) return 120;
      return 160;
    }
    function autoSettleIterations(preferred) {
      const docs = db.tables.documents.length;
      if (docs > 5000) return Math.min(preferred, 20);
      if (docs > 1000) return Math.min(preferred, 28);
      return preferred;
    }
    function isLargeGraphPreview() {
      return db.tables.documents.length > largeGraphThreshold && !state.fullGraphConfirmed && !state.activeGroupKey && !state.focusNodeId;
    }
    function showFullGraph() {
      state.fullGraphConfirmed = true;
      state.overviewPage = 0;
      state.focusNodeId = '';
      state.focusDepth = 1;
      resetFocusExpansion();
      selectedId = '';
      rebuildGraphState();
      updateMeta();
      fitGraph();
      paint();
      requestAnimationFrame(() => settleLayout(autoSettleIterations(48), { defer: true }));
    }
    function selectGroup(key, label) {
      if (!key) return;
      state.activeGroupKey = key;
      state.activeGroupLabel = label || groupLabel(key);
      state.groupListPage = 0;
      state.focusNodeId = '';
      state.focusDepth = 1;
      resetFocusExpansion();
      selectedId = '';
      rebuildGraphState();
      settleLayout(autoSettleIterations(80), { defer: true });
      updateMeta();
      paint();
    }
    function clearGroupFilter() {
      state.activeGroupKey = '';
      state.activeGroupLabel = '';
      state.groupListPage = 0;
      state.focusNodeId = '';
      state.focusDepth = 1;
      resetFocusExpansion();
      selectedId = '';
      rebuildGraphState();
      settleLayout(autoSettleIterations(80), { defer: true });
      updateMeta();
      paint();
    }
    function showGraphOverview() {
      state.activeGroupKey = '';
      state.activeGroupLabel = '';
      state.groupListPage = 0;
      state.focusNodeId = '';
      state.focusDepth = 1;
      resetFocusExpansion();
      state.highlightedEdge = null;
      state.highlightedNodeIds = new Set();
      state.linkFilters = { outbound: 'all', inbound: 'all' };
      state.linkPages = { outbound: 0, inbound: 0 };
      state.overviewPage = 0;
      selectedId = '';
      rebuildGraphState();
      updateMeta();
      paint();
    }
    function focusSelectedNode() {
      if (!selectedId) return;
      state.activeGroupKey = '';
      state.activeGroupLabel = '';
      state.focusNodeId = selectedId;
      state.focusDepth = 1;
      state.focusVisibleIds = expandWithHops(new Set([selectedId]), 1);
      state.focusNewNodeIds = new Set(state.focusVisibleIds);
      state.focusBranchNodeId = selectedId;
      state.focusLayoutReady = false;
      state.linkPages = { outbound: 0, inbound: 0 };
      rebuildGraphState();
      highlightNeighborhood(selectedId, true);
      updateMeta();
      centerNode(selectedId);
      paint();
    }
    function expandFocusedNode() {
      if (!selectedId && !state.focusNodeId) return;
      state.activeGroupKey = '';
      state.activeGroupLabel = '';
      const branchId = selectedId || state.focusNodeId;
      state.focusNodeId = state.focusNodeId || branchId;
      if (!state.focusVisibleIds.size) state.focusVisibleIds = expandWithHops(new Set([state.focusNodeId]), 1);
      const before = new Set(state.focusVisibleIds);
      const additions = expandWithNeighbors(new Set([branchId]));
      for (const id of additions) state.focusVisibleIds.add(id);
      state.focusNewNodeIds = new Set([...state.focusVisibleIds].filter((id) => !before.has(id)));
      state.focusBranchNodeId = branchId;
      state.focusDepth = Math.min(4, Math.max(1, state.focusDepth + 1));
      rebuildGraphState();
      highlightNeighborhood(selectedId, true);
      updateMeta();
      centerNode(branchId);
      paint();
    }
    function resetFocusExpansion() {
      state.focusVisibleIds = new Set();
      state.focusNewNodeIds = new Set();
      state.focusBranchNodeId = '';
      state.focusLayoutReady = false;
    }
    function groupKeyForNode(node) {
      if (!node || node.kind !== 'document') return '';
      const normalized = normalizeGraphPath(node.path || '');
      if (!normalized) return '';
      const parts = normalized.split('/').filter(Boolean);
      if (parts.length <= 1) return 'root';
      const dirs = parts.slice(0, -1);
      if (!dirs.length) return 'root';
      const depth = dirs[0] === 'raw' || dirs[0] === 'processed' || dirs[0] === 'wiki' ? 3 : 2;
      return dirs.slice(0, Math.min(depth, dirs.length)).join('/');
    }
    function groupLabel(key) {
      if (key === 'root') return 'Workspace root';
      const parts = String(key || '').split('/').filter(Boolean);
      return parts.length > 2 ? parts.slice(-2).join('/') : parts.join('/');
    }
    function normalizeGraphPath(value) {
      return String(value || '').replace(/\\\\/g, '/').replace(/^\\.\\//, '').replace(/\\/+/g, '/').replace(/\\/$/, '');
    }
    function groupColor(key) {
      const palette = ['#7ea0ff', '#5fc4a8', '#c69cff', '#f6d67a', '#ff9f6e', '#7dd3fc', '#ff8fbd'];
      let hash = 0;
      const text = String(key || '');
      for (let index = 0; index < text.length; index += 1) hash = ((hash << 5) - hash + text.charCodeAt(index)) | 0;
      return palette[Math.abs(hash) % palette.length];
    }
    function groupVisibleNodes(nodes) {
      if (!state.activeGroupKey) return nodes;
      const documentIds = currentGroupNodeIds().get(state.activeGroupKey) || new Set();
      const visible = expandWithNeighbors(documentIds);
      return nodes.filter((node) => visible.has(node.id));
    }
    function expandWithNeighbors(ids) {
      return expandWithHops(ids, 1);
    }
    function expandWithHops(ids, depth) {
      return new Set(focusHopDepths(ids, depth).keys());
    }
    function focusHopDepths(ids, depth) {
      const depths = new Map();
      const out = new Set(ids);
      for (const id of ids) depths.set(id, 0);
      let frontier = new Set(ids);
      const steps = Math.max(1, Math.min(4, Number(depth) || 1));
      for (let hop = 0; hop < steps; hop += 1) {
        const next = new Set();
        for (const id of frontier) {
          for (const edge of edgesForNode(id)) {
            const other = edge.source === id ? edge.target : edge.source;
            if (!other || out.has(other)) continue;
            out.add(other);
            depths.set(other, hop + 1);
            next.add(other);
          }
        }
        frontier = next;
        if (!frontier.size) break;
      }
      return depths;
    }
    function filteredNodes() {
      if (state.focusNodeId) return focusedFilteredNodes();
      const q = search.value.trim().toLowerCase();
      if (q) {
        if (state.bodySearch.query !== search.value.trim() || state.bodySearch.pending && state.bodySearch.ids === null) {
          state.searchMatchCount = 0;
          updateSearchChrome();
          return defaultFilteredNodes();
        }
        const directMatches = new Set(state.bodySearch.ids || []);
        state.searchMatchCount = directMatches.size;
        updateSearchChrome();
        const expanded = expandWithNeighbors(directMatches);
        const visibleInGroup = state.activeGroupKey ? expandWithNeighbors(currentGroupNodeIds().get(state.activeGroupKey) || new Set()) : null;
        return currentNodesByRank()
          .filter((node) => expanded.has(node.id) && (!visibleInGroup || visibleInGroup.has(node.id)))
          .slice(0, graphNodeBudget('search'));
      }
      state.searchMatchCount = 0;
      updateSearchChrome();
      return defaultFilteredNodes();
    }
    function focusedFilteredNodes() {
      const focusId = state.focusNodeId;
      if (!focusId) return defaultFilteredNodes();
      const ids = state.focusVisibleIds.size ? state.focusVisibleIds : expandWithHops(new Set([focusId]), state.focusDepth);
      const nodes = currentNodes()
        .filter((node) => ids.has(node.id))
        .sort((a, b) => Number(b.id === focusId) - Number(a.id === focusId) || graphDegree(b.id) - graphDegree(a.id) || fileLabel(a).localeCompare(fileLabel(b)))
        .slice(0, Math.max(24, Math.min(graphNodeBudget(), 120)));
      return nodes.length ? nodes : defaultFilteredNodes();
    }
    function defaultFilteredNodes() {
      const visible = groupVisibleNodes(currentNodesByRank());
      if (state.showAllNodes) return visible.slice(0, graphNodeBudget());
      const connected = visible
        .filter((node) => currentConnectedNodeIds().has(node.id))
        .slice(0, graphNodeBudget());
      if (connected.length) return connected;
      return visible
        .filter((node) => node.kind === 'document')
        .slice(0, Math.min(80, graphNodeBudget()));
    }
    function rebuildGraphState() {
      const started = performance.now();
      state.nodes = filteredNodes().slice(0, graphNodeBudget(state.bodySearch.query ? 'search' : 'default'));
      const ids = new Set(state.nodes.map((node) => node.id));
      state.edges = currentEdges().filter((edge) => ids.has(edge.source) && ids.has(edge.target));
      const oldPos = state.pos;
      const oldVelocity = state.velocity;
      state.pos = new Map();
      state.velocity = new Map();
      const seeded = seedLayout(state.nodes, state.edges);
      for (const node of state.nodes) {
        const previous = oldPos.get(node.id);
        state.pos.set(node.id, previous && (!previous.focusFixed || state.focusNodeId) ? previous : seeded.get(node.id));
        state.velocity.set(node.id, oldVelocity.get(node.id) || { x: 0, y: 0 });
      }
      if (selectedId && !state.nodes.some((node) => node.id === selectedId)) selectedId = '';
      highlightNeighborhood(selectedId, false);
      if (state.focusNodeId) applyFocusedHopLayout();
      else normalizeLayoutDrift();
      fitGraph();
      reportGraphMetric('rebuildGraphState', started);
    }
    function applyFocusedHopLayout() {
      const rootId = state.focusNodeId || selectedId;
      if (!rootId || !state.nodes.some((node) => node.id === rootId)) return;
      if (state.focusLayoutReady) {
        applyFocusedBranchLayout(rootId);
        return;
      }
      const depthById = focusHopDepths(new Set([rootId]), state.focusDepth);
      const layers = new Map();
      for (const node of state.nodes) {
        const depth = depthById.get(node.id);
        if (node.id === rootId) continue;
        if (depth === undefined) continue;
        const layer = layers.get(depth) || [];
        layer.push(node);
        layers.set(depth, layer);
      }
      state.pos.set(rootId, { x: 0, y: 0, fixed: true, focusFixed: true });
      state.velocity.set(rootId, { x: 0, y: 0 });
      for (const [depth, layerNodes] of [...layers.entries()].sort((a, b) => a[0] - b[0])) {
        const sorted = layerNodes.slice().sort((a, b) => graphDegree(b.id) - graphDegree(a.id) || fileLabel(a).localeCompare(fileLabel(b)));
        const count = sorted.length;
        const radius = 130 + depth * 145 + Math.sqrt(count) * 8;
        const span = count <= 2 ? Math.PI * 0.52 : Math.PI * 1.72;
        const start = -span / 2 + (depth % 2 === 0 ? 0.14 : 0);
        sorted.forEach((node, index) => {
          const angle = count <= 1 ? 0 : start + span * (index / Math.max(1, count - 1));
          const ringOffset = count > 10 ? (index % 3 - 1) * 18 : 0;
          state.pos.set(node.id, {
            x: Math.cos(angle) * (radius + ringOffset) * 1.14,
            y: Math.sin(angle) * (radius + ringOffset) * 0.82,
            fixed: true,
            focusFixed: true,
          });
          state.velocity.set(node.id, { x: 0, y: 0 });
        });
      }
      state.focusLayoutReady = true;
      state.focusNewNodeIds = new Set();
    }
    function applyFocusedBranchLayout(rootId) {
      const branchId = state.focusBranchNodeId || selectedId || rootId;
      const rootPoint = state.pos.get(rootId) || { x: 0, y: 0 };
      const branchPoint = state.pos.get(branchId) || rootPoint;
      const newNodes = state.nodes
        .filter((node) => state.focusNewNodeIds.has(node.id))
        .sort((a, b) => graphDegree(b.id) - graphDegree(a.id) || fileLabel(a).localeCompare(fileLabel(b)));
      for (const node of state.nodes) {
        const point = state.pos.get(node.id);
        if (!point) continue;
        point.fixed = true;
        point.focusFixed = true;
      }
      if (!newNodes.length) return;
      const dx = branchPoint.x - rootPoint.x;
      const dy = branchPoint.y - rootPoint.y;
      const baseAngle = Math.abs(dx) + Math.abs(dy) > 1 ? Math.atan2(dy, dx) : 0;
      const count = newNodes.length;
      const span = count <= 2 ? Math.PI * 0.34 : Math.min(Math.PI * 0.9, Math.PI * 0.22 + count * 0.08);
      const radius = 132 + Math.sqrt(count) * 14;
      newNodes.forEach((node, index) => {
        const offset = count <= 1 ? 0 : -span / 2 + span * (index / Math.max(1, count - 1));
        const ringOffset = count > 8 ? (index % 3 - 1) * 16 : 0;
        const angle = baseAngle + offset;
        state.pos.set(node.id, {
          x: branchPoint.x + Math.cos(angle) * (radius + ringOffset),
          y: branchPoint.y + Math.sin(angle) * (radius + ringOffset),
          fixed: true,
          focusFixed: true,
        });
        state.velocity.set(node.id, { x: 0, y: 0 });
      });
      state.focusNewNodeIds = new Set();
    }
    function seedLayout(nodes, edges) {
      const pos = new Map();
      const linkedIds = new Set(edges.flatMap((edge) => [edge.source, edge.target]));
      const linked = nodes.filter((node) => linkedIds.has(node.id));
      const isolated = nodes.filter((node) => !linkedIds.has(node.id));
      const components = graphComponents(linked, edges);
      const radii = components.map(component => Math.max(90, Math.sqrt(component.length) * 44));
      const componentCenters = packComponentCenters(radii);
      const outerRadius = componentCenters.reduce((max, center, index) =>
        Math.max(max, Math.hypot(center.x, center.y) + radii[index]), 0);
      components.forEach((component, componentIndex) => {
        const center = componentCenters[componentIndex] || { x: 0, y: 0 };
        const radius = radii[componentIndex];
        component
          .slice()
          .sort((a, b) => graphDegree(b.id) - graphDegree(a.id) || fileLabel(a).localeCompare(fileLabel(b)))
          .forEach((node, index) => {
            const angle = goldenAngle(index);
            const r = radius * Math.sqrt((index + 1) / Math.max(1, component.length));
            pos.set(node.id, { x: center.x + Math.cos(angle) * r, y: center.y + Math.sin(angle) * r });
          });
      });
      isolated.forEach((node, index) => {
        const angle = goldenAngle(index);
        const r = Math.sqrt(outerRadius ** 2 + 3600 * index) + (outerRadius ? 115 : 0);
        pos.set(node.id, { x: Math.cos(angle) * r, y: Math.sin(angle) * r });
      });
      return pos;
    }
    function graphComponents(nodes, edges) {
      const byId = new Map(nodes.map((node) => [node.id, node]));
      const neighbors = new Map(nodes.map((node) => [node.id, new Set()]));
      for (const edge of edges) {
        if (!byId.has(edge.source) || !byId.has(edge.target)) continue;
        neighbors.get(edge.source).add(edge.target);
        neighbors.get(edge.target).add(edge.source);
      }
      const seen = new Set();
      const components = [];
      for (const node of nodes) {
        if (seen.has(node.id)) continue;
        const queue = [node.id];
        const ids = [];
        let queueIndex = 0;
        seen.add(node.id);
        while (queueIndex < queue.length) {
          const id = queue[queueIndex++];
          ids.push(id);
          for (const next of neighbors.get(id) || []) {
            if (seen.has(next)) continue;
            seen.add(next);
            queue.push(next);
          }
        }
        components.push(ids.map((id) => byId.get(id)).filter(Boolean));
      }
      return components.sort((a, b) => b.length - a.length);
    }
    function packComponentCenters(radii) {
      // Pack largest components first. Each row reserves its tallest diameter.
      const rowWidth = Math.sqrt(radii.reduce((sum, r) => sum + (2 * r + 90) ** 2, 0)) * 1.2;
      let x = 0, y = 0, rowHeight = 0, width = 0;
      const centers = radii.map(r => {
        const size = 2 * r + 90;
        if (x && x + size > rowWidth) {
          y += rowHeight;
          x = rowHeight = 0;
        }
        const center = { x: x + size / 2, y: y + size / 2 };
        x += size;
        width = Math.max(width, x);
        rowHeight = Math.max(rowHeight, size);
        return center;
      });
      return centers.map(p => ({ x: p.x - width / 2, y: p.y - (y + rowHeight) / 2 }));
    }
    function goldenAngle(index) {
      return index * 2.399963229728653;
    }
    function settleLayout(iterations, options = {}) {
      if (state.focusNodeId) {
        applyFocusedHopLayout();
        fitGraph();
        centerNode(state.focusNodeId);
        paint();
        return;
      }
      if (state.running) cancelAnimationFrame(state.frame);
      state.running = true;
      let remaining = iterations;
      const step = () => {
        const batch = Math.min(4, remaining);
        tickLayout(batch);
        remaining -= batch;
        if (remaining <= 0 && !state.pointer) fitGraph();
        paint({ details: remaining <= 0 });
        if (remaining > 0) state.frame = requestAnimationFrame(step);
        else state.running = false;
      };
      if (options.defer) state.frame = requestAnimationFrame(step);
      else step();
    }
    function tickLayout(iterations) {
      const nodes = state.nodes;
      const edges = state.edges;
      if (!nodes.length) return;
      const repulsionCutoff2 = nodes.length > 100 ? 360000 : Infinity;
      for (let step = 0; step < iterations; step += 1) {
        for (let i = 0; i < nodes.length; i += 1) {
          for (let j = i + 1; j < nodes.length; j += 1) {
            const a = state.pos.get(nodes[i].id);
            const b = state.pos.get(nodes[j].id);
            if (!a || !b) continue;
            const dx = b.x === a.x && b.y === a.y ? 1 : b.x - a.x;
            const dy = b.y - a.y;
            const rawDist2 = dx * dx + dy * dy;
            if (rawDist2 > repulsionCutoff2) continue;
            const dist2 = Math.max(1600, rawDist2);
            const force = 5200 / dist2;
            const dist = Math.sqrt(rawDist2);
            applyVelocity(nodes[i].id, -dx / dist * force, -dy / dist * force);
            applyVelocity(nodes[j].id, dx / dist * force, dy / dist * force);
          }
        }
        for (const edge of edges) {
          const a = state.pos.get(edge.source);
          const b = state.pos.get(edge.target);
          if (!a || !b) continue;
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const dist = Math.max(1, Math.sqrt(dx * dx + dy * dy));
          const target = 118;
          const force = (dist - target) * 0.008;
          applyVelocity(edge.source, dx / dist * force, dy / dist * force);
          applyVelocity(edge.target, -dx / dist * force, -dy / dist * force);
        }
        for (const node of nodes) {
          const p = state.pos.get(node.id);
          const v = state.velocity.get(node.id);
          if (!p || !v || p.fixed) continue;
          v.x += -p.x * 0.00015;
          v.y += -p.y * 0.00015;
          v.x *= 0.72;
          v.y *= 0.72;
          p.x = p.x + v.x;
          p.y = p.y + v.y;
        }
      }
      normalizeLayoutDrift();
    }
    function applyVelocity(id, dx, dy) {
      const p = state.pos.get(id);
      if (p?.fixed && state.draggingNode !== id) return;
      const v = state.velocity.get(id);
      if (!v) return;
      v.x += dx;
      v.y += dy;
    }
    function fitGraph() {
      if (!state.nodes.length) return;
      normalizeLayoutDrift();
      const values = visibleNodePositions();
      if (!values.length) return;
      const minX = Math.min(...values.map((p) => p.x));
      const maxX = Math.max(...values.map((p) => p.x));
      const minY = Math.min(...values.map((p) => p.y));
      const maxY = Math.max(...values.map((p) => p.y));
      const width = (graph.clientWidth || 720);
      const height = (graph.clientHeight || 420);
      const graphWidth = Math.max(1, maxX - minX + 140);
      const graphHeight = Math.max(1, maxY - minY + 110);
      const scale = clamp(Math.min(width / graphWidth, height / graphHeight), 0.06, 1.8);
      state.transform.scale = scale;
      state.transform.x = width / 2 - ((minX + maxX) / 2) * scale;
      state.transform.y = height / 2 - ((minY + maxY) / 2) * scale;
    }
    function visibleNodePositions() {
      return state.nodes
        .map((node) => state.pos.get(node.id))
        .filter((point) => point && Number.isFinite(point.x) && Number.isFinite(point.y));
    }
    function normalizeLayoutDrift() {
      const points = visibleNodePositions();
      if (!points.length) return;
      const minX = Math.min(...points.map((p) => p.x));
      const maxX = Math.max(...points.map((p) => p.x));
      const minY = Math.min(...points.map((p) => p.y));
      const maxY = Math.max(...points.map((p) => p.y));
      const centerX = (minX + maxX) / 2;
      const centerY = (minY + maxY) / 2;
      const span = Math.max(maxX - minX, maxY - minY, 1);
      const shouldRecentre = Math.abs(centerX) > 1200 || Math.abs(centerY) > 1200;
      const shouldCompress = span > 4200;
      if (!shouldRecentre && !shouldCompress) return;
      const ratio = shouldCompress ? 4200 / span : 1;
      for (const node of state.nodes) {
        const point = state.pos.get(node.id);
        if (!point || point.fixed) continue;
        point.x = (point.x - centerX) * ratio;
        point.y = (point.y - centerY) * ratio;
      }
    }
    function visibleGroupHulls() {
      if (!state.groupsEnabled && !state.activeGroupKey) return [];
      const groups = new Map();
      for (const node of state.nodes) {
        const key = groupKeyForNode(node);
        if (!key) continue;
        if (state.activeGroupKey && key !== state.activeGroupKey) continue;
        const point = state.pos.get(node.id);
        if (!point) continue;
        const group = groups.get(key) || { key, label: groupLabel(key), color: groupColor(key), points: [] };
        group.points.push(point);
        groups.set(key, group);
      }
      return [...groups.values()]
        .filter((group) => state.activeGroupKey ? group.points.length >= 1 : group.points.length >= 3)
        .sort((a, b) => b.points.length - a.points.length || a.label.localeCompare(b.label))
        .slice(0, state.activeGroupKey ? 1 : 9)
        .map((group) => {
          const xs = group.points.map((point) => point.x);
          const ys = group.points.map((point) => point.y);
          const minX = Math.min(...xs);
          const maxX = Math.max(...xs);
          const minY = Math.min(...ys);
          const maxY = Math.max(...ys);
          const pad = Math.min(58, Math.max(28, 18 + group.points.length * 0.55));
          return {
            ...group,
            x: minX - pad,
            y: minY - pad,
            width: Math.max(68, maxX - minX + pad * 2),
            height: Math.max(52, maxY - minY + pad * 2),
          };
        });
    }
    function groupHullPath(group) {
      const x = group.x, y = group.y, w = group.width, h = group.height;
      const r = Math.min(38, Math.max(18, Math.min(w, h) * 0.18));
      const wobble = Math.min(14, Math.max(5, group.points.length * 0.8));
      return [
        'M', round(x + r), round(y + wobble),
        'C', round(x + w * 0.28), round(y - wobble), round(x + w * 0.68), round(y + wobble * 0.35), round(x + w - r), round(y + wobble),
        'Q', round(x + w + wobble), round(y + h * 0.5), round(x + w - r), round(y + h - wobble),
        'C', round(x + w * 0.68), round(y + h + wobble), round(x + w * 0.3), round(y + h - wobble * 0.2), round(x + r), round(y + h - wobble),
        'Q', round(x - wobble), round(y + h * 0.5), round(x + r), round(y + wobble),
        'Z',
      ].join(' ');
    }
    function round(value) {
      return Math.round(Number(value) * 10) / 10;
    }
    function fileLabel(node) {
      if (node.kind === 'url') return String(node.label || node.path || 'url');
      const raw = String(node.path || node.label || '');
      const file = raw.split('/').pop() || raw || 'document.md';
      return file.replace(/\\.(md|mdx|markdown|mdown|mkd|mkdn)$/i, '');
    }
    function compact(value) {
      const text = String(value || '').replace(/\\s+/g, ' ').trim();
      return text.length > 18 ? text.slice(0, 15) + '...' : text;
    }
    function isSupplementalNode(node) {
      return Boolean(node && node.kind && node.kind !== 'document');
    }
    function nodeKindLabel(node) {
      if (!node) return 'File node';
      if (node.kind === 'url') return 'URL node';
      if (node.kind === 'image') return 'Image reference node';
      if (node.kind === 'missing') return 'Broken link node';
      return 'File node';
    }
    function nodeLayerClass(node) {
      if (!node) return 'file';
      if (node.kind === 'url' || node.layer === 'url') return 'url';
      if (node.kind === 'image' || node.layer === 'image') return 'image';
      if (node.kind === 'missing' || node.layer === 'missing') return 'missing';
      return 'file';
    }
    function nodeTypeChip(node) {
      const layer = nodeLayerClass(node);
      const label = layer === 'url' ? 'URL' : layer === 'image' ? 'Image' : layer === 'missing' ? 'Broken' : 'File';
      return '<span class="type-chip ' + layer + '"><i class="swatch ' + layer + '"></i>' + label + '</span>';
    }
    function overviewNodeRow(node, stats) {
      const pathText = node.path || node.label || node.id;
      return '<div class="row node-row" data-pick-node="' + escapeHtml(node.id) + '">' +
        '<div class="node-title"><strong>' + escapeHtml(fileLabel(node)) + '</strong>' + nodeTypeChip(node) + '</div>' +
        '<div class="node-meta"><span class="meta-chip direct">Direct ' + stats.direct + '</span><span class="meta-chip hop">2-hop ' + stats.hop2 + '</span></div>' +
        '<small class="node-preview">' + escapeHtml(pathText) + '</small>' +
        '</div>';
    }
    function supplementalNodeHint(node) {
      if (!isSupplementalNode(node)) return '';
      return '<div class="hint">Virtual link node: this is generated from a Markdown reference, not a real Markdown file. It can be selected for context, but it will not open in the editor unless a source link row is available.</div>';
    }
    function screenToWorld(x, y) {
      return {
        x: (x - state.transform.x) / state.transform.scale,
        y: (y - state.transform.y) / state.transform.scale,
      };
    }
    function pointerToWorld(event) {
      const rect = graph.getBoundingClientRect();
      return screenToWorld(event.clientX - rect.left, event.clientY - rect.top);
    }
    function endPointer(event) {
      try { graph.releasePointerCapture(event.pointerId); } catch {}
      graph.classList.remove('dragging');
      state.pointer = null;
      state.pointerStart = null;
      state.draggingNode = null;
    }
    function clamp(value, min, max) {
      return Math.min(max, Math.max(min, value));
    }
    function reportGraphMetric(label, started) {
      const duration = performance.now() - started;
      if (duration >= 8) console.debug('[MPS Source Graph perf] ' + label + '=' + duration.toFixed(1) + 'ms');
    }
    function paint(options = {}) {
      const started = performance.now();
      const width = (graph.clientWidth || 720);
      const height = (graph.clientHeight || 420);
      const nodes = state.nodes;
      const ids = new Set(nodes.map((node) => node.id));
      const edges = state.edges.filter((edge) => ids.has(edge.source) && ids.has(edge.target));
      const hulls = visibleGroupHulls();
      const pos = state.pos;
      const isPulsing = Date.now() < state.pulseUntil;
      graph.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
      const t = viewportTransform();
      const nodeById = new Map(nodes.map((node) => [node.id, node]));
      graph.innerHTML = '<g transform="' + t + '">' +
        hulls.map((group) => {
          const active = state.activeGroupKey === group.key;
          return '<g class="cluster-hull' + (active ? ' active' : '') + '" data-group-key="' + escapeHtml(group.key) + '" data-group-label="' + escapeHtml(group.label) + '" style="--cluster:' + escapeHtml(group.color) + '"><path class="cluster-fill" d="' + groupHullPath(group) + '"></path><text class="cluster-label" x="' + round(group.x + 18) + '" y="' + round(group.y + 22) + '">' + escapeHtml(compact(group.label)) + ' · ' + group.points.length + '</text></g>';
        }).join('') +
        edges.map((edge) => {
          const a = pos.get(edge.source), b = pos.get(edge.target);
          if (!a || !b) return '';
          const key = edgeKey(edge);
          const adjacent = edge.source === selectedId || edge.target === selectedId;
          const active = state.highlightedEdge === key || adjacent || state.highlightedNodeIds.has(edge.source) && state.highlightedNodeIds.has(edge.target);
          return '<line class="' + escapeHtml(edge.status) + ' layer-' + escapeHtml(edge.layer || 'file') + (active ? ' highlighted' : '') + (adjacent && isPulsing ? ' pulse' : '') + '" x1="' + a.x + '" y1="' + a.y + '" x2="' + b.x + '" y2="' + b.y + '"></line>' + edgeDirectionCue(edge, a, b, nodeById, active);
        }).join('') +
        nodes.map((node) => {
          const p = pos.get(node.id);
          const r = nodeRadius(node);
          const active = node.id === selectedId || state.highlightedNodeIds.has(node.id);
          return '<g class="node ' + escapeHtml(node.kind) + (active ? ' selected' : '') + (state.highlightedNodeIds.has(node.id) ? ' related' : '') + (state.highlightedNodeIds.has(node.id) && isPulsing ? ' pulse' : '') + '" data-node="' + escapeHtml(node.id) + '" data-node-kind="' + escapeHtml(node.kind || 'document') + '" data-virtual-node="' + String(isSupplementalNode(node)) + '" transform="translate(' + p.x + ' ' + p.y + ')"><title>' + escapeHtml(nodeKindLabel(node) + ': ' + (node.path || node.label || node.id)) + '</title><circle r="' + r + '"></circle><text y="' + (r + 15) + '" text-anchor="middle">' + escapeHtml(compact(fileLabel(node))) + '</text></g>';
        }).join('') + '</g>';
      labels = Array.from(graph.querySelectorAll('g.node'), (el, i) => {
        const node = nodes[i], text = el.querySelector('text');
        const priority = node.id === selectedId ? 2 : state.highlightedNodeIds.has(node.id) ? 1 : 0;
        return { el, text, pos: pos.get(node.id), radius: nodeRadius(node), priority,
          degree: graphDegree(node.id), half: labelMeasure.measureText(text.textContent).width / 2 + 5 };
      }).sort((a, b) => b.priority - a.priority || b.degree - a.degree);
      updateLabels(width, height);
      if (options.details !== false) {
        paintDetails();
        const savedState = {
          root: db.root,
          selectedId,
          layers: state.layers,
          groupsEnabled: state.groupsEnabled,
          showAllNodes: state.showAllNodes,
          activeGroupKey: state.activeGroupKey,
          activeGroupLabel: state.activeGroupLabel,
          fullGraphConfirmed: state.fullGraphConfirmed,
          searchMode: state.searchMode,
          query: search.value,
        };
        vscode.setState(savedState);
        vscode.postMessage({ type: 'graphState', state: savedState });
      }
      reportGraphMetric(options.details === false ? 'paint:graph' : 'paint:with-details', started);
      state.booting = false;
      clearTimeout(pulseTimer);
      if (isPulsing) pulseTimer = setTimeout(() => {
        graph.querySelectorAll('.pulse').forEach(el => el.classList.remove('pulse'));
      }, Math.max(0, state.pulseUntil - Date.now()));
    }
    function edgeKey(edge) {
      return edge.source + '->' + edge.target;
    }
    function nodeRadius(node) {
      return Math.min(30, Math.max(13, 10 + Math.sqrt(node?.weight || 1) * 4));
    }
    function edgeDirectionCue(edge, sourcePoint, targetPoint, nodeById, active) {
      const dx = targetPoint.x - sourcePoint.x;
      const dy = targetPoint.y - sourcePoint.y;
      const length = Math.sqrt(dx * dx + dy * dy);
      if (!Number.isFinite(length) || length < 24) return '';
      const ux = dx / length;
      const uy = dy / length;
      const targetNode = nodeById.get(edge.target);
      const offset = (targetNode ? nodeRadius(targetNode) : 14) + 7;
      const x = targetPoint.x - ux * offset;
      const y = targetPoint.y - uy * offset;
      const radius = active ? 3.3 : 2.5;
      return '<circle class="edge-cue layer-' + escapeHtml(edge.layer || 'file') + (active ? ' highlighted' : '') + '" cx="' + round(x) + '" cy="' + round(y) + '" r="' + radius + '"></circle>';
    }
    function paintDetails() {
      const started = performance.now();
      if (state.activeGroupKey && !selectedId) {
        paintGroupDetails();
        reportGraphMetric('paintDetails', started);
        return;
      }
      if (!selectedId) {
        paintOverviewDetails();
        reportGraphMetric('paintDetails', started);
        return;
      }
      const selected = currentNodeById().get(selectedId);
      const progress = progressBlock();
      if (!selected) {
        paintOverviewDetails();
        reportGraphMetric('paintDetails', started);
        return;
      }
      const selectedLinks = selectedNodeLinks(selected);
      const outbound = selectedLinks.outbound;
      const inbound = selectedLinks.inbound;
      const activeLinkPanel = resolveActiveLinkPanel(outbound, inbound);
      const activeLinks = activeLinkPanel === 'inbound' ? inbound : outbound;
      const activeOpenSide = activeLinkPanel === 'inbound' ? 'source' : 'target';
      const activeTitle = activeLinkPanel === 'inbound' ? 'Inbound' : 'Outbound';
      const document = docById.get(selected.id);
      const focusActions = '<div class="button-row three"><button data-focus-selected type="button" title="Focus this node and direct neighbors" aria-label="Focus this node and direct neighbors">Focus</button><button data-focus-hop type="button" title="Expand focused neighborhood by one hop" aria-label="Expand focused neighborhood by one hop">Hop +</button><button data-show-overview type="button" title="Back to full graph overview" aria-label="Back to full graph overview">&#8617; All</button></div>';
      const actions = document
        ? '<div class="button-row"><button data-open-path="' + escapeHtml(document.path) + '" title="Open in Agent Docs viewer" aria-label="Open in Agent Docs viewer">View</button><button data-open-editor-path="' + escapeHtml(document.path) + '" title="Open in editor" aria-label="Open in editor">Edit</button></div>' + focusActions
        : focusActions;
      const virtualBadge = isSupplementalNode(selected) ? '<span class="node-badge">virtual link node</span>' : '';
      details.innerHTML = progress + '<div class="block"><span class="kicker">' + escapeHtml(nodeKindLabel(selected)) + '</span><strong>' + escapeHtml(selected.label || selected.path) + '</strong><small>' + escapeHtml(selected.path || '') + '</small>' + virtualBadge + actions + (state.activeGroupKey ? '<button data-clear-group type="button" title="Show full graph" aria-label="Show full graph">&#8617; All</button>' : '') + supplementalNodeHint(selected) + '<div class="hint">Focus shows this node with its direct neighbors. Hop + expands the focused neighborhood one step at a time; All returns to the full graph.</div><div class="legend"><span><i class="swatch file"></i>File</span><span><i class="swatch url"></i>URL</span><span><i class="swatch image"></i>Image</span><span><i class="swatch missing"></i>Broken</span></div></div>' +
        (state.groupsEnabled ? groupDirectoryMarkup() : '') +
        linkDirectionTabs(outbound, inbound, activeLinkPanel) +
        linkPanel(activeTitle, activeLinks, activeOpenSide, activeLinkPanel);
      reportGraphMetric('paintDetails', started);
    }
    function paintOverviewDetails() {
      const rows = state.nodes.map((node) => ({ node, stats: nodeRelationStats(node.id) }));
      const overviewSortMode = state.overviewSort === 'links' ? 'direct' : state.overviewSort;
      rows.sort((a, b) => {
        if (overviewSortMode === 'hop2') return b.stats.hop2 - a.stats.hop2 || b.stats.direct - a.stats.direct || fileLabel(a.node).localeCompare(fileLabel(b.node));
        if (overviewSortMode === 'name') return fileLabel(a.node).localeCompare(fileLabel(b.node)) || b.stats.direct - a.stats.direct;
        if (overviewSortMode === 'path') return (a.node.path || a.node.label || '').localeCompare(b.node.path || b.node.label || '') || fileLabel(a.node).localeCompare(fileLabel(b.node));
        return b.stats.direct - a.stats.direct || b.stats.hop2 - a.stats.hop2 || fileLabel(a.node).localeCompare(fileLabel(b.node));
      });
      const pageSize = 10;
      const maxPage = Math.max(0, Math.ceil(rows.length / pageSize) - 1);
      const page = Math.min(state.overviewPage || 0, maxPage);
      state.overviewPage = page;
      const start = page * pageSize;
      const pageItems = rows.slice(start, start + pageSize);
      const summary = rows.length
        ? (start + 1) + '-' + Math.min(rows.length, start + pageSize) + ' of ' + rows.length
        : '0 nodes';
      const sortButton = (value, label) => '<button type="button" class="link-tab" data-overview-sort="' + value + '" aria-pressed="' + String(overviewSortMode === value) + '">' + label + '</button>';
      details.innerHTML = progressBlock() + '<div class="block"><span class="kicker">overview</span><strong>Full Graph</strong><small>' + state.nodes.length + ' visible nodes · ' + state.edges.length + ' visible edges · ' + db.tables.documents.length + ' indexed files</small><div class="button-row"><button id="fitOverview" type="button" title="Fit visible graph" aria-label="Fit visible graph">Fit</button><button id="settleOverview" type="button" title="Re-arrange visible nodes" aria-label="Re-arrange visible nodes">Layout</button></div><div class="hint">Select a node to inspect its links. Use ↩ All to return here.</div><div class="legend"><span><i class="swatch file"></i>File</span><span><i class="swatch url"></i>URL</span><span><i class="swatch image"></i>Image</span><span><i class="swatch missing"></i>Broken</span></div></div>' +
        '<div class="block"><span class="kicker">Visible nodes</span><div class="link-toolbar"><div class="link-tabs">' + sortButton('direct', 'Direct') + sortButton('hop2', '2-hop') + sortButton('name', 'Name') + sortButton('path', 'Path') + '</div><div class="link-pager"><button type="button" data-overview-page="-1" title="Previous page" aria-label="Previous page"' + (page <= 0 ? ' disabled' : '') + '>&lsaquo;</button><span>' + escapeHtml(summary) + '</span><button type="button" data-overview-page="1" title="Next page" aria-label="Next page"' + (page >= maxPage ? ' disabled' : '') + '>&rsaquo;</button></div></div>' +
        (pageItems.length ? pageItems.map(({ node, stats }) => overviewNodeRow(node, stats)).join('') : '<small>No graph data.</small>') + '</div>' +
        (state.groupsEnabled ? groupDirectoryMarkup() : '');
      const fit = document.getElementById('fitOverview');
      if (fit) fit.addEventListener('click', () => { fitGraph(); paint({ details: false }); });
      const settle = document.getElementById('settleOverview');
      if (settle) settle.addEventListener('click', () => { settleLayout(80, { defer: true }); });
    }
    function paintGroupDetails() {
      const groupIds = currentGroupNodeIds().get(state.activeGroupKey) || new Set();
      const nodes = currentNodes()
        .filter((node) => groupIds.has(node.id))
        .sort((a, b) => fileLabel(a).localeCompare(fileLabel(b)));
      const ids = new Set(nodes.map((node) => node.id));
      const edges = currentEdges().filter((edge) => ids.has(edge.source) || ids.has(edge.target));
      details.innerHTML = progressBlock() + '<div class="block"><span class="kicker">group</span><strong>' + escapeHtml(state.activeGroupLabel || groupLabel(state.activeGroupKey)) + '</strong><small>' + nodes.length + ' files · ' + edges.length + ' visible links</small><div class="button-row"><button data-clear-group type="button" title="Show full graph" aria-label="Show full graph">&#8617; All</button><button id="fitGroup" type="button" title="Fit selected group" aria-label="Fit selected group">Fit</button></div><div class="hint">Groups are inferred from folder paths. Dragging nodes or settling the graph recalculates the group region around the current node positions.</div></div>' +
        '<div class="block"><span class="kicker">Inside group</span>' + (nodes.length ? nodes.slice(0, 24).map((node) => '<div class="row" data-pick-node="' + escapeHtml(node.id) + '"><span>' + escapeHtml(fileLabel(node)) + '</span><small>' + escapeHtml(node.path || '') + '</small></div>').join('') : '<small>No files in this group.</small>') + '</div>' +
        groupDirectoryMarkup();
      const fit = document.getElementById('fitGroup');
      if (fit) fit.addEventListener('click', () => { fitGraph(); paint({ details: false }); });
    }
    function groupDirectoryMarkup() {
      const total = currentGroupEntries().length;
      return '<div class="block group-directory"><div class="group-directory-head"><span class="kicker">Groups</span><small>' + total + ' folders</small></div><input id="groupListSearch" type="search" value="' + escapeHtml(state.groupListQuery) + '" placeholder="Filter groups..." aria-label="Filter folder groups" /><div id="groupDirectoryRows">' + groupDirectoryRows() + '</div></div>';
    }
    function groupDirectoryEntries() {
      const query = state.groupListQuery.trim().toLowerCase();
      const groupIds = currentGroupNodeIds();
      return currentGroupEntries()
        .map(([key, label]) => ({ key, label, count: (groupIds.get(key) || new Set()).size }))
        .filter((group) => !query || group.label.toLowerCase().includes(query) || group.key.toLowerCase().includes(query))
        .sort((a, b) => Number(b.key === state.activeGroupKey) - Number(a.key === state.activeGroupKey) || b.count - a.count || a.label.localeCompare(b.label));
    }
    function groupDirectoryRows() {
      const groups = groupDirectoryEntries();
      const pageSize = 20;
      const maxPage = Math.max(0, Math.ceil(groups.length / pageSize) - 1);
      const page = Math.min(state.groupListPage || 0, maxPage);
      state.groupListPage = page;
      const start = page * pageSize;
      const pageItems = groups.slice(start, start + pageSize);
      const summary = groups.length ? (start + 1) + '-' + Math.min(groups.length, start + pageSize) + ' of ' + groups.length : 'No matching groups';
      const rows = pageItems.map((group) =>
        '<div class="row group-row' + (group.key === state.activeGroupKey ? ' group-active' : '') + '" data-pick-group="' + escapeHtml(group.key) + '" data-pick-group-label="' + escapeHtml(group.label) + '" title="' + escapeHtml(group.key) + '" aria-label="Focus group ' + escapeHtml(group.label) + ', ' + group.count + ' files"><div class="group-row-head"><span>' + escapeHtml(group.label) + '</span><b class="group-count">' + group.count + '</b></div></div>'
      ).join('');
      const pager = groups.length > pageSize
        ? '<div class="link-pager"><button type="button" data-group-page="-1" title="Previous group page" aria-label="Previous group page"' + (page <= 0 ? ' disabled' : '') + '>&lsaquo;</button><span>' + escapeHtml(summary) + '</span><button type="button" data-group-page="1" title="Next group page" aria-label="Next group page"' + (page >= maxPage ? ' disabled' : '') + '>&rsaquo;</button></div>'
        : (rows ? '' : '<small class="group-directory-meta">' + escapeHtml(summary) + '</small>');
      return pager + rows;
    }
    function updateGroupDirectory() {
      const mount = document.getElementById('groupDirectoryRows');
      if (mount) mount.innerHTML = groupDirectoryRows();
    }
    function selectedNodeLinks(node) {
      if (!node) return { outbound: [], inbound: [] };
      if (node.kind === 'document') {
        return {
          outbound: linksBySource.get(node.id) || [],
          inbound: linksByTarget.get(node.id) || [],
        };
      }
      return {
        outbound: [],
        inbound: (db.tables.links || []).filter((link) => linkTargetNodeId(link, 'target') === node.id),
      };
    }
    function linkPanel(title, links, openSide, panel) {
      const filter = state.linkFilters[panel] || 'all';
      const counts = linkCounts(links);
      const filtered = filter === 'all' ? links : links.filter((link) => linkCategory(link) === filter);
      const pageSize = state.compactLinks ? 12 : 6;
      const maxPage = Math.max(0, Math.ceil(filtered.length / pageSize) - 1);
      const page = Math.min(state.linkPages[panel] || 0, maxPage);
      state.linkPages[panel] = page;
      const start = page * pageSize;
      const pageItems = filtered.slice(start, start + pageSize);
      const tabs = ['all', 'file', 'url', 'image', 'missing'].map((kind) => {
        const label = kind === 'all' ? 'All' : kind[0].toUpperCase() + kind.slice(1);
        const count = kind === 'all' ? links.length : counts[kind];
        return '<button class="link-tab" type="button" data-link-panel="' + panel + '" data-link-filter="' + kind + '" aria-pressed="' + String(filter === kind) + '">' + label + ' ' + count + '</button>';
      }).join('');
      const summary = filtered.length
        ? (start + 1) + '-' + Math.min(filtered.length, start + pageSize) + ' of ' + filtered.length
        : '0 links';
      return '<div class="block"><span class="kicker">' + escapeHtml(title) + '</span><div class="link-toolbar"><div class="link-tabs">' + tabs + '</div><div class="link-controls"><button class="link-action" type="button" data-toggle-link-compact title="Toggle compact link rows" aria-label="Toggle compact link rows" aria-pressed="' + String(state.compactLinks) + '">' + (state.compactLinks ? 'Full' : 'Slim') + '</button><div class="link-pager"><button type="button" data-link-panel="' + panel + '" data-link-page="-1" title="Previous page" aria-label="Previous page"' + (page <= 0 ? ' disabled' : '') + '>&lsaquo;</button><span>' + escapeHtml(summary) + '</span><button type="button" data-link-panel="' + panel + '" data-link-page="1" title="Next page" aria-label="Next page"' + (page >= maxPage ? ' disabled' : '') + '>&rsaquo;</button></div></div></div>' + linkRows(pageItems, openSide, selectedId) + '</div>';
    }
    function resolveActiveLinkPanel(outbound, inbound) {
      if (state.activeLinkPanel === 'inbound' && inbound.length) return 'inbound';
      if (state.activeLinkPanel === 'outbound' && outbound.length) return 'outbound';
      if (outbound.length) {
        state.activeLinkPanel = 'outbound';
        return 'outbound';
      }
      if (inbound.length) {
        state.activeLinkPanel = 'inbound';
        return 'inbound';
      }
      return state.activeLinkPanel === 'inbound' ? 'inbound' : 'outbound';
    }
    function linkDirectionTabs(outbound, inbound, activePanel) {
      return '<div class="block"><span class="kicker">Links</span><div class="link-direction-tabs">' +
        linkDirectionTab('outbound', 'Outbound', outbound.length, activePanel) +
        linkDirectionTab('inbound', 'Inbound', inbound.length, activePanel) +
        '</div></div>';
    }
    function linkDirectionTab(panel, label, count, activePanel) {
      const detail = count === 1 ? '1 link' : count + ' links';
      return '<button class="link-direction-tab" type="button" data-link-direction="' + panel + '" aria-pressed="' + String(activePanel === panel) + '" title="Show ' + label + ' links"><strong>' + label + ' ' + count + '</strong><small>' + detail + '</small></button>';
    }
    function linkCounts(links) {
      const counts = { file: 0, url: 0, image: 0, missing: 0 };
      for (const link of links) counts[linkCategory(link)] += 1;
      return counts;
    }
    function linkCategory(link) {
      if (link.type === 'image') return 'image';
      if (link.status === 'external' || link.type === 'url') return 'url';
      if (!link.targetDocumentId) return 'missing';
      return 'file';
    }
    function linkTargetNodeId(link, openSide) {
      if (openSide === 'source') return link.sourceDocumentId || '';
      if (link.targetDocumentId) return link.targetDocumentId;
      const category = linkCategory(link);
      const key = String(link.href || link.targetPath || '').trim();
      if (!key || category === 'file') return '';
      return category + ':' + key;
    }
    function linkFocusEdgeKey(link, nodeId, openSide, selectedNodeId) {
      if (openSide === 'source') return link.sourceDocumentId + '->' + (selectedNodeId || link.targetDocumentId || '');
      return link.sourceDocumentId + '->' + (nodeId || link.targetDocumentId || '');
    }
    function linkRows(links, openSide, selectedNodeId) {
      if (!links.length) return '<small>No links in this view.</small>';
      return links.map((link) => {
        const category = linkCategory(link);
        const openPath = openSide === 'source' ? link.sourcePath : (link.targetDocumentId ? link.targetPath : '');
        const nodeId = linkTargetNodeId(link, openSide);
        const key = linkFocusEdgeKey(link, nodeId, openSide, selectedNodeId);
        const focusAttrs = nodeId ? ' data-focus-node="' + escapeHtml(nodeId) + '" data-focus-edge="' + escapeHtml(key) + '"' : '';
        const href = String(link.href || link.targetPath || '').trim();
        const openAttr = category === 'url' && href
          ? ' data-open-url="' + escapeHtml(href) + '"'
          : (openPath ? ' data-open-path="' + escapeHtml(openPath) + '"' : '');
        const active = state.highlightedEdge === key ? ' is-focused' : '';
        const title = linkTitle(link, openPath);
        const detail = state.compactLinks
          ? 'L' + (link.line || 1) + ' · ' + category
          : 'L' + (link.line || 1) + ' · ' + escapeHtml(link.status) + ' · ' + escapeHtml(link.targetPath || link.href);
        return '<div class="row' + active + (state.compactLinks ? ' compact' : '') + '"' + openAttr + focusAttrs + '><span>' + escapeHtml(title) + '</span><small>' + detail + '</small></div>';
      }).join('');
    }
    function linkTitle(link, openPath) {
      if (link.status === 'external' || link.type === 'url') return labelForUrl(link.href || link.targetPath);
      return fileNameFromPath(openPath || link.targetPath || link.href);
    }
    function fileNameFromPath(value) {
      const raw = String(value || '');
      return (raw.split('/').pop() || raw || 'link').replace(/\\.(md|mdx|markdown|mdown|mkd|mkdn)$/i, '');
    }
    function setLoadingStage(title, detail) {
      if (!state.booting) return;
      details.innerHTML = '<div class="block stage"><span class="kicker">Loading</span><strong>' + escapeHtml(title) + '</strong><small>' + escapeHtml(detail) + '</small><div class="bar"><i></i></div></div>';
    }
    function showBootFailure(error) {
      state.booting = false;
      const message = error && (error.stack || error.message || String(error)) || 'Unknown webview error';
      details.innerHTML = '<div class="block stage"><span class="kicker">Source Graph failed</span><strong>Webview initialization stopped</strong><small>' + escapeHtml(message) + '</small><div class="hint">Close this tab and run Agent Docs: Open Source Graph again. If it repeats, run Agent Docs: Update Source Graph.</div></div>';
      graph.innerHTML = '';
    }
    function startProgressiveRender() {
      setLoadingStage('Rendering Markdown files...', 'Showing file nodes and resolved Markdown-to-Markdown edges first.');
      rebuildGraphState();
      const initialFocusNodeId = pickInitialFocusNodeId();
      if (initialFocusNodeId) {
        selectedId = initialFocusNodeId;
        focusSelectedNode();
        return;
      }
      if (!selectedId && !isLargeGraphPreview()) {
        selectedId = pickInitialNodeId();
        highlightNeighborhood(selectedId, false);
      }
      paint();
      if (search.value.trim()) requestGraphSearch();
      requestAnimationFrame(() => {
        setLoadingStage('Settling Markdown graph...', 'The graph is already usable; layout is being refined in small steps.');
        settleLayout(isLargeGraphPreview() ? 8 : autoSettleIterations(36), { defer: true });
      });
    }
    try {
      startProgressiveRender();
    } catch (error) {
      showBootFailure(error);
    }
    let resizeFrame = 0;
    window.addEventListener('resize', () => {
      if (resizeFrame) return;
      resizeFrame = requestAnimationFrame(() => {
        resizeFrame = 0;
        fitGraph();
        paint();
      });
    });
  </script>
</body>
</html>`;
}

function toWebviewSourceGraphDb(db: SourceGraphDb): SourceGraphDb {
  return {
    updatedAt: db.updatedAt,
    root: db.root,
    tables: {
      documents: db.tables.documents || [],
      links: db.tables.links || [],
    },
    graph: {
      nodes: db.graph.nodes || [],
      edges: db.graph.edges || [],
    },
  };
}

function escapeHtmlText(value: string): string {
  return String(value || '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] || ch));
}

function createNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let value = '';
  for (let index = 0; index < 32; index += 1) {
    value += chars[Math.floor(Math.random() * chars.length)];
  }
  return value;
}

function escapeTomlString(value: string): string {
  return String(value || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}
