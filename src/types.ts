/** Shared, vscode-independent types used across the extension core. */

export type ProviderId = 'ollama' | 'gemini' | 'groq' | 'openrouter' | 'openai' | 'anthropic';
export type CloudProviderId = Exclude<ProviderId, 'ollama'>;
/** Cloud providers that ask for a base URL, API key, and model ID when connecting. */
export type ConnectableCloudId = 'openrouter' | 'groq' | 'gemini';
export const CLOUD_PROVIDERS: readonly CloudProviderId[] = ['gemini', 'groq', 'openrouter', 'openai', 'anthropic'];
export const CONNECTABLE_CLOUD: readonly ConnectableCloudId[] = ['openrouter', 'groq', 'gemini'];

export function isCloudProvider(id: ProviderId): id is CloudProviderId {
  return (CLOUD_PROVIDERS as readonly string[]).includes(id);
}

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
  /** The current request: never dropped when the history is trimmed to the context window. */
  pinned?: boolean;
}

export interface GenerationOptions {
  temperature?: number;
  maxTokens?: number;
  contextSize?: number;
  tools?: ToolSpec[];
  signal?: AbortSignal;
  /** Constrain the reply to JSON (Ollama structured outputs). Providers without support ignore it. */
  format?: 'json' | JsonSchema;
}

export type StreamEvent =
  | { type: 'text'; text: string }
  | { type: 'toolCall'; call: ToolCall }
  /** stopReason 'length' means the reply was cut off by the output limit and must not be treated as complete. */
  | { type: 'done'; usage?: { inputTokens?: number; outputTokens?: number }; stopReason?: string };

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
