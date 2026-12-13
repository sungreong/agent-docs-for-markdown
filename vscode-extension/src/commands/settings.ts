import * as vscode from 'vscode';
import { readAgentDocsLanguage } from '../utils/localization.js';

export async function showSettings(): Promise<void> {
  const ko = readAgentDocsLanguage() === 'ko';
  const config = vscode.workspace.getConfiguration('markdownAgentDocs');
  const value = (key: string) => config.get<boolean>(key, true) ? (ko ? '켜짐' : 'On') : (ko ? '꺼짐' : 'Off');
  const update = (key: string, next: string | boolean) => config.update(key, next,
    config.inspect(key)?.workspaceValue === undefined ? vscode.ConfigurationTarget.Global : vscode.ConfigurationTarget.Workspace);
  const modes = [
    { label: ko ? '연속 보기' : 'Continuous', mode: 'stack' },
    { label: ko ? '슬라이드' : 'Slides', mode: 'slides' },
    { label: ko ? '자동' : 'Automatic', mode: 'auto' },
  ];
  const browser = 'markdownAgentDocsFileBrowser.';
  const items = [
    { label: ko ? '미리보기 방식' : 'Preview layout', description: modes.find(m => m.mode === config.get('preferredViewMode', 'stack'))?.label, id: 'preferredViewMode' },
    { label: ko ? '저장 시 새로 고침' : 'Refresh on save', description: value('autoOnSave'), id: 'autoOnSave' },
    { label: ko ? '저장 시 커서 위치 동기화' : 'Sync cursor on save', description: value('cursorSyncOnSave'), id: 'cursorSyncOnSave' },
    { label: ko ? '파일 정렬' : 'Sort files', id: browser + 'sort' },
    { label: ko ? '파일 필터' : 'Filter files', id: browser + 'filter' },
    { label: ko ? '추가 확장자' : 'Extra file extensions', id: browser + 'configureExtensions' },
    { label: ko ? '숨긴 항목 관리' : 'Manage hidden items', id: browser + 'manageHidden' },
    { label: ko ? '그래프 유휴 설정' : 'Graph idle settings', id: 'graph' },
    { label: ko ? '모든 설정 열기' : 'All settings', id: 'all' },
  ];
  const choice = await vscode.window.showQuickPick(items, { title: ko ? 'Agent Docs 설정' : 'Agent Docs Settings', matchOnDescription: true });
  if (!choice) return;
  const key = choice.id;
  if (key === 'preferredViewMode') {
    const selected = await vscode.window.showQuickPick(modes, { title: ko ? '다음 미리보기부터 적용' : 'Layout for the next preview' });
    if (selected) await update(key, selected.mode);
  } else if (key === 'cursorSyncOnSave' || key === 'autoOnSave') {
    await update(key, !config.get<boolean>(key, true));
  } else if (key === 'all' || key === 'graph') {
    await vscode.commands.executeCommand('workbench.action.openSettings', '@ext:datanewbie-labs.markdown-agent-docs' + (key === 'graph' ? ' sourceGraphIdle' : ''));
  } else {
    await vscode.commands.executeCommand(key);
  }
}
