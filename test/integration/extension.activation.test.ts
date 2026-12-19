import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import * as mock from '../helpers/vscodeMock';
import { hasSqry, SQRY_BIN, makeFixtureRepo, tmpDir, waitFor } from '../helpers/fixtureRepo';
import { activate, deactivate } from '../../src/extension';
import { MemorySecretStore } from '../../src/security/SecretManager';
import { VsCodeConfig } from '../../src/config/VsCodeConfig';
import { DEFAULT_CONFIG } from '../../src/config/Settings';
import pkg from '../../package.json';

function makeContext() {
  const subscriptions: Array<{ dispose(): void }> = [];
  const storage = tmpDir('lai-gs-');
  return {
    subscriptions, secrets: new MemorySecretStore(),
    globalStorageUri: mock.Uri.file(storage), extensionUri: mock.Uri.file(path.resolve(__dirname, '../..')),
    extension: { packageJSON: pkg }, globalState: { get: () => undefined, update: async () => {} },
  } as any;
}

let ctx: any;
beforeEach(() => {
  mock.commandsRegistry.clear(); mock.statusBarItems.length = 0; mock.outputChannels.length = 0; mock.registeredViewProviders.clear(); mock.configValues.clear();
  mock.mockState.isTrusted = true; mock.mockState.folders = [];
});
afterEach(() => { ctx?.subscriptions.forEach((s: any) => s.dispose()); ctx = undefined; deactivate(); });

describe('package.json ↔ code consistency', () => {
  it('every contributed command is registered on activation and every registered command is contributed', async () => {
    ctx = makeContext();
    await activate(ctx);
    const declared = pkg.contributes.commands.map((c) => c.command).sort();
    expect([...mock.commandsRegistry.keys()].sort()).toEqual(declared);
    for (const required of ['Open Chat', 'Index Repository', 'Reindex Repository', 'Check Sqry Status', 'Check Ollama Status', 'Select Model', 'Select Provider', 'Stop Agent']) {
      expect(pkg.contributes.commands.map((c) => c.title)).toContain(`Local AI: ${required}`);
    }
  });
  it('manifest declares the activity-bar container, chat view, and limited trust support', () => {
    expect(pkg.contributes.viewsContainers.activitybar[0]).toMatchObject({ id: 'localAI', title: 'Local AI Assistant' });
    expect(pkg.contributes.views.localAI[0]).toMatchObject({ id: 'localAI.chat', type: 'webview' });
    expect(pkg.capabilities.untrustedWorkspaces.supported).toBe('limited');
    expect(pkg.extensionKind).toEqual(['workspace']);
  });
  it('defaults declared in package.json equal the defaults used by the code (no drift)', () => {
    const props = pkg.contributes.configuration.properties as Record<string, { default: unknown }>;
    const fromManifest: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(props)) fromManifest[k.replace(/^localAI\./, '')] = v.default;
    // VS Code returns the manifest default when nothing is set: emulate that through the mock.
    for (const [k, v] of Object.entries(fromManifest)) mock.configValues.set(`localAI.${k}`, v);
    expect(new VsCodeConfig().get()).toEqual(DEFAULT_CONFIG);
    mock.configValues.clear();
    expect(new VsCodeConfig().get()).toEqual(DEFAULT_CONFIG); // and the code falls back to the same values with no settings at all
  });
  it('declares settings for everything the spec lists', () => {
    const keys = Object.keys(pkg.contributes.configuration.properties);
    for (const k of ['provider', 'localMode', 'ollama.endpoint', 'ollama.model', 'gemini.model', 'gemini.baseUrl', 'groq.model', 'groq.baseUrl', 'openrouter.model', 'openrouter.baseUrl', 'openai.model', 'anthropic.model', 'model.temperature', 'model.contextSize', 'context.maxTokens', 'index.exclude', 'agent.maxIterations', 'agent.commandTimeoutMs']) expect(keys).toContain(`localAI.${k}`);
    expect(keys.some((k) => /apikey/i.test(k))).toBe(false); // API keys never live in settings
  });
  it('clamps invalid user settings instead of passing them through', () => {
    mock.configValues.set('localAI.provider', 'bogus'); mock.configValues.set('localAI.model.temperature', 99); mock.configValues.set('localAI.agent.maxIterations', -5); mock.configValues.set('localAI.model.contextSize', 5);
    const c = new VsCodeConfig().get();
    expect(c.provider).toBe('ollama'); expect(c.model.temperature).toBe(2); expect(c.agent.maxIterations).toBe(1); expect(c.model.contextSize).toBe(2048);
  });
});

describe('Extension activation', () => {
  it('activates without a workspace: registers view, status bar and output channel; defaults to local Ollama + qwen3:4b', async () => {
    ctx = makeContext();
    const api = await activate(ctx);
    expect(mock.registeredViewProviders.has('localAI.chat')).toBe(true);
    expect(mock.statusBarItems).toHaveLength(1);
    expect(mock.outputChannels[0].name).toBe('Local AI Assistant');
    expect(mock.outputChannels[0].lines.join('\n')).toMatch(/Activating Local AI Assistant v0\.1\.0/);
    const cfg = new VsCodeConfig().get();
    expect(cfg).toMatchObject({ provider: 'ollama', localMode: true, ollama: { endpoint: 'http://localhost:11434', model: 'qwen3:4b' } });
    expect(api.providers.active().id).toBe('ollama');
  });

  it.skipIf(!hasSqry)('opening a repository indexes it automatically in the background; no manual sqry steps; status bar reflects it', async () => {
    const root = makeFixtureRepo();
    mock.configValues.set('localAI.sqry.path', SQRY_BIN);
    mock.mockState.folders = [{ uri: mock.Uri.file(root), name: 'fixture', index: 0 }] as any;
    ctx = makeContext();
    const api = await activate(ctx); // returns before indexing completes
    const st = await waitFor(() => api.sqry.lifecycle.getState(root), (s) => s?.phase === 'ready');
    expect(st!.fileCount).toBe(4);
    expect(fs.existsSync(path.join(root, '.sqry'))).toBe(true);
    await waitFor(() => mock.statusBarItems[0].text, (t) => /4 files/.test(t));
    expect(mock.statusBarItems[0].text).toContain('qwen3:4b');
    expect(mock.statusBarItems[0].tooltip).toContain('Local only');
    const log = mock.outputChannels[0].lines.join('\n');
    expect(log).toMatch(/Sqry detected: .* v\d+\.\d+\.\d+/);
    expect(log).toMatch(/Index build OK in \d+ms/);
  });

  it.skipIf(!hasSqry)('reopening reuses the persisted index (second activation performs no build)', async () => {
    const root = makeFixtureRepo();
    mock.configValues.set('localAI.sqry.path', SQRY_BIN);
    mock.mockState.folders = [{ uri: mock.Uri.file(root), name: 'fixture', index: 0 }] as any;
    ctx = makeContext();
    const a1 = await activate(ctx);
    await waitFor(() => a1.sqry.lifecycle.getState(root), (s) => s?.phase === 'ready');
    ctx.subscriptions.forEach((s: any) => s.dispose());
    mock.outputChannels.length = 0; mock.commandsRegistry.clear();
    const ctx2 = { ...makeContext(), globalStorageUri: ctx.globalStorageUri }; ctx = ctx2;
    const a2 = await activate(ctx2);
    const st = await waitFor(() => a2.sqry.lifecycle.getState(root), (s) => s?.phase === 'ready');
    expect(st!.message).toBe('Index ready (reused).');
    expect(mock.outputChannels[0].lines.join('\n')).not.toMatch(/Index build OK/);
  });

  it('untrusted workspaces are not indexed', async () => {
    const root = makeFixtureRepo();
    mock.configValues.set('localAI.sqry.path', SQRY_BIN ?? '');
    mock.mockState.isTrusted = false;
    mock.mockState.folders = [{ uri: mock.Uri.file(root), name: 'fixture', index: 0 }] as any;
    ctx = makeContext();
    const api = await activate(ctx);
    await waitFor(() => api.sqry.lifecycle.getState(root), (s) => !!s && s.phase !== 'checking');
    expect(api.sqry.lifecycle.getState(root)!.phase).toBe(hasSqry ? 'untrusted' : 'unavailable');
    expect(fs.existsSync(path.join(root, '.sqry'))).toBe(false);
  });

  it('commands run without throwing (stop agent, check status, diagnostics export)', async () => {
    ctx = makeContext();
    await activate(ctx);
    await vscode.commands.executeCommand('localAI.stopAgent');
    await vscode.commands.executeCommand('localAI.checkOllamaStatus');
    const target = path.join(tmpDir(), 'diag.log');
    (vscode.window as any).showSaveDialog = async () => mock.Uri.file(target);
    await vscode.commands.executeCommand('localAI.exportDiagnostics');
    const out = fs.readFileSync(target, 'utf8');
    expect(out).toContain('=== Local AI Assistant diagnostics ===');
    expect(out).toContain('localMode: true');
    expect(out).not.toMatch(/sk-[A-Za-z0-9]{10,}/);
  });
});

describe('Chat view message protocol', () => {
  function fakeView() {
    const posted: any[] = []; let handler: (m: any) => void = () => {};
    const view = {
      visible: true,
      webview: { options: {}, html: '', cspSource: 'vscode-resource:', asWebviewUri: (u: any) => ({ toString: () => `vscode-resource:${u.fsPath}` }), postMessage: async (m: any) => { posted.push(m); return true; }, onDidReceiveMessage: (cb: any) => { handler = cb; return { dispose() {} }; } },
      onDidChangeVisibility: () => ({ dispose() {} }), onDidDispose: () => ({ dispose() {} }),
    };
    return { view: view as any, posted, send: (m: any) => handler(m) };
  }

  it('renders a CSP-protected shell and answers "ready" with restore + status', async () => {
    ctx = makeContext();
    await activate(ctx);
    const { view, posted, send } = fakeView();
    mock.registeredViewProviders.get('localAI.chat').resolveWebviewView(view);
    expect(view.webview.html).toContain("default-src 'none'");
    expect(view.webview.html).toMatch(/script-src 'nonce-[A-Za-z0-9]{32}'/);
    expect(view.webview.html).not.toMatch(/<script(?![^>]*nonce=)[^>]*>/);
    expect(view.webview.html).toContain('chat.js');
    send({ type: 'ready' });
    await waitFor(() => posted.map((p) => p.type), (t) => t.includes('status'));
    expect(posted.find((p) => p.type === 'restore')).toBeTruthy();
    const status = posted.find((p) => p.type === 'status').status;
    expect(status).toMatchObject({ localMode: true, model: 'qwen3:4b', providerLabel: 'Ollama (local)' });
  });

  it('with Ollama unreachable, a chat request yields a clear error event (no crash, no cloud fallback)', async () => {
    mock.configValues.set('localAI.ollama.endpoint', 'http://127.0.0.1:1');
    ctx = makeContext();
    await activate(ctx);
    const { view, posted, send } = fakeView();
    mock.registeredViewProviders.get('localAI.chat').resolveWebviewView(view);
    send({ type: 'send', text: 'Explain the architecture of this repository.' });
    const err = await waitFor(() => posted.filter((p) => p.type === 'agentEvent' && p.event.type === 'error'), (a) => a.length > 0, 15000);
    expect(err[0].event.message).toMatch(/Cannot reach Ollama/);
    expect(err[0].event.message).toContain('will NOT fall back');
    await waitFor(() => posted.filter((p) => p.type === 'busy'), (a) => a.some((b: any) => b.busy === false));
  });

  it('approval requests round-trip through the webview', async () => {
    ctx = makeContext();
    const api = await activate(ctx);
    const { view, posted, send } = fakeView();
    mock.registeredViewProviders.get('localAI.chat').resolveWebviewView(view);
    const approvals = (api.agent as any).d.approvals;
    const p = approvals.authorize('npm install left-pad');
    const req = await waitFor(() => posted.find((m) => m.type === 'approval'), (m) => !!m);
    expect(req.request).toMatchObject({ kind: 'command', detail: 'npm install left-pad' });
    send({ type: 'approval', id: req.id, approved: true });
    expect(await p).toMatchObject({ allowed: true });
    const p2 = approvals.authorize('git push --force');
    const req2 = await waitFor(() => posted.filter((m) => m.type === 'approval')[1], (m) => !!m);
    expect(req2.request.destructive).toBe(true);
    send({ type: 'stop' }); // stopping rejects pending approvals
    expect(await p2).toMatchObject({ allowed: false });
  });
});
