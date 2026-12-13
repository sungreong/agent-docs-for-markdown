import * as vscode from 'vscode';

type SourceGraphModule = typeof import('./sourceGraph.js');
let modulePromise: Promise<SourceGraphModule> | null = null;
let loadedModule: SourceGraphModule | null = null;

function loadSourceGraphModule(): Promise<SourceGraphModule> {
  if (!modulePromise) {
    modulePromise = import('./sourceGraph.js')
      .then((module) => {
        loadedModule = module;
        return module;
      })
      .catch((error) => {
        modulePromise = null;
        throw error;
      });
  }
  return modulePromise;
}

export function registerSourceGraphCommands(context: vscode.ExtensionContext): void {
  const commands = [
    'markdownAgentDocs.openSourceGraph',
    'markdownAgentDocs.focusSourceGraph',
    'markdownAgentDocs.initializeSourceGraphWorkspace',
    'markdownAgentDocs.updateSourceGraph',
    'markdownAgentDocs.searchSourceGraph',
    'markdownAgentDocs.openSourceGraphAudit',
    'markdownAgentDocs.openSourceIgnoreFile',
  ];
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      'markdownAgentDocsSourceGraphLauncher',
      {
        async resolveWebviewView(webviewView) {
          try {
            const module = await loadSourceGraphModule();
            module.resolveSourceGraphLauncher(context, webviewView);
          } catch (error) {
            void vscode.window.showErrorMessage(`Agent Docs Source Graph could not load: ${String(error)}`);
          }
        },
      },
      { webviewOptions: { retainContextWhenHidden: false } },
    ),
    ...commands.map((command) => vscode.commands.registerCommand(command, async (commandArg?: unknown) => {
      try {
        const module = await loadSourceGraphModule();
        await module.runSourceGraphAction(context, command, commandArg);
      } catch (error) {
        void vscode.window.showErrorMessage(`Agent Docs Source Graph could not load: ${String(error)}`);
      }
    })),
    { dispose: () => loadedModule?.disposeSourceGraphResources() },
  );
}
