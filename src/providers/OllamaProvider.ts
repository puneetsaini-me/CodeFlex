import type { ChatMessage, GenerationOptions, ProviderStatus, StreamEvent } from '../types';
import { AssistantError } from '../utils/ErrorHandler';
import { BaseProvider } from './BaseProvider';
import { LLMProvider, NativeToolsUnsupportedError } from './LLMProvider';
import { readNDJSON, ThinkStripper } from './streams';

export interface PullProgress { status: string; completed?: number; total?: number }

/**
 * Ollama's short tags `qwen3:4b`, `qwen3:30b` and `qwen3:235b` point at the 2507 *thinking-only* checkpoints: they reason
 * before every reply and ignore `think:false`. The non-thinking build is `qwen3:4b-instruct-2507-q4_K_M` (same size).
 */
const THINKING_ONLY_HINT = /^qwen3:(4b|30b|235b)$|-thinking\b/i;
const REASONING_RESERVE_TOKENS = 3072;
/** Keep the model loaded between steps and requests; reloading a 2.5 GB model costs more than any prompt. */
const KEEP_ALIVE = '30m';
const NATIVE_TOOL_NAME_HINT = /(qwen3|qwen2\.5|llama3\.[1-3]|llama4|mistral|mixtral|command-r|firefunction|hermes|granite|gpt-oss|smollm3|devstral|magistral)/i;

export class OllamaProvider extends BaseProvider implements LLMProvider {
  readonly id = 'ollama' as const;
  readonly displayName = 'Ollama';
  readonly isLocal = true;
  readonly preferGuided = true;
  private toolSupport = new Map<string, boolean>();
  /** Models that returned reasoning although we asked for none. */
  private forcedThinking = new Set<string>();

  protected override connectionError(e: any, url: string): AssistantError {
    const reason = e?.cause?.code ?? e?.code ?? e?.message ?? String(e);
    return new AssistantError(
      'OLLAMA_UNREACHABLE',
      `Cannot reach Ollama at ${this.cfg.ollama.endpoint} (${reason}).`,
      'Start Ollama ("ollama serve" or the Ollama app), check "localAI.ollama.endpoint", then run "Local AI: Check Ollama Status". The assistant will NOT fall back to a cloud provider.',
      e,
    );
  }

  private get base(): string { return this.cfg.ollama.endpoint.replace(/\/+$/, ''); }
  model(): string { return this.cfg.ollama.model; }

  private thinkingOnly(model = this.model()): boolean { return this.forcedThinking.has(model) || THINKING_ONLY_HINT.test(model); }

  reasoningReserve(): number {
    if (!this.thinkingOnly() && this.cfg.ollama.think !== 'on') return 0;
    return Math.min(REASONING_RESERVE_TOKENS, Math.floor(this.cfg.model.contextSize / 3));
  }

  modelAdvice(): string | undefined {
    if (!this.thinkingOnly() || !/^qwen3:4b/i.test(this.model())) return undefined;
    return `"${this.model()}" is Qwen's thinking-only build: it reasons before every step and ignores think=off. For faster, more reliable agent runs set localAI.ollama.model to qwen3:4b-instruct-2507-q4_K_M (same size).`;
  }

  private static sameModel(installed: string, wanted: string): boolean {
    const norm = (m: string) => (m.includes(':') ? m : `${m}:latest`).toLowerCase();
    return norm(installed) === norm(wanted);
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const res = await this.http(`${this.base}/api/tags`, { signal }, 5000);
    if (!res.ok) throw await this.httpError(res);
    const j: any = await res.json();
    return (j.models ?? []).map((m: any) => m.name as string);
  }

  async checkStatus(signal?: AbortSignal): Promise<ProviderStatus> {
    const model = this.model();
    let version: string | undefined;
    try {
      const r = await this.http(`${this.base}/api/version`, { signal }, 3000);
      if (!r.ok) throw await this.httpError(r);
      version = ((await r.json()) as any).version;
    } catch (e) {
      if (e instanceof AssistantError && e.code === 'LOCAL_MODE_BLOCKED') {
        return { provider: 'ollama', ok: false, model, message: e.message, details: { running: false, blocked: true } };
      }
      return {
        provider: 'ollama', ok: false, model,
        message: `Ollama is not reachable at ${this.base}. Start it with "ollama serve" (or launch the Ollama app).`,
        details: { running: false },
      };
    }
    let installed: string[] = [];
    try { installed = await this.listModels(signal); } catch { /* status only */ }
    const has = installed.some((m) => OllamaProvider.sameModel(m, model));
    const advice = has ? this.modelAdvice() : undefined;
    return {
      provider: 'ollama', ok: has, model,
      message: has ? `Ollama ${version} running · ${model} ready${advice ? ` · ${advice}` : ''}` : `Ollama ${version} running, but model "${model}" is not installed. Use "Local AI: Download Ollama Model".`,
      details: { running: true, version, modelInstalled: has, installedModels: installed },
    };
  }

  async supportsNativeTools(): Promise<boolean> {
    const model = this.model();
    const cached = this.toolSupport.get(model);
    if (cached !== undefined) return cached;
    let result = NATIVE_TOOL_NAME_HINT.test(model);
    try {
      const res = await this.http(`${this.base}/api/show`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model }) }, 5000);
      if (res.ok) {
        const j: any = await res.json();
        if (Array.isArray(j.capabilities)) result = j.capabilities.includes('tools');
      }
    } catch { /* keep heuristic */ }
    this.toolSupport.set(model, result);
    return result;
  }

  /** Download a model, reporting progress. Requires internet access to the Ollama registry (performed by Ollama itself). */
  async pullModel(model: string, onProgress: (p: PullProgress) => void, signal?: AbortSignal): Promise<void> {
    const res = await this.http(`${this.base}/api/pull`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, stream: true }), signal });
    if (!res.ok || !res.body) throw await this.httpError(res);
    for await (const line of readNDJSON(res.body)) {
      if (line.error) throw new AssistantError('PROVIDER_HTTP', `Model download failed: ${line.error}`);
      onProgress({ status: line.status ?? '', completed: line.completed, total: line.total });
    }
    this.toolSupport.delete(model);
  }

  private convert(messages: ChatMessage[]): any[] {
    return messages.map((m) => {
      if (m.role === 'assistant' && m.toolCalls?.length) {
        return { role: 'assistant', content: m.content, tool_calls: m.toolCalls.map((c) => ({ function: { name: c.name, arguments: c.arguments } })) };
      }
      if (m.role === 'tool') return { role: 'tool', content: m.content, tool_name: m.name };
      return { role: m.role, content: m.content };
    });
  }

  async *chat(messages: ChatMessage[], options: GenerationOptions = {}): AsyncIterable<StreamEvent> {
    const cfg = this.cfg;
    const model = this.model();
    const body: any = {
      model,
      messages: this.convert(messages),
      stream: true,
      keep_alive: KEEP_ALIVE,
      options: {
        temperature: options.temperature ?? cfg.model.temperature,
        num_ctx: options.contextSize ?? cfg.model.contextSize,
        num_predict: (options.maxTokens ?? cfg.model.maxOutputTokens) + this.reasoningReserve(),
        // Code repeats itself legitimately (braces, indentation, names): a repetition penalty corrupts it.
        repeat_penalty: 1.0,
        top_k: 20,
        top_p: 0.8,
      },
    };
    if (options.format) body.format = options.format;
    if (options.tools?.length) {
      body.tools = options.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
    }
    if (cfg.ollama.think !== 'auto') body.think = cfg.ollama.think === 'on';

    let res = await this.post(body, options.signal);
    if (!res.ok) {
      const text = (await res.text().catch(() => '')).toLowerCase();
      if (res.status === 400 && text.includes('think') && body.think !== undefined) {
        this.deps.log.info('Model rejected the "think" option; retrying without it');
        delete body.think;
        res = await this.post(body, options.signal);
      } else {
        throw this.mapError(res.status, text, body.model);
      }
      if (!res.ok) throw this.mapError(res.status, (await res.text().catch(() => '')).toLowerCase(), body.model);
    }
    if (!res.body) throw new AssistantError('PROVIDER_HTTP', 'Ollama returned an empty response body');

    const strip = new ThinkStripper();
    let usage: { inputTokens?: number; outputTokens?: number } | undefined;
    let stopReason: string | undefined;
    try {
      for await (const line of readNDJSON(res.body)) {
        if (line.error) throw new AssistantError('PROVIDER_HTTP', `Ollama error: ${line.error}`);
        const msg = line.message;
        if (body.think === false && (msg?.thinking || msg?.content?.includes('<think>')) && !this.forcedThinking.has(model)) {
          this.forcedThinking.add(model);
          this.deps.log.warn(`Model "${model}" reasons even with think=off; reserving extra tokens for it.`);
        }
        if (msg?.content) {
          const t = strip.push(msg.content);
          if (t) yield { type: 'text', text: t };
        }
        for (const tc of msg?.tool_calls ?? []) {
          yield { type: 'toolCall', call: this.asCall(tc.function?.name ?? '', tc.function?.arguments, tc.id) };
        }
        if (line.done) { usage = { inputTokens: line.prompt_eval_count, outputTokens: line.eval_count }; stopReason = line.done_reason; }
      }
    } catch (e) {
      if (options.signal?.aborted) throw new AssistantError('CANCELLED', 'Generation stopped');
      throw e;
    }
    const rest = strip.flush();
    if (rest) yield { type: 'text', text: rest };
    yield { type: 'done', usage, stopReason };
  }

  private post(body: unknown, signal?: AbortSignal): Promise<Response> {
    return this.http(`${this.base}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
  }

  private mapError(status: number, text: string, model: string): Error {
    if (status === 404 || text.includes('not found')) {
      return new AssistantError('MODEL_MISSING', `Ollama model "${model}" is not installed.`, `Run "Local AI: Download Ollama Model" or "ollama pull ${model}".`);
    }
    if (text.includes('does not support tools')) {
      this.toolSupport.set(model, false);
      return new NativeToolsUnsupportedError();
    }
    return new AssistantError('PROVIDER_HTTP', `Ollama returned HTTP ${status}: ${text.slice(0, 400)}`);
  }
}
