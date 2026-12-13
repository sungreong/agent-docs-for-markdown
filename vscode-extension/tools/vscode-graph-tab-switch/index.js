const fs = require('node:fs');
const cp = require('node:child_process');
const vscode = require('vscode');

exports.run = async () => {
  const output = process.env.MPS_TAB_SWITCH_OUTPUT;
  const marker = process.env.MPS_TAB_SWITCH_MARKER;
  const waitMs = Number(process.env.MPS_TAB_SWITCH_WAIT_MS || 15000);
  const fastSwitch = process.env.MPS_TAB_SWITCH_FAST === '1';
  await vscode.workspace.getConfiguration('markdownAgentDocs').update('sourceGraphIdleMinutes', 0, vscode.ConfigurationTarget.Global);
  await vscode.commands.executeCommand('markdownAgentDocsFileBrowser.refresh');
  const firstOpen = vscode.commands.executeCommand('markdownAgentDocs.openSourceGraph');
  if (fastSwitch) {
    for (let i = 0; i < 100 && !findGraphGroup(); i += 1) await delay(50);
  } else {
    await firstOpen;
    await delay(waitMs);
  }
  const graphGroup = findGraphGroup();
  if (!graphGroup) throw new Error('Graph tab not found');
  const opened = fastSwitch ? null : sample(marker);
  const file = vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, 'README.md');
  const doc = await vscode.workspace.openTextDocument(file);
  await vscode.window.showTextDocument(doc, { viewColumn: graphGroup.viewColumn, preview: false });
  await firstOpen;
  await delay(waitMs);
  const hidden = sample(marker);
  await vscode.commands.executeCommand('workbench.action.openEditorAtIndex1');
  await delay(waitMs);
  const revealed = sample(marker);
  const result = { waitMs, fastSwitch, opened, hidden, revealed };
  if (output) fs.writeFileSync(output, JSON.stringify(result, null, 2));
  if ((!fastSwitch && opened.graphTabs !== 1) || hidden.graphTabs !== 1 || revealed.graphTabs !== 1 || hidden.graphActive || !revealed.graphActive) throw new Error(`Graph tab lifecycle failed: ${JSON.stringify(result)}`);
};

function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function findGraphGroup() { return vscode.window.tabGroups.all.find((group) => group.tabs.some((tab) => tab.label === 'MPS Source Graph')); }

function sample(marker) {
  const command = '$items = Get-CimInstance Win32_Process -Filter "Name = \'Code.exe\'" | Where-Object { $_.CommandLine -like "*$env:MPS_TAB_SWITCH_MARKER*" } | Select-Object ProcessId,CommandLine,WorkingSetSize; $items | ConvertTo-Json -Compress';
  const output = marker ? cp.execFileSync('powershell.exe', ['-NoProfile', '-Command', command], { encoding: 'utf8' }).trim() : '';
  const parsed = output ? JSON.parse(output) : [];
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const renderers = rows.filter((row) => String(row.CommandLine).includes('--type=renderer'));
  const mib = (items) => Math.round(items.reduce((sum, row) => sum + Number(row.WorkingSetSize || 0), 0) / 1048576 * 10) / 10;
  return {
    graphTabs: vscode.window.tabGroups.all.flatMap((group) => group.tabs).filter((tab) => tab.label === 'MPS Source Graph').length,
    graphActive: vscode.window.tabGroups.all.some((group) => group.tabs.some((tab) => tab.label === 'MPS Source Graph' && tab.isActive)),
    processCount: rows.length,
    rendererCount: renderers.length,
    totalRssMiB: mib(rows),
    rendererRssMiB: mib(renderers),
    extensionHostRssMiB: Math.round(process.memoryUsage().rss / 1048576 * 10) / 10,
  };
}
