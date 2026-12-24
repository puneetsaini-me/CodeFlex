import * as vscode from 'vscode';
import { AssistantConfig, ConfigSource, DEFAULT_CONFIG, normalizeBaseUrl } from './Settings';
import type { CloudProviderId, ConnectableCloudId, Disposable, ProviderId } from '../types';

const PROVIDERS: ProviderId[] = ['ollama', 'gemini', 'groq', 'openrouter', 'openai', 'anthropic'];

function num(v: unknown, d: number, min?: number, max?: number): number {
  let n = typeof v === 'number' && Number.isFinite(v) ? v : d;
  if (min !== undefined) n = Math.max(min, n);
  if (max !== undefined) n = Math.min(max, n);
  return n;
}
const str = (v: unknown, d: string) => (typeof v === 'string' ? v : d);
const modelId = (v: unknown, d: string) => (typeof v === 'string' && v.trim() ? v.trim() : d);
const endpoint = (v: unknown, d: string) => normalizeBaseUrl(typeof v === 'string' ? v : d, d);
const strArr = (v: unknown, d: string[]) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : d);

/** Reads `localAI.*` settings on every access so changes apply immediately (no restart). Values are validated and clamped. */
export class VsCodeConfig implements ConfigSource {
  private listeners = new Set<() => void>();
  private sub: vscode.Disposable;
  constructor() {
    this.sub = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('localAI')) this.listeners.forEach((l) => { try { l(); } catch { /* ignore */ } });
    });
  }
  get(): AssistantConfig {
    const c = vscode.workspace.getConfiguration('localAI');
    const D = DEFAULT_CONFIG;
    const provider = c.get<string>('provider', D.provider) as ProviderId;
    const think = c.get<string>('ollama.think', D.ollama.think);
    const autoInstall = c.get<string>('sqry.autoInstall', D.sqry.autoInstall);
    const strategy = c.get<string>('agent.strategy', D.agent.strategy);
    return {
      provider: PROVIDERS.includes(provider) ? provider : D.provider,
      localMode: c.get<boolean>('localMode', D.localMode),
      allowedLocalHosts: strArr(c.get('allowedLocalHosts'), D.allowedLocalHosts),
      ollama: { endpoint: str(c.get('ollama.endpoint'), D.ollama.endpoint) || D.ollama.endpoint, model: str(c.get('ollama.model'), D.ollama.model) || D.ollama.model, think: think === 'on' || think === 'auto' ? think : 'off' },
      models: {
        gemini: modelId(c.get('gemini.model'), D.models.gemini),
        groq: modelId(c.get('groq.model'), D.models.groq),
        openrouter: modelId(c.get('openrouter.model'), D.models.openrouter),
        openai: modelId(c.get('openai.model'), D.models.openai),
        anthropic: modelId(c.get('anthropic.model'), D.models.anthropic),
      } satisfies Record<CloudProviderId, string>,
      baseUrls: {
        gemini: endpoint(c.get('gemini.baseUrl'), D.baseUrls.gemini),
        groq: endpoint(c.get('groq.baseUrl'), D.baseUrls.groq),
        openrouter: endpoint(c.get('openrouter.baseUrl'), D.baseUrls.openrouter),
      } satisfies Record<ConnectableCloudId, string>,
      openaiBaseUrl: endpoint(c.get('openai.baseUrl'), D.openaiBaseUrl),
      model: { temperature: num(c.get('model.temperature'), D.model.temperature, 0, 2), contextSize: num(c.get('model.contextSize'), D.model.contextSize, 2048), maxOutputTokens: num(c.get('model.maxOutputTokens'), D.model.maxOutputTokens, 128) },
      context: { maxTokens: num(c.get('context.maxTokens'), D.context.maxTokens, 500) },
      sqry: { path: str(c.get('sqry.path'), ''), autoInstall: autoInstall === 'never' ? 'never' : 'prompt', threads: num(c.get('sqry.threads'), 0, 0) },
      index: { autoIndex: c.get<boolean>('index.autoIndex', D.index.autoIndex), exclude: strArr(c.get('index.exclude'), D.index.exclude), debounceMs: num(c.get('index.debounceMs'), D.index.debounceMs, 200), minUpdateIntervalMs: num(c.get('index.minUpdateIntervalMs'), D.index.minUpdateIntervalMs, 0) },
      agent: {
        maxIterations: num(c.get('agent.maxIterations'), D.agent.maxIterations, 1, 100), toolTimeoutMs: num(c.get('agent.toolTimeoutMs'), D.agent.toolTimeoutMs, 1000),
        commandTimeoutMs: num(c.get('agent.commandTimeoutMs'), D.agent.commandTimeoutMs, 1000), maxToolOutputChars: num(c.get('agent.maxToolOutputChars'), D.agent.maxToolOutputChars, 500),
        requirePlanApproval: c.get<boolean>('agent.requirePlanApproval', D.agent.requirePlanApproval), strategy: strategy === 'guided' || strategy === 'loop' ? strategy : 'auto', testCommand: str(c.get('agent.testCommand'), ''), buildCommand: str(c.get('agent.buildCommand'), ''),
      },
      logging: { logPrompts: c.get<boolean>('logging.logPrompts', D.logging.logPrompts) },
    };
  }
  onDidChange(l: () => void): Disposable { this.listeners.add(l); return { dispose: () => this.listeners.delete(l) }; }
  dispose() { this.sub.dispose(); this.listeners.clear(); }
}
