import { OpenAICompatibleProvider } from './OpenAICompatibleProvider';

/** OpenRouter speaks the OpenAI chat-completions API at a configurable base URL. */
export class OpenRouterProvider extends OpenAICompatibleProvider {
  readonly id = 'openrouter' as const;
  readonly displayName = 'OpenRouter';
  readonly isLocal = false;
  baseUrl() { return this.cfg.baseUrls.openrouter; }
  model() { return this.cfg.models.openrouter; }
  protected override extraHeaders(): Record<string, string> {
    return { 'http-referer': 'https://localhost', 'x-title': 'Local AI Assistant' };
  }
}
