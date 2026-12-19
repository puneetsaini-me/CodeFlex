import { describe, it, expect, vi, afterEach } from 'vitest';
import { startServer, ndjson, MockServer } from '../helpers/mockServer';
import { makeEnv, collect, userMsg } from '../helpers/factory';
import { OpenAIProvider } from '../../src/providers/OpenAIProvider';
import { AnthropicProvider } from '../../src/providers/AnthropicProvider';
import { GroqProvider } from '../../src/providers/GroqProvider';
import { GeminiProvider } from '../../src/providers/GeminiProvider';
import { OpenRouterProvider } from '../../src/providers/OpenRouterProvider';
import { SecretManager, MemorySecretStore } from '../../src/security/SecretManager';

let srv: MockServer | undefined;
afterEach(async () => { vi.restoreAllMocks(); await srv?.close(); srv = undefined; });

describe('Strict offline mode (localMode)', () => {
  it('blocks every cloud provider chat/status in local mode, without touching the network', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    const env = makeEnv({ localMode: true });
    for (const P of [OpenAIProvider, GroqProvider, OpenRouterProvider, AnthropicProvider, GeminiProvider]) {
      const p = new P(env.deps);
      await env.secrets.setApiKey(p.id, 'sk-test-key-1234567890');
      await expect(collect(p.chat([userMsg('secret source code')]))).rejects.toMatchObject({ code: 'LOCAL_MODE_BLOCKED' });
      const st = await p.checkStatus();
      expect(st.ok).toBe(false);
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('ProviderManager refuses to activate a cloud provider in local mode and has NO fallback', async () => {
    const env = makeEnv({ localMode: true, provider: 'openai' });
    expect(() => env.providers.active()).toThrowError(/Local Mode/);
    const st = await env.providers.status();
    expect(st.ok).toBe(false);
    env.config.update({ localMode: false });
    expect(env.providers.active().id).toBe('openai');
  });

  it('does not silently fall back to a cloud provider when Ollama is down', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    const env = makeEnv({ localMode: true, provider: 'ollama', ollama: { endpoint: 'http://127.0.0.1:1' } });
    await env.secrets.setApiKey('openai', 'sk-test-key-1234567890');
    await expect(collect(env.providers.active().chat([userMsg('x')]))).rejects.toBeTruthy();
    const hosts = spy.mock.calls.map((c) => new URL(String(c[0])).hostname);
    expect(hosts.every((h) => h === '127.0.0.1')).toBe(true);
  });

  it('rejects non-loopback Ollama endpoints unless allow-listed', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    const env = makeEnv({ localMode: true, ollama: { endpoint: 'http://gpu-box.lan:11434' } });
    await expect(collect(env.providers.ollama.chat([userMsg('x')]))).rejects.toMatchObject({ code: 'LOCAL_MODE_BLOCKED' });
    const st = await env.providers.ollama.checkStatus();
    expect(st.ok).toBe(false);
    expect(spy).not.toHaveBeenCalled();
    env.config.update({ allowedLocalHosts: ['gpu-box.lan'] });
    await expect(collect(env.providers.ollama.chat([userMsg('x')]))).rejects.not.toMatchObject({ code: 'LOCAL_MODE_BLOCKED' });
  });

  it('allows loopback Ollama while in local mode', async () => {
    srv = await startServer((req, res) => ndjson(res, [{ message: { content: 'ok' }, done: true }]));
    const env = makeEnv({ localMode: true, ollama: { endpoint: srv.url } });
    expect((await collect(env.providers.active().chat([userMsg('x')]))).text).toBe('ok');
  });

  it('switching providers takes effect without re-creating anything', () => {
    const env = makeEnv({ localMode: false });
    const seen: string[] = [];
    env.providers.onDidChange(() => seen.push(env.config.get().provider));
    for (const id of ['groq', 'openrouter', 'anthropic', 'gemini', 'ollama'] as const) { env.config.update({ provider: id }); expect(env.providers.active().id).toBe(id); }
    expect(seen).toEqual(['groq', 'openrouter', 'anthropic', 'gemini', 'ollama']);
  });

  it('API keys are stored via the secret store only', async () => {
    const store = new MemorySecretStore();
    const s = new SecretManager(store);
    await s.setApiKey('openai', '  sk-abc  ');
    expect(await s.getApiKey('openai')).toBe('sk-abc');
    expect(await store.get('localAI.apiKey.openai')).toBe('sk-abc');
    await s.clearApiKey('openai');
    expect(await s.hasApiKey('openai')).toBe(false);
  });
});
