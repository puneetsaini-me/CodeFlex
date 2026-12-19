import type { ProviderId, Disposable } from '../types';

export interface AssistantConfig {
  provider: ProviderId;
  localMode: boolean;
  allowedLocalHosts: string[];
  ollama: { endpoint: string; model: string; think: 'off' | 'on' | 'auto' };
  models: { gemini: string; groq: string; openai: string; anthropic: string };
  openaiBaseUrl: string;
  model: { temperature: number; contextSize: number; maxOutputTokens: number };
  context: { maxTokens: number };
  sqry: { path: string; autoInstall: 'prompt' | 'never'; threads: number };
  index: { autoIndex: boolean; exclude: string[]; debounceMs: number; minUpdateIntervalMs: number };
  agent: {
    maxIterations: number;
    toolTimeoutMs: number;
    commandTimeoutMs: number;
    maxToolOutputChars: number;
    requirePlanApproval: boolean;
    testCommand: string;
    buildCommand: string;
  };
  logging: { logPrompts: boolean };
}

export const DEFAULT_CONFIG: AssistantConfig = {
  provider: 'ollama',
  localMode: true,
  allowedLocalHosts: [],
  ollama: { endpoint: 'http://localhost:11434', model: 'qwen3:4b', think: 'off' },
  models: {
    gemini: 'gemini-2.5-flash',
    groq: 'llama-3.3-70b-versatile',
    openai: 'gpt-4.1-mini',
    anthropic: 'claude-sonnet-4-5',
  },
  openaiBaseUrl: 'https://api.openai.com/v1',
  model: { temperature: 0.2, contextSize: 8192, maxOutputTokens: 2048 },
  context: { maxTokens: 3500 },
  sqry: { path: '', autoInstall: 'prompt', threads: 0 },
  index: {
    autoIndex: true,
    exclude: ['node_modules/', '.git/', 'dist/', 'build/', 'coverage/', 'vendor/', '.venv/', 'target/'],
    debounceMs: 2500,
    minUpdateIntervalMs: 5000,
  },
  agent: {
    maxIterations: 14,
    toolTimeoutMs: 30000,
    commandTimeoutMs: 180000,
    maxToolOutputChars: 6000,
    requirePlanApproval: true,
    testCommand: '',
    buildCommand: '',
  },
  logging: { logPrompts: false },
};

export type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? (T[K] extends unknown[] ? T[K] : DeepPartial<T[K]>) : T[K] };

export function mergeConfig(base: AssistantConfig, patch: DeepPartial<AssistantConfig>): AssistantConfig {
  const out: any = JSON.parse(JSON.stringify(base));
  const apply = (target: any, src: any) => {
    for (const [k, v] of Object.entries(src ?? {})) {
      if (v === undefined) continue;
      if (v && typeof v === 'object' && !Array.isArray(v) && target[k] && typeof target[k] === 'object') apply(target[k], v);
      else target[k] = v;
    }
  };
  apply(out, patch);
  return out as AssistantConfig;
}

/** Source of the current configuration. Implemented by VS Code settings in production and a static object in tests. */
export interface ConfigSource {
  get(): AssistantConfig;
  onDidChange(listener: () => void): Disposable;
}

export class StaticConfigSource implements ConfigSource {
  private cfg: AssistantConfig;
  private listeners = new Set<() => void>();
  constructor(patch: DeepPartial<AssistantConfig> = {}) {
    this.cfg = mergeConfig(DEFAULT_CONFIG, patch);
  }
  get(): AssistantConfig {
    return this.cfg;
  }
  update(patch: DeepPartial<AssistantConfig>): void {
    this.cfg = mergeConfig(this.cfg, patch);
    for (const l of [...this.listeners]) l();
  }
  onDidChange(listener: () => void): Disposable {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }
}
