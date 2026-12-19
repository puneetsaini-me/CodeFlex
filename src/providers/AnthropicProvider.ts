import type { ChatMessage, GenerationOptions, ProviderStatus, StreamEvent } from '../types';
import { AssistantError } from '../utils/ErrorHandler';
import { BaseProvider } from './BaseProvider';
import { LLMProvider } from './LLMProvider';
import { readSSE } from './streams';

export class AnthropicProvider extends BaseProvider implements LLMProvider {
  readonly id = 'anthropic' as const;
  readonly displayName = 'Anthropic Claude';
  readonly isLocal = false;
  static readonly BASE = 'https://api.anthropic.com/v1';
  protected base(): string { return AnthropicProvider.BASE; }
  model() { return this.cfg.models.anthropic; }
  async supportsNativeTools() { return true; }

  async checkStatus(signal?: AbortSignal): Promise<ProviderStatus> {
    const model = this.model();
    const key = await this.deps.secrets.getApiKey(this.id);
    if (!key) return { provider: this.id, ok: false, model, message: 'Anthropic: no API key set.' };
    try {
      const res = await this.http(`${this.base()}/models?limit=1`, { headers: this.headers(key), signal }, 8000);
      if (!res.ok) throw await this.httpError(res);
      return { provider: this.id, ok: true, model, message: `Anthropic reachable · ${model}` };
    } catch (e: any) {
      return { provider: this.id, ok: false, model, message: e?.message ?? String(e) };
    }
  }

  private headers(key: string) {
    return { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' };
  }

  private convert(messages: ChatMessage[]): { system: string; messages: any[] } {
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const out: any[] = [];
    const push = (role: 'user' | 'assistant', blocks: any[]) => {
      const last = out[out.length - 1];
      if (last && last.role === role) last.content.push(...blocks);
      else out.push({ role, content: blocks });
    };
    for (const m of messages) {
      if (m.role === 'system') continue;
      if (m.role === 'user') push('user', [{ type: 'text', text: m.content || ' ' }]);
      else if (m.role === 'assistant') {
        const blocks: any[] = [];
        if (m.content) blocks.push({ type: 'text', text: m.content });
        for (const c of m.toolCalls ?? []) blocks.push({ type: 'tool_use', id: c.id, name: c.name, input: c.arguments });
        if (blocks.length) push('assistant', blocks);
      } else if (m.role === 'tool') {
        push('user', [{ type: 'tool_result', tool_use_id: m.toolCallId, content: m.content }]);
      }
    }
    return { system, messages: out };
  }

  async *chat(messages: ChatMessage[], options: GenerationOptions = {}): AsyncIterable<StreamEvent> {
    const key = await this.requireKey();
    const cfg = this.cfg;
    const conv = this.convert(messages);
    const body: any = {
      model: this.model(), max_tokens: options.maxTokens ?? cfg.model.maxOutputTokens, stream: true,
      temperature: options.temperature ?? cfg.model.temperature, messages: conv.messages,
    };
    if (conv.system) body.system = conv.system;
    if (options.tools?.length) body.tools = options.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
    const res = await this.http(`${this.base()}/messages`, { method: 'POST', headers: this.headers(key), body: JSON.stringify(body), signal: options.signal });
    if (!res.ok) throw await this.httpError(res);
    if (!res.body) throw new AssistantError('PROVIDER_HTTP', 'Anthropic returned an empty body');

    const blocks = new Map<number, { id: string; name: string; json: string }>();
    const usage: { inputTokens?: number; outputTokens?: number } = {};
    try {
      for await (const msg of readSSE(res.body)) {
        let j: any;
        try { j = JSON.parse(msg.data); } catch { continue; }
        switch (j.type) {
          case 'message_start': usage.inputTokens = j.message?.usage?.input_tokens; break;
          case 'content_block_start':
            if (j.content_block?.type === 'tool_use') blocks.set(j.index, { id: j.content_block.id, name: j.content_block.name, json: '' });
            break;
          case 'content_block_delta':
            if (j.delta?.type === 'text_delta' && j.delta.text) yield { type: 'text', text: j.delta.text };
            else if (j.delta?.type === 'input_json_delta') { const b = blocks.get(j.index); if (b) b.json += j.delta.partial_json ?? ''; }
            break;
          case 'content_block_stop': {
            const b = blocks.get(j.index);
            if (b) { yield { type: 'toolCall', call: this.asCall(b.name, b.json || '{}', b.id) }; blocks.delete(j.index); }
            break;
          }
          case 'message_delta': usage.outputTokens = j.usage?.output_tokens ?? usage.outputTokens; break;
          case 'error': throw new AssistantError('PROVIDER_HTTP', `Anthropic error: ${j.error?.message ?? msg.data}`);
        }
      }
    } catch (e) {
      if (options.signal?.aborted) throw new AssistantError('CANCELLED', 'Generation stopped');
      throw e;
    }
    yield { type: 'done', usage };
  }
}
