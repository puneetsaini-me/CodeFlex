import { OpenAICompatibleProvider } from './OpenAICompatibleProvider';

export class OpenAIProvider extends OpenAICompatibleProvider {
  readonly id = 'openai' as const;
  readonly displayName = 'OpenAI';
  readonly isLocal = false;
  protected override maxTokensParam = 'max_completion_tokens' as const;
  baseUrl() { return this.cfg.openaiBaseUrl.replace(/\/+$/, ''); }
  model() { return this.cfg.models.openai; }
  // o-series and gpt-5 models only accept the default temperature.
  protected override supportsTemperature() { return !/^(o\d|gpt-5)/i.test(this.model()); }
}
