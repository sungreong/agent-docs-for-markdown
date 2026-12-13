const fs = require('node:fs');
const cp = require('node:child_process');
const path = require('node:path');
const vscode = require('vscode');

exports.run = async () => {
  const output = process.env.MPS_IDLE_TEST_OUTPUT;
  const idleMinutes = Number(process.env.MPS_IDLE_TEST_MINUTES ?? 0.1);
  const expectClose = process.env.MPS_IDLE_TEST_EXPECT_CLOSE !== '0';
  const observeMs = Number(process.env.MPS_IDLE_TEST_OBSERVE_MS ?? idleMinutes * 60_000 + 2000);
  const openWaitMs = Number(process.env.MPS_IDLE_TEST_OPEN_WAIT_MS || 1500);
  const postWaitMs = Number(process.env.MPS_IDLE_TEST_POST_WAIT_MS || 0);
  const tabs = () => vscode.window.tabGroups.all.flatMap((group) => group.tabs).filter((tab) => tab.label === 'MPS Source Graph');
  const configuration = vscode.workspace.getConfiguration('markdownAgentDocs');
  await configuration.update('sourceGraphIdleMinutes', idleMinutes, vscode.ConfigurationTarget.Global);
  await configuration.update('sourceGraphIdleAction', 'close', vscode.ConfigurationTarget.Global);
  await vscode.commands.executeCommand('markdownAgentDocsFileBrowser.refresh');
  const graphModuleLoadedBefore = isGraphModuleLoaded();
  const browserOnlyExtensionHostRssMiB = process.memoryUsage().rss / 1048576;

  const firstOpenStart = performance.now();
  await vscode.commands.executeCommand('markdownAgentDocs.openSourceGraph');
  const firstOpenCommandMs = Math.round(performance.now() - firstOpenStart);
  await delay(openWaitMs);
  const openTabs = tabs().length;
  const graphModuleLoadedAfter = isGraphModuleLoaded();
  const openExtensionHostRssMiB = process.memoryUsage().rss / 1048576;
  const openProcesses = collectCodeProcesses();
  await delay(observeMs);
  const idleTabs = tabs().length;
  const idleExtensionHostRssMiB = process.memoryUsage().rss / 1048576;
  const idleProcesses = collectCodeProcesses();
  let postIdle = null;
  if (postWaitMs > 0) {
    await delay(postWaitMs);
    postIdle = {
      tabs: tabs().length,
      extensionHostRssMiB: process.memoryUsage().rss / 1048576,
      processes: collectCodeProcesses(),
    };
  }
  let reopenCommandMs = null;
  let reopenedTabs = null;
  let reopenedExtensionHostRssMiB = null;
  let reopenedProcesses = null;
  if (expectClose) {
    const reopenStart = performance.now();
    await vscode.commands.executeCommand('markdownAgentDocs.openSourceGraph');
    reopenCommandMs = Math.round(performance.now() - reopenStart);
    await delay(1500);
    reopenedTabs = tabs().length;
    reopenedExtensionHostRssMiB = process.memoryUsage().rss / 1048576;
    reopenedProcesses = collectCodeProcesses();
  }

  const result = { idleMinutes, expectClose, observeMs, openWaitMs, postWaitMs, graphModuleLoadedBefore, graphModuleLoadedAfter, browserOnlyExtensionHostRssMiB, firstOpenCommandMs, reopenCommandMs, openTabs, idleTabs, reopenedTabs, openExtensionHostRssMiB, idleExtensionHostRssMiB, reopenedExtensionHostRssMiB, openProcesses, idleProcesses, postIdle, reopenedProcesses };
  if (output) fs.writeFileSync(output, JSON.stringify(result, null, 2));
  if (graphModuleLoadedBefore || !graphModuleLoadedAfter || openTabs !== 1 || idleTabs !== (expectClose ? 0 : 1) || (expectClose && reopenedTabs !== 1)) throw new Error(`Source Graph lazy load or idle close/reopen failed: ${JSON.stringify(result)}`);
};

function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function isGraphModuleLoaded() {
  return Object.keys(require.cache).some((file) => file.endsWith(path.join('dist', 'commands', 'sourceGraph.js')));
}

function collectCodeProcesses() {
  const marker = process.env.MPS_IDLE_TEST_MARKER;
  if (!marker) return null;
  const command = '$items = Get-CimInstance Win32_Process -Filter "Name = \'Code.exe\'" | Where-Object { $_.CommandLine -like "*$env:MPS_IDLE_TEST_MARKER*" } | Select-Object ProcessId,CommandLine,WorkingSetSize; $items | ConvertTo-Json -Compress';
  const output = cp.execFileSync('powershell.exe', ['-NoProfile', '-Command', command], { encoding: 'utf8' }).trim();
  const parsed = output ? JSON.parse(output) : [];
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const renderers = rows.filter((row) => String(row.CommandLine).includes('--type=renderer'));
  const mib = (list) => Math.round(list.reduce((sum, row) => sum + Number(row.WorkingSetSize || 0), 0) / 1048576 * 10) / 10;
  return { count: rows.length, rssMiB: mib(rows), rendererCount: renderers.length, rendererRssMiB: mib(renderers) };
}
