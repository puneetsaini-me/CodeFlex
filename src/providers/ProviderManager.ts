import type { ConfigSource } from '../config/Settings';
import type { LocalModeGuard } from '../security/LocalModeGuard';
import type { ProviderId, ProviderStatus, Disposable } from '../types';
import type { ScopedLogger } from '../utils/Logger';
import { AssistantError } from '../utils/ErrorHandler';
import type { LLMProvider } from './LLMProvider';
import type { ProviderDeps } from './BaseProvider';
import { OllamaProvider } from './OllamaProvider';
import { GeminiProvider } from './GeminiProvider';
import { GroqProvider } from './GroqProvider';
import { OpenRouterProvider } from './OpenRouterProvider';
import { OpenAIProvider } from './OpenAIProvider';
import { AnthropicProvider } from './AnthropicProvider';

export const PROVIDER_LABELS: Record<ProviderId, string> = {
  ollama: 'Ollama (local)',
  gemini: 'Google AI Studio (Gemini)',
  groq: 'Groq',
  openrouter: 'OpenRouter',
  openai: 'OpenAI',
  anthropic: 'Anthropic Claude',
};

/**
 * Owns the provider adapters and resolves the active one from configuration on every call, so
 * switching providers/models in settings takes effect immediately without restarting.
 * There is deliberately NO fallback logic: if the selected provider fails, the error is surfaced.
 */
export class ProviderManager {
  private readonly providers: Record<ProviderId, LLMProvider>;
  private readonly listeners = new Set<() => void>();
  private sub: Disposable;

  constructor(private readonly deps: ProviderDeps & { guard: LocalModeGuard }, private readonly config: ConfigSource, private readonly log: ScopedLogger) {
    this.providers = {
      ollama: new OllamaProvider(deps),
      gemini: new GeminiProvider(deps),
      groq: new GroqProvider(deps),
      openrouter: new OpenRouterProvider(deps),
      openai: new OpenAIProvider(deps),
      anthropic: new AnthropicProvider(deps),
    };
    this.sub = config.onDidChange(() => { this.log.info(`Configuration changed; active provider = ${this.config.get().provider}`); this.listeners.forEach((l) => l()); });
  }

  /** Replace an adapter (used by tests to inject a deterministic provider; adapters stay interchangeable). */
  register(id: ProviderId, provider: LLMProvider): void { this.providers[id] = provider; }

  get ollama(): OllamaProvider { return this.providers.ollama as OllamaProvider; }
  get(id: ProviderId): LLMProvider { return this.providers[id]; }
  all(): LLMProvider[] { return Object.values(this.providers); }

  /** The active provider; throws LOCAL_MODE_BLOCKED when a cloud provider is selected in local mode. */
  active(): LLMProvider {
    const id = this.config.get().provider;
    this.deps.guard.assertProviderAllowed(id);
    return this.providers[id];
  }

  async status(signal?: AbortSignal): Promise<ProviderStatus> {
    const id = this.config.get().provider;
    try {
      this.deps.guard.assertProviderAllowed(id);
    } catch (e) {
      return { provider: id, ok: false, model: this.providers[id].model(), message: (e as AssistantError).message };
    }
    return this.providers[id].checkStatus(signal);
  }

  onDidChange(l: () => void): Disposable {
    this.listeners.add(l);
    return { dispose: () => this.listeners.delete(l) };
  }

  dispose(): void { this.sub.dispose(); this.listeners.clear(); }
}
