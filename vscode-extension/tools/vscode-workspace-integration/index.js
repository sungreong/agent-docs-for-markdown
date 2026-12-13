const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const run = (id, ...args) => vscode.commands.executeCommand(id, ...args);
const tabs = () => vscode.window.tabGroups.all.flatMap(group => group.tabs.map(tab => tab.label));

// Run with a separate VS Code profile and a fixture containing README.md, guide.md, and a built graph.
exports.run = async () => {
  const output = process.env.MPS_WORKSPACE_TEST_OUTPUT;
  const log = entry => fs.appendFileSync(output, JSON.stringify(entry) + '\n');
  try {
    const extension = vscode.extensions.getExtension('datanewbie-labs.markdown-agent-docs');
    assert.ok(extension);
    await extension.activate();
    log({ version: extension.packageJSON.version, path: extension.extensionPath });
    const commands = await vscode.commands.getCommands(true);
    for (const id of ['markdownAgentDocs.findInPreview', 'markdownAgentDocs.openSettings', 'markdownAgentDocsFileBrowser.search']) {
      assert.ok(commands.includes(id), id);
    }
    await run('markdownAgentDocsFileBrowser.refresh');
    log('Browser refreshed');
    for (const id of ['markdownAgentDocs.openSettings', 'markdownAgentDocsFileBrowser.search']) {
      const operation = run(id);
      await delay(1100);
      await run('workbench.action.closeQuickOpen');
      await operation;
      log(id + ' opened and dismissed');
    }
    const file = path.join(vscode.workspace.workspaceFolders[0].uri.fsPath, 'README.md');
    await run('markdownAgentDocs.openFileInViewer', vscode.Uri.file(file));
    await delay(1500);
    log({ preview: tabs() });
    assert.ok(tabs().includes('MPS Preview: README.md'));
    await run('markdownAgentDocs.findInPreview');
    await run('markdownAgentDocs.openSourceGraph');
    await delay(2000);
    log({ graph: tabs() });
    assert.ok(tabs().includes('MPS Source Graph'));
    log('Passed');
  } catch (error) {
    log({ error: String(error.stack || error) });
    throw error;
  }
};
