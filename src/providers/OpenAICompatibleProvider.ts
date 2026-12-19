import type { ChatMessage, GenerationOptions, ProviderStatus, StreamEvent, ToolCall } from '../types';
import { AssistantError } from '../utils/ErrorHandler';
import { BaseProvider } from './BaseProvider';
import { LLMProvider } from './LLMProvider';
import { readSSE } from './streams';

/** Shared implementation for OpenAI-style /chat/completions APIs (OpenAI, Groq). */
export abstract class OpenAICompatibleProvider extends BaseProvider implements LLMProvider {
  abstract baseUrl(): string;
  abstract model(): string;
  protected includeUsage = true;
  protected maxTokensParam: 'max_tokens' | 'max_completion_tokens' = 'max_tokens';
  protected supportsTemperature(): boolean { return true; }
  /** Extra request headers (OpenRouter attribution, etc.). */
  protected extraHeaders(): Record<string, string> { return {}; }

  async supportsNativeTools(): Promise<boolean> { return true; }

  async checkStatus(signal?: AbortSignal): Promise<ProviderStatus> {
    const model = this.model();
    const key = await this.deps.secrets.getApiKey(this.id);
    if (!key) return { provider: this.id, ok: false, model, message: `${this.displayName}: no API key set.` };
    try {
      const res = await this.http(`${this.baseUrl()}/models`, { headers: { authorization: `Bearer ${key}`, ...this.extraHeaders() }, signal }, 8000);
      if (!res.ok) throw await this.httpError(res);
      return { provider: this.id, ok: true, model, message: `${this.displayName} reachable · ${model}` };
    } catch (e: any) {
      return { provider: this.id, ok: false, model, message: e?.message ?? String(e) };
    }
  }

  private convert(messages: ChatMessage[]): any[] {
    return messages.map((m) => {
      if (m.role === 'assistant' && m.toolCalls?.length) {
        return {
          role: 'assistant', content: m.content || null,
          tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.arguments) } })),
        };
      }
      if (m.role === 'tool') return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
      return { role: m.role, content: m.content };
    });
  }

  async *chat(messages: ChatMessage[], options: GenerationOptions = {}): AsyncIterable<StreamEvent> {
    const key = await this.requireKey();
    const cfg = this.cfg;
    const body: any = { model: this.model(), messages: this.convert(messages), stream: true, [this.maxTokensParam]: options.maxTokens ?? cfg.model.maxOutputTokens };
    if (this.supportsTemperature()) body.temperature = options.temperature ?? cfg.model.temperature;
    if (this.includeUsage) body.stream_options = { include_usage: true };
    if (options.tools?.length) {
      body.tools = options.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
    }
    const res = await this.http(`${this.baseUrl()}/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, ...this.extraHeaders() }, body: JSON.stringify(body), signal: options.signal,
    });
    if (!res.ok) throw await this.httpError(res);
    if (!res.body) throw new AssistantError('PROVIDER_HTTP', `${this.displayName} returned an empty body`);

    const calls = new Map<number, { id: string; name: string; args: string }>();
    let usage: { inputTokens?: number; outputTokens?: number } | undefined;
    try {
      for await (const msg of readSSE(res.body)) {
        if (msg.data === '[DONE]') break;
        let j: any;
        try { j = JSON.parse(msg.data); } catch { continue; }
        if (j.error) throw new AssistantError('PROVIDER_HTTP', `${this.displayName} error: ${j.error.message ?? JSON.stringify(j.error)}`);
        if (j.usage) usage = { inputTokens: j.usage.prompt_tokens, outputTokens: j.usage.completion_tokens };
        const delta = j.choices?.[0]?.delta;
        if (delta?.content) yield { type: 'text', text: delta.content };
        for (const tc of delta?.tool_calls ?? []) {
          const idx = tc.index ?? 0;
          const cur = calls.get(idx) ?? { id: '', name: '', args: '' };
          if (tc.id) cur.id = tc.id;
          if (tc.function?.name) cur.name += tc.function.name;
          if (tc.function?.arguments) cur.args += tc.function.arguments;
          calls.set(idx, cur);
        }
      }
    } catch (e) {
      if (options.signal?.aborted) throw new AssistantError('CANCELLED', 'Generation stopped');
      throw e;
    }
    for (const [, c] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
      const call: ToolCall = this.asCall(c.name, c.args || '{}', c.id);
      yield { type: 'toolCall', call };
    }
    yield { type: 'done', usage };
  }
}
