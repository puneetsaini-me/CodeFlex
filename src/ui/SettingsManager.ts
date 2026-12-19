import * as vscode from 'vscode';
import { PROVIDER_LABELS, ProviderManager } from '../providers/ProviderManager';
import type { SecretManager } from '../security/SecretManager';
import type { UserPrompter } from '../sqry/SqryManager';
import { CLOUD_PROVIDERS, ProviderId } from '../types';
import type { ConfigSource } from '../config/Settings';

/** Pickers and prompts that modify settings/secrets. Keys go to SecretStorage, never to settings.json. */
export class SettingsManager {
  constructor(private readonly config: ConfigSource, private readonly secrets: SecretManager, private readonly providers: ProviderManager) {}

  private cfg() { return vscode.workspace.getConfiguration('localAI'); }
  private async set(key: string, value: unknown) {
    const target = vscode.workspace.workspaceFolders ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
    await this.cfg().update(key, value, vscode.workspace.getConfiguration('localAI').inspect(key)?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global);
    void target;
  }

  async selectProvider(): Promise<ProviderId | undefined> {
    const current = this.config.get().provider;
    const items = (Object.keys(PROVIDER_LABELS) as ProviderId[]).map((id) => ({
      label: PROVIDER_LABELS[id], description: id === current ? 'current' : CLOUD_PROVIDERS.includes(id) ? 'cloud — sends prompts and code snippets to the provider' : 'local — nothing leaves this machine', id,
    }));
    const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Select the LLM provider' });
    if (!pick) return undefined;
    if (CLOUD_PROVIDERS.includes(pick.id)) {
      if (this.config.get().localMode) {
        const ans = await vscode.window.showWarningMessage(`Local Mode is ON, which blocks every cloud request. Turn it off to use ${PROVIDER_LABELS[pick.id]}? Prompts and code snippets selected by the assistant will be sent to that provider.`, { modal: true }, 'Turn off Local Mode');
        if (ans !== 'Turn off Local Mode') return undefined;
        await this.set('localMode', false);
      }
      if (!(await this.secrets.hasApiKey(pick.id))) await this.setApiKey(pick.id);
    }
    await this.set('provider', pick.id);
    return pick.id;
  }

  async setApiKey(preselected?: ProviderId): Promise<void> {
    let id = preselected;
    if (!id) {
      const p = await vscode.window.showQuickPick(CLOUD_PROVIDERS.map((p) => ({ label: PROVIDER_LABELS[p], id: p })), { placeHolder: 'Which provider is this API key for?' });
      id = p?.id;
    }
    if (!id) return;
    const key = await vscode.window.showInputBox({ prompt: `API key for ${PROVIDER_LABELS[id]} (stored in VS Code SecretStorage)`, password: true, ignoreFocusOut: true });
    if (key?.trim()) { await this.secrets.setApiKey(id, key); void vscode.window.showInformationMessage(`${PROVIDER_LABELS[id]} API key saved securely.`); }
  }

  async clearApiKey(): Promise<void> {
    const p = await vscode.window.showQuickPick(CLOUD_PROVIDERS.map((p) => ({ label: PROVIDER_LABELS[p], id: p })), { placeHolder: 'Remove the stored API key for…' });
    if (p) { await this.secrets.clearApiKey(p.id); void vscode.window.showInformationMessage(`${p.label} API key removed.`); }
  }

  /** Pick/enter a model for the active provider. Returns the model that should be downloaded when the user wants a new Ollama model. */
  async selectModel(): Promise<{ download?: string } | undefined> {
    const cfg = this.config.get();
    if (cfg.provider === 'ollama') {
      let installed: string[] = [];
      try { installed = await this.providers.ollama.listModels(); } catch { /* Ollama not running */ }
      const items: Array<vscode.QuickPickItem & { model?: string; download?: boolean }> = installed.map((m) => ({ label: m, description: m === cfg.ollama.model ? 'current' : 'installed', model: m }));
      items.push({ label: '$(cloud-download) Download another model…', download: true });
      if (!installed.length) items.unshift({ label: cfg.ollama.model, description: 'configured (Ollama not reachable or no models installed)', model: cfg.ollama.model });
      const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Select an Ollama model' });
      if (!pick) return undefined;
      if (pick.download) {
        const name = await vscode.window.showInputBox({ prompt: 'Ollama model tag to download (needs internet once)', value: 'qwen3:4b', ignoreFocusOut: true });
        return name?.trim() ? { download: name.trim() } : undefined;
      }
      await this.set('ollama.model', pick.model);
      return {};
    }
    const key = `${cfg.provider}.model`;
    const value = await vscode.window.showInputBox({ prompt: `Model name for ${PROVIDER_LABELS[cfg.provider]}`, value: cfg.models[cfg.provider as keyof typeof cfg.models], ignoreFocusOut: true });
    if (value?.trim()) await this.set(key, value.trim());
    return value ? {} : undefined;
  }

  async setOllamaModel(model: string): Promise<void> { await this.set('ollama.model', model); }
  openSettings(): void { void vscode.commands.executeCommand('workbench.action.openSettings', '@ext:local-ai.cursor-local-ai-assistant'); }
}

/** UserPrompter backed by VS Code notifications/progress. */
export const vscodePrompter: UserPrompter = {
  async confirmInstall({ instructions, localMode }) {
    const note = localMode ? ' (Local Mode stays on: only the Sqry release binary is downloaded from GitHub; no code or prompts are sent anywhere.)' : '';
    const pick = await vscode.window.showInformationMessage(
      `Local AI Assistant needs Sqry (code intelligence engine) and could not find it. Download the official release from GitHub and verify its checksum?${note}`,
      'Install Sqry', 'Show manual steps', 'Not now',
    );
    void instructions;
    return pick === 'Install Sqry' ? 'install' : pick === 'Show manual steps' ? 'manual' : 'dismiss';
  },
  withProgress: (title, task) => Promise.resolve(vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: false }, (p) => task((m) => p.report({ message: m })))),
  notify(level, message) {
    const fn = level === 'error' ? vscode.window.showErrorMessage : level === 'warn' ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
    void fn(message);
  },
};
