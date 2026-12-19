import { OpenAICompatibleProvider } from './OpenAICompatibleProvider';

export class GroqProvider extends OpenAICompatibleProvider {
  readonly id = 'groq' as const;
  readonly displayName = 'Groq';
  readonly isLocal = false;
  protected override includeUsage = false;
  baseUrl() { return 'https://api.groq.com/openai/v1'; }
  model() { return this.cfg.models.groq; }
}
