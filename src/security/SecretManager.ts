import type { ProviderId } from '../types';

/** Structural subset of vscode.SecretStorage so this module has no vscode dependency. */
export interface SecretStore {
  get(key: string): PromiseLike<string | undefined>;
  store(key: string, value: string): PromiseLike<void>;
  delete(key: string): PromiseLike<void>;
}

export class MemorySecretStore implements SecretStore {
  private m = new Map<string, string>();
  async get(k: string) { return this.m.get(k); }
  async store(k: string, v: string) { this.m.set(k, v); }
  async delete(k: string) { this.m.delete(k); }
}

/** API keys live exclusively in VS Code SecretStorage (never in settings.json). */
export class SecretManager {
  constructor(private readonly store: SecretStore) {}
  private key(p: ProviderId) { return `localAI.apiKey.${p}`; }
  async getApiKey(p: ProviderId): Promise<string | undefined> {
    const v = await this.store.get(this.key(p));
    return v && v.trim() ? v.trim() : undefined;
  }
  async setApiKey(p: ProviderId, value: string): Promise<void> { await this.store.store(this.key(p), value.trim()); }
  async clearApiKey(p: ProviderId): Promise<void> { await this.store.delete(this.key(p)); }
  async hasApiKey(p: ProviderId): Promise<boolean> { return !!(await this.getApiKey(p)); }
}
