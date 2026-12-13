import * as vscode from 'vscode';
import * as path from 'node:path';
import { readGitStatusByPath } from './gitStatus.js';
import { MarkdownFileItem } from './markdownFileItem.js';
import {
  DEFAULT_FILE_BROWSER_EXCLUDE_GLOB,
  buildExtensionGlob,
  getBrowserFileExtensions,
  isMarkdownFileUri,
  isPreviewableFileUri,
  normalizeExtraFileExtensions,
  readExtraFileExtensions,
} from '../utils/markdownFiles.js';
import { pickLocalized, readAgentDocsLanguage, type AgentDocsLanguage } from '../utils/localization.js';
import { MPS_IGNORE_FILE, MPS_IGNORE_FILES, loadSourceIgnoreMatcher } from '../utils/sourceIgnore.js';

export type FileBrowserSortOrder = 'nameAsc' | 'nameDesc' | 'modifiedDesc' | 'modifiedAsc' | 'createdDesc' | 'createdAsc' | 'sizeDesc' | 'sizeAsc' | 'lengthDesc' | 'lengthAsc';

export type FileBrowserFilterMode = 'all' | 'pinned' | 'recent' | 'stale' | 'long' | 'large';

export interface FileBrowserHiddenItem {
  fsPath: string;
  label: string;
  description: string;
}

export const DEFAULT_FILE_BROWSER_SORT_ORDER: FileBrowserSortOrder = 'nameAsc';
export const DEFAULT_FILE_BROWSER_FILTER_MODE: FileBrowserFilterMode = 'all';

const SORT_STATE_KEY = 'markdownAgentDocsFileBrowser:sortOrder';
const PINNED_STATE_KEY = 'markdownAgentDocsFileBrowser:pinnedFiles';
const RECENT_STATE_KEY = 'markdownAgentDocsFileBrowser:recentFiles';
const FILTER_STATE_KEY = 'markdownAgentDocsFileBrowser:filterMode';
const HIDDEN_STATE_KEY = 'markdownAgentDocsFileBrowser:hiddenItems';
const FOCUS_STATE_KEY = 'markdownAgentDocsFileBrowser:focusRoot';
const MANAGED_ROOT_KEY = 'markdownAgentDocsFileBrowser:managedRoot';
const PINNED_ROOT_KEY = 'markdownAgentDocsFileBrowser:pinnedRoot';
const RECENT_ROOT_KEY = 'markdownAgentDocsFileBrowser:recentRoot';
const FILTER_ROOT_KEY = 'markdownAgentDocsFileBrowser:filterRoot';
const MAX_METADATA_READ_CONCURRENCY = 16;
const MAX_RECENT_FILES = 10;
const FILTER_RESULT_LIMIT = 20;
const RECENT_FOLDER_THRESHOLD_MS = 24 * 60 * 60 * 1000;
const STALE_FILE_THRESHOLD_MS = 30 * 24 * 60 * 60 * 1000;
const MANAGED_WORKSPACE_FILE_NAMES = new Set([
  'agents.md',
  'claude.md',
  'codex.md',
  'cursor.md',
  'gemini.md',
]);

const SORT_DESCRIPTIONS: Record<AgentDocsLanguage, Record<FileBrowserSortOrder, string>> = {
  en: {
    nameAsc: 'Name A-Z',
    nameDesc: 'Name Z-A',
    modifiedDesc: 'Recently modified',
    modifiedAsc: 'Least recently modified',
    createdDesc: 'Recently created',
    createdAsc: 'Oldest created',
    sizeDesc: 'Largest files',
    sizeAsc: 'Smallest files',
    lengthDesc: 'Longest documents',
    lengthAsc: 'Shortest documents',
  },
  ko: {
    nameAsc: '이름 A-Z',
    nameDesc: '이름 Z-A',
    modifiedDesc: '최근 수정',
    modifiedAsc: '오래 안 고침',
    createdDesc: '최근 생성',
    createdAsc: '오래된 생성',
    sizeDesc: '큰 파일',
    sizeAsc: '작은 파일',
    lengthDesc: '긴 문서',
    lengthAsc: '짧은 문서',
  },
};

const FILTER_DESCRIPTIONS: Record<AgentDocsLanguage, Record<FileBrowserFilterMode, string>> = {
  en: {
    all: 'All',
    pinned: 'Pinned',
    recent: 'Recent',
    stale: 'Stale',
    long: 'Long documents',
    large: 'Large files',
  },
  ko: {
    all: '전체',
    pinned: '고정',
    recent: '최근',
    stale: '오래된 파일',
    long: '긴 문서',
    large: '큰 파일',
  },
};

interface MarkdownFileMetadata {
  ctime?: number;
  mtime?: number;
  size?: number;
  lineCount?: number;
  title?: string;
  gitStatus?: string;
}

interface LineCountCacheEntry {
  key: string;
  lineCount: number;
  title?: string;
}

interface FolderSummary {
  files: vscode.Uri[];
  directories: string[];
  total: number;
  recent: number;
  stale: number;
}

export class MarkdownFileBrowserProvider implements vscode.TreeDataProvider<MarkdownFileItem> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<
    MarkdownFileItem | undefined | null
  >();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private tree = new Map<string, MarkdownFileItem[]>(); // folderFsPath -> children
  private itemByPath = new Map<string, MarkdownFileItem>(); // fsPath -> item (needed for getParent)
  private roots: MarkdownFileItem[] = [];
  private watcher: vscode.FileSystemWatcher | undefined;
  private ignoreWatchers: vscode.FileSystemWatcher[] = [];
  private watcherDisposables: vscode.Disposable[] = [];
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private hiddenCacheTimer: ReturnType<typeof setTimeout> | undefined;
  private viewVisible = false;
  private sortOrder: FileBrowserSortOrder;
  private filterMode: FileBrowserFilterMode;
  private extraExtensions: string[];
  private pinnedPaths: string[];
  private recentPaths: string[];
  private hiddenPaths: string[];
  private focusRootPath: string | null;
  private managedRoot: MarkdownFileItem | null = null;
  private pinnedRoot: MarkdownFileItem | null = null;
  private recentRoot: MarkdownFileItem | null = null;
  private filterRoot: MarkdownFileItem | null = null;
  private metadataByPath = new Map<string, MarkdownFileMetadata>();
  private folderSummaryByPath = new Map<string, FolderSummary>();
  private lineCountCache = new Map<string, LineCountCacheEntry>();
  private allUris: vscode.Uri[] = [];
  private visibleCount = 0;
  private refreshRun = 0;
  private disposed = false;
  private refreshPromise: Promise<void> | undefined;
  private pendingRefresh = false;
  private initialized = false;
  private language: AgentDocsLanguage = readAgentDocsLanguage();

  constructor(private readonly context: vscode.ExtensionContext) {
    this.sortOrder = readSortOrder(context);
    this.filterMode = readFilterMode(context);
    this.extraExtensions = readExtraFileExtensions();
    this.pinnedPaths = readPinnedPaths(context);
    this.recentPaths = readRecentPaths(context);
    this.hiddenPaths = readHiddenPaths(context);
    this.focusRootPath = readFocusRootPath(context);
    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('markdownAgentDocs.language')) {
          const nextLanguage = readAgentDocsLanguage();
          if (nextLanguage !== this.language) {
            this.language = nextLanguage;
            if (this.initialized) this.scheduleRefresh();
          }
        }
        if (!event.affectsConfiguration('markdownAgentDocsFileBrowser.extraExtensions')) return;
        const nextExtraExtensions = readExtraFileExtensions();
        if (sameExtensionArray(this.extraExtensions, nextExtraExtensions)) return;
        this.extraExtensions = nextExtraExtensions;
        if (this.initialized) {
          this.resetFileWatcher();
          this.scheduleRefresh();
        }
      }),
      {
        dispose: () => {
          this.disposed = true;
          this.pendingRefresh = false;
          this.viewVisible = false;
          this.disposeWatcher();
          if (this.refreshTimer) clearTimeout(this.refreshTimer);
          this.clearHiddenCacheTimer();
          this.releaseHiddenCache();
          this._onDidChangeTreeData.dispose();
        },
      },
    );
  }

  setViewVisible(visible: boolean): void {
    if (this.viewVisible === visible) return;
    this.viewVisible = visible;
    this.clearHiddenCacheTimer();
    if (visible) {
      if (this.initialized) this.resetFileWatcher();
      void this.refresh();
      return;
    }
    this.disposeWatcher();
    this.pendingRefresh = false;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = undefined;
    this.scheduleCacheRelease();
  }

  private scheduleCacheRelease(): void {
    this.hiddenCacheTimer = setTimeout(() => this.releaseHiddenCache(), this.allUris.length >= 3000 ? 60_000 : 5 * 60_000);
  }

  private clearHiddenCacheTimer(): void {
    if (this.hiddenCacheTimer) clearTimeout(this.hiddenCacheTimer);
    this.hiddenCacheTimer = undefined;
  }

  private releaseHiddenCache(): void {
    this.hiddenCacheTimer = undefined;
    if (this.viewVisible) return;
    this.refreshRun += 1;
    this.initialized = false;
    this.tree.clear();
    this.itemByPath.clear();
    this.roots = [];
    this.managedRoot = null;
    this.pinnedRoot = null;
    this.recentRoot = null;
    this.filterRoot = null;
    this.metadataByPath.clear();
    this.folderSummaryByPath.clear();
    this.lineCountCache.clear();
    this.allUris = [];
    this.visibleCount = 0;
  }

  private resetFileWatcher(): void {
    this.disposeWatcher();
    if (!this.viewVisible) return;
    this.watcher = vscode.workspace.createFileSystemWatcher(this.getFindFilesPattern());
    this.ignoreWatchers = MPS_IGNORE_FILES.map((ignoreFile) => vscode.workspace.createFileSystemWatcher(`**/${ignoreFile}`));
    this.watcherDisposables = [
      this.watcher,
      this.watcher.onDidCreate(() => this.scheduleRefresh()),
      this.watcher.onDidChange(() => { if (this.shouldLoadMetadata()) this.scheduleRefresh(); }),
      this.watcher.onDidDelete(() => this.scheduleRefresh()),
      ...this.ignoreWatchers.flatMap((ignoreWatcher) => [
        ignoreWatcher,
        ignoreWatcher.onDidCreate(() => this.scheduleRefresh()),
        ignoreWatcher.onDidChange(() => this.scheduleRefresh()),
        ignoreWatcher.onDidDelete(() => this.scheduleRefresh()),
      ]),
    ];
  }

  private disposeWatcher(): void {
    for (const disposable of this.watcherDisposables) {
      disposable.dispose();
    }
    this.watcherDisposables = [];
    this.watcher = undefined;
    this.ignoreWatchers = [];
  }

  private scheduleRefresh(): void {
    if (!this.initialized || !this.viewVisible) return;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => void this.refresh(), 300);
  }

  getTreeItem(element: MarkdownFileItem): vscode.TreeItem {
    return element;
  }

  getChildren(element?: MarkdownFileItem): vscode.ProviderResult<MarkdownFileItem[]> {
    if (!element) {
      if (!this.initialized) {
        void this.refresh();
        return [this.createLoadingItem()];
      }
      if (this.refreshPromise && this.roots.length === 0) return [this.createLoadingItem()];
      return this.roots;
    }
    if (!element.isDirectory) return [];
    if (element.contextValue === 'mdManagedRoot') return this.tree.get(MANAGED_ROOT_KEY) ?? [];
    if (element.contextValue === 'mdPinnedRoot') return this.tree.get(PINNED_ROOT_KEY) ?? [];
    if (element.contextValue === 'mdRecentRoot') return this.tree.get(RECENT_ROOT_KEY) ?? [];
    if (element.contextValue === 'mdFilterRoot') return this.tree.get(FILTER_ROOT_KEY) ?? [];
    return this.getOrBuildFolderChildren(element.resourceUri.fsPath);
  }

  // Required for treeView.reveal() to work
  getParent(element: MarkdownFileItem): MarkdownFileItem | null {
    if (element.contextValue === 'mdManagedFile' || element.contextValue === 'mdExtraManagedFile') return this.managedRoot;
    if (element.contextValue === 'mdPinnedFile' || element.contextValue === 'mdExtraPinnedFile') return this.pinnedRoot;
    if (element.contextValue === 'mdRecentFile' || element.contextValue === 'mdExtraRecentFile') return this.recentRoot;
    if (
      element.contextValue === 'mdFilterFile' ||
      element.contextValue === 'mdFilterFilePinned' ||
      element.contextValue === 'mdExtraFilterFile' ||
      element.contextValue === 'mdExtraFilterFilePinned'
    ) return this.filterRoot;
    if (this.filterMode !== 'all' && !element.isDirectory) {
      if (this.containsResource(FILTER_ROOT_KEY, element.resourceUri.fsPath)) return this.filterRoot;
      if (this.containsResource(RECENT_ROOT_KEY, element.resourceUri.fsPath)) return this.recentRoot;
      if (this.containsResource(PINNED_ROOT_KEY, element.resourceUri.fsPath)) return this.pinnedRoot;
    }
    if (this.roots.some((r) => r.resourceUri.fsPath === element.resourceUri.fsPath)) return null;
    const parentPath = path.dirname(element.resourceUri.fsPath);
    const workspaceFolder = findWorkspaceFolderForPath(element.resourceUri.fsPath);
    if (!workspaceFolder) return this.itemByPath.get(parentPath) ?? null;
    if (sameFsPath(parentPath, workspaceFolder.uri.fsPath)) {
      return (vscode.workspace.workspaceFolders?.length ?? 0) > 1
        ? this.itemByPath.get(workspaceFolder.uri.fsPath) ?? null
        : null;
    }
    return this.getOrCreateFolderItem(parentPath, workspaceFolder.uri.fsPath);
  }

  getSortOrder(): FileBrowserSortOrder {
    return this.sortOrder;
  }

  getSortDescription(): string {
    const parts = [FILTER_DESCRIPTIONS[this.language][this.filterMode], SORT_DESCRIPTIONS[this.language][this.sortOrder]];
    if (this.initialized) {
      const key = this.filterMode === 'pinned' ? PINNED_ROOT_KEY : this.filterMode === 'recent' ? RECENT_ROOT_KEY : FILTER_ROOT_KEY;
      const count = this.filterMode === 'all' ? this.visibleCount : this.tree.get(key)?.length ?? 0;
      parts.unshift(count.toLocaleString());
    }
    if (this.extraExtensions.length) parts.push(this.extraExtensions.join(', '));
    if (this.focusRootPath) parts.push('FOCUS');
    return parts.join(' · ');
  }

  async setSortOrder(sortOrder: FileBrowserSortOrder): Promise<void> {
    if (this.sortOrder === sortOrder) return;
    this.sortOrder = sortOrder;
    await this.context.workspaceState.update(SORT_STATE_KEY, sortOrder);
    await this.refresh();
  }

  getFilterMode(): FileBrowserFilterMode {
    return this.filterMode;
  }

  getExtraExtensions(): string[] {
    return [...this.extraExtensions];
  }

  getIncludedExtensions(): string[] {
    return getBrowserFileExtensions(this.extraExtensions);
  }

  getExtensionDescription(): string {
    const extra = this.extraExtensions.length ? this.extraExtensions.join(', ') : pickLocalized(this.language, { en: 'none', ko: '추가 없음' });
    return `Markdown + ${extra}`;
  }

  async setExtraExtensions(extraExtensions: readonly string[]): Promise<void> {
    const normalized = normalizeExtraFileExtensions([...extraExtensions]);
    if (sameExtensionArray(this.extraExtensions, normalized)) return;
    this.extraExtensions = normalized;
    await vscode.workspace
      .getConfiguration('markdownAgentDocsFileBrowser')
      .update('extraExtensions', normalized, vscode.ConfigurationTarget.Workspace);
    this.resetFileWatcher();
    await this.refresh();
  }

  async setFilterMode(filterMode: FileBrowserFilterMode): Promise<void> {
    if (this.filterMode === filterMode) return;
    this.filterMode = filterMode;
    await this.context.workspaceState.update(FILTER_STATE_KEY, filterMode);
    await this.refresh();
  }

  isPinned(resourceUri: vscode.Uri): boolean {
    return this.pinnedPaths.some((storedPath) => sameFsPath(storedPath, resourceUri.fsPath));
  }

  isHiddenByRule(resourceUri: vscode.Uri): boolean {
    return this.hiddenPaths.some((hiddenPath) => isSameOrDescendant(resourceUri.fsPath, hiddenPath));
  }

  isVisibleByRule(resourceUri: vscode.Uri): boolean {
    return !this.isHiddenByRule(resourceUri) && this.isInFocus(resourceUri);
  }

  isFocusActive(): boolean {
    return Boolean(this.focusRootPath);
  }

  async findVisibleFiles(): Promise<vscode.Uri[]> {
    if (this.refreshPromise) await this.refreshPromise;
    const uris = this.initialized && this.viewVisible ? this.allUris : await this.findAllFiles();
    return uris.filter((uri) => this.isVisibleByRule(uri));
  }

  getFocusItem(): FileBrowserHiddenItem | null {
    if (!this.focusRootPath) return null;
    const relative = formatRelativeParentPath(this.focusRootPath);
    return {
      fsPath: this.focusRootPath,
      label: path.basename(this.focusRootPath),
      description: relative === 'workspace root' ? '' : relative,
    };
  }

  getHiddenItems(): FileBrowserHiddenItem[] {
    const includeWorkspaceName = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
    return this.hiddenPaths
      .map((fsPath) => {
        const relative = vscode.workspace.asRelativePath(vscode.Uri.file(fsPath), includeWorkspaceName);
        const parent = path.dirname(relative);
        return {
          fsPath,
          label: path.basename(fsPath),
          description: parent === '.' ? '' : parent,
        };
      })
      .sort((a, b) => a.description.localeCompare(b.description) || a.label.localeCompare(b.label));
  }

  async focusFolder(resourceUri: vscode.Uri): Promise<void> {
    if (this.focusRootPath && sameFsPath(this.focusRootPath, resourceUri.fsPath)) return;
    this.focusRootPath = resourceUri.fsPath;
    await this.persistFocusRootPath();
    await this.refresh();
  }

  async clearFocus(): Promise<void> {
    if (!this.focusRootPath) return;
    this.focusRootPath = null;
    await this.persistFocusRootPath();
    await this.refresh();
  }

  async hideItem(resourceUri: vscode.Uri): Promise<void> {
    if (this.isHiddenByRule(resourceUri)) return;
    this.hiddenPaths = [
      resourceUri.fsPath,
      ...this.hiddenPaths.filter((storedPath) => !isSameOrDescendant(storedPath, resourceUri.fsPath)),
    ];
    await this.persistHiddenPaths();
    await this.refresh();
  }

  async unhideItem(fsPath: string): Promise<void> {
    const nextHiddenPaths = this.hiddenPaths.filter((storedPath) => !sameFsPath(storedPath, fsPath));
    if (nextHiddenPaths.length === this.hiddenPaths.length) return;
    this.hiddenPaths = nextHiddenPaths;
    await this.persistHiddenPaths();
    await this.refresh();
  }

  async clearHiddenItems(): Promise<void> {
    if (!this.hiddenPaths.length) return;
    this.hiddenPaths = [];
    await this.persistHiddenPaths();
    await this.refresh();
  }

  async pinFile(resourceUri: vscode.Uri): Promise<void> {
    if (this.isPinned(resourceUri)) return;
    this.pinnedPaths = [resourceUri.fsPath, ...this.pinnedPaths];
    this.recentPaths = this.recentPaths.filter((storedPath) => !sameFsPath(storedPath, resourceUri.fsPath));
    await this.persistPinnedPaths();
    await this.persistRecentPaths();
    await this.refresh();
  }

  async unpinFile(resourceUri: vscode.Uri): Promise<void> {
    const nextPinnedPaths = this.pinnedPaths.filter((storedPath) => !sameFsPath(storedPath, resourceUri.fsPath));
    if (nextPinnedPaths.length === this.pinnedPaths.length) return;
    this.pinnedPaths = nextPinnedPaths;
    await this.persistPinnedPaths();
    await this.refresh();
  }

  async recordRecentFile(resourceUri: vscode.Uri): Promise<void> {
    if (this.isHiddenByRule(resourceUri)) return;
    if (this.isPinned(resourceUri)) {
      const nextRecentPaths = this.recentPaths.filter((storedPath) => !sameFsPath(storedPath, resourceUri.fsPath));
      if (nextRecentPaths.length !== this.recentPaths.length) {
        this.recentPaths = nextRecentPaths;
        await this.persistRecentPaths();
        this.refreshRecentRoot(resourceUri);
      }
      return;
    }

    const nextRecentPaths = [
      resourceUri.fsPath,
      ...this.recentPaths.filter((storedPath) => !sameFsPath(storedPath, resourceUri.fsPath)),
    ].slice(0, MAX_RECENT_FILES);

    if (sameStringArray(nextRecentPaths, this.recentPaths)) return;
    this.recentPaths = nextRecentPaths;
    await this.persistRecentPaths();
    this.refreshRecentRoot(resourceUri);
  }

  private getFindFilesPattern(): string {
    return buildExtensionGlob(this.getIncludedExtensions());
  }

  private createLoadingItem(): MarkdownFileItem {
    const item = new MarkdownFileItem(vscode.Uri.parse('markdown-agent-docs-file-browser:/loading'), false, 'Loading files...');
    item.contextValue = 'mdLoading';
    item.iconPath = new vscode.ThemeIcon('loading~spin');
    item.description = pickLocalized(this.language, { en: 'Indexing workspace', ko: '워크스페이스 읽는 중' });
    item.tooltip = pickLocalized(this.language, {
      en: 'Agent Docs is indexing workspace documents in the background.',
      ko: 'Agent Docs가 백그라운드에서 워크스페이스 문서를 읽고 있습니다.',
    });
    item.command = undefined;
    return item;
  }

  private async findAllFiles(): Promise<vscode.Uri[]> {
    const [documentUris, ignoreUris] = await Promise.all([
      vscode.workspace.findFiles(this.getFindFilesPattern(), DEFAULT_FILE_BROWSER_EXCLUDE_GLOB),
      findSourceIgnoreFiles(),
    ]);
    return filterIgnoredUris([...documentUris, ...ignoreUris]);
  }

  async refresh(): Promise<void> {
    if (this.refreshPromise) {
      this.pendingRefresh = true;
      return this.refreshPromise;
    }
    this.refreshPromise = this.runRefreshLoop();
    try {
      await this.refreshPromise;
    } finally {
      this.refreshPromise = undefined;
      if (!this.disposed && !this.viewVisible && !this.hiddenCacheTimer) this.scheduleCacheRelease();
    }
  }

  private async runRefreshLoop(): Promise<void> {
    do {
      this.pendingRefresh = false;
      await this.performRefresh();
    } while (this.pendingRefresh);
  }

  private async performRefresh(): Promise<void> {
    if (!this.initialized) {
      this.initialized = true;
      this.resetFileWatcher();
    }
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }
    const refreshRun = ++this.refreshRun;
    this.tree.clear();
    this.itemByPath.clear();
    this.roots = [];
    this.managedRoot = null;
    this.pinnedRoot = null;
    this.recentRoot = null;
    this.filterRoot = null;
    this.metadataByPath.clear();
    this.folderSummaryByPath.clear();
    this.allUris = [];
    this.visibleCount = 0;

    const folders = vscode.workspace.workspaceFolders;
    if (!folders?.length) {
      this._onDidChangeTreeData.fire(null);
      return;
    }

    const uris = await this.findAllFiles();
    if (refreshRun !== this.refreshRun) return;

    this.allUris = uris;
    this.pruneLineCountCache(uris);
    await this.prunePinnedPaths(uris);
    await this.pruneRecentPaths(uris);
    if (refreshRun !== this.refreshRun) return;
    const metadataByPath = this.shouldLoadMetadata() ? await this.loadMetadata(uris) : new Map();
    if (refreshRun !== this.refreshRun) return;
    this.metadataByPath = metadataByPath;
    if (!this.shouldReadMarkdownContentForMetadata()) this.lineCountCache.clear();
    const visibleUris = uris.filter((uri) => this.isVisibleByRule(uri));
    this.visibleCount = visibleUris.length;
    if (this.filterMode !== 'all') {
      this.applyFilterAndVirtualRoots(visibleUris, uris);
      this._onDidChangeTreeData.fire(null);
      return;
    }
    this.folderSummaryByPath = buildFolderSummaries(visibleUris, this.metadataByPath, folders);

    for (const workspaceFolder of folders) {
      const rootFsPath = workspaceFolder.uri.fsPath;
      if (folders.length > 1) {
        const wsItem = new MarkdownFileItem(workspaceFolder.uri, true, workspaceFolder.name);
        wsItem.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
        this.itemByPath.set(rootFsPath, wsItem);
        this.roots.push(wsItem);
      } else {
        this.roots.push(...this.getOrBuildFolderChildren(rootFsPath));
      }
    }

    this.applyFilterAndVirtualRoots(visibleUris, uris);

    this._onDidChangeTreeData.fire(null);
  }

  private getOrBuildFolderChildren(folderPath: string): MarkdownFileItem[] {
    const cached = this.tree.get(folderPath);
    if (cached) return cached;

    const folder = this.folderSummaryByPath.get(normalizeFsPath(folderPath));
    if (!folder) return [];
    const children: MarkdownFileItem[] = [];
    for (const uri of folder.files) {
      const item = new MarkdownFileItem(uri, false);
      this.decorateFileItem(item);
      children.push(item);
      this.itemByPath.set(uri.fsPath, item);
    }
    for (const childDir of folder.directories) {
      const item = this.getOrCreateFolderItem(childDir, folderPath);
      if (item) children.push(item);
    }

    const sorted = sortChildren(children, this.sortOrder, this.metadataByPath);
    this.tree.set(folderPath, sorted);
    return sorted;
  }

  private getOrCreateFolderItem(dir: string, parentBoundary: string): MarkdownFileItem | null {
    const cached = this.itemByPath.get(dir);
    if (cached) return cached;
    if (!isSameOrDescendant(dir, parentBoundary)) return null;

    const item = new MarkdownFileItem(vscode.Uri.file(dir), true, path.basename(dir));
    this.decorateFolderItem(item, dir);
    this.itemByPath.set(dir, item);
    return item;
  }

  private shouldLoadMetadata(): boolean {
    if (this.sortOrder !== 'nameAsc' && this.sortOrder !== 'nameDesc') return true;
    return this.filterMode === 'stale' || this.filterMode === 'long' || this.filterMode === 'large';
  }

  private shouldReadMarkdownContentForMetadata(): boolean {
    return this.sortOrder === 'lengthAsc' || this.sortOrder === 'lengthDesc' || this.filterMode === 'long';
  }

  private async loadMetadata(uris: vscode.Uri[]): Promise<Map<string, MarkdownFileMetadata>> {
    const metadataByPath = new Map<string, MarkdownFileMetadata>();
    const run = this.refreshRun;
    const gitStatusByPath = await readGitStatusByPath();
    const readContent = this.shouldReadMarkdownContentForMetadata();
    await forEachWithConcurrency(uris, readContent ? 4 : MAX_METADATA_READ_CONCURRENCY, async (uri) => {
      if (run !== this.refreshRun) return;
      try {
        const stat = await vscode.workspace.fs.stat(uri);
        const analysis: { lineCount?: number; title?: string } = readContent
          ? await this.getMarkdownAnalysis(uri, stat, run)
          : {};
        const metadata: MarkdownFileMetadata = {
          ctime: stat.ctime,
          mtime: stat.mtime,
          size: stat.size,
          lineCount: analysis.lineCount,
          title: analysis.title,
          gitStatus: gitStatusByPath.get(normalizeFsPath(uri.fsPath)),
        };
        metadataByPath.set(uri.fsPath, metadata);
      } catch {
        // Missing metadata falls back to name sorting.
      }
    });
    return metadataByPath;
  }

  private pruneLineCountCache(uris: vscode.Uri[]): void {
    if (!this.lineCountCache.size) return;
    const activePaths = new Set(uris.map((uri) => uri.fsPath));
    for (const fsPath of this.lineCountCache.keys()) {
      if (!activePaths.has(fsPath)) this.lineCountCache.delete(fsPath);
    }
  }

  private async getMarkdownAnalysis(
    uri: vscode.Uri,
    stat: vscode.FileStat,
    run: number,
  ): Promise<{ lineCount: number; title?: string }> {
    const cacheKey = `${stat.mtime}:${stat.size}`;
    const cached = this.lineCountCache.get(uri.fsPath);
    if (cached?.key === cacheKey) return { lineCount: cached.lineCount, title: cached.title };

    const bytes = await vscode.workspace.fs.readFile(uri);
    let lineCount = bytes.length === 0 ? 0 : 1;
    for (const byte of bytes) {
      if (byte === 10) lineCount += 1;
    }

    const title = extractFirstH1(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8'));
    if (run === this.refreshRun) this.lineCountCache.set(uri.fsPath, { key: cacheKey, lineCount, title });
    return { lineCount, title };
  }

  private decorateFileItem(item: MarkdownFileItem): void {
    const metadata = this.metadataByPath.get(item.resourceUri.fsPath);
    const isMarkdown = isMarkdownFileUri(item.resourceUri);
    item.contextValue = this.isPinned(item.resourceUri)
      ? isMarkdown
        ? 'mdFilePinned'
        : 'mdExtraFilePinned'
      : isMarkdown
        ? 'mdFile'
        : 'mdExtraFile';
    item.description = formatMetadataDescription(metadata, this.sortOrder, this.language);
    item.tooltip = buildMetadataTooltip(item.resourceUri.fsPath, metadata, false, this.language);
    applyFileOpenCommand(item);
  }

  private decoratePinnedFileItem(item: MarkdownFileItem): void {
    const metadata = this.metadataByPath.get(item.resourceUri.fsPath);
    item.contextValue = isMarkdownFileUri(item.resourceUri) ? 'mdPinnedFile' : 'mdExtraPinnedFile';
    item.description = formatVirtualFileDescription(item.resourceUri.fsPath, metadata, this.sortOrder, this.language);
    item.tooltip = buildMetadataTooltip(item.resourceUri.fsPath, metadata, true, this.language);
    applyFileOpenCommand(item);
  }

  private decorateVirtualFileItem(item: MarkdownFileItem, contextValue: string): void {
    const metadata = this.metadataByPath.get(item.resourceUri.fsPath);
    item.contextValue = contextValue;
    item.description = formatVirtualFileDescription(item.resourceUri.fsPath, metadata, this.sortOrder, this.language);
    item.tooltip = buildMetadataTooltip(item.resourceUri.fsPath, metadata, true, this.language);
    applyFileOpenCommand(item);
  }

  private decorateFolderItem(item: MarkdownFileItem, dir: string): void {
    const summary = this.folderSummaryByPath.get(normalizeFsPath(dir)) ?? { total: 0, recent: 0, stale: 0 };
    if (!summary.total) return;

    item.description = pickLocalized(this.language, {
      en: `${summary.total.toLocaleString()} files`,
      ko: `${summary.total.toLocaleString()}파일`,
    });
    item.tooltip = [
      dir,
      pickLocalized(this.language, { en: `Files: ${summary.total.toLocaleString()}`, ko: `파일: ${summary.total.toLocaleString()}개` }),
      pickLocalized(this.language, { en: `Last 24 hours: ${summary.recent.toLocaleString()}`, ko: `최근 24시간: ${summary.recent.toLocaleString()}개` }),
      pickLocalized(this.language, { en: `Not modified for 30+ days: ${summary.stale.toLocaleString()}`, ko: `30일+ 미수정: ${summary.stale.toLocaleString()}개` }),
    ].join('\n');
  }

  private prependManagedRoot(uris: vscode.Uri[]): void {
    const managedUris = uris.filter((uri) => isManagedWorkspaceFile(uri));
    if (!managedUris.length) return;

    const managedRoot = new MarkdownFileItem(
      vscode.Uri.parse('markdown-agent-docs-file-browser:/managed'),
      true,
      pickLocalized(this.language, { en: 'Managed', ko: '관리 파일' }),
    );
    managedRoot.contextValue = 'mdManagedRoot';
    managedRoot.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
    managedRoot.iconPath = new vscode.ThemeIcon('settings-gear');
    managedRoot.tooltip = pickLocalized(this.language, {
      en: 'Quick access to .mpsignore and workspace agent control docs',
      ko: '.mpsignore와 워크스페이스 에이전트 제어 문서 바로가기',
    });

    const managedItems = managedUris
      .sort(compareUriName)
      .map((uri) => {
        const item = new MarkdownFileItem(uri, false);
        item.iconPath = new vscode.ThemeIcon('settings-gear');
        this.decorateVirtualFileItem(item, isMarkdownFileUri(uri) ? 'mdManagedFile' : 'mdExtraManagedFile');
        return item;
      });

    this.managedRoot = managedRoot;
    this.tree.set(MANAGED_ROOT_KEY, managedItems);
    this.roots.unshift(managedRoot);
  }

  private prependPinnedRoot(uris: vscode.Uri[]): void {
    if (!this.pinnedPaths.length) return;
    const uriByPath = new Map<string, vscode.Uri>();
    for (const uri of uris) {
      if (this.isVisibleByRule(uri)) {
        uriByPath.set(normalizeFsPath(uri.fsPath), uri);
      }
    }

    const pinnedUris = this.pinnedPaths
      .map((fsPath) => uriByPath.get(normalizeFsPath(fsPath)) ?? null)
      .filter((uri): uri is vscode.Uri => Boolean(uri));

    if (!pinnedUris.length) return;

    const pinnedRoot = new MarkdownFileItem(
      vscode.Uri.parse('markdown-agent-docs-file-browser:/pinned'),
      true,
      pickLocalized(this.language, { en: 'Pinned', ko: '고정' }),
    );
    pinnedRoot.contextValue = 'mdPinnedRoot';
    pinnedRoot.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
    pinnedRoot.iconPath = new vscode.ThemeIcon('pinned');
    pinnedRoot.tooltip = pickLocalized(this.language, { en: 'Pinned Agent Docs files', ko: '고정한 Agent Docs 파일' });

    const pinnedItems = pinnedUris.map((uri) => {
      const item = new MarkdownFileItem(uri, false);
      item.iconPath = new vscode.ThemeIcon('pinned');
      this.decoratePinnedFileItem(item);
      return item;
    });

    this.pinnedRoot = pinnedRoot;
    this.tree.set(PINNED_ROOT_KEY, pinnedItems);
    this.roots.unshift(pinnedRoot);
  }

  private refreshRecentRoot(uri: vscode.Uri): void {
    if (!this.viewVisible || !this.initialized || this.refreshPromise) return;
    if (this.filterMode !== 'all' && this.filterMode !== 'recent') return;
    const recent = (this.tree.get(RECENT_ROOT_KEY) ?? []).map(item => item.resourceUri);
    if (this.isVisibleByRule(uri) && this.allUris.some(file => file.fsPath === uri.fsPath)) recent.push(uri);
    this.roots = this.roots.filter(item => item !== this.recentRoot);
    this.tree.delete(RECENT_ROOT_KEY);
    this.recentRoot = null;
    this.prependRecentRoot(recent);
    if (this.pinnedRoot && this.recentRoot) {
      this.roots.splice(0, 2, this.pinnedRoot, this.recentRoot);
    }
    this._onDidChangeTreeData.fire(null);
  }

  private prependRecentRoot(uris: vscode.Uri[]): void {
    if (!this.recentPaths.length) return;
    const uriByPath = new Map<string, vscode.Uri>();
    for (const uri of uris) {
      uriByPath.set(normalizeFsPath(uri.fsPath), uri);
    }

    const recentUris = this.recentPaths
      .filter((fsPath) => !this.pinnedPaths.some((pinnedPath) => sameFsPath(pinnedPath, fsPath)))
      .map((fsPath) => uriByPath.get(normalizeFsPath(fsPath)) ?? null)
      .filter((uri): uri is vscode.Uri => Boolean(uri));

    if (!recentUris.length) return;

    const recentRoot = new MarkdownFileItem(
      vscode.Uri.parse('markdown-agent-docs-file-browser:/recent'),
      true,
      pickLocalized(this.language, { en: 'Recent', ko: '최근' }),
    );
    recentRoot.contextValue = 'mdRecentRoot';
    recentRoot.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
    recentRoot.iconPath = new vscode.ThemeIcon('history');
    recentRoot.tooltip = pickLocalized(this.language, { en: 'Recently opened Agent Docs files', ko: '최근 열어본 Agent Docs 파일' });

    const recentItems = recentUris.map((uri) => {
      const item = new MarkdownFileItem(uri, false);
      item.iconPath = new vscode.ThemeIcon('history');
      this.decorateVirtualFileItem(item, isMarkdownFileUri(uri) ? 'mdRecentFile' : 'mdExtraRecentFile');
      return item;
    });

    this.recentRoot = recentRoot;
    this.tree.set(RECENT_ROOT_KEY, recentItems);
    this.roots.unshift(recentRoot);
  }

  private prependFilterRoot(uris: vscode.Uri[]): void {
    const candidates = this.getFilterCandidates(uris);
    if (!candidates.length) return;

    const filterRoot = new MarkdownFileItem(
      vscode.Uri.parse(`markdown-agent-docs-file-browser:/filter/${this.filterMode}`),
      true,
      FILTER_DESCRIPTIONS[this.language][this.filterMode],
    );
    filterRoot.contextValue = 'mdFilterRoot';
    filterRoot.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
    filterRoot.iconPath = new vscode.ThemeIcon('filter');
    filterRoot.tooltip = pickLocalized(this.language, {
      en: `${FILTER_DESCRIPTIONS.en[this.filterMode]} Agent Docs files`,
      ko: `${FILTER_DESCRIPTIONS.ko[this.filterMode]} Agent Docs 파일`,
    });

    const filterItems = candidates.map((uri) => {
      const item = new MarkdownFileItem(uri, false);
      const pinned = this.isPinned(uri);
      item.iconPath = pinned
        ? new vscode.ThemeIcon('pinned')
        : new vscode.ThemeIcon(isMarkdownFileUri(uri) ? 'markdown' : 'file');
      const contextValue = pinned
        ? isMarkdownFileUri(uri)
          ? 'mdFilterFilePinned'
          : 'mdExtraFilterFilePinned'
        : isMarkdownFileUri(uri)
          ? 'mdFilterFile'
          : 'mdExtraFilterFile';
      this.decorateVirtualFileItem(item, contextValue);
      return item;
    });

    this.filterRoot = filterRoot;
    this.tree.set(FILTER_ROOT_KEY, filterItems);
    this.roots.unshift(filterRoot);
  }

  private getFilterCandidates(uris: vscode.Uri[]): vscode.Uri[] {
    const now = Date.now();
    const withMetadata = uris
      .map((uri) => ({ uri, metadata: this.metadataByPath.get(uri.fsPath) }))
      .filter((entry): entry is { uri: vscode.Uri; metadata: MarkdownFileMetadata } => Boolean(entry.metadata));

    switch (this.filterMode) {
      case 'stale':
        return withMetadata
          .filter(({ metadata }) => metadata.mtime !== undefined && now - metadata.mtime >= STALE_FILE_THRESHOLD_MS)
          .sort((a, b) => (a.metadata.mtime ?? 0) - (b.metadata.mtime ?? 0) || compareUriName(a.uri, b.uri))
          .map(({ uri }) => uri);
      case 'long':
        return withMetadata
          .sort((a, b) => (b.metadata.lineCount ?? 0) - (a.metadata.lineCount ?? 0) || compareUriName(a.uri, b.uri))
          .slice(0, FILTER_RESULT_LIMIT)
          .map(({ uri }) => uri);
      case 'large':
        return withMetadata
          .sort((a, b) => (b.metadata.size ?? 0) - (a.metadata.size ?? 0) || compareUriName(a.uri, b.uri))
          .slice(0, FILTER_RESULT_LIMIT)
          .map(({ uri }) => uri);
      default:
        return [];
    }
  }

  private applyFilterAndVirtualRoots(visibleUris: vscode.Uri[], allUris: vscode.Uri[]): void {
    if (this.filterMode === 'all') {
      this.prependManagedRoot(visibleUris);
      this.prependRecentRoot(visibleUris);
      this.prependPinnedRoot(allUris);
      return;
    }

    this.roots = [];
    if (this.filterMode === 'pinned') {
      this.prependPinnedRoot(allUris);
      return;
    }
    if (this.filterMode === 'recent') {
      this.prependRecentRoot(visibleUris);
      return;
    }
    this.prependFilterRoot(visibleUris);
  }

  private containsResource(treeKey: string, fsPath: string): boolean {
    const items = this.tree.get(treeKey) ?? [];
    return items.some((item) => sameFsPath(item.resourceUri.fsPath, fsPath));
  }

  private async prunePinnedPaths(uris: vscode.Uri[]): Promise<void> {
    if (!this.pinnedPaths.length) return;
    const activePaths = new Set(uris.map((uri) => normalizeFsPath(uri.fsPath)));
    const nextPinnedPaths = this.pinnedPaths.filter((fsPath) => activePaths.has(normalizeFsPath(fsPath)));
    if (nextPinnedPaths.length === this.pinnedPaths.length) return;
    this.pinnedPaths = nextPinnedPaths;
    await this.persistPinnedPaths();
  }

  private async persistPinnedPaths(): Promise<void> {
    await this.context.workspaceState.update(PINNED_STATE_KEY, this.pinnedPaths);
  }

  private async pruneRecentPaths(uris: vscode.Uri[]): Promise<void> {
    if (!this.recentPaths.length) return;
    const activePaths = new Set(uris.map((uri) => normalizeFsPath(uri.fsPath)));
    const nextRecentPaths = this.recentPaths.filter((fsPath) => activePaths.has(normalizeFsPath(fsPath)));
    if (nextRecentPaths.length === this.recentPaths.length) return;
    this.recentPaths = nextRecentPaths;
    await this.persistRecentPaths();
  }

  private async persistRecentPaths(): Promise<void> {
    await this.context.workspaceState.update(RECENT_STATE_KEY, this.recentPaths);
  }

  private async persistHiddenPaths(): Promise<void> {
    await this.context.workspaceState.update(HIDDEN_STATE_KEY, this.hiddenPaths);
  }

  private isInFocus(resourceUri: vscode.Uri): boolean {
    if (!this.focusRootPath) return true;
    return isSameOrDescendant(resourceUri.fsPath, this.focusRootPath);
  }

  private async persistFocusRootPath(): Promise<void> {
    await this.context.workspaceState.update(FOCUS_STATE_KEY, this.focusRootPath ?? undefined);
  }
}

function sortChildren(
  items: MarkdownFileItem[],
  sortOrder: FileBrowserSortOrder,
  metadataByPath: Map<string, MarkdownFileMetadata>,
): MarkdownFileItem[] {
  return [...items].sort((a, b) => {
    // Folders before files
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    if (a.isDirectory && b.isDirectory) {
      const direction = sortOrder === 'nameDesc' ? -1 : 1;
      return compareByName(a, b) * direction;
    }

    const nameDirection = sortOrder === 'nameDesc' ? -1 : 1;
    if (sortOrder === 'nameAsc' || sortOrder === 'nameDesc') {
      return compareByName(a, b) * nameDirection;
    }

    const metadataCompare = compareByMetadata(a, b, sortOrder, metadataByPath);
    return metadataCompare || compareByName(a, b);
  });
}

function compareByMetadata(
  a: MarkdownFileItem,
  b: MarkdownFileItem,
  sortOrder: FileBrowserSortOrder,
  metadataByPath: Map<string, MarkdownFileMetadata>,
): number {
  const aValue = getMetadataValue(a, sortOrder, metadataByPath);
  const bValue = getMetadataValue(b, sortOrder, metadataByPath);
  if (!Number.isFinite(aValue) || !Number.isFinite(bValue)) return 0;
  if (aValue === bValue) return 0;
  const ascending = sortOrder.endsWith('Asc');
  return ascending ? aValue - bValue : bValue - aValue;
}

function getMetadataValue(
  item: MarkdownFileItem,
  sortOrder: FileBrowserSortOrder,
  metadataByPath: Map<string, MarkdownFileMetadata>,
): number {
  const metadata = metadataByPath.get(item.resourceUri.fsPath);
  if (!metadata) return Number.NaN;
  switch (sortOrder) {
    case 'modifiedAsc':
    case 'modifiedDesc':
      return metadata.mtime ?? Number.NaN;
    case 'createdAsc':
    case 'createdDesc':
      return metadata.ctime ?? Number.NaN;
    case 'sizeAsc':
    case 'sizeDesc':
      return metadata.size ?? Number.NaN;
    case 'lengthAsc':
    case 'lengthDesc':
      return metadata.lineCount ?? Number.NaN;
    default:
      return Number.NaN;
  }
}

function compareByName(a: MarkdownFileItem, b: MarkdownFileItem): number {
  const aName = a.label?.toString() ?? path.basename(a.resourceUri.fsPath);
  const bName = b.label?.toString() ?? path.basename(b.resourceUri.fsPath);
  const labelCompare = aName.localeCompare(bName, undefined, { sensitivity: 'base' });
  if (labelCompare !== 0) return labelCompare;
  return a.resourceUri.fsPath.localeCompare(b.resourceUri.fsPath, undefined, { sensitivity: 'base' });
}

function compareUriName(a: vscode.Uri, b: vscode.Uri): number {
  const labelCompare = path
    .basename(a.fsPath)
    .localeCompare(path.basename(b.fsPath), undefined, { sensitivity: 'base' });
  if (labelCompare !== 0) return labelCompare;
  return a.fsPath.localeCompare(b.fsPath, undefined, { sensitivity: 'base' });
}

function isManagedWorkspaceFile(resourceUri: vscode.Uri): boolean {
  if (!vscode.workspace.getWorkspaceFolder(resourceUri)) return false;
  const relativePath = vscode.workspace.asRelativePath(resourceUri, false).replace(/\\/g, '/');
  if (relativePath === MPS_IGNORE_FILE) return true;
  if (relativePath.includes('/')) return false;
  return MANAGED_WORKSPACE_FILE_NAMES.has(path.basename(resourceUri.fsPath).toLowerCase());
}

function applyFileOpenCommand(item: MarkdownFileItem): void {
  const previewable = isPreviewableFileUri(item.resourceUri);
  item.command = {
    command: previewable ? 'markdownAgentDocs.openFileInViewer' : 'markdownAgentDocsFileBrowser.openInEditor',
    title: previewable ? 'Open in Viewer' : 'Open in Editor',
    arguments: [item.resourceUri],
  };
}

function formatMetadataDescription(
  metadata: MarkdownFileMetadata | undefined,
  sortOrder: FileBrowserSortOrder,
  language: AgentDocsLanguage,
): string | undefined {
  if (!metadata) return undefined;
  const value = formatMetadataValue(metadata, sortOrder, language);
  const parts = [metadata.gitStatus, value].filter((part): part is string => Boolean(part));
  return parts.length ? parts.join(' ') : undefined;
}

function formatVirtualFileDescription(
  fsPath: string,
  metadata: MarkdownFileMetadata | undefined,
  sortOrder: FileBrowserSortOrder,
  language: AgentDocsLanguage,
): string {
  const metadataDescription = formatMetadataDescription(metadata, sortOrder, language);
  const location = pickLocalized(language, {
    en: `in ${formatRelativeParentPath(fsPath)}`,
    ko: `${formatRelativeParentPath(fsPath)}`,
  });
  return metadataDescription ? `${location} · ${metadataDescription}` : location;
}

function formatMetadataValue(
  metadata: MarkdownFileMetadata,
  sortOrder: FileBrowserSortOrder,
  language: AgentDocsLanguage,
): string | undefined {
  switch (sortOrder) {
    case 'modifiedAsc':
    case 'modifiedDesc':
      return metadata.mtime === undefined ? undefined : formatRelativeAge(metadata.mtime, language);
    case 'createdAsc':
    case 'createdDesc':
      return metadata.ctime === undefined ? undefined : formatRelativeAge(metadata.ctime, language);
    case 'sizeAsc':
    case 'sizeDesc':
      return metadata.size === undefined ? undefined : formatFileSize(metadata.size);
    case 'lengthAsc':
    case 'lengthDesc':
      return metadata.lineCount === undefined ? undefined : pickLocalized(language, { en: `${metadata.lineCount.toLocaleString()} lines`, ko: `${metadata.lineCount.toLocaleString()}줄` });
    case 'nameAsc':
    case 'nameDesc':
      return metadata.size === undefined ? undefined : formatFileSize(metadata.size);
  }
}

function buildMetadataTooltip(
  fsPath: string,
  metadata: MarkdownFileMetadata | undefined,
  includeLocation = false,
  language: AgentDocsLanguage = 'en',
): string {
  const details = [fsPath];
  if (includeLocation) details.push(pickLocalized(language, { en: `Location: ${formatRelativeParentPath(fsPath)}`, ko: `위치: ${formatRelativeParentPath(fsPath)}` }));
  if (!metadata) return details.join('\n');
  if (metadata.title) details.push(pickLocalized(language, { en: `Title: ${metadata.title}`, ko: `제목: ${metadata.title}` }));
  if (metadata.gitStatus) details.push(`Git: ${metadata.gitStatus}`);
  if (metadata.mtime !== undefined) {
    details.push(pickLocalized(language, { en: `Modified: ${formatFullDate(metadata.mtime)}`, ko: `수정: ${formatFullDate(metadata.mtime)}` }));
    details.push(pickLocalized(language, { en: `Age: ${formatDaysSince(metadata.mtime, language)}`, ko: `업데이트 안 한 지: ${formatDaysSince(metadata.mtime, language)}` }));
  }
  if (metadata.ctime !== undefined) details.push(pickLocalized(language, { en: `Created: ${formatFullDate(metadata.ctime)}`, ko: `생성: ${formatFullDate(metadata.ctime)}` }));
  if (metadata.size !== undefined) {
    details.push(pickLocalized(language, { en: `Size: ${formatFileSize(metadata.size)} (${metadata.size.toLocaleString()} bytes)`, ko: `크기: ${formatFileSize(metadata.size)} (${metadata.size.toLocaleString()} bytes)` }));
  }
  if (metadata.lineCount !== undefined) details.push(pickLocalized(language, { en: `Length: ${metadata.lineCount.toLocaleString()} lines`, ko: `길이: ${metadata.lineCount.toLocaleString()}줄` }));
  return details.join('\n');
}

function formatRelativeAge(timestamp: number, language: AgentDocsLanguage): string {
  const elapsedMs = Date.now() - timestamp;
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return pickLocalized(language, { en: 'just now', ko: '방금' });
  const elapsedMinutes = Math.floor(elapsedMs / 60000);
  if (elapsedMinutes < 1) return pickLocalized(language, { en: 'just now', ko: '방금' });
  if (elapsedMinutes < 60) return pickLocalized(language, { en: `${elapsedMinutes}m ago`, ko: `${elapsedMinutes}분전` });
  const elapsedHours = Math.floor(elapsedMinutes / 60);
  if (elapsedHours < 24) return pickLocalized(language, { en: `${elapsedHours}h ago`, ko: `${elapsedHours}시간전` });
  const elapsedDays = Math.floor(elapsedHours / 24);
  if (elapsedDays < 2) return pickLocalized(language, { en: 'yesterday', ko: '어제' });
  if (elapsedDays < 14) return pickLocalized(language, { en: `${elapsedDays}d ago`, ko: `${elapsedDays}일전` });
  const elapsedWeeks = Math.floor(elapsedDays / 7);
  if (elapsedWeeks < 8) return pickLocalized(language, { en: `${elapsedWeeks}w ago`, ko: `${elapsedWeeks}주전` });
  return formatShortDate(timestamp);
}

function formatFullDate(timestamp: number): string {
  const date = new Date(timestamp);
  const year = date.getFullYear();
  const month = pad2(date.getMonth() + 1);
  const day = pad2(date.getDate());
  const hours = pad2(date.getHours());
  const minutes = pad2(date.getMinutes());
  const seconds = pad2(date.getSeconds());
  return `${year}.${month}.${day} ${hours}:${minutes}:${seconds}`;
}

function formatShortDate(timestamp: number): string {
  const date = new Date(timestamp);
  const year = String(date.getFullYear()).slice(-2);
  const month = pad2(date.getMonth() + 1);
  const day = pad2(date.getDate());
  return `${year}.${month}.${day}`;
}

function formatDaysSince(timestamp: number, language: AgentDocsLanguage): string {
  const elapsedMs = Date.now() - timestamp;
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return pickLocalized(language, { en: 'today', ko: '오늘' });
  const elapsedDays = Math.floor(elapsedMs / 86400000);
  if (elapsedDays < 1) return pickLocalized(language, { en: 'today', ko: '오늘' });
  return pickLocalized(language, { en: `${elapsedDays.toLocaleString()} days`, ko: `${elapsedDays.toLocaleString()}일` });
}

function formatRelativeParentPath(fsPath: string): string {
  const includeWorkspaceName = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
  const relative = vscode.workspace.asRelativePath(vscode.Uri.file(fsPath), includeWorkspaceName);
  const parent = path.dirname(relative);
  return parent === '.' ? 'workspace root' : parent;
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const maximumFractionDigits = unitIndex === 0 || value >= 10 ? 0 : 1;
  return `${value.toLocaleString(undefined, { maximumFractionDigits })}${units[unitIndex]}`;
}

function buildFolderSummaries(
  uris: vscode.Uri[],
  metadataByPath: Map<string, MarkdownFileMetadata>,
  workspaceFolders: readonly vscode.WorkspaceFolder[],
): Map<string, FolderSummary> {
  const summaries = new Map<string, FolderSummary>();
  const now = Date.now();
  for (const uri of uris) {
    const metadata = metadataByPath.get(uri.fsPath);
    const recent = metadata?.mtime !== undefined && now - metadata.mtime >= 0 && now - metadata.mtime <= RECENT_FOLDER_THRESHOLD_MS;
    const stale = metadata?.mtime !== undefined && now - metadata.mtime >= STALE_FILE_THRESHOLD_MS;
    const workspaceFolder = workspaceFolders.find((folder) => isSameOrDescendant(uri.fsPath, folder.uri.fsPath));
    if (!workspaceFolder) continue;

    // Record direct children during the existing ancestry walk. An expansion only visits its own entries.
    let current = path.dirname(uri.fsPath);
    let newChild: string | undefined;
    let direct = true;
    while (true) {
      const key = normalizeFsPath(current);
      let summary = summaries.get(key);
      const created = !summary;
      if (!summary) {
        summary = { total: 0, recent: 0, stale: 0, files: [], directories: [] };
        summaries.set(key, summary);
      }
      if (direct) summary.files.push(uri);
      if (newChild) summary.directories.push(newChild);
      summary.total++;
      if (recent) summary.recent++;
      if (stale) summary.stale++;
      const parent = path.dirname(current);
      if (sameFsPath(current, workspaceFolder.uri.fsPath) || parent === current) break;
      direct = false;
      newChild = created ? current : undefined;
      current = parent;
    }
  }

  return summaries;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

async function forEachWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const item = items[nextIndex++];
      await worker(item);
    }
  });
  await Promise.all(workers);
}

function isSameOrDescendant(candidatePath: string, rootPath: string): boolean {
  const relative = path.relative(rootPath, candidatePath);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

function findWorkspaceFolderForPath(fsPath: string): vscode.WorkspaceFolder | null {
  const folders = vscode.workspace.workspaceFolders ?? [];
  return folders.find((folder) => isSameOrDescendant(fsPath, folder.uri.fsPath)) ?? null;
}

function readSortOrder(context: vscode.ExtensionContext): FileBrowserSortOrder {
  const stored = context.workspaceState.get<unknown>(SORT_STATE_KEY);
  return isFileBrowserSortOrder(stored) ? stored : DEFAULT_FILE_BROWSER_SORT_ORDER;
}

function readFilterMode(context: vscode.ExtensionContext): FileBrowserFilterMode {
  const stored = context.workspaceState.get<unknown>(FILTER_STATE_KEY);
  return isFileBrowserFilterMode(stored) ? stored : DEFAULT_FILE_BROWSER_FILTER_MODE;
}

function readPinnedPaths(context: vscode.ExtensionContext): string[] {
  const stored = context.workspaceState.get<unknown>(PINNED_STATE_KEY);
  return readStoredFsPaths(stored);
}

function readRecentPaths(context: vscode.ExtensionContext): string[] {
  const stored = context.workspaceState.get<unknown>(RECENT_STATE_KEY);
  return readStoredFsPaths(stored).slice(0, MAX_RECENT_FILES);
}

function readHiddenPaths(context: vscode.ExtensionContext): string[] {
  const stored = context.workspaceState.get<unknown>(HIDDEN_STATE_KEY);
  return readStoredFsPaths(stored);
}

function readFocusRootPath(context: vscode.ExtensionContext): string | null {
  const stored = context.workspaceState.get<unknown>(FOCUS_STATE_KEY);
  if (typeof stored !== 'string' || !stored.trim()) return null;
  return stored;
}

async function filterIgnoredUris(uris: vscode.Uri[]): Promise<vscode.Uri[]> {
  const matchersByRoot = new Map<string, Awaited<ReturnType<typeof loadSourceIgnoreMatcher>>>();
  const out: vscode.Uri[] = [];
  const seen = new Set<string>();
  for (const uri of uris) {
    const normalizedFsPath = normalizeFsPath(uri.fsPath);
    if (seen.has(normalizedFsPath)) continue;
    seen.add(normalizedFsPath);
    const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
    if (!workspaceFolder) {
      out.push(uri);
      continue;
    }
    const root = normalizeFsPath(workspaceFolder.uri.fsPath);
    let matcher = matchersByRoot.get(root);
    if (!matcher) {
      matcher = await loadSourceIgnoreMatcher(workspaceFolder);
      matchersByRoot.set(root, matcher);
    }
    const relativePath = path.relative(workspaceFolder.uri.fsPath, uri.fsPath).replace(/\\/g, '/');
    if (MPS_IGNORE_FILES.includes(relativePath)) {
      out.push(uri);
      continue;
    }
    if (!matcher.isIgnored(relativePath)) out.push(uri);
  }
  return out;
}

async function findSourceIgnoreFiles(): Promise<vscode.Uri[]> {
  const folders = vscode.workspace.workspaceFolders || [];
  const uris: vscode.Uri[] = [];
  await Promise.all(folders.map(async (workspaceFolder) => {
    const uri = vscode.Uri.file(path.join(workspaceFolder.uri.fsPath, MPS_IGNORE_FILE));
    try {
      await vscode.workspace.fs.stat(uri);
      uris.push(uri);
    } catch {
      // The file browser exposes .mpsignore when it exists; the command can create it on demand.
    }
  }));
  return uris;
}

function readStoredFsPaths(stored: unknown): string[] {
  if (!Array.isArray(stored)) return [];
  const fsPaths: string[] = [];
  for (const item of stored) {
    if (typeof item !== 'string' || !item.trim()) continue;
    if (fsPaths.some((storedPath) => sameFsPath(storedPath, item))) continue;
    fsPaths.push(item);
  }
  return fsPaths;
}

function sameStringArray(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((value, index) => sameFsPath(value, b[index]));
}

function sameExtensionArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
}

function sameFsPath(a: string, b: string): boolean {
  return normalizeFsPath(a) === normalizeFsPath(b);
}

function normalizeFsPath(fsPath: string): string {
  const normalized = path.normalize(fsPath);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isFileBrowserSortOrder(value: unknown): value is FileBrowserSortOrder {
  return (
    value === 'nameAsc' ||
    value === 'nameDesc' ||
    value === 'modifiedDesc' ||
    value === 'modifiedAsc' ||
    value === 'createdDesc' ||
    value === 'createdAsc' ||
    value === 'sizeDesc' ||
    value === 'sizeAsc' ||
    value === 'lengthDesc' ||
    value === 'lengthAsc'
  );
}

function isFileBrowserFilterMode(value: unknown): value is FileBrowserFilterMode {
  return (
    value === 'all' ||
    value === 'pinned' ||
    value === 'recent' ||
    value === 'stale' ||
    value === 'long' ||
    value === 'large'
  );
}

function extractFirstH1(source: string): string | undefined {
  let inFence = false;
  for (const matchLine of source.matchAll(/[^\r\n]+/g)) {
    const line = matchLine[0].trimEnd();
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const match = /^#(?!#)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;

    const title = match[1].replace(/\s+#+\s*$/, '').trim();
    if (!title) continue;
    // A substring retained in the index can otherwise keep the whole decoded file alive.
    return Buffer.from(title.length > 160 ? title.slice(0, 157) + '...' : title).toString('utf8');
  }
  return undefined;
}
