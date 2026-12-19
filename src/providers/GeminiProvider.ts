import type { ChatMessage, GenerationOptions, JsonSchema, ProviderStatus, StreamEvent } from '../types';
import { AssistantError } from '../utils/ErrorHandler';
import { BaseProvider } from './BaseProvider';
import { LLMProvider } from './LLMProvider';
import { readSSE } from './streams';

/** Gemini accepts an OpenAPI subset: no additionalProperties/default, upper-case type names. */
export function toGeminiSchema(s: JsonSchema): any {
  const out: any = {};
  if (s.type) out.type = s.type.toUpperCase();
  if (s.description) out.description = s.description;
  if (s.enum) out.enum = s.enum.map(String);
  if (s.properties) out.properties = Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, toGeminiSchema(v)]));
  if (s.required?.length) out.required = [...s.required];
  if (s.items) out.items = toGeminiSchema(s.items);
  return out;
}

export class GeminiProvider extends BaseProvider implements LLMProvider {
  readonly id = 'gemini' as const;
  readonly displayName = 'Google AI Studio (Gemini)';
  readonly isLocal = false;
  static readonly BASE = 'https://generativelanguage.googleapis.com/v1beta';
  protected base(): string { return this.cfg.baseUrls.gemini || GeminiProvider.BASE; }
  model() { return this.cfg.models.gemini; }
  async supportsNativeTools() { return true; }

  async checkStatus(signal?: AbortSignal): Promise<ProviderStatus> {
    const model = this.model();
    const key = await this.deps.secrets.getApiKey(this.id);
    if (!key) return { provider: this.id, ok: false, model, message: 'Gemini: no API key set.' };
    try {
      const res = await this.http(`${this.base()}/models/${encodeURIComponent(model)}`, { headers: { 'x-goog-api-key': key }, signal }, 8000);
      if (!res.ok) throw await this.httpError(res);
      return { provider: this.id, ok: true, model, message: `Gemini reachable · ${model}` };
    } catch (e: any) {
      return { provider: this.id, ok: false, model, message: e?.message ?? String(e) };
    }
  }

  private convert(messages: ChatMessage[]): { system: string; contents: any[] } {
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const contents: any[] = [];
    const push = (role: 'user' | 'model', parts: any[]) => {
      const last = contents[contents.length - 1];
      if (last && last.role === role) last.parts.push(...parts);
      else contents.push({ role, parts });
    };
    for (const m of messages) {
      if (m.role === 'system') continue;
      if (m.role === 'user') push('user', [{ text: m.content || ' ' }]);
      else if (m.role === 'assistant') {
        const parts: any[] = [];
        if (m.content) parts.push({ text: m.content });
        for (const c of m.toolCalls ?? []) parts.push({ functionCall: { name: c.name, args: c.arguments } });
        if (parts.length) push('model', parts);
      } else if (m.role === 'tool') {
        push('user', [{ functionResponse: { name: m.name ?? 'tool', response: { result: m.content } } }]);
      }
    }
    return { system, contents };
  }

  async *chat(messages: ChatMessage[], options: GenerationOptions = {}): AsyncIterable<StreamEvent> {
    const key = await this.requireKey();
    const cfg = this.cfg;
    const conv = this.convert(messages);
    const body: any = {
      contents: conv.contents,
      generationConfig: { temperature: options.temperature ?? cfg.model.temperature, maxOutputTokens: options.maxTokens ?? cfg.model.maxOutputTokens },
    };
    if (conv.system) body.systemInstruction = { parts: [{ text: conv.system }] };
    if (options.tools?.length) {
      body.tools = [{ functionDeclarations: options.tools.map((t) => ({ name: t.name, description: t.description, parameters: toGeminiSchema(t.parameters) })) }];
    }
    const url = `${this.base()}/models/${encodeURIComponent(this.model())}:streamGenerateContent?alt=sse`;
    const res = await this.http(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key }, body: JSON.stringify(body), signal: options.signal });
    if (!res.ok) throw await this.httpError(res);
    if (!res.body) throw new AssistantError('PROVIDER_HTTP', 'Gemini returned an empty body');

    let usage: { inputTokens?: number; outputTokens?: number } | undefined;
    try {
      for await (const msg of readSSE(res.body)) {
        let j: any;
        try { j = JSON.parse(msg.data); } catch { continue; }
        if (j.error) throw new AssistantError('PROVIDER_HTTP', `Gemini error: ${j.error.message ?? msg.data}`);
        if (j.usageMetadata) usage = { inputTokens: j.usageMetadata.promptTokenCount, outputTokens: j.usageMetadata.candidatesTokenCount };
        for (const p of j.candidates?.[0]?.content?.parts ?? []) {
          if (p.text && !p.thought) yield { type: 'text', text: p.text };
          if (p.functionCall) yield { type: 'toolCall', call: this.asCall(p.functionCall.name, p.functionCall.args ?? {}) };
        }
      }
    } catch (e) {
      if (options.signal?.aborted) throw new AssistantError('CANCELLED', 'Generation stopped');
      throw e;
    }
    yield { type: 'done', usage };
  }
}
