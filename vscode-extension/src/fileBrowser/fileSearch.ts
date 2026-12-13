import * as path from 'node:path';
import * as vscode from 'vscode';
import type { MarkdownFileBrowserProvider } from '../providers/markdownFileTreeProvider.js';
import { readAgentDocsLanguage } from '../utils/localization.js';

const limit = 100;
type Result = vscode.QuickPickItem & { uri: vscode.Uri };
const normalize = (s: string) => s.normalize('NFC').replace(/\\/g, '/').toLowerCase();

export function searchFiles(provider: MarkdownFileBrowserProvider): Promise<vscode.Uri | null> {
  const ko = readAgentDocsLanguage() === 'ko';
  const picker = vscode.window.createQuickPick<Result>();
  picker.placeholder = ko ? '파일 이름이나 폴더로 검색' : 'Search by file or folder name';
  picker.busy = true;
  return new Promise((resolve, reject) => {
    let closed = false;
    picker.onDidHide(() => {
      closed = true;
      picker.dispose();
      resolve(null);
    });
    picker.onDidAccept(() => {
      const item = picker.activeItems[0];
      if (!item || picker.busy) return;
      resolve(item.uri);
      picker.hide();
    });
    picker.show();
    provider.findVisibleFiles().then(uris => {
      if (closed) return;
      const multiple = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
      const entries = uris.map(uri => {
        const relative = vscode.workspace.asRelativePath(uri, multiple);
        return { uri, name: normalize(path.basename(uri.fsPath)), relative, key: normalize(relative) };
      });
      const sort = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
      entries.sort((a, b) => sort.compare(a.name, b.name) || sort.compare(a.key, b.key));
      const refresh = (query: string) => {
        const terms = normalize(query).split(/\s+/).filter(Boolean);
        // Count every match but only materialize the top results in the extension host.
        const groups: Result[][] = [[], [], [], []];
        let matches = 0;
        for (const { uri, relative, name, key } of entries) {
          if (!terms.every(term => key.includes(term))) continue;
          matches++;
          const rank = terms.some(t => t === name || t === name.slice(0, name.lastIndexOf('.'))) ? 0
            : terms.some(t => name.startsWith(t)) ? 1 : terms.some(t => name.includes(t)) ? 2 : 3;
          if (groups[rank].length >= limit) continue;
          groups[rank].push({ uri, label: path.basename(uri.fsPath), description: path.dirname(relative), alwaysShow: true });
        }
        picker.items = groups.flat().slice(0, limit);
        const count = matches > limit ? limit + ' / ' + matches.toLocaleString() : matches.toLocaleString();
        picker.title = (ko ? '파일 검색' : 'Find file') + '  ·  ' + count + '  ·  ' + provider.getExtensionDescription();
      };
      picker.onDidChangeValue(refresh);
      refresh(picker.value);
      picker.busy = false;
    }).catch(error => {
      if (closed) return;
      reject(error);
      picker.hide();
    });
  });
}
