import * as vscode from 'vscode';
import * as path from 'node:path';
import {
  type MarkdownFileBrowserProvider,
  type FileBrowserFilterMode,
  type FileBrowserHiddenItem,
  type FileBrowserSortOrder,
} from '../providers/markdownFileTreeProvider.js';
import { MarkdownFileItem } from '../providers/markdownFileItem.js';
import { registerFolderFocusCommands } from '../commands/focusFolder.js';
import { isMarkdownFileUri, isPreviewableFileUri, normalizeFileExtension } from '../utils/markdownFiles.js';
import { pickLocalized, readAgentDocsLanguage, type AgentDocsLanguage } from '../utils/localization.js';

interface FileBrowserSortQuickPickItem extends vscode.QuickPickItem {
  order: FileBrowserSortOrder;
}

interface FileBrowserFilterQuickPickItem extends vscode.QuickPickItem {
  mode: FileBrowserFilterMode;
}

interface HiddenQuickPickItem extends vscode.QuickPickItem {
  action: 'clear' | 'unhide';
  fsPath?: string;
}

interface ExtraExtensionQuickPickItem extends vscode.QuickPickItem {
  action?: 'add' | 'clear';
  extension?: string;
}

export interface MarkdownFileBrowserController {
  recordRecent(resourceUri: vscode.Uri): void;
  reveal(resourceUri: vscode.Uri): void;
}

interface RegisterMarkdownFileBrowserOptions {
  openInEditor(uri: vscode.Uri): Promise<void>;
  openInViewer(uri: vscode.Uri): Promise<void>;
  openInNewPanel(uri: vscode.Uri): Promise<void>;
  resolveMarkdownUri(commandArg?: unknown): Promise<vscode.Uri | null>;
  resolvePreviewUri(commandArg?: unknown): Promise<vscode.Uri | null>;
}

function getFileBrowserSortItems(language: AgentDocsLanguage): readonly FileBrowserSortQuickPickItem[] {
  return [
    { label: pickLocalized(language, { en: 'Name A-Z', ko: '이름 A-Z' }), description: pickLocalized(language, { en: 'Folders/files by name', ko: '폴더/파일 이름순' }), order: 'nameAsc' },
    { label: pickLocalized(language, { en: 'Name Z-A', ko: '이름 Z-A' }), description: pickLocalized(language, { en: 'Folders/files by reverse name', ko: '폴더/파일 이름 역순' }), order: 'nameDesc' },
    { label: pickLocalized(language, { en: 'Recently modified', ko: '최근 수정' }), description: pickLocalized(language, { en: 'Newest edited documents first', ko: '방금 고친 문서 먼저' }), order: 'modifiedDesc' },
    { label: pickLocalized(language, { en: 'Least recently modified', ko: '오래 안 고침' }), description: pickLocalized(language, { en: 'Oldest edited documents first', ko: '오래된 수정 문서 먼저' }), order: 'modifiedAsc' },
    { label: pickLocalized(language, { en: 'Recently created', ko: '최근 생성' }), description: pickLocalized(language, { en: 'Newest created documents first', ko: '새로 만든 문서 먼저' }), order: 'createdDesc' },
    { label: pickLocalized(language, { en: 'Oldest created', ko: '오래된 생성' }), description: pickLocalized(language, { en: 'Oldest created documents first', ko: '오래전에 만든 문서 먼저' }), order: 'createdAsc' },
    { label: pickLocalized(language, { en: 'Largest files', ko: '큰 파일' }), description: pickLocalized(language, { en: 'Largest documents first', ko: '용량 큰 문서 먼저' }), order: 'sizeDesc' },
    { label: pickLocalized(language, { en: 'Smallest files', ko: '작은 파일' }), description: pickLocalized(language, { en: 'Smallest documents first', ko: '용량 작은 문서 먼저' }), order: 'sizeAsc' },
    { label: pickLocalized(language, { en: 'Longest documents', ko: '긴 문서' }), description: pickLocalized(language, { en: 'Most lines first', ko: '줄 수 많은 문서 먼저' }), order: 'lengthDesc' },
    { label: pickLocalized(language, { en: 'Shortest documents', ko: '짧은 문서' }), description: pickLocalized(language, { en: 'Fewest lines first', ko: '줄 수 적은 문서 먼저' }), order: 'lengthAsc' },
  ];
}

function getFileBrowserFilterItems(language: AgentDocsLanguage): readonly FileBrowserFilterQuickPickItem[] {
  return [
    { label: pickLocalized(language, { en: 'All', ko: '전체' }), description: pickLocalized(language, { en: 'Full folder tree', ko: '전체 폴더 트리' }), mode: 'all' },
    { label: pickLocalized(language, { en: 'Pinned', ko: '고정' }), description: pickLocalized(language, { en: 'Pinned documents only', ko: '고정 문서만' }), mode: 'pinned' },
    { label: pickLocalized(language, { en: 'Recent', ko: '최근' }), description: pickLocalized(language, { en: 'Recently opened documents', ko: '최근 열어본 문서' }), mode: 'recent' },
    { label: pickLocalized(language, { en: 'Stale', ko: '오래 안 고침' }), description: pickLocalized(language, { en: 'Not modified for 30+ days', ko: '30일 이상 미수정' }), mode: 'stale' },
    { label: pickLocalized(language, { en: 'Long documents', ko: '긴 문서' }), description: pickLocalized(language, { en: 'Top 20 by line count', ko: '줄 수 상위 20개' }), mode: 'long' },
    { label: pickLocalized(language, { en: 'Large files', ko: '큰 파일' }), description: pickLocalized(language, { en: 'Top 20 by file size', ko: '용량 상위 20개' }), mode: 'large' },
  ];
}

const suggestedExtraExtensions = [
  '.txt',
  '.json',
  '.html',
  '.css',
  '.js',
  '.ts',
  '.tsx',
  '.jsx',
  '.yaml',
  '.yml',
  '.csv',
  '.py',
  '.toml',
  '.xml',
];

export function registerMarkdownFileBrowser(
  context: vscode.ExtensionContext,
  options: RegisterMarkdownFileBrowserOptions,
): MarkdownFileBrowserController {
  // Register the view immediately, but keep the workspace index and its dependencies cold.
  let loaded: MarkdownFileBrowserProvider | undefined;
  const changed = new vscode.EventEmitter<MarkdownFileItem | undefined | null>();
  function getProvider(): MarkdownFileBrowserProvider {
    if (!loaded) {
      const { MarkdownFileBrowserProvider: Provider } = require('../providers/markdownFileTreeProvider.js') as typeof import('../providers/markdownFileTreeProvider.js');
      const provider = loaded = new Provider(context);
      context.subscriptions.push(provider.onDidChangeTreeData((item) => {
        updateDescription(treeView, provider);
        changed.fire(item);
      }));
      updateDescription(treeView, provider);
    }
    return loaded;
  }
  const treeView = vscode.window.createTreeView<MarkdownFileItem>('markdownAgentDocsFileBrowser', {
    treeDataProvider: {
      onDidChangeTreeData: changed.event,
      getTreeItem: (item) => item,
      getChildren: (item) => getProvider().getChildren(item),
      getParent: (item) => getProvider().getParent(item),
    },
    showCollapseAll: true,
  });
  context.subscriptions.push(treeView, changed, treeView.onDidChangeVisibility(({ visible }) => {
    if (visible) getProvider().setViewVisible(true);
    else loaded?.setViewVisible(false);
  }));
  if (treeView.visible) getProvider().setViewVisible(true);
  registerFolderFocusCommands(context, getProvider, {
    onDidChangeFocus: () => updateDescription(treeView, getProvider()),
  });

  context.subscriptions.push(
    vscode.commands.registerCommand('markdownAgentDocsFileBrowser.refresh', async () => {
      const provider = getProvider();
      await provider.refresh();
      updateDescription(treeView, provider);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('markdownAgentDocsFileBrowser.sort', async () => {
      const provider = getProvider();
      const language = readAgentDocsLanguage();
      const currentOrder = provider.getSortOrder();
      const picked = await vscode.window.showQuickPick(
        getFileBrowserSortItems(language).map((item) => ({
          ...item,
          description: item.order === currentOrder
            ? `${pickLocalized(language, { en: 'Current', ko: '현재' })} | ${item.description ?? ''}`
            : item.description,
        })),
        { placeHolder: pickLocalized(language, { en: 'Sort files by…', ko: '파일 정렬 기준 선택' }), matchOnDescription: true },
      );
      if (!picked) return;
      await provider.setSortOrder(picked.order);
      updateDescription(treeView, provider);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('markdownAgentDocsFileBrowser.filter', async () => {
      const provider = getProvider();
      const language = readAgentDocsLanguage();
      const currentMode = provider.getFilterMode();
      const picked = await vscode.window.showQuickPick(
        getFileBrowserFilterItems(language).map((item) => ({
          ...item,
          description: item.mode === currentMode
            ? `${pickLocalized(language, { en: 'Current', ko: '현재' })} | ${item.description ?? ''}`
            : item.description,
        })),
        { placeHolder: pickLocalized(language, { en: 'Filter files by…', ko: '표시할 파일 선택' }), matchOnDescription: true },
      );
      if (!picked) return;
      await provider.setFilterMode(picked.mode);
      updateDescription(treeView, provider);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('markdownAgentDocsFileBrowser.configureExtensions', async () => {
      const provider = getProvider();
      await configureExtraExtensions(provider, treeView);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('markdownAgentDocsFileBrowser.pinToTop', async (commandArg?: unknown) => {
      const provider = getProvider();
      const uri = getResourceUri(commandArg) ?? (await options.resolveMarkdownUri(commandArg));
      if (!uri) return;
      await provider.pinFile(uri);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('markdownAgentDocsFileBrowser.unpin', async (commandArg?: unknown) => {
      const provider = getProvider();
      const uri = getResourceUri(commandArg) ?? (await options.resolveMarkdownUri(commandArg));
      if (!uri) return;
      await provider.unpinFile(uri);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('markdownAgentDocsFileBrowser.openInEditor', async (commandArg?: unknown) => {
      const provider = getProvider();
      const uri = getResourceUri(commandArg) ?? (await pickBrowserFile(provider));
      if (!uri) return;
      await options.openInEditor(uri);
      void provider.recordRecentFile(uri);
      revealInTree(treeView, uri);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('markdownAgentDocs.openFileInViewer', async (commandArg?: unknown) => {
      const uri = getResourceUri(commandArg) ?? (await options.resolvePreviewUri(commandArg));
      if (!uri) return;
      try {
        await options.openInViewer(uri);
      } catch {
        await options.openInEditor(uri);
      }
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('markdownAgentDocs.openFileInNewPanel', async (commandArg?: unknown) => {
      const uri = getResourceUri(commandArg) ?? (await options.resolvePreviewUri(commandArg));
      if (!uri) return;
      await options.openInNewPanel(uri);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('markdownAgentDocsFileBrowser.copyPath', async (commandArg?: unknown) => {
      const uri = getResourceUri(commandArg) ?? (await options.resolveMarkdownUri(commandArg));
      if (!uri) return;
      await copyToClipboard(uri.fsPath, 'Path copied.');
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('markdownAgentDocsFileBrowser.copyRelativePath', async (commandArg?: unknown) => {
      const uri = getResourceUri(commandArg) ?? (await options.resolveMarkdownUri(commandArg));
      if (!uri) return;
      const includeWorkspaceName = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
      await copyToClipboard(vscode.workspace.asRelativePath(uri, includeWorkspaceName), 'Relative path copied.');
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('markdownAgentDocsFileBrowser.copyFileName', async (commandArg?: unknown) => {
      const uri = getResourceUri(commandArg) ?? (await options.resolveMarkdownUri(commandArg));
      if (!uri) return;
      await copyToClipboard(path.basename(uri.fsPath), 'Name copied.');
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('markdownAgentDocsFileBrowser.hideItem', async (commandArg?: unknown) => {
      const provider = getProvider();
      const uri = getResourceUri(commandArg) ?? (await options.resolveMarkdownUri(commandArg));
      if (!uri) return;
      await provider.hideItem(uri);
      updateDescription(treeView, provider);
      const language = readAgentDocsLanguage();
      void vscode.window.showInformationMessage(
        pickLocalized(language, { en: `Hidden from browser: ${formatRelativePath(uri)}`, ko: `숨김 처리했습니다: ${formatRelativePath(uri)}` }),
      );
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('markdownAgentDocsFileBrowser.addToSourceIgnore', async (commandArg?: unknown) => {
      const provider = getProvider();
      const uri = getResourceUri(commandArg) ?? treeView.selection[0]?.resourceUri ?? null;
      const language = readAgentDocsLanguage();
      if (!uri) {
        void vscode.window.showWarningMessage(
          pickLocalized(language, { en: 'Select a folder in Agent Docs File Browser first.', ko: '먼저 Agent Docs File Browser에서 폴더를 선택하세요.' }),
        );
        return;
      }
      const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
      if (!workspaceFolder || sameFsPath(uri.fsPath, workspaceFolder.uri.fsPath)) {
        void vscode.window.showWarningMessage(
          pickLocalized(language, { en: 'Only a workspace subfolder can be added to .mpsignore.', ko: '워크스페이스 하위 폴더만 .mpsignore에 추가할 수 있습니다.' }),
        );
        return;
      }
      try {
        const stat = await vscode.workspace.fs.stat(uri);
        if (!(stat.type & vscode.FileType.Directory)) {
          void vscode.window.showWarningMessage(
            pickLocalized(language, { en: 'Only folders can be added to .mpsignore from this menu.', ko: '이 메뉴에서는 폴더만 .mpsignore에 추가할 수 있습니다.' }),
          );
          return;
        }
        const relativePath = vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/').replace(/\/+$/, '');
        const pattern = `${relativePath}/**`;
        const { appendSourceIgnorePattern } = await import('../utils/sourceIgnore.js');
        const added = await appendSourceIgnorePattern(workspaceFolder, pattern);
        await provider.refresh();
        updateDescription(treeView, provider);
        await vscode.commands.executeCommand('markdownAgentDocs.updateSourceGraph');
        void vscode.window.showInformationMessage(
          pickLocalized(language, {
            en: added ? `Added to .mpsignore and refreshed Source Graph: ${pattern}` : `Already in .mpsignore; refreshed Source Graph: ${pattern}`,
            ko: added ? `.mpsignore에 추가하고 Source Graph를 갱신했습니다: ${pattern}` : `.mpsignore에 이미 있어 Source Graph를 갱신했습니다: ${pattern}`,
          }),
        );
      } catch (error) {
        void vscode.window.showErrorMessage(
          pickLocalized(language, {
            en: `Could not update .mpsignore: ${error instanceof Error ? error.message : String(error)}`,
            ko: `.mpsignore를 갱신하지 못했습니다: ${error instanceof Error ? error.message : String(error)}`,
          }),
        );
      }
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('markdownAgentDocsFileBrowser.delete', async (commandArg?: unknown) => {
      const provider = getProvider();
      const uri = getResourceUri(commandArg) ?? treeView.selection[0]?.resourceUri ?? null;
      if (!uri) {
        const language = readAgentDocsLanguage();
        void vscode.window.showWarningMessage(
          pickLocalized(language, { en: 'Select a file or folder in Agent Docs File Browser first.', ko: '먼저 Agent Docs File Browser에서 파일이나 폴더를 선택하세요.' }),
        );
        return;
      }
      await deleteBrowserItem(uri, provider, treeView);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('markdownAgentDocsFileBrowser.manageHidden', async () => {
      const provider = getProvider();
      await manageHiddenItems(provider, treeView);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('markdownAgentDocsFileBrowser.search', async () => {
      const provider = getProvider();
      const picked = await pickBrowserFile(provider);
      if (!picked) return;
      if (isPreviewableFileUri(picked)) {
        await options.openInViewer(picked);
      } else {
        await options.openInEditor(picked);
      }
      void provider.recordRecentFile(picked);
      revealInTree(treeView, picked);
    }),
  );

  return {
    recordRecent(resourceUri) {
      void getProvider().recordRecentFile(resourceUri);
    },
    reveal(resourceUri) {
      revealInTree(treeView, resourceUri);
    },
  };
}

async function deleteBrowserItem(
  uri: vscode.Uri,
  provider: MarkdownFileBrowserProvider,
  treeView: vscode.TreeView<MarkdownFileItem>,
): Promise<void> {
  const language = readAgentDocsLanguage();
  const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
  if (!workspaceFolder) {
    void vscode.window.showErrorMessage(
      pickLocalized(language, { en: 'Only workspace files and folders can be deleted from Agent Docs File Browser.', ko: 'Agent Docs File Browser에서는 워크스페이스 안의 파일과 폴더만 삭제할 수 있습니다.' }),
    );
    return;
  }
  if (sameFsPath(uri.fsPath, workspaceFolder.uri.fsPath)) {
    void vscode.window.showErrorMessage(
      pickLocalized(language, { en: 'The workspace root cannot be deleted from Agent Docs File Browser.', ko: 'Agent Docs File Browser에서는 워크스페이스 루트를 삭제할 수 없습니다.' }),
    );
    return;
  }

  let stat: vscode.FileStat;
  try {
    stat = await vscode.workspace.fs.stat(uri);
  } catch {
    await provider.refresh();
    updateDescription(treeView, provider);
    void vscode.window.showWarningMessage(
      pickLocalized(language, { en: `Already missing: ${formatRelativePath(uri)}`, ko: `이미 없습니다: ${formatRelativePath(uri)}` }),
    );
    return;
  }

  const isDirectory = Boolean(stat.type & vscode.FileType.Directory);
  const deleteLabel = pickLocalized(language, { en: 'Move to Trash', ko: '휴지통으로 이동' });
  const confirmed = await vscode.window.showWarningMessage(
    pickLocalized(language, {
      en: `Move ${isDirectory ? 'folder' : 'file'} to Trash?\n\n${formatRelativePath(uri)}`,
      ko: `${isDirectory ? '폴더' : '파일'}를 휴지통으로 이동할까요?\n\n${formatRelativePath(uri)}`,
    }),
    { modal: true },
    deleteLabel,
  );
  if (confirmed !== deleteLabel) return;

  await vscode.workspace.fs.delete(uri, { recursive: isDirectory, useTrash: true });
  await provider.refresh();
  updateDescription(treeView, provider);
  void vscode.window.showInformationMessage(
    pickLocalized(language, { en: `Moved to Trash: ${formatRelativePath(uri)}`, ko: `휴지통으로 이동했습니다: ${formatRelativePath(uri)}` }),
  );
}

function updateDescription(
  treeView: vscode.TreeView<MarkdownFileItem>,
  provider: MarkdownFileBrowserProvider,
): void {
  treeView.description = provider.getSortDescription();
}

async function manageHiddenItems(
  provider: MarkdownFileBrowserProvider,
  treeView: vscode.TreeView<MarkdownFileItem>,
): Promise<void> {
  const hiddenItems = provider.getHiddenItems();
  const language = readAgentDocsLanguage();
  if (!hiddenItems.length) {
    void vscode.window.showInformationMessage(pickLocalized(language, { en: 'No hidden files or folders.', ko: '숨긴 파일이나 폴더가 없습니다.' }));
    return;
  }

  const picked = await vscode.window.showQuickPick(buildHiddenQuickPickItems(hiddenItems, language), {
    placeHolder: pickLocalized(language, { en: 'Manage hidden files/folders...', ko: '숨긴 파일/폴더 관리...' }),
    matchOnDescription: true,
  });
  if (!picked) return;

  if (picked.action === 'clear') {
    const clearLabel = pickLocalized(language, { en: 'Clear', ko: '해제' });
    const confirmed = await vscode.window.showWarningMessage(
      pickLocalized(language, { en: 'Clear all hidden items?', ko: '숨김 목록을 모두 해제할까요?' }),
      { modal: true },
      clearLabel,
    );
    if (confirmed !== clearLabel) return;
    await provider.clearHiddenItems();
    updateDescription(treeView, provider);
    void vscode.window.showInformationMessage(pickLocalized(language, { en: 'Cleared all hidden items.', ko: '숨김 목록을 모두 해제했습니다.' }));
    return;
  }

  if (!picked.fsPath) return;
  await provider.unhideItem(picked.fsPath);
  updateDescription(treeView, provider);
  void vscode.window.showInformationMessage(
    pickLocalized(language, { en: `Shown again: ${formatRelativePath(vscode.Uri.file(picked.fsPath))}`, ko: `다시 표시합니다: ${formatRelativePath(vscode.Uri.file(picked.fsPath))}` }),
  );
}

function buildHiddenQuickPickItems(hiddenItems: FileBrowserHiddenItem[], language: AgentDocsLanguage): HiddenQuickPickItem[] {
  return [
    {
      label: pickLocalized(language, { en: '$(clear-all) Clear all hidden items', ko: '$(clear-all) 숨김 모두 해제' }),
      description: pickLocalized(language, { en: `${hiddenItems.length.toLocaleString()} items`, ko: `${hiddenItems.length.toLocaleString()}개` }),
      action: 'clear',
      alwaysShow: true,
    },
    ...hiddenItems.map((item) => ({
      label: item.label,
      description: item.description,
      detail: item.fsPath,
      action: 'unhide' as const,
      fsPath: item.fsPath,
    })),
  ];
}

async function configureExtraExtensions(
  provider: MarkdownFileBrowserProvider,
  treeView: vscode.TreeView<MarkdownFileItem>,
): Promise<void> {
  const current = provider.getExtraExtensions();
  const language = readAgentDocsLanguage();
  const candidateExtensions = [...current, ...suggestedExtraExtensions].filter(
    (extension, index, all) => all.indexOf(extension) === index,
  );
  const picked = await vscode.window.showQuickPick(
    [
      {
        label: pickLocalized(language, { en: '$(add) Add manually...', ko: '$(add) 직접 추가...' }),
        description: pickLocalized(language, { en: 'Example: txt, html, json', ko: '예: txt, html, json' }),
        action: 'add' as const,
        alwaysShow: true,
      },
      {
        label: pickLocalized(language, { en: '$(clear-all) Clear all extra extensions', ko: '$(clear-all) 추가 확장자 모두 해제' }),
        description: current.length ? current.join(', ') : pickLocalized(language, { en: 'No extra extensions configured', ko: '설정된 추가 확장자가 없습니다' }),
        action: 'clear' as const,
        alwaysShow: true,
      },
      ...candidateExtensions.map((extension) => ({
        label: extension,
        description: current.includes(extension)
          ? pickLocalized(language, { en: 'Currently visible', ko: '현재 표시 중' })
          : pickLocalized(language, { en: 'Click to show', ko: '클릭해서 표시' }),
        picked: current.includes(extension),
        extension,
      })),
    ] satisfies ExtraExtensionQuickPickItem[],
    {
      canPickMany: true,
      matchOnDescription: true,
      placeHolder: pickLocalized(language, {
        en: 'Choose extra extensions to show in Agent Docs File Browser. Markdown is always visible.',
        ko: 'Agent Docs File Browser에 추가로 보여줄 확장자를 선택하세요. Markdown은 항상 표시됩니다.',
      }),
    },
  );
  if (!picked) return;

  const selected = picked as ExtraExtensionQuickPickItem[];
  let nextExtensions = selected
    .map((item) => item.extension)
    .filter((extension): extension is string => Boolean(extension));

  if (selected.some((item) => item.action === 'clear')) {
    nextExtensions = [];
  }

  if (selected.some((item) => item.action === 'add')) {
    const input = await vscode.window.showInputBox({
      title: pickLocalized(language, { en: 'Add extra extension', ko: '추가 확장자 입력' }),
      prompt: pickLocalized(language, { en: 'A leading dot is optional. Example: txt, html, json', ko: '점은 있어도 없어도 됩니다. 예: txt, html, json' }),
      placeHolder: 'txt',
      validateInput(value) {
        return normalizeFileExtension(value)
          ? null
          : pickLocalized(language, { en: 'Use only letters, numbers, hyphens, or underscores.', ko: '영문/숫자/하이픈/언더스코어 확장자만 사용할 수 있습니다.' });
      },
    });
    const customExtension = normalizeFileExtension(input);
    if (customExtension && !nextExtensions.includes(customExtension)) {
      nextExtensions.push(customExtension);
    }
  }

  await provider.setExtraExtensions(nextExtensions);
  updateDescription(treeView, provider);
  const enabled = provider.getExtraExtensions();
  void vscode.window.showInformationMessage(
    enabled.length
      ? pickLocalized(language, { en: `Showing extra extensions: ${enabled.join(', ')}`, ko: `추가 확장자를 표시합니다: ${enabled.join(', ')}` })
      : pickLocalized(language, { en: 'Cleared extra extensions. Markdown files remain visible.', ko: '추가 확장자 표시를 해제했습니다. Markdown 파일은 계속 표시됩니다.' }),
  );
}

async function pickBrowserFile(provider: MarkdownFileBrowserProvider): Promise<vscode.Uri | null> {
  const { searchFiles } = await import('./fileSearch.js');
  return searchFiles(provider);
}

function revealInTree(treeView: vscode.TreeView<MarkdownFileItem>, uri: vscode.Uri): void {
  try {
    if (!treeView.visible) return;
    void Promise.resolve(treeView.reveal(new MarkdownFileItem(uri, false), { select: true, focus: false })).catch(() => undefined);
  } catch {
    // File may be outside the current tree view.
  }
}

async function copyToClipboard(value: string, message: string): Promise<void> {
  await vscode.env.clipboard.writeText(value);
  void vscode.window.showInformationMessage(message);
}

function getResourceUri(commandArg: unknown): vscode.Uri | null {
  if (commandArg instanceof vscode.Uri) return commandArg;
  if (!commandArg || typeof commandArg !== 'object') return null;
  const resourceUri = (commandArg as { resourceUri?: unknown }).resourceUri;
  return resourceUri instanceof vscode.Uri ? resourceUri : null;
}

function sameFsPath(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function formatRelativePath(uri: vscode.Uri): string {
  const includeWorkspaceName = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
  return vscode.workspace.asRelativePath(uri, includeWorkspaceName);
}
