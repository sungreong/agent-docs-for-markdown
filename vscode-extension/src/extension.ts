import { readAgentDocsLanguage } from './utils/localization.js';
import * as vscode from 'vscode';
import * as cp from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { registerSourceGraphCommands } from './commands/sourceGraphRegistration.js';
import {
  type MarkdownFileBrowserController,
  registerMarkdownFileBrowser,
} from './fileBrowser/registerMarkdownFileBrowser.js';
import {
  getUriFromCommandArg,
  isHtmlFileUri,
  isMarkdownFile,
  isMarkdownFileUri,
  isMarkdownPath,
  isPreviewableFileUri,
} from './utils/markdownFiles.js';
import { assertFileExists, delay, errorToMessage, fileExists } from './utils/runtime.js';
import { renderErrorHtml, setPanelStatus } from './webview/statusHtml.js';

type PreviewReason = 'open' | 'refresh' | 'save';

interface ExtensionConfig {
  autoOnSave: boolean;
  cursorSyncOnSave: boolean;
  nodePath: string;
  cliScriptPath: string;
  preferredViewMode: 'auto' | 'slides' | 'stack';
  extraArgs: string[];
  stripEmailDisclaimer: boolean;
}

interface AppearanceOptions {
  appearance: 'default' | 'clean' | 'flat' | 'reader' | 'print';
  appearanceBackground: 'default' | 'plain' | 'transparent';
  appearanceRadius: 'default' | 'soft' | 'none';
  appearanceFrame: 'default' | 'lines' | 'none';
  viewerChrome: 'full' | 'minimal' | 'hidden';
}

interface PreviewSession {
  panel: vscode.WebviewPanel;
  key: string;
  tempOutputPath: string | null;
  lastSyncedSectionId: string | null;
  isBridgeReady: boolean;
  pendingSyncSectionId: string | null;
  outlineCollapsed: boolean;
  isDisposed: boolean;
}

interface RenderOutput {
  html: string;
  workspaceFolder: vscode.WorkspaceFolder | null;
  outputPath: string;
  inputDir: string;
}

interface RunCliRendererOptions {
  outputPath?: string;
  forceStandalone?: boolean;
  exportTarget?: ExportTarget;
}

type ExportTarget = 'standalone' | 'blog-embed' | 'fragment';

interface ParsedSection {
  id?: unknown;
  line?: unknown;
}

interface PreviewWebviewMessage {
  type?: unknown;
  collapsed?: unknown;
  appearance?: unknown;
  appearanceBackground?: unknown;
  appearanceRadius?: unknown;
  appearanceFrame?: unknown;
  viewerChrome?: unknown;
  href?: unknown;
  rawHref?: unknown;
  text?: unknown;
  title?: unknown;
}

type ParseMarkdownDocumentFn = (source: string) => { sections?: ParsedSection[] };
type TemplateBuilderCommandFn = (context: vscode.ExtensionContext) => Promise<void>;
type DownloadSkillFolderCommandFn = (context: vscode.ExtensionContext) => Promise<void>;
type InjectPreviewEnhancementsFn = (
  html: string,
  options: {
    preferredViewMode: ExtensionConfig['preferredViewMode'];
    appearance: AppearanceOptions;
    outlineCollapsed: boolean;
    language: string;
  },
) => string;

const sessions = new Map<string, PreviewSession>();
const pendingSaves = new Map<string, Promise<void>>();
const renderQueue = new Map<string, Promise<void>>();
const parserCache = new Map<string, ParseMarkdownDocumentFn>();
let templateBuilderCommandPromise: Promise<TemplateBuilderCommandFn> | null = null;
let downloadSkillFolderCommandPromise: Promise<DownloadSkillFolderCommandFn> | null = null;
let injectPreviewEnhancementsPromise: Promise<InjectPreviewEnhancementsFn> | null = null;
const cursorLineCache = new Map<string, number>();
const cliPromptDismissedUntil = new Map<string, number>();
let lastPreviewKey: string | null = null;
let extensionInstallPath = '';
let extensionContextRef: vscode.ExtensionContext | null = null;
let fileBrowserController: MarkdownFileBrowserController | null = null;
let lastBrowserKey: string | null = null; // tracks the panel opened via file browser
let outputChannel: vscode.OutputChannel | null = null;
const outlineStateKeyPrefix = 'markdownAgentDocs:outlineCollapsed:';
const appearanceStateKey = 'markdownAgentDocs:appearance';
const autoOnSaveContextKey = 'markdownAgentDocs.autoOnSaveEnabled';
const defaultAppearanceOptions: AppearanceOptions = {
  appearance: 'default',
  appearanceBackground: 'default',
  appearanceRadius: 'default',
  appearanceFrame: 'default',
  viewerChrome: 'full',
};
const dynamicImportModule = new Function('modulePath', 'return import(modulePath);') as (
  modulePath: string,
) => Promise<Record<string, unknown>>;
export function activate(context: vscode.ExtensionContext) {
  extensionInstallPath = context.extensionPath;
  extensionContextRef = context;
  context.subscriptions.push(
    vscode.commands.registerCommand('markdownAgentDocs.openSettings', async () => {
      const { showSettings } = await import('./commands/settings.js');
      await showSettings();
    }),
    vscode.commands.registerCommand('markdownAgentDocs.findInPreview', async () => {
      const session = [...sessions.values()].find(s => s.panel.active);
      if (session) await session.panel.webview.postMessage({ type: 'mps-find' });
    }),
  );
  void updateAutoOnSaveContext();
  context.subscriptions.push(
    vscode.window.registerUriHandler({
      async handleUri(uri: vscode.Uri) {
        const route = uri.path.replace(/^\/+/, '').toLowerCase();
        if (route === 'sourcegraph' || route === 'source-graph' || route === 'graph') {
          await vscode.commands.executeCommand('markdownAgentDocs.openSourceGraph');
        }
      },
    }),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand('markdownAgentDocs.open', async () => {
      const document = await resolveTargetDocument();
      if (!document) return;
      await queuePreview(document, 'open');
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('markdownAgentDocs.refresh', async () => {
      await refreshCurrentPreview();
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('markdownAgentDocs.openSourceEditor', async (commandArg?: unknown) => {
      await openPreviewSourceEditor(commandArg);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('markdownAgentDocs.enableAutoOnSave', async () => {
      await setAutoOnSave(true);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('markdownAgentDocs.disableAutoOnSave', async () => {
      await setAutoOnSave(false);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('markdownAgentDocs.transformMarkdownToHtml', async (commandArg?: unknown) => {
      await transformMarkdownToHtml(commandArg);
    }),
  );

  context.subscriptions.push(
    vscode.window.onDidChangeTextEditorSelection((event) => {
      cacheCursorLineFromEditor(event.textEditor);
    }),
  );

  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      cacheCursorLineFromEditor(editor || null);
    }),
  );

  context.subscriptions.push(
    vscode.workspace.onDidCloseTextDocument((document) => {
      cursorLineCache.delete(document.uri.toString());
    }),
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('markdownAgentDocs.autoOnSave')) {
        void updateAutoOnSaveContext();
      }
    }),
  );

  context.subscriptions.push(
    vscode.workspace.onWillSaveTextDocument((event) => {
      const document = event.document;
      if (!isMarkdownFile(document)) return;
      captureCursorLineForDocument(document);
    }),
  );

  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument((document) => {
      if (!sessions.has(document.uri.toString())) return;
      const config = readConfig();
      if (!config.autoOnSave) return;
      if (isMarkdownFile(document)) {
        captureCursorLineForDocument(document);
        void queuePreview(document, 'save');
        return;
      }
      if (isHtmlFileUri(document.uri) && sessions.has(document.uri.toString())) {
        void previewHtmlFile(document.uri, false);
      }
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('markdownAgentDocs.openTemplateBuilder', async () => {
      const command = await loadTemplateBuilderCommand();
      await command(context);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('markdownAgentDocs.downloadSkillFolder', async () => {
      const command = await loadDownloadSkillFolderCommand();
      await command(context);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('markdownAgentDocs.diagnoseEnvironment', async () => {
      await diagnoseEnvironment();
    }),
  );

  registerSourceGraphCommands(context);

  fileBrowserController = registerMarkdownFileBrowser(context, {
    openInEditor: openUriInTextEditor,
    resolveMarkdownUri: resolveMarkdownUriFromCommandArg,
    resolvePreviewUri: resolvePreviewUriFromCommandArg,
    openInViewer: openFileInBrowserPanel,
    openInNewPanel: openFileInNewPanel,
  });
}

export function deactivate() {
  for (const session of sessions.values()) {
    void cleanupTempFile(session.tempOutputPath);
    session.panel.dispose();
  }
  sessions.clear();
  extensionContextRef = null;
  fileBrowserController = null;
  lastBrowserKey = null;
  outputChannel = null;
}

function ensureOutputChannel(): vscode.OutputChannel {
  if (!outputChannel) {
    outputChannel = vscode.window.createOutputChannel('Agent Docs for Markdown');
    extensionContextRef?.subscriptions.push(outputChannel);
  }
  return outputChannel;
}

function loadTemplateBuilderCommand(): Promise<TemplateBuilderCommandFn> {
  templateBuilderCommandPromise ??= importExtensionCommandModule(
    path.join('dist', 'commands', 'templateBuilder.js'),
    'openTemplateBuilderCommand',
  );
  return templateBuilderCommandPromise;
}

function loadDownloadSkillFolderCommand(): Promise<DownloadSkillFolderCommandFn> {
  downloadSkillFolderCommandPromise ??= importExtensionCommandModule(
    path.join('dist', 'commands', 'exportSkillFolder.js'),
    'downloadSkillFolderCommand',
  );
  return downloadSkillFolderCommandPromise;
}

function loadInjectPreviewEnhancements(): Promise<InjectPreviewEnhancementsFn> {
  injectPreviewEnhancementsPromise ??= importExtensionCommandModule(
    path.join('dist', 'webview', 'previewEnhancements.js'),
    'injectPreviewEnhancements',
  );
  return injectPreviewEnhancementsPromise;
}

async function importExtensionCommandModule<T extends (...args: never[]) => unknown>(
  relativePath: string,
  exportName: string,
): Promise<T> {
  const moduleUrl = pathToFileURL(path.join(extensionInstallPath, relativePath)).href;
  const moduleNs = await dynamicImportModule(moduleUrl);
  const command = moduleNs[exportName];
  if (typeof command !== 'function') {
    throw new Error(`Extension module ${relativePath} does not export ${exportName}.`);
  }
  return command as T;
}

function readConfig(): ExtensionConfig {
  const config = vscode.workspace.getConfiguration('markdownAgentDocs');
  const autoOnSave = config.get<boolean>('autoOnSave', true);
  const cursorSyncOnSave = config.get<boolean>('cursorSyncOnSave', true);
  const nodePath = String(config.get<string>('nodePath', 'node') || 'node').trim() || 'node';
  const cliScriptPath =
    String(config.get<string>('cliScriptPath', 'scripts/md-to-html.mjs') || 'scripts/md-to-html.mjs').trim() ||
    'scripts/md-to-html.mjs';
  const rawExtraArgs = config.get<unknown>('extraArgs', ['--standalone']);
  const extraArgs = Array.isArray(rawExtraArgs)
    ? rawExtraArgs.filter((item): item is string => typeof item === 'string')
    : ['--standalone'];
  const rawPreferredViewMode = String(config.get<string>('preferredViewMode', 'stack') || 'stack').trim().toLowerCase();
  const preferredViewMode: 'auto' | 'slides' | 'stack' =
    rawPreferredViewMode === 'slides' || rawPreferredViewMode === 'stack' ? rawPreferredViewMode : 'auto';
  const stripEmailDisclaimer = config.get<boolean>('stripEmailDisclaimer', false);
  return { autoOnSave, cursorSyncOnSave, nodePath, cliScriptPath, preferredViewMode, extraArgs, stripEmailDisclaimer };
}

async function setAutoOnSave(enabled: boolean): Promise<void> {
  const config = vscode.workspace.getConfiguration('markdownAgentDocs');
  const inspected = config.inspect<boolean>('autoOnSave');
  const target =
    inspected?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
  await config.update('autoOnSave', enabled, target);
  await updateAutoOnSaveContext();
  await openPreferredViewForCurrentMarkdown(enabled);
  void vscode.window.showInformationMessage(`Agent Docs auto refresh on save: ${enabled ? 'On' : 'Off'}`);
}

async function updateAutoOnSaveContext(): Promise<void> {
  await vscode.commands.executeCommand('setContext', autoOnSaveContextKey, readConfig().autoOnSave);
}

async function transformMarkdownToHtml(commandArg?: unknown): Promise<void> {
  let sourceUri: vscode.Uri;
  let skipSaveDialog = false;
  const explorerUri = getUriFromCommandArg(commandArg);

  if (explorerUri && isMarkdownFileUri(explorerUri)) {
    sourceUri = explorerUri;
    skipSaveDialog = true;
  } else {
    const sourceDocument = vscode.window.activeTextEditor?.document;
    if (!sourceDocument || !isMarkdownFile(sourceDocument)) {
      void vscode.window.showErrorMessage('Open the markdown file you want to transform, then run the command again.');
      return;
    }
    sourceUri = sourceDocument.uri;
    if (sourceUri.scheme !== 'file') {
      void vscode.window.showErrorMessage('Only local markdown files can be transformed.');
      return;
    }
    if (sourceDocument.isDirty) {
      const saved = await sourceDocument.save();
      if (!saved) {
        void vscode.window.showErrorMessage('Please save the markdown file before transforming.');
        return;
      }
    }
  }

  const exportTarget = await pickHtmlExportTarget();
  if (!exportTarget) return;

  let outputUri: vscode.Uri;
  if (skipSaveDialog) {
    outputUri = vscode.Uri.file(buildDefaultStyledHtmlPath(sourceUri.fsPath, exportTarget));
  } else {
    const picked = await vscode.window.showSaveDialog({
      title: `Save ${getExportTargetLabel(exportTarget)}`,
      saveLabel: 'Transform',
      defaultUri: vscode.Uri.file(buildDefaultStyledHtmlPath(sourceUri.fsPath, exportTarget)),
      filters: {
        HTML: ['html'],
      },
    });
    if (!picked) return;
    if (picked.scheme !== 'file') {
      void vscode.window.showErrorMessage('Output must be a local file path.');
      return;
    }
    outputUri = picked;
  }

  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'Agent Docs: Transforming markdown to styled HTML...',
      },
      async () => {
        await runCliRendererForPath(sourceUri.fsPath, {
          outputPath: outputUri.fsPath,
          forceStandalone: exportTarget === 'standalone',
          exportTarget,
        });
      },
    );
  } catch (error) {
    void vscode.window.showErrorMessage(`Markdown transform failed: ${errorToMessage(error)}`);
    return;
  }

  void vscode.window
    .showInformationMessage(
      `${getExportTargetLabel(exportTarget)} generated: ${outputUri.fsPath}. ${getExportTargetNextAction(exportTarget)}`,
      'Open File',
    )
    .then((choice) => {
      if (choice === 'Open File') {
        void openUriInTextEditor(outputUri);
      }
    });
}

async function pickHtmlExportTarget(): Promise<ExportTarget | null> {
  const picked = await vscode.window.showQuickPick(
    [
      {
        label: 'Complete HTML File',
        description: 'Best for opening locally, sharing as a file, or archiving the finished document',
        detail: 'Includes the full viewer with Style, Outline, Slide/Stack, and zoom controls.',
        target: 'standalone' as ExportTarget,
      },
      {
        label: 'Blog Paste HTML',
        description: 'Best for pasting into Tistory, WordPress, Velog, or an existing article editor',
        detail: 'Uses scoped CSS and removes fixed viewer chrome so it fits inside another page.',
        target: 'blog-embed' as ExportTarget,
      },
      {
        label: 'Content Fragment',
        description: 'Best for inserting only the rendered document body into another system',
        detail: 'Outputs scoped document HTML without viewer controls or scripts.',
        target: 'fragment' as ExportTarget,
      },
    ],
    {
      title: 'What do you want to do with the exported HTML?',
      placeHolder: 'Choose by destination: file sharing, blog paste, or body-only integration.',
    },
  );
  return picked?.target ?? null;
}

function getExportTargetLabel(target: ExportTarget): string {
  if (target === 'blog-embed') return 'Blog Paste HTML';
  if (target === 'fragment') return 'Content Fragment HTML';
  return 'Complete HTML File';
}

function getExportTargetNextAction(target: ExportTarget): string {
  if (target === 'blog-embed') return 'Copy the generated body into your blog editor.';
  if (target === 'fragment') return 'Insert the fragment into your host page or publishing pipeline.';
  return 'Open it in a browser or share the file directly.';
}

function buildDefaultStyledHtmlPath(inputPath: string, exportTarget: ExportTarget = 'standalone'): string {
  const inputDir = path.dirname(inputPath);
  const inputBaseName = path.basename(inputPath, path.extname(inputPath));
  const suffix = exportTarget === 'blog-embed' ? 'blog-embed' : exportTarget === 'fragment' ? 'fragment' : 'styled';
  return path.join(inputDir, `${inputBaseName}.${suffix}.html`);
}

async function resolveMarkdownUriFromCommandArg(commandArg: unknown): Promise<vscode.Uri | null> {
  const commandUri = getUriFromCommandArg(commandArg);
  if (commandUri) {
    if (isMarkdownFileUri(commandUri)) return commandUri;
    void vscode.window.showErrorMessage('Select a local markdown file and try again.');
    return null;
  }

  const document = await resolveTargetDocument();
  return document?.uri ?? null;
}

async function resolvePreviewUriFromCommandArg(commandArg: unknown): Promise<vscode.Uri | null> {
  const commandUri = getUriFromCommandArg(commandArg);
  if (commandUri) {
    if (isPreviewableFileUri(commandUri)) return commandUri;
    if (commandUri.scheme === 'file') {
      void vscode.window.showErrorMessage('Select a local markdown or HTML file and try again.');
      return null;
    }
  }

  const active = vscode.window.activeTextEditor?.document;
  if (active && !active.isUntitled && isPreviewableFileUri(active.uri)) {
    return active.uri;
  }

  const activeTabUri = getActiveTabPreviewUri();
  if (activeTabUri) return activeTabUri;

  return resolvePreviewUriForCurrentContext();
}

async function openFileInBrowserPanel(uri: vscode.Uri): Promise<void> {
  if (isMarkdownFileUri(uri)) {
    await openMarkdownInBrowserPanel(uri);
    return;
  }
  if (isHtmlFileUri(uri)) {
    await openHtmlInBrowserPanel(uri);
    return;
  }
  void vscode.window.showErrorMessage('Select a local markdown or HTML file and try again.');
}

async function openFileInNewPanel(uri: vscode.Uri): Promise<void> {
  if (isMarkdownFileUri(uri)) {
    await openMarkdownInNewPanel(uri);
    return;
  }
  if (isHtmlFileUri(uri)) {
    await previewHtmlFile(uri, true);
    return;
  }
  void vscode.window.showErrorMessage('Select a local markdown or HTML file and try again.');
}

async function openMarkdownInBrowserPanel(uri: vscode.Uri): Promise<void> {
  const newKey = uri.toString();
  if (lastBrowserKey && lastBrowserKey !== newKey) {
    const previous = sessions.get(lastBrowserKey);
    if (previous) previous.panel.dispose();
  }
  lastBrowserKey = newKey;
  const document = await vscode.workspace.openTextDocument(uri);
  await queuePreview(document, 'open');
}

async function openHtmlInBrowserPanel(uri: vscode.Uri): Promise<void> {
  const newKey = uri.toString();
  if (lastBrowserKey && lastBrowserKey !== newKey) {
    const previous = sessions.get(lastBrowserKey);
    if (previous) previous.panel.dispose();
  }
  lastBrowserKey = newKey;
  await previewHtmlFile(uri, true);
}

async function openMarkdownInNewPanel(uri: vscode.Uri): Promise<void> {
  const document = await vscode.workspace.openTextDocument(uri);
  await queuePreview(document, 'open');
}

async function refreshCurrentPreview(): Promise<void> {
  const uri = await resolvePreviewUriForCurrentContext();
  if (!uri) return;

  if (isMarkdownFileUri(uri)) {
    const document = await vscode.workspace.openTextDocument(uri);
    await queuePreview(document, 'refresh');
    return;
  }

  if (isHtmlFileUri(uri)) {
    await previewHtmlFile(uri, true);
    return;
  }
}

async function resolvePreviewUriForCurrentContext(): Promise<vscode.Uri | null> {
  const active = vscode.window.activeTextEditor?.document;
  if (active && !active.isUntitled && isPreviewableFileUri(active.uri)) {
    return active.uri;
  }

  const activeTabUri = getActiveTabPreviewUri();
  if (activeTabUri) return activeTabUri;

  if (lastPreviewKey) {
    try {
      const uri = vscode.Uri.parse(lastPreviewKey);
      if (isPreviewableFileUri(uri)) return uri;
    } catch {
      // Ignore and fall through to markdown source resolution.
    }
  }

  const document = await resolveTargetDocument();
  return document?.uri ?? null;
}

async function resolveTargetDocument(): Promise<vscode.TextDocument | null> {
  const sourceDocument = await openMarkdownSourceEditor(undefined, false);
  if (sourceDocument) return sourceDocument;

  void vscode.window.showErrorMessage('Open a markdown file and try again.');
  return null;
}

async function openPreviewSourceEditor(commandArg?: unknown): Promise<vscode.TextDocument | null> {
  const commandUri = getUriFromCommandArg(commandArg);
  if (commandUri) {
    if (isPreviewableFileUri(commandUri)) return openPreviewUriInEditor(commandUri);
    if (commandUri.scheme === 'file') {
      void vscode.window.showErrorMessage('Select a local markdown or HTML file and try again.');
      return null;
    }
  }

  const active = vscode.window.activeTextEditor?.document;
  if (active && !active.isUntitled && isPreviewableFileUri(active.uri)) {
    return openPreviewUriInEditor(active.uri);
  }

  const activeTabUri = getActiveTabPreviewUri();
  if (activeTabUri) return openPreviewUriInEditor(activeTabUri);

  if (lastPreviewKey) {
    try {
      const uri = vscode.Uri.parse(lastPreviewKey);
      if (isPreviewableFileUri(uri)) return openPreviewUriInEditor(uri);
    } catch {
      // Ignore and fall through to the markdown-specific source lookup.
    }
  }

  return openMarkdownSourceEditor(undefined, true);
}

async function openMarkdownSourceEditor(commandArg?: unknown, showError = true): Promise<vscode.TextDocument | null> {
  const commandUri = getUriFromCommandArg(commandArg);
  if (commandUri && isMarkdownFileUri(commandUri)) {
    return openMarkdownUriInEditor(commandUri);
  }

  const active = vscode.window.activeTextEditor?.document;
  if (active && isMarkdownFile(active)) {
    cacheCursorLineFromEditor(vscode.window.activeTextEditor || null);
    await vscode.window.showTextDocument(active, { preview: false, preserveFocus: false });
    return active;
  }

  const activeTabUri = getActiveTabMarkdownUri();
  if (activeTabUri) {
    return openMarkdownUriInEditor(activeTabUri);
  }

  await revealBuiltinMarkdownSource();

  const revealed = vscode.window.activeTextEditor?.document;
  if (revealed && isMarkdownFile(revealed)) {
    cacheCursorLineFromEditor(vscode.window.activeTextEditor || null);
    return revealed;
  }

  if (lastPreviewKey) {
    try {
      const uri = vscode.Uri.parse(lastPreviewKey);
      if (isMarkdownFileUri(uri)) {
        return openMarkdownUriInEditor(uri);
      }
    } catch {
      // Ignore and fall through to message.
    }
  }

  if (showError) {
    void vscode.window.showErrorMessage('Open a markdown file and try again.');
  }
  return null;
}

async function openPreferredViewForCurrentMarkdown(viewerFirst: boolean): Promise<void> {
  const active = vscode.window.activeTextEditor?.document;
  if (active && isMarkdownFile(active)) {
    if (viewerFirst) {
      await queuePreview(active, 'open');
    } else {
      await openMarkdownUriInEditor(active.uri);
    }
    return;
  }

  if (!viewerFirst) {
    await openMarkdownSourceEditor(undefined, false);
    return;
  }

  const sourceDocument = await openMarkdownSourceEditor(undefined, false);
  if (sourceDocument) {
    await queuePreview(sourceDocument, 'open');
  }
}

async function openUriInTextEditor(uri: vscode.Uri): Promise<void> {
  const document = await vscode.workspace.openTextDocument(uri);
  const editor = await vscode.window.showTextDocument(document, { preview: false, preserveFocus: false });
  if (isMarkdownFile(document)) {
    cacheCursorLineFromEditor(editor);
  }
}

async function openPreviewUriInEditor(uri: vscode.Uri): Promise<vscode.TextDocument | null> {
  if (!isPreviewableFileUri(uri)) return null;
  const document = await vscode.workspace.openTextDocument(uri);
  const editor = await vscode.window.showTextDocument(document, { preview: false, preserveFocus: false });
  if (isMarkdownFile(document)) {
    cacheCursorLineFromEditor(editor);
  }
  return document;
}

async function openMarkdownUriInEditor(uri: vscode.Uri): Promise<vscode.TextDocument | null> {
  const document = await vscode.workspace.openTextDocument(uri);
  if (!isMarkdownFile(document)) return null;
  const editor = await vscode.window.showTextDocument(document, { preview: false, preserveFocus: false });
  cacheCursorLineFromEditor(editor);
  return document;
}

function getActiveTabMarkdownUri(): vscode.Uri | null {
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  if (input instanceof vscode.TabInputText && isMarkdownFileUri(input.uri)) return input.uri;
  if (input instanceof vscode.TabInputTextDiff && isMarkdownFileUri(input.modified)) return input.modified;
  return null;
}

function getActiveTabPreviewUri(): vscode.Uri | null {
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  if (input instanceof vscode.TabInputText && isPreviewableFileUri(input.uri)) return input.uri;
  if (input instanceof vscode.TabInputTextDiff && isPreviewableFileUri(input.modified)) return input.modified;
  return null;
}

async function revealBuiltinMarkdownSource(): Promise<void> {
  try {
    await vscode.commands.executeCommand('markdown.showSource');
    await delay(50);
  } catch {
    // The command is only available when VS Code's built-in markdown preview is active.
  }
}

async function ensureSaved(document: vscode.TextDocument): Promise<boolean> {
  if (!document.isDirty) return true;
  const ok = await document.save();
  if (!ok) {
    void vscode.window.showErrorMessage('Please save the markdown file before opening preview.');
  }
  return ok;
}

function queuePreview(document: vscode.TextDocument, reason: PreviewReason): Promise<void> {
  const key = document.uri.toString();
  if (reason === 'save') {
    if (!sessions.has(key)) return Promise.resolve();
    const pending = pendingSaves.get(key);
    if (pending) return pending;
  }
  const previous = renderQueue.get(key) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      // While this render runs, retain only one follow-up save for this file.
      if (reason === 'save') pendingSaves.delete(key);
      await previewDocument(document, reason);
    })
    .finally(() => {
      if (renderQueue.get(key) === next) {
        renderQueue.delete(key);
      }
    });
  if (reason === 'save') pendingSaves.set(key, next);
  renderQueue.set(key, next);
  return next;
}

async function previewDocument(document: vscode.TextDocument, reason: PreviewReason): Promise<void> {
  if (!isMarkdownFile(document)) return;
  const config = readConfig();
  const key = document.uri.toString();
  if (reason === 'save' && !sessions.has(key)) return;
  if (reason !== 'save') {
    const saved = await ensureSaved(document);
    if (!saved) return;
  }
  const syncTargetSectionId = reason === 'save' ? await resolveCursorSectionIdForSave(document) : null;

  if (reason === 'save' && !sessions.has(key)) return;
  const session = ensureSessionForUri(document.uri, reason !== 'save');
  if (reason !== 'save' && !safeSetPanelStatus(session, `Rendering (${reason})...`)) return;

  try {
    const renderOutput = await runCliRenderer(document);
    if (!isSessionAlive(session)) {
      await cleanupTempFile(renderOutput.outputPath);
      return;
    }
    const roots = [
      ...(renderOutput.workspaceFolder ? [renderOutput.workspaceFolder.uri] : []),
      vscode.Uri.file(renderOutput.inputDir),
      vscode.Uri.file(path.dirname(renderOutput.outputPath)),
    ];
    if (!safeSetWebviewOptions(session, {
      enableScripts: true,
      localResourceRoots: roots,
    })) {
      await cleanupTempFile(renderOutput.outputPath);
      return;
    }

    const injectPreviewEnhancements = await loadInjectPreviewEnhancements();
    const html = injectPreviewEnhancements(
      rewriteLocalFileUris(renderOutput.html, session.panel.webview),
      {
        preferredViewMode: config.preferredViewMode,
        language: readAgentDocsLanguage(),
        outlineCollapsed: session.outlineCollapsed,
        appearance: loadAppearanceState(),
      },
    );
    // Reset per-render sync marker because replacing webview HTML resets scroll/state.
    session.lastSyncedSectionId = null;
    session.isBridgeReady = false;
    session.pendingSyncSectionId = null;
    if (!safeSetWebviewHtml(session, html, `MPS Preview: ${path.basename(document.uri.fsPath)}`)) {
      await cleanupTempFile(renderOutput.outputPath);
      return;
    }

    if (session.tempOutputPath && session.tempOutputPath !== renderOutput.outputPath) {
      await cleanupTempFile(session.tempOutputPath);
    }
    session.tempOutputPath = renderOutput.outputPath;
    lastPreviewKey = key;
    if (reason !== 'save') {
      fileBrowserController?.recordRecent(document.uri);
    }

    fileBrowserController?.reveal(document.uri);

    if (reason === 'save') {
      await syncPreviewToSection(session, syncTargetSectionId);
    }
  } catch (error) {
    if (!isSessionAlive(session) || isWebviewDisposedError(error)) return;
    const details = errorToMessage(error);
    safeSetWebviewHtml(session, renderErrorHtml(details));
    void vscode.window.showErrorMessage(`Agent Docs preview failed: ${details}`);
  }
}

async function previewHtmlFile(uri: vscode.Uri, reveal: boolean): Promise<void> {
  const config = readConfig();
  const key = uri.toString();
  const session = ensureSessionForUri(uri, reveal);
  if (!safeSetPanelStatus(session, 'Opening HTML...')) return;

  try {
    const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri) ?? null;
    const inputDir = path.dirname(uri.fsPath);
    const roots = [
      ...(workspaceFolder ? [workspaceFolder.uri] : []),
      vscode.Uri.file(inputDir),
    ];
    if (!safeSetWebviewOptions(session, {
      enableScripts: true,
      localResourceRoots: roots,
    })) return;

    const rawHtml = await fs.readFile(uri.fsPath, 'utf8');
    const htmlDocument = normalizeHtmlForWebview(rawHtml, path.basename(uri.fsPath));
    const injectPreviewEnhancements = await loadInjectPreviewEnhancements();
    const html = injectPreviewEnhancements(
      rewriteLocalFileUris(htmlDocument, session.panel.webview),
      {
        preferredViewMode: config.preferredViewMode,
        language: readAgentDocsLanguage(),
        outlineCollapsed: session.outlineCollapsed,
        appearance: loadAppearanceState(),
      },
    );

    session.lastSyncedSectionId = null;
    session.isBridgeReady = false;
    session.pendingSyncSectionId = null;
    if (!safeSetWebviewHtml(session, html, `MPS Preview: ${path.basename(uri.fsPath)}`)) return;
    lastPreviewKey = key;
    fileBrowserController?.recordRecent(uri);
    fileBrowserController?.reveal(uri);
  } catch (error) {
    if (!isSessionAlive(session) || isWebviewDisposedError(error)) return;
    const details = errorToMessage(error);
    safeSetWebviewHtml(session, renderErrorHtml(details));
    void vscode.window.showErrorMessage(`Agent Docs HTML preview failed: ${details}`);
  }
}

function ensureSessionForUri(uri: vscode.Uri, reveal: boolean): PreviewSession {
  const key = uri.toString();
  const existing = sessions.get(key);
  if (existing) {
    if (reveal) {
      existing.panel.reveal(vscode.ViewColumn.Beside, false);
    }
    return existing;
  }

  const panel = vscode.window.createWebviewPanel(
    'markdownAgentDocs',
    `MPS Preview: ${path.basename(uri.fsPath)}`,
    {
      viewColumn: vscode.ViewColumn.Beside,
      preserveFocus: !reveal,
    },
    {
      enableScripts: true,
      localResourceRoots: [],
    },
  );

  const session: PreviewSession = {
    panel,
    key,
    tempOutputPath: null,
    lastSyncedSectionId: null,
    isBridgeReady: false,
    pendingSyncSectionId: null,
    outlineCollapsed: loadOutlineCollapsedState(key),
    isDisposed: false,
  };
  sessions.set(key, session);

  panel.webview.onDidReceiveMessage((message: unknown) => {
    if (!message || typeof message !== 'object') return;
    const payload = message as PreviewWebviewMessage;
    if (payload.type === 'markdownAgentDocs.ready') {
      session.isBridgeReady = true;
      void flushPendingSync(session);
      return;
    }
    if (payload.type === 'markdownAgentDocs.openLink') {
      void handlePreviewLinkClick(session, payload);
      return;
    }
    if (payload.type === 'markdownAgentDocs.appearanceChanged') {
      void persistAppearanceState(normalizeAppearanceMessage(payload));
      return;
    }
    if (payload.type !== 'markdownAgentDocs.outlineStateChanged') return;
    if (typeof payload.collapsed !== 'boolean') return;
    session.outlineCollapsed = payload.collapsed;
    void persistOutlineCollapsedState(session.key, payload.collapsed);
  });

  panel.onDidChangeViewState((event) => {
    if (event.webviewPanel.active) {
      lastPreviewKey = key;
    }
  });

  panel.onDidDispose(() => {
    session.isDisposed = true;
    sessions.delete(key);
    void cleanupTempFile(session.tempOutputPath);
  });

  return session;
}

function isSessionAlive(session: PreviewSession): boolean {
  return !session.isDisposed && sessions.get(session.key) === session;
}

function isWebviewDisposedError(error: unknown): boolean {
  return errorToMessage(error).toLowerCase().includes('webview is disposed');
}

function safeSetPanelStatus(session: PreviewSession, message: string): boolean {
  if (!isSessionAlive(session)) return false;
  try {
    setPanelStatus(session.panel, message);
    return true;
  } catch (error) {
    if (isWebviewDisposedError(error)) {
      session.isDisposed = true;
      sessions.delete(session.key);
      return false;
    }
    throw error;
  }
}

function safeSetWebviewOptions(session: PreviewSession, options: vscode.WebviewOptions): boolean {
  if (!isSessionAlive(session)) return false;
  try {
    session.panel.webview.options = options;
    return true;
  } catch (error) {
    if (isWebviewDisposedError(error)) {
      session.isDisposed = true;
      sessions.delete(session.key);
      return false;
    }
    throw error;
  }
}

function safeSetWebviewHtml(session: PreviewSession, html: string, title?: string): boolean {
  if (!isSessionAlive(session)) return false;
  try {
    session.panel.webview.html = html;
    if (title) session.panel.title = title;
    return true;
  } catch (error) {
    if (isWebviewDisposedError(error)) {
      session.isDisposed = true;
      sessions.delete(session.key);
      return false;
    }
    throw error;
  }
}

function normalizeHtmlForWebview(rawHtml: string, title: string): string {
  if (/<html[\s>]/i.test(rawHtml)) return rawHtml;
  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="UTF-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1.0">',
    `  <title>${escapeHtmlAttribute(title)}</title>`,
    '</head>',
    '<body>',
    rawHtml,
    '</body>',
    '</html>',
  ].join('\n');
}

async function runCliRenderer(document: vscode.TextDocument): Promise<RenderOutput> {
  return runCliRendererForPath(document.uri.fsPath);
}

async function runCliRendererForPath(inputPath: string, options: RunCliRendererOptions = {}): Promise<RenderOutput> {
  const sourceUri = vscode.Uri.file(inputPath);
  const workspaceFolder = vscode.workspace.getWorkspaceFolder(sourceUri) ?? null;

  const config = readConfig();
  const inputDir = path.dirname(inputPath);

  let scriptPath: string;
  if (workspaceFolder) {
    const scriptCandidate = await resolveAvailableCliScriptPath(workspaceFolder, config.cliScriptPath);
    if (!scriptCandidate.exists) {
      const selectedScriptPath = await promptForCliScriptPath(workspaceFolder, scriptCandidate.path);
      if (!selectedScriptPath) {
        throw new Error(
          `CLI script was not found at "${scriptCandidate.path}". Set "markdownAgentDocs.cliScriptPath" to a valid relative or absolute path.`,
        );
      }
      scriptPath = selectedScriptPath;
    } else {
      scriptPath = scriptCandidate.path;
    }
  } else {
    // Outside workspace: use bundled script or absolute path from config
    const rawScript = (config.cliScriptPath || '').trim();
    if (rawScript && path.isAbsolute(rawScript) && (await fileExists(rawScript))) {
      scriptPath = rawScript;
    } else {
      const bundled = resolveBundledCliScriptPath();
      if (!bundled || !(await fileExists(bundled))) {
        throw new Error(
          'No CLI script found. Set "markdownAgentDocs.cliScriptPath" to an absolute path to use preview outside a workspace.',
        );
      }
      scriptPath = bundled;
    }
  }

  let outputPath: string;
  if (options.outputPath) {
    outputPath = path.resolve(options.outputPath);
  } else {
    const tempDir = path.join(os.tmpdir(), 'markdown-agent-docs');
    await fs.mkdir(tempDir, { recursive: true });
    const safeBaseName = path
      .basename(inputPath, path.extname(inputPath))
      .replace(/[^a-zA-Z0-9._-]+/g, '_');
    outputPath = path.join(tempDir, `${safeBaseName}-${Date.now()}.html`);
  }

  const cwd = workspaceFolder ? workspaceFolder.uri.fsPath : inputDir;
  const extraArgs = normalizeRendererExtraArgs(config.extraArgs, Boolean(options.forceStandalone));
  if (config.stripEmailDisclaimer && !extraArgs.includes('--strip-email-disclaimer')) {
    extraArgs.push('--strip-email-disclaimer');
  }
  if (options.exportTarget && options.exportTarget !== 'standalone') {
    removeOptionWithValue(extraArgs, '--export-target');
    extraArgs.push('--export-target', options.exportTarget);
  }
  extraArgs.push(...buildAppearanceCliArgs(loadAppearanceState()));
  const args = [scriptPath, inputPath, '--out', outputPath, '--base-dir', inputDir, ...extraArgs];
  await spawnProcess(config.nodePath, args, cwd);

  const html = await fs.readFile(outputPath, 'utf8');
  return { html, workspaceFolder, outputPath, inputDir };
}

function normalizeRendererExtraArgs(extraArgs: string[], forceStandalone: boolean): string[] {
  if (!forceStandalone) return [...extraArgs];

  const normalized = extraArgs.filter((arg) => arg !== '--no-standalone');
  if (!normalized.includes('--standalone')) {
    normalized.push('--standalone');
  }
  return normalized;
}

function removeOptionWithValue(args: string[], optionName: string): void {
  for (let index = args.length - 1; index >= 0; index -= 1) {
    if (args[index] !== optionName) continue;
    args.splice(index, index + 1 < args.length ? 2 : 1);
  }
}

function resolveCliScriptPath(workspaceFolder: vscode.WorkspaceFolder, rawValue: string): string {
  const workspaceRoot = workspaceFolder.uri.fsPath;
  const value = (rawValue || '').trim() || 'scripts/md-to-html.mjs';
  const withWorkspaceVar = value.replace(/\$\{workspaceFolder\}/g, workspaceRoot);
  if (path.isAbsolute(withWorkspaceVar)) {
    return path.normalize(withWorkspaceVar);
  }
  return path.join(workspaceRoot, withWorkspaceVar);
}

function isDefaultCliScriptPath(rawValue: string): boolean {
  return ((rawValue || '').trim() || 'scripts/md-to-html.mjs') === 'scripts/md-to-html.mjs';
}

function resolveBundledCliScriptPath(): string | null {
  if (!extensionInstallPath) return null;
  return path.join(extensionInstallPath, 'scripts', 'md-to-html.mjs');
}

function resolveBundledParserEnginePath(): string | null {
  if (!extensionInstallPath) return null;
  return path.join(extensionInstallPath, 'public', 'core', 'engine.js');
}

async function handlePreviewLinkClick(session: PreviewSession, payload: PreviewWebviewMessage): Promise<void> {
  const rawHref = readRawMessageString(payload.rawHref) || readRawMessageString(payload.href);
  if (!rawHref || rawHref.startsWith('#')) return;

  const text = normalizeMessageString(payload.text) || normalizeMessageString(payload.title) || rawHref;
  const resolved = resolvePreviewLink(session, rawHref);
  if (!resolved) {
    void vscode.window.showWarningMessage(`Unable to resolve link: ${rawHref}`, 'Copy Link').then((choice) => {
      if (choice === 'Copy Link') void vscode.env.clipboard.writeText(rawHref);
    });
    return;
  }

  if (resolved.kind === 'external') {
    if (isHttpUri(resolved.uri)) {
      const choice = await vscode.window.showInformationMessage(
        `Open web link "${text}"? ${resolved.uri.toString()}`,
        'Open in VS Code',
        'Open External',
        'Copy Link',
        'Cancel',
      );
      if (choice === 'Open in VS Code') {
        await openWebLinkInsideVsCode(resolved.uri);
      } else if (choice === 'Open External') {
        await vscode.env.openExternal(resolved.uri);
      } else if (choice === 'Copy Link') {
        await vscode.env.clipboard.writeText(resolved.uri.toString());
      }
      return;
    }

    const choice = await vscode.window.showInformationMessage(
      `Open external link "${text}"? ${resolved.uri.toString()}`,
      'Open',
      'Copy Link',
      'Cancel',
    );
    if (choice === 'Open') {
      await vscode.env.openExternal(resolved.uri);
    } else if (choice === 'Copy Link') {
      await vscode.env.clipboard.writeText(resolved.uri.toString());
    }
    return;
  }

  const exists = await fileExists(resolved.uri.fsPath);
  if (!exists) {
    const choice = await vscode.window.showWarningMessage(
      `Linked file was not found: ${resolved.uri.fsPath}`,
      'Copy Path',
      'Cancel',
    );
    if (choice === 'Copy Path') await vscode.env.clipboard.writeText(resolved.uri.fsPath);
    return;
  }

  const fileName = path.basename(resolved.uri.fsPath);
  if (resolved.isMarkdown) {
    const choice = await vscode.window.showInformationMessage(
      `Open markdown link "${fileName}"?`,
      'Open Preview',
      'Open Editor',
      'Copy Path',
      'Cancel',
    );
    if (choice === 'Open Preview') {
      const document = await vscode.workspace.openTextDocument(resolved.uri);
      await queuePreview(document, 'open');
    } else if (choice === 'Open Editor') {
      await vscode.window.showTextDocument(resolved.uri, { preview: false });
    } else if (choice === 'Copy Path') {
      await vscode.env.clipboard.writeText(resolved.uri.fsPath);
    }
    return;
  }

  const choice = await vscode.window.showInformationMessage(
    `Open file link "${fileName}"?`,
    'Open',
    'Copy Path',
    'Cancel',
  );
  if (choice === 'Open') {
    await vscode.commands.executeCommand('vscode.open', resolved.uri);
  } else if (choice === 'Copy Path') {
    await vscode.env.clipboard.writeText(resolved.uri.fsPath);
  }
}

function isHttpUri(uri: vscode.Uri): boolean {
  return uri.scheme === 'http' || uri.scheme === 'https';
}

async function openWebLinkInsideVsCode(uri: vscode.Uri): Promise<void> {
  try {
    await vscode.commands.executeCommand('simpleBrowser.show', uri.toString());
  } catch {
    await vscode.commands.executeCommand('vscode.open', uri);
  }
}

function normalizeMessageString(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function readRawMessageString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

type PreviewLinkResolution =
  | { kind: 'external'; uri: vscode.Uri }
  | { kind: 'local'; uri: vscode.Uri; isMarkdown: boolean };

function resolvePreviewLink(session: PreviewSession, rawHref: string): PreviewLinkResolution | null {
  const href = rawHref.trim();
  if (!href || href.startsWith('#')) return null;
  if (href.startsWith('//')) {
    return { kind: 'external', uri: vscode.Uri.parse(`https:${href}`) };
  }

  const localPart = stripQueryAndFragment(href);
  if (/^[a-zA-Z]:[\\/]/.test(localPart) || localPart.startsWith('\\\\')) {
    const decodedPath = decodeHrefPath(localPart).replace(/\//g, path.sep);
    const resolvedPath = path.normalize(decodedPath);
    return {
      kind: 'local',
      uri: vscode.Uri.file(resolvedPath),
      isMarkdown: isMarkdownPath(resolvedPath),
    };
  }

  const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(href);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme === 'http' || scheme === 'https' || scheme === 'mailto') {
      return { kind: 'external', uri: vscode.Uri.parse(href) };
    }
    if (scheme === 'file') {
      const uri = vscode.Uri.parse(href);
      return { kind: 'local', uri, isMarkdown: isMarkdownPath(uri.fsPath) };
    }
    return { kind: 'external', uri: vscode.Uri.parse(href) };
  }

  const sourceUri = getSessionFileUri(session);
  if (!sourceUri) return null;

  if (!localPart) return null;
  const decodedPath = decodeHrefPath(localPart).replace(/\//g, path.sep);
  const workspaceFolder = vscode.workspace.getWorkspaceFolder(sourceUri);
  let resolvedPath: string;
  if (path.isAbsolute(decodedPath)) {
    resolvedPath = path.normalize(decodedPath);
  } else if (localPart.startsWith('/') && workspaceFolder) {
    resolvedPath = path.join(workspaceFolder.uri.fsPath, decodedPath.replace(/^[/\\]+/, ''));
  } else {
    resolvedPath = path.resolve(path.dirname(sourceUri.fsPath), decodedPath);
  }
  return {
    kind: 'local',
    uri: vscode.Uri.file(resolvedPath),
    isMarkdown: isMarkdownPath(resolvedPath),
  };
}

function getSessionFileUri(session: PreviewSession): vscode.Uri | null {
  try {
    const uri = vscode.Uri.parse(session.key);
    return uri.scheme === 'file' ? uri : null;
  } catch {
    return null;
  }
}

function stripQueryAndFragment(href: string): string {
  const queryIndex = href.indexOf('?');
  const hashIndex = href.indexOf('#');
  const indexes = [queryIndex, hashIndex].filter((index) => index >= 0);
  const end = indexes.length ? Math.min(...indexes) : href.length;
  return href.slice(0, end);
}

function decodeHrefPath(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function resolveSkillsDirPath(workspaceFolder: vscode.WorkspaceFolder | null): string {
  const raw = String(vscode.workspace.getConfiguration('markdownAgentDocs').get<string>('skillsDir', 'claude_skills/skills') || '').trim();
  const value = raw || 'claude_skills/skills';
  const workspaceRoot = workspaceFolder?.uri.fsPath || process.cwd();
  const withWorkspaceVar = value.replace(/\$\{workspaceFolder\}/g, workspaceRoot);
  return path.isAbsolute(withWorkspaceVar) ? path.normalize(withWorkspaceVar) : path.join(workspaceRoot, withWorkspaceVar);
}

async function diagnoseEnvironment(): Promise<void> {
  const activeDocument = vscode.window.activeTextEditor?.document ?? null;
  const activeUri = activeDocument?.uri.scheme === 'file' ? activeDocument.uri : null;
  const workspaceFolder =
    activeUri ? vscode.workspace.getWorkspaceFolder(activeUri) ?? null : vscode.workspace.workspaceFolders?.[0] ?? null;
  const config = readConfig();
  const lines: string[] = [];
  const pushCheck = (label: string, ok: boolean, detail = '') => {
    lines.push(`${ok ? '[ok]' : '[warn]'} ${label}${detail ? `: ${detail}` : ''}`);
  };

  lines.push(`Agent Docs diagnostics`);
  lines.push(`Time: ${new Date().toISOString()}`);
  lines.push(`Extension: ${extensionInstallPath || '(unknown)'}`);
  lines.push(`Workspace: ${workspaceFolder?.uri.fsPath || '(none)'}`);
  lines.push(`Active document: ${activeDocument?.uri.fsPath || '(none)'}`);
  lines.push('');

  pushCheck('Active file is markdown', Boolean(activeDocument && isMarkdownFile(activeDocument)), activeDocument?.languageId || '');

  const bundledCli = resolveBundledCliScriptPath();
  const bundledEngine = resolveBundledParserEnginePath();
  const bundledBuilder = extensionInstallPath ? path.join(extensionInstallPath, 'public', 'template-builder-vscode.html') : '';
  pushCheck('Bundled CLI', Boolean(bundledCli && (await fileExists(bundledCli))), bundledCli || '(missing path)');
  pushCheck('Bundled engine', Boolean(bundledEngine && (await fileExists(bundledEngine))), bundledEngine || '(missing path)');
  pushCheck('Bundled Template Builder', Boolean(bundledBuilder && (await fileExists(bundledBuilder))), bundledBuilder || '(missing path)');

  if (workspaceFolder) {
    const cli = await resolveAvailableCliScriptPath(workspaceFolder, config.cliScriptPath);
    const skillsDir = resolveSkillsDirPath(workspaceFolder);
    pushCheck('Configured CLI script', cli.exists, cli.path);
    pushCheck('Configured skillsDir', await fileExists(skillsDir), skillsDir);
    if (cli.exists) {
      const cliSmoke = await runCliSmokeCheck(config.nodePath, cli.path, workspaceFolder.uri.fsPath);
      pushCheck('CLI smoke test', cliSmoke.ok, cliSmoke.detail || 'node script --help');
    }
  } else {
    pushCheck('Workspace folder', false, 'Open a folder for workspace-relative CLI and skills paths.');
  }

  const nodeCheck = await runVersionCheck(config.nodePath);
  pushCheck('Node executable', nodeCheck.ok, `${config.nodePath}${nodeCheck.detail ? ` (${nodeCheck.detail})` : ''}`);

  const channel = ensureOutputChannel();
  channel.clear();
  channel.appendLine(lines.join('\n'));
  channel.show(true);
  const warningCount = lines.filter((line) => line.startsWith('[warn]')).length;
  void vscode.window.showInformationMessage(
    warningCount ? `Agent Docs diagnostics completed with ${warningCount} warning(s).` : 'Agent Docs diagnostics passed.',
    'Show Output',
  ).then((choice) => {
    if (choice === 'Show Output') ensureOutputChannel().show(true);
  });
}

function runVersionCheck(command: string): Promise<{ ok: boolean; detail: string }> {
  return new Promise((resolve) => {
    const child = cp.spawn(command, ['--version'], {
      shell: false,
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (error) => {
      resolve({ ok: false, detail: error.message });
    });
    child.on('close', (code) => {
      const detail = (stdout || stderr).trim();
      resolve({ ok: code === 0, detail });
    });
  });
}

function runCliSmokeCheck(nodePath: string, cliPath: string, cwd: string): Promise<{ ok: boolean; detail: string }> {
  return new Promise((resolve) => {
    const child = cp.spawn(nodePath, [cliPath, '--help'], {
      cwd,
      shell: false,
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (error) => {
      resolve({ ok: false, detail: error.message });
    });
    child.on('close', (code) => {
      const detail = (stdout || stderr).trim().split('\n')[0] || `exit ${code}`;
      resolve({ ok: code === 0, detail });
    });
  });
}

async function resolveAvailableCliScriptPath(
  workspaceFolder: vscode.WorkspaceFolder,
  rawValue: string,
): Promise<{ path: string; exists: boolean }> {
  if (isDefaultCliScriptPath(rawValue)) {
    const bundled = resolveBundledCliScriptPath();
    if (bundled && (await fileExists(bundled))) {
      return { path: bundled, exists: true };
    }
  }

  const primary = resolveCliScriptPath(workspaceFolder, rawValue);
  if (await fileExists(primary)) {
    return { path: primary, exists: true };
  }

  return { path: primary, exists: false };
}

async function promptForCliScriptPath(
  workspaceFolder: vscode.WorkspaceFolder,
  expectedPath: string,
): Promise<string | null> {
  const workspaceKey = workspaceFolder.uri.toString();
  const now = Date.now();
  const dismissedUntil = cliPromptDismissedUntil.get(workspaceKey) ?? 0;
  if (dismissedUntil > now) return null;

  const choice = await vscode.window.showErrorMessage(
    `CLI script was not found at "${expectedPath}".`,
    'Select Script',
    'Not Now',
  );
  if (choice !== 'Select Script') {
    cliPromptDismissedUntil.set(workspaceKey, now + 60_000);
    return null;
  }

  const selected = await vscode.window.showOpenDialog({
    canSelectFiles: true,
    canSelectFolders: false,
    canSelectMany: false,
    defaultUri: workspaceFolder.uri,
    openLabel: 'Use md-to-html.mjs',
    filters: {
      JavaScript: ['mjs', 'js'],
      All: ['*'],
    },
  });
  if (!selected?.length) {
    cliPromptDismissedUntil.set(workspaceKey, Date.now() + 60_000);
    return null;
  }

  const selectedPath = selected[0].fsPath;
  const exists = await fileExists(selectedPath);
  if (!exists) {
    cliPromptDismissedUntil.set(workspaceKey, Date.now() + 60_000);
    return null;
  }

  await vscode.workspace
    .getConfiguration('markdownAgentDocs')
    .update('cliScriptPath', selectedPath, vscode.ConfigurationTarget.Global);
  void vscode.window.showInformationMessage(`Saved markdownAgentDocs.cliScriptPath: ${selectedPath}`);
  return selectedPath;
}

function spawnProcess(command: string, args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const channel = ensureOutputChannel();
    channel.appendLine(`[cli] cwd=${cwd}`);
    channel.appendLine(`[cli] ${command} ${args.map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg)).join(' ')}`);
    const child = cp.spawn(command, args, {
      cwd,
      shell: false,
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (error) => {
      channel.appendLine(`[cli:error] ${error.message}`);
      reject(error);
    });
    child.on('close', (code) => {
      if (code === 0) {
        if (stdout.trim()) channel.appendLine(stdout.trim());
        resolve();
        return;
      }
      const message = [stderr.trim(), stdout.trim()].filter(Boolean).join('\n');
      channel.appendLine(`[cli:exit ${code}] ${message}`);
      reject(new Error(message || `CLI exited with code ${code}`));
    });
  });
}

function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function rewriteLocalFileUris(html: string, webview: vscode.Webview): string {
  let converted = html.replace(/\b(src|href)=("([^"]*)"|'([^']*)')/gi, (full, attr, quoted, doubleQuoted, singleQuoted) => {
    const originalValue = String(doubleQuoted ?? singleQuoted ?? '').trim();
    if (!originalValue.toLowerCase().startsWith('file://')) return full;
    try {
      const fileUri = vscode.Uri.parse(originalValue);
      if (fileUri.scheme !== 'file') return full;
      const webviewUri = webview.asWebviewUri(fileUri).toString();
      const quote = String(quoted).startsWith("'") ? "'" : '"';
      if (String(attr).toLowerCase() === 'href') {
        return `${attr}=${quote}${webviewUri}${quote} data-md-studio-original-href=${quote}${escapeHtmlAttribute(originalValue)}${quote}`;
      }
      return `${attr}=${quote}${webviewUri}${quote}`;
    } catch {
      return full;
    }
  });

  converted = converted.replace(/url\((['"]?)(file:\/\/[^'")]+)\1\)/gi, (full, quote, fileValue) => {
    try {
      const fileUri = vscode.Uri.parse(fileValue);
      if (fileUri.scheme !== 'file') return full;
      const webviewUri = webview.asWebviewUri(fileUri).toString();
      return `url(${quote}${webviewUri}${quote})`;
    } catch {
      return full;
    }
  });

  return converted;
}

async function resolveCursorSectionIdForSave(document: vscode.TextDocument): Promise<string | null> {
  const config = readConfig();
  if (!config.cursorSyncOnSave) return null;

  const cursorLine = resolveBestCursorLine(document);
  if (!cursorLine) return null;

  const workspaceFolder = vscode.workspace.getWorkspaceFolder(document.uri) ?? null;
  const parseMarkdownDocument = await loadParseMarkdownParser(workspaceFolder);
  if (!parseMarkdownDocument) return null;

  let parsed: { sections?: ParsedSection[] };
  try {
    parsed = parseMarkdownDocument(document.getText());
  } catch (error) {
    console.warn('[markdownAgentDocs] parseMarkdownDocument failed:', error);
    return null;
  }

  const sections = Array.isArray(parsed?.sections) ? parsed.sections : [];
  if (!sections.length) return null;

  return findSectionIdAtOrBeforeLine(sections, cursorLine);
}

function getActiveEditorCursorLine(document: vscode.TextDocument): number | null {
  const activeEditor = vscode.window.activeTextEditor;
  if (!activeEditor) return null;
  if (activeEditor.document.uri.toString() !== document.uri.toString()) return null;
  return activeEditor.selection.active.line + 1;
}

function cacheCursorLineFromEditor(editor: vscode.TextEditor | null): void {
  if (!editor) return;
  const document = editor.document;
  if (!isMarkdownFile(document)) return;
  const line = editor.selection.active.line + 1;
  cursorLineCache.set(document.uri.toString(), line);
}

function captureCursorLineForDocument(document: vscode.TextDocument): void {
  const targetKey = document.uri.toString();
  const visibleEditor = vscode.window.visibleTextEditors.find(
    (editor) => editor.document.uri.toString() === targetKey,
  );
  if (!visibleEditor) return;
  cacheCursorLineFromEditor(visibleEditor);
}

function resolveBestCursorLine(document: vscode.TextDocument): number | null {
  const targetKey = document.uri.toString();
  const visibleEditor = vscode.window.visibleTextEditors.find(
    (editor) => editor.document.uri.toString() === targetKey,
  );
  if (visibleEditor) {
    const line = visibleEditor.selection.active.line + 1;
    cursorLineCache.set(targetKey, line);
    return line;
  }

  const cachedLine = cursorLineCache.get(targetKey) ?? null;
  if (cachedLine && Number.isFinite(cachedLine) && cachedLine > 0) {
    return cachedLine;
  }

  return getActiveEditorCursorLine(document);
}

async function loadParseMarkdownParser(workspaceFolder: vscode.WorkspaceFolder | null): Promise<ParseMarkdownDocumentFn | null> {
  let enginePath: string | null = null;
  if (workspaceFolder) {
    const workspaceEnginePath = path.join(workspaceFolder.uri.fsPath, 'public', 'core', 'engine.js');
    if (await fileExists(workspaceEnginePath)) {
      enginePath = workspaceEnginePath;
    }
  }
  if (!enginePath) {
    const bundledEnginePath = resolveBundledParserEnginePath();
    if (bundledEnginePath && (await fileExists(bundledEnginePath))) {
      enginePath = bundledEnginePath;
    }
  }
  if (!enginePath) return null;

  const cached = parserCache.get(enginePath);
  if (cached) return cached;

  try {
    const moduleUrl = pathToFileURL(enginePath).href;
    const moduleNs = await dynamicImportModule(moduleUrl);
    const parseMarkdownDocument = moduleNs.parseMarkdownDocument;
    if (typeof parseMarkdownDocument !== 'function') return null;
    const parser = parseMarkdownDocument as ParseMarkdownDocumentFn;
    parserCache.set(enginePath, parser);
    return parser;
  } catch (error) {
    console.warn('[markdownAgentDocs] unable to import parser module:', error);
    return null;
  }
}

function findSectionIdAtOrBeforeLine(sections: ParsedSection[], cursorLine: number): string | null {
  let lastId: string | null = null;
  for (const section of sections) {
    const sectionId = typeof section?.id === 'string' ? section.id : '';
    const sectionLine = Number(section?.line);
    if (!sectionId || !Number.isFinite(sectionLine)) continue;
    if (sectionLine <= cursorLine) {
      lastId = sectionId;
      continue;
    }
    break;
  }
  return lastId;
}

async function syncPreviewToSection(session: PreviewSession, sectionId: string | null): Promise<void> {
  if (!sectionId) return;
  if (session.lastSyncedSectionId === sectionId) return;
  session.pendingSyncSectionId = sectionId;
  await flushPendingSync(session);
}

async function flushPendingSync(session: PreviewSession): Promise<void> {
  if (!isSessionAlive(session)) return;
  const sectionId = session.pendingSyncSectionId;
  if (!sectionId) return;
  if (!session.isBridgeReady) return;

  const delivered = await postSyncMessageWithRetry(session.panel.webview, sectionId);
  if (!delivered) return;

  session.lastSyncedSectionId = sectionId;
  if (session.pendingSyncSectionId === sectionId) {
    session.pendingSyncSectionId = null;
  }
}

async function postSyncMessageWithRetry(webview: vscode.Webview, sectionId: string): Promise<boolean> {
  const payload = { type: 'markdownAgentDocs.syncSection', sectionId };
  const delays = [0, 120, 300];
  let delivered = false;

  for (const waitMs of delays) {
    if (waitMs > 0) {
      await delay(waitMs);
    }
    try {
      delivered = (await webview.postMessage(payload)) || delivered;
    } catch {
      // Continue retrying until the final attempt.
    }
  }

  return delivered;
}

function getOutlineStateKey(documentKey: string): string {
  return `${outlineStateKeyPrefix}${documentKey}`;
}

function loadOutlineCollapsedState(documentKey: string): boolean {
  if (!extensionContextRef) return false;
  return extensionContextRef.workspaceState.get<boolean>(getOutlineStateKey(documentKey), false);
}

async function persistOutlineCollapsedState(documentKey: string, collapsed: boolean): Promise<void> {
  if (!extensionContextRef) return;
  await extensionContextRef.workspaceState.update(getOutlineStateKey(documentKey), collapsed);
}

function loadAppearanceState(): AppearanceOptions {
  if (!extensionContextRef) return defaultAppearanceOptions;
  return normalizeAppearanceState(extensionContextRef.workspaceState.get<unknown>(appearanceStateKey));
}

async function persistAppearanceState(appearance: AppearanceOptions): Promise<void> {
  if (!extensionContextRef) return;
  await extensionContextRef.workspaceState.update(appearanceStateKey, appearance);
}

function normalizeAppearanceMessage(payload: PreviewWebviewMessage): AppearanceOptions {
  const nested = payload.appearance && typeof payload.appearance === 'object'
    ? (payload.appearance as Record<string, unknown>)
    : null;
  return normalizeAppearanceState({
    appearance: nested?.appearance ?? payload.appearance,
    appearanceBackground: nested?.appearanceBackground ?? payload.appearanceBackground,
    appearanceRadius: nested?.appearanceRadius ?? payload.appearanceRadius,
    appearanceFrame: nested?.appearanceFrame ?? payload.appearanceFrame,
    viewerChrome: nested?.viewerChrome ?? payload.viewerChrome,
  });
}

function normalizeAppearanceState(value: unknown): AppearanceOptions {
  const candidate = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  return {
    appearance: normalizeChoice(candidate.appearance, ['default', 'clean', 'flat', 'reader', 'print'], 'default'),
    appearanceBackground: normalizeChoice(candidate.appearanceBackground, ['default', 'plain', 'transparent'], 'default'),
    appearanceRadius: normalizeChoice(candidate.appearanceRadius, ['default', 'soft', 'none'], 'default'),
    appearanceFrame: normalizeChoice(candidate.appearanceFrame, ['default', 'lines', 'none'], 'default'),
    viewerChrome: normalizeChoice(candidate.viewerChrome, ['full', 'minimal', 'hidden'], 'full'),
  };
}

function normalizeChoice<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  const normalized = String(value ?? '').trim().toLowerCase();
  return allowed.includes(normalized as T) ? (normalized as T) : fallback;
}

function buildAppearanceCliArgs(appearance: AppearanceOptions): string[] {
  const args: string[] = [];
  if (appearance.appearance !== 'default') args.push('--appearance', appearance.appearance);
  if (appearance.appearanceBackground !== 'default') {
    args.push('--appearance-background', appearance.appearanceBackground);
  }
  if (appearance.appearanceRadius !== 'default') args.push('--appearance-radius', appearance.appearanceRadius);
  if (appearance.appearanceFrame !== 'default') args.push('--appearance-frame', appearance.appearanceFrame);
  if (appearance.viewerChrome !== 'full') args.push('--viewer-chrome', appearance.viewerChrome);
  return args;
}

async function cleanupTempFile(tempPath: string | null): Promise<void> {
  if (!tempPath) return;
  try {
    await fs.unlink(tempPath);
  } catch {
    // Ignore temp cleanup failures.
  }
}
