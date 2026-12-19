import type { ConfigSource } from '../config/Settings';
import { CLOUD_PROVIDERS, ProviderId } from '../types';
import { AssistantError } from '../utils/ErrorHandler';
import type { ScopedLogger } from '../utils/Logger';

export type NetworkPurpose = 'local-llm' | 'cloud-llm' | 'install';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0']);

/**
 * Single choke point for every network request made by this extension.
 *
 * With localMode on it blocks all cloud-LLM requests and any LLM endpoint that is not loopback
 * (or explicitly allow-listed). It governs ONLY this extension's own traffic; it cannot see or
 * restrict what Cursor itself does.
 *
 * 'install' requests (downloading the Sqry binary) are never allowed to carry user data and must be
 * user-initiated by the caller; they are logged.
 */
export class LocalModeGuard {
  constructor(private readonly config: ConfigSource, private readonly log: ScopedLogger) {}

  get localMode(): boolean {
    return this.config.get().localMode;
  }

  isLocalHost(host: string): boolean {
    const h = host.toLowerCase();
    if (LOOPBACK.has(h) || h.startsWith('127.')) return true;
    return this.config.get().allowedLocalHosts.map((x) => x.toLowerCase()).includes(h);
  }

  /** Throws if the provider may not be used under the current settings. */
  assertProviderAllowed(id: ProviderId): void {
    if (this.localMode && CLOUD_PROVIDERS.includes(id)) {
      throw new AssistantError(
        'LOCAL_MODE_BLOCKED',
        `Cloud provider "${id}" is blocked because Local Mode is enabled.`,
        'Disable "localAI.localMode" in settings to use a cloud provider, or switch back to Ollama.',
      );
    }
  }

  assertUrlAllowed(url: string, purpose: NetworkPurpose): void {
    let host: string;
    try {
      host = new URL(url).hostname;
    } catch {
      throw new AssistantError('INTERNAL', `Invalid URL: ${url}`);
    }
    if (purpose === 'install') return;
    if (this.localMode) {
      if (purpose === 'cloud-llm') {
        this.log.warn(`Blocked cloud request to ${host} (localMode)`);
        throw new AssistantError('LOCAL_MODE_BLOCKED', `Request to ${host} blocked: Local Mode is enabled.`, 'Disable localAI.localMode to allow cloud providers.');
      }
      if (!this.isLocalHost(host)) {
        this.log.warn(`Blocked non-local LLM endpoint ${host} (localMode)`);
        throw new AssistantError(
          'LOCAL_MODE_BLOCKED',
          `Endpoint host "${host}" is not a local address and Local Mode is enabled.`,
          'Use http://localhost:11434, or add the host to localAI.allowedLocalHosts if it is a trusted machine on your LAN.',
        );
      }
    }
  }

  /** fetch() wrapper that enforces the guard before any bytes leave the process. */
  async fetch(url: string, init: RequestInit, purpose: NetworkPurpose): Promise<Response> {
    this.assertUrlAllowed(url, purpose);
    return fetch(url, init);
  }
}
