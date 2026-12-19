import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';

const EXT_ID = 'local-ai.cursor-local-ai-assistant';

suite('Local AI Assistant (real host)', () => {
  test('extension activates and exposes its API', async () => {
    const ext = vscode.extensions.getExtension(EXT_ID);
    assert.ok(ext, 'extension not found');
    const api = await ext!.activate();
    assert.ok(ext!.isActive);
    assert.ok(api.sqry && api.agent && api.providers);
  });

  test('all contributed commands are registered', async () => {
    const pkg = vscode.extensions.getExtension(EXT_ID)!.packageJSON;
    const all = await vscode.commands.getCommands(true);
    for (const c of pkg.contributes.commands) assert.ok(all.includes(c.command), `missing ${c.command}`);
  });

  test('defaults: local mode on, Ollama + qwen3:4b', () => {
    const c = vscode.workspace.getConfiguration('localAI');
    assert.strictEqual(c.get('localMode'), true);
    assert.strictEqual(c.get('provider'), 'ollama');
    assert.strictEqual(c.get('ollama.model'), 'qwen3:4b');
  });

  test('opening the repository indexes it automatically (requires SQRY_BIN)', async function () {
    if (!process.env.SQRY_BIN) return this.skip();
    const ws = process.env.LAI_E2E_WORKSPACE!;
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && !fs.existsSync(path.join(ws, '.sqry', 'graph'))) await new Promise((r) => setTimeout(r, 500));
    assert.ok(fs.existsSync(path.join(ws, '.sqry', 'graph')), 'index was not created automatically');
  });

  test('chat view opens', async () => {
    await vscode.commands.executeCommand('workbench.view.extension.localAI');
  });
});
