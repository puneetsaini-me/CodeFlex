/** Shared, vscode-independent types used across the extension core. */

export type ProviderId = 'ollama' | 'gemini' | 'groq' | 'openai' | 'anthropic';
export const CLOUD_PROVIDERS: readonly ProviderId[] = ['gemini', 'groq', 'openai', 'anthropic'];

export interface JsonSchema {
  type?: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object';
  description?: string;
  enum?: ReadonlyArray<string | number>;
  properties?: Record<string, JsonSchema>;
  required?: readonly string[];
  items?: JsonSchema;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  additionalProperties?: boolean;
  default?: unknown;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: JsonSchema;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ChatMessage {
  role: ChatRole;
  content: string;
  /** Assistant messages: tool calls requested by the model. */
  toolCalls?: ToolCall[];
  /** Tool messages: id of the call this result answers. */
  toolCallId?: string;
  /** Tool messages: name of the tool. */
  name?: string;
}

export interface GenerationOptions {
  temperature?: number;
  maxTokens?: number;
  contextSize?: number;
  tools?: ToolSpec[];
  signal?: AbortSignal;
}

export type StreamEvent =
  | { type: 'text'; text: string }
  | { type: 'toolCall'; call: ToolCall }
  | { type: 'done'; usage?: { inputTokens?: number; outputTokens?: number } };

export interface ProviderStatus {
  provider: ProviderId;
  ok: boolean;
  model: string;
  /** Human readable one-liner for UI. */
  message: string;
  /** Provider specific details (Ollama: running / modelInstalled / installedModels). */
  details?: Record<string, unknown>;
}

export interface Disposable {
  dispose(): void;
}
