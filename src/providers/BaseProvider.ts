import type { ConfigSource } from '../config/Settings';
import type { LocalModeGuard, NetworkPurpose } from '../security/LocalModeGuard';
import type { SecretManager } from '../security/SecretManager';
import type { ScopedLogger } from '../utils/Logger';
import { AssistantError } from '../utils/ErrorHandler';
import { anySignal } from '../utils/Concurrency';
import type { ProviderId, ToolCall } from '../types';

export interface ProviderDeps {
  config: ConfigSource;
  guard: LocalModeGuard;
  secrets: SecretManager;
  log: ScopedLogger;
}

export abstract class BaseProvider {
  abstract readonly id: ProviderId;
  abstract readonly displayName: string;
  abstract readonly isLocal: boolean;
  constructor(protected readonly deps: ProviderDeps) {}

  protected get cfg() { return this.deps.config.get(); }

  protected async requireKey(): Promise<string> {
    const key = await this.deps.secrets.getApiKey(this.id);
    if (!key) {
      throw new AssistantError('NO_API_KEY', `No API key configured for ${this.displayName}.`, 'Run "Local AI: Set Cloud Provider API Key" from the Command Palette.');
    }
    return key;
  }

  protected purpose(): NetworkPurpose { return this.isLocal ? 'local-llm' : 'cloud-llm'; }

  protected async http(url: string, init: RequestInit, timeoutMs?: number): Promise<Response> {
    const signals: AbortSignal[] = [];
    if (init.signal) signals.push(init.signal);
    if (timeoutMs) signals.push(AbortSignal.timeout(timeoutMs));
    const signal = signals.length > 1 ? anySignal(signals) : signals[0];
    try {
      return await this.deps.guard.fetch(url, { ...init, signal }, this.purpose());
    } catch (e: any) {
      if (e instanceof AssistantError) throw e;
      if (init.signal?.aborted) throw new AssistantError('CANCELLED', 'Request cancelled');
      throw this.connectionError(e, url);
    }
  }

  protected connectionError(e: any, url: string): AssistantError {
    const msg = e?.cause?.code ?? e?.code ?? e?.message ?? String(e);
    return new AssistantError('PROVIDER_HTTP', `Cannot reach ${this.displayName} at ${url}: ${msg}`, 'Check your network connection and endpoint settings.', e);
  }

  /** Convert a non-2xx response to an AssistantError. */
  protected async httpError(res: Response): Promise<AssistantError> {
    let body = '';
    try { body = (await res.text()).slice(0, 800); } catch { /* ignore */ }
    if (res.status === 401 || res.status === 403) {
      return new AssistantError('AUTH', `${this.displayName} rejected the API key (HTTP ${res.status}).`, 'Update the key with "Local AI: Set Cloud Provider API Key".');
    }
    if (res.status === 429) return new AssistantError('PROVIDER_HTTP', `${this.displayName} rate limit reached (HTTP 429).`, 'Wait a moment or switch model/provider.');
    return new AssistantError('PROVIDER_HTTP', `${this.displayName} returned HTTP ${res.status}: ${body}`);
  }

  protected newCallId(): string {
    return 'call_' + Math.random().toString(36).slice(2, 10);
  }

  protected parseArgs(raw: unknown): Record<string, unknown> {
    if (raw && typeof raw === 'object') return raw as Record<string, unknown>;
    if (typeof raw === 'string' && raw.trim()) {
      try { const v = JSON.parse(raw); return v && typeof v === 'object' ? v : {}; } catch { return { __raw: raw }; }
    }
    return {};
  }

  protected asCall(name: string, args: unknown, id?: string): ToolCall {
    return { id: id || this.newCallId(), name, arguments: this.parseArgs(args) };
  }
}
