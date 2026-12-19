import { OpenAICompatibleProvider } from './OpenAICompatibleProvider';

export class GroqProvider extends OpenAICompatibleProvider {
  readonly id = 'groq' as const;
  readonly displayName = 'Groq';
  readonly isLocal = false;
  protected override includeUsage = false;
  baseUrl() { return this.cfg.baseUrls.groq; }
  model() { return this.cfg.models.groq; }
}
