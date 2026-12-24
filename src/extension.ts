import * as vscode from 'vscode';
import fs from 'node:fs';
import path from 'node:path';
import { AgentExecutor } from './agent/AgentExecutor';
import { ConversationManager } from './agent/ConversationManager';
import { ToolExecutor } from './agent/ToolExecutor';
import { VsCodeConfig } from './config/VsCodeConfig';
import { FileWatcher } from './indexing/FileWatcher';
import { VsCodeFileEventSource } from './indexing/VsCodeFileEventSource';
import { PROVIDER_LABELS, ProviderManager } from './providers/ProviderManager';
import { CommandApprovalManager } from './security/CommandApprovalManager';
import { LocalModeGuard } from './security/LocalModeGuard';
import { SecretManager } from './security/SecretManager';
import { SqryManager } from './sqry/SqryManager';
import { ChangeTracker } from './tools/ChangeTracker';
import { createDefaultRegistry } from './tools';
import { WorkspaceFiles } from './tools/WorkspaceFiles';
import type { ProviderStatus } from './types';
import { ChangeReview } from './ui/ChangeReview';
import { ChatProvider } from './ui/ChatProvider';
import { editorDiagnostics } from './ui/EditorDiagnostics';
import { SettingsManager, vscodePrompter } from './ui/SettingsManager';
import { StatusBarManager } from './ui/StatusBarManager';
import type { StatusSnapshot } from './ui/StatusModel';
import { errorMessage, toUserMessage } from './utils/ErrorHandler';
import { Logger } from './utils/Logger';
import { globalRegistry } from './utils/ProcessUtils';

export interface ExtensionApi { logger: Logger; sqry: SqryManager; agent: AgentExecutor; providers: ProviderManager }

export async function activate(context: vscode.ExtensionContext): Promise<ExtensionApi> {
  const started = Date.now();
  // ---- logging -------------------------------------------------------------------------------------------
  const logger = new Logger();
  const channel = vscode.window.createOutputChannel('Local AI Assistant');
  logger.addSink({ append: (l) => channel.appendLine(l) });
  const log = logger.scope('extension');
  context.subscriptions.push(channel);
  const version = (context.extension?.packageJSON as any)?.version ?? 'dev';
  log.info(`Activating Local AI Assistant v${version} (VS Code ${vscode.version ?? 'n/a'}, node ${process.version}, ${process.platform}/${process.arch})`);

  // ---- core services ---------------------------------------------------------------------------------------
  const config = new VsCodeConfig();
  context.subscriptions.push({ dispose: () => config.dispose() });
  const applyLogSettings = () => { logger.logPrompts = config.get().logging.logPrompts; logger.level = logger.logPrompts ? 'debug' : 'info'; };
  applyLogSettings();

  const guard = new LocalModeGuard(config, logger.scope('guard'));
  const secrets = new SecretManager(context.secrets);
  const providers = new ProviderManager({ config, guard, secrets, log: logger.scope('provider') }, config, logger.scope('provider'));
  const storageDir = context.globalStorageUri.fsPath;
  fs.mkdirSync(storageDir, { recursive: true });

  const sqry = new SqryManager({ config, guard, log: logger.scope('sqry'), storageDir, prompter: vscodePrompter, isTrusted: () => vscode.workspace.isTrusted });
  const folders = () => (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
  const files = new WorkspaceFiles(folders);
  const watcher = new FileWatcher(new VsCodeFileEventSource(), sqry.lifecycle, config, logger.scope('watcher'));
  watcher.start();

  const approvals = new CommandApprovalManager(undefined);
  const changes = new ChangeTracker();
  const conversation = new ConversationManager();
  const registry = createDefaultRegistry();
  const executor = new ToolExecutor(registry);
  const agent = new AgentExecutor({
    providers, registry, executor, config, log: logger.scope('agent'), files, sqry, approvals, changes, conversation,
    diagnose: editorDiagnostics,
    trusted: () => vscode.workspace.isTrusted,
    notifyChanged: (abs) => { for (const f of abs) { const r = sqry.rootFor(f); if (r) sqry.lifecycle.requestUpdate(r); } },
  });

  // ---- status ----------------------------------------------------------------------------------------------
  let providerStatus: ProviderStatus = { provider: config.get().provider, ok: false, model: providers.get(config.get().provider).model(), message: 'Checking…' };
  const statusBar = new StatusBarManager();
  context.subscriptions.push(statusBar);

  const refreshProviderStatus = async (): Promise<void> => {
    const id = config.get().provider;
    try {
      if (id === 'ollama') providerStatus = await providers.status();
      else if (!(await secrets.hasApiKey(id))) providerStatus = { provider: id, ok: false, model: providers.get(id).model(), message: `${PROVIDER_LABELS[id]}: no API key set (run "Local AI: Set Cloud Provider API Key").` };
      else if (config.get().localMode) providerStatus = { provider: id, ok: false, model: providers.get(id).model(), message: 'Blocked: Local Mode is enabled.' };
      else providerStatus = { provider: id, ok: true, model: providers.get(id).model(), message: `${PROVIDER_LABELS[id]} configured (not contacted until you send a request).` }; // no automatic cloud traffic
    } catch (e) { providerStatus = { provider: id, ok: false, model: providers.get(id).model(), message: errorMessage(e) }; }
  };

  const snapshot = async (): Promise<StatusSnapshot> => {
    const cfg = config.get();
    const s = sqry.status();
    return {
      provider: providerStatus, providerLabel: PROVIDER_LABELS[cfg.provider], model: providerStatus.model, localMode: cfg.localMode,
      sqry: { available: s.sqryAvailable, version: s.sqryVersion, path: s.sqryPath, problem: s.sqryProblem, repos: s.repos },
      changes: changes.list().map((c) => ({ file: files.display(c.abs), kind: c.kind })),
    };
  };

  let chat: ChatProvider;
  const pushStatus = async () => { const s = await snapshot(); statusBar.update(s); chat?.postStatus(s); };
  let pushTimer: NodeJS.Timeout | undefined;
  const schedulePush = () => { if (pushTimer) return; pushTimer = setTimeout(() => { pushTimer = undefined; void pushStatus(); }, 150); };

  // ---- UI --------------------------------------------------------------------------------------------------
  const settings = new SettingsManager(config, secrets, providers);
  const review = new ChangeReview(changes, files);
  context.subscriptions.push(review);

  const openFile = async (file: string, line: number) => {
    try {
      const r = files.resolve(file);
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(r.abs));
      const pos = new vscode.Position(Math.max(0, line - 1), 0);
      await vscode.window.showTextDocument(doc, { selection: new vscode.Range(pos, pos), preview: true });
    } catch (e) { void vscode.window.showWarningMessage(`Cannot open ${file}: ${errorMessage(e)}`); }
  };

  const runCommand = (id: string) => {
    const map: Record<string, string> = {
      selectModel: 'localAI.selectModel', connectCloud: 'localAI.connectCloudProvider', openSettings: 'localAI.openSettings', checkOllama: 'localAI.checkOllamaStatus', downloadModel: 'localAI.downloadModel',
      checkSqry: 'localAI.checkSqryStatus', installSqry: 'localAI.installSqry', reviewChanges: 'localAI.reviewChanges', revertChanges: 'localAI.revertChanges',
    };
    if (id === 'keepChanges') { changes.clear(); return; }
    if (map[id]) void vscode.commands.executeCommand(map[id]);
  };

  chat = new ChatProvider({ extensionUri: context.extensionUri, agent, conversation, log: logger.scope('chat'), getStatus: snapshot, runCommand, openFile });
  approvals.setHandler((req) => chat.requestApproval(req));
  context.subscriptions.push(vscode.window.registerWebviewViewProvider(ChatProvider.viewType, chat, { webviewOptions: { retainContextWhenHidden: true } }), chat);

  // ---- reactive wiring -------------------------------------------------------------------------------------
  context.subscriptions.push(sqry.onDidChange(schedulePush), changes.onDidChange(schedulePush));
  context.subscriptions.push(chat.onDidChangeVisibility((v) => { if (v) void refreshProviderStatus().then(pushStatus); }));
  const poll = setInterval(() => { if (chat.isVisible && config.get().provider === 'ollama') void refreshProviderStatus().then(pushStatus); }, 15000);
  context.subscriptions.push({ dispose: () => clearInterval(poll) });

  let lastExclude = JSON.stringify(config.get().index.exclude);
  let lastSqryPath = config.get().sqry.path;
  config.onDidChange(async () => {
    applyLogSettings();
    const c = config.get();
    log.info(`Settings changed: provider=${c.provider} model=${c.provider === 'ollama' ? c.ollama.model : c.models[c.provider]} localMode=${c.localMode}`);
    const ex = JSON.stringify(c.index.exclude);
    if (ex !== lastExclude) {
      lastExclude = ex;
      for (const repo of sqry.repoInfoList()) { sqry.repos.applyExclusions(repo, c.index.exclude); sqry.lifecycle.requestUpdate(repo.root); }
    }
    if (c.sqry.path !== lastSqryPath) { lastSqryPath = c.sqry.path; await startIndexing(true); }
    await refreshProviderStatus(); await pushStatus();
  });

  const startIndexing = async (interactive: boolean) => {
    try { await sqry.start(folders(), interactive); } catch (e) { log.error('Indexing startup failed', e); }
    schedulePush();
  };
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(async (e) => {
      for (const f of e.removed) sqry.removeFolder(f.uri.fsPath);
      for (const f of e.added) await sqry.addFolder(f.uri.fsPath);
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => { log.info('Workspace trusted; starting indexing.'); void startIndexing(true); }),
  );

  // ---- commands --------------------------------------------------------------------------------------------
  const pickFolder = async (): Promise<string | undefined> => {
    const fs_ = folders();
    if (fs_.length <= 1) return fs_[0];
    return (await vscode.window.showQuickPick(fs_.map((f) => ({ label: path.basename(f), description: f, f })), { placeHolder: 'Select a workspace folder' }))?.f;
  };
  const withIndexProgress = (title: string, fn: () => Promise<void>) => vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, async (_p, token) => {
    token.onCancellationRequested(() => { for (const r of sqry.lifecycle.roots()) sqry.lifecycle.cancel(r); });
    await fn();
  });
  const reg = (id: string, fn: (...a: any[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(id, async (...a) => {
    try { return await fn(...a); } catch (e) { log.error(`Command ${id} failed`, e); void vscode.window.showErrorMessage(`Local AI: ${toUserMessage(e)}`); }
  }));

  reg('localAI.openChat', async () => { await vscode.commands.executeCommand('workbench.view.extension.localAI'); });
  reg('localAI.indexRepository', async () => {
    if (!vscode.workspace.isTrusted) { void vscode.window.showWarningMessage('Trust this workspace to enable indexing.'); return; }
    const f = await pickFolder(); if (!f) return;
    await withIndexProgress('Local AI: indexing repository', () => sqry.indexNow(f, false));
    void vscode.window.showInformationMessage(`Index for ${path.basename(f)}: ${sqry.lifecycle.getState(path.resolve(f))?.phase}`);
  });
  reg('localAI.reindexRepository', async () => {
    if (!vscode.workspace.isTrusted) { void vscode.window.showWarningMessage('Trust this workspace to enable indexing.'); return; }
    const f = await pickFolder(); if (!f) return;
    await withIndexProgress('Local AI: rebuilding index', () => sqry.indexNow(f, true));
  });
  reg('localAI.checkSqryStatus', async () => {
    const ok = await sqry.ensureSqry(false);
    const s = sqry.status();
    const lines = [ok ? `Sqry ${s.sqryVersion} at ${s.sqryPath}` : `Sqry not found. Tried: ${sqry.getDetection().tried.join('; ') || 'nothing'}`, ...(s.sqryProblem ? [s.sqryProblem] : []), ...s.repos.map((r) => `${r.name}: ${r.phase}${r.fileCount !== undefined ? `, ${r.fileCount} files, ${r.symbolCount ?? '?'} symbols` : ''}${r.message ? ` — ${r.message}` : ''}\n  index: ${r.indexPath}`)];
    log.info(`Sqry status:\n${lines.join('\n')}`);
    if (!ok) { const pick = await vscode.window.showWarningMessage(lines.join('\n'), 'Install Sqry', 'Show manual steps'); if (pick === 'Install Sqry') await vscode.commands.executeCommand('localAI.installSqry'); else if (pick) void vscode.window.showInformationMessage(sqry.installer.manualInstructions(), { modal: true }); }
    else void vscode.window.showInformationMessage(lines.join('\n'), { modal: true });
    schedulePush();
  });
  reg('localAI.installSqry', async () => {
    const ok = await sqry.install();
    if (ok) await startIndexing(false);
  });
  reg('localAI.checkOllamaStatus', async () => {
    const st = await providers.ollama.checkStatus();
    log.info(`Ollama status: ${st.message}`);
    const d = st.details as any;
    if (st.ok) { void vscode.window.showInformationMessage(st.message); return; }
    const choices = d?.running === false ? ['Troubleshooting guide'] : ['Download model', 'Select another model'];
    const pick = await vscode.window.showWarningMessage(st.message, ...choices);
    if (pick === 'Download model') await vscode.commands.executeCommand('localAI.downloadModel');
    else if (pick === 'Select another model') await vscode.commands.executeCommand('localAI.selectModel');
    else if (pick === 'Troubleshooting guide') { const uri = vscode.Uri.joinPath(context.extensionUri, 'docs', 'TROUBLESHOOTING.md'); await vscode.commands.executeCommand('markdown.showPreview', uri); }
    await refreshProviderStatus(); await pushStatus();
  });
  const download = async (model: string) => {
    const ok = await vscode.window.showInformationMessage(`Download "${model}" with Ollama? This is the only step that needs internet (Ollama fetches the model from its registry; none of your code is sent).`, { modal: true }, 'Download');
    if (ok !== 'Download') return;
    const ac = new AbortController();
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Downloading ${model}`, cancellable: true }, async (progress, token) => {
      token.onCancellationRequested(() => ac.abort());
      let last = 0;
      await providers.ollama.pullModel(model, (p) => {
        const pct = p.total ? Math.floor((p.completed ?? 0) / p.total * 100) : last;
        progress.report({ message: `${p.status}${p.total ? ` ${pct}%` : ''}`, increment: Math.max(0, pct - last) });
        last = Math.max(last, pct);
      }, ac.signal);
    });
    await settings.setOllamaModel(model);
    void vscode.window.showInformationMessage(`${model} is ready.`);
    await refreshProviderStatus(); await pushStatus();
  };
  reg('localAI.downloadModel', async () => { await download(config.get().ollama.model); });
  reg('localAI.selectModel', async () => {
    const r = await settings.selectModel();
    if (r?.download) await download(r.download);
    await refreshProviderStatus(); await pushStatus();
  });
  reg('localAI.selectProvider', async () => { await settings.selectProvider(); await refreshProviderStatus(); await pushStatus(); });
  reg('localAI.connectCloudProvider', async () => { await settings.connectCloudProvider(); await refreshProviderStatus(); await pushStatus(); });
  reg('localAI.stopAgent', () => { agent.stop(); chat.cancelPendingApprovals(); });
  reg('localAI.setApiKey', async () => { await settings.setApiKey(); await refreshProviderStatus(); await pushStatus(); });
  reg('localAI.clearApiKey', async () => { await settings.clearApiKey(); await refreshProviderStatus(); await pushStatus(); });
  reg('localAI.reviewChanges', () => review.review());
  reg('localAI.revertChanges', () => review.revertAll());
  reg('localAI.openSettings', () => settings.openSettings());
  reg('localAI.exportDiagnostics', async () => {
    const cfg = config.get();
    const header = [
      '=== Local AI Assistant diagnostics ===',
      `extension: ${version}`, `vscode: ${vscode.version ?? 'n/a'}`, `node: ${process.version} ${process.platform}/${process.arch}`,
      `provider: ${cfg.provider} (${providerStatus.model}) ok=${providerStatus.ok} — ${providerStatus.message}`, `localMode: ${cfg.localMode}`,
      `sqry: ${JSON.stringify({ ...sqry.getDetection() })}`, `index: ${JSON.stringify(sqry.status().repos)}`,
      `settings: ${JSON.stringify({ ...cfg, allowedLocalHosts: cfg.allowedLocalHosts.length })}`, '(API keys and prompt contents are never included unless logging.logPrompts is on)', '', '=== log ===',
    ].join('\n');
    const target = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(path.join(folders()[0] ?? process.cwd(), 'local-ai-diagnostics.log')), filters: { Log: ['log', 'txt'] } });
    if (!target) return;
    fs.writeFileSync(target.fsPath, header + '\n' + logger.dump());
    void vscode.window.showInformationMessage(`Diagnostics written to ${target.fsPath}`);
  });

  // ---- startup (non-blocking: the extension is usable while indexing runs) --------------------------------
  context.subscriptions.push({ dispose: () => { agent.stop(); watcher.dispose(); sqry.dispose(); providers.dispose(); globalRegistry.killAll(); } });
  void refreshProviderStatus().then(pushStatus);
  void startIndexing(true);
  log.info(`Activated in ${Date.now() - started}ms; workspace folders: ${folders().join(', ') || '(none)'}; trusted=${vscode.workspace.isTrusted}`);
  return { logger, sqry, agent, providers };
}

export function deactivate(): void {
  globalRegistry.killAll();
}
