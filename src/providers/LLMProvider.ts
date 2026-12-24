import type { ChatMessage, GenerationOptions, ProviderId, ProviderStatus, StreamEvent } from '../types';

/** Thrown by a provider when the selected model rejects native tool/function calling. */
export class NativeToolsUnsupportedError extends Error {
  constructor(message = 'Model does not support native tool calling') {
    super(message);
    this.name = 'NativeToolsUnsupportedError';
  }
}

/** Provider-independent LLM interface. The rest of the extension only ever sees this. */
export interface LLMProvider {
  readonly id: ProviderId;
  readonly displayName: string;
  /** True when inference happens on this machine. */
  readonly isLocal: boolean;
  /** Currently configured model name. */
  model(): string;
  checkStatus(signal?: AbortSignal): Promise<ProviderStatus>;
  /** Whether the configured model supports native tool calling (false => prompt-based fallback). */
  supportsNativeTools(): Promise<boolean>;
  /** True for small local models: code changes then use the guided, harness-driven pipeline (strategy "auto"). */
  readonly preferGuided?: boolean;
  /** Tokens the model spends on hidden reasoning; kept free in the context window and added to the output limit. */
  reasoningReserve?(): number;
  /** A one-line warning when the configured model is a poor fit for agent work. */
  modelAdvice?(): string | undefined;
  /** Stream a chat completion. Throws AssistantError on connection/auth problems. */
  chat(messages: ChatMessage[], options?: GenerationOptions): AsyncIterable<StreamEvent>;
}
