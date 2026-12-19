import type { LLMProvider } from '../../src/providers/LLMProvider';
import type { ChatMessage, GenerationOptions, ProviderId, ProviderStatus, StreamEvent, ToolCall, ToolSpec } from '../../src/types';

export interface MockTurn { text?: string; calls?: Array<{ name: string; arguments: Record<string, unknown> }>; throw?: Error; hang?: boolean }
export interface MockInvocation { messages: ChatMessage[]; tools?: ToolSpec[]; index: number }

/** Deterministic LLM: `script` is a list of turns or a function deciding the turn from the conversation so far. */
export class MockProvider implements LLMProvider {
  readonly id: ProviderId;
  readonly displayName = 'Mock';
  readonly isLocal = true;
  invocations: MockInvocation[] = [];
  native = true;
  private n = 0;
  constructor(private readonly script: MockTurn[] | ((inv: MockInvocation) => MockTurn), id: ProviderId = 'ollama') { this.id = id; }
  model() { return 'mock-model'; }
  async checkStatus(): Promise<ProviderStatus> { return { provider: this.id, ok: true, model: 'mock-model', message: 'mock' }; }
  async supportsNativeTools() { return this.native; }
  async *chat(messages: ChatMessage[], options: GenerationOptions = {}): AsyncIterable<StreamEvent> {
    const inv: MockInvocation = { messages: JSON.parse(JSON.stringify(messages)), tools: options.tools, index: this.n++ };
    this.invocations.push(inv);
    const turn = typeof this.script === 'function' ? this.script(inv) : this.script[inv.index] ?? { text: 'Done.' };
    if (turn.throw) throw turn.throw;
    if (turn.hang) { await new Promise<void>((_r, rej) => options.signal?.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })))); }
    if (turn.text) { for (const part of turn.text.match(/.{1,12}/gs) ?? []) yield { type: 'text', text: part }; }
    for (const [i, c] of (turn.calls ?? []).entries()) yield { type: 'toolCall', call: { id: `m${inv.index}_${i}`, name: c.name, arguments: c.arguments } as ToolCall };
    yield { type: 'done' };
  }
}
