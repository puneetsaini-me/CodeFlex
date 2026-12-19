import { describe, it, expect, afterEach } from 'vitest';
import { startServer, ndjson, json, MockServer } from '../helpers/mockServer';
import { makeEnv, collect, userMsg } from '../helpers/factory';
import { AssistantError } from '../../src/utils/ErrorHandler';
import { NativeToolsUnsupportedError } from '../../src/providers/LLMProvider';

let srv: MockServer | undefined;
afterEach(async () => { await srv?.close(); srv = undefined; });

const chunk = (content: string, extra: any = {}) => ({ message: { role: 'assistant', content, ...extra }, done: false });
const done = { message: { role: 'assistant', content: '' }, done: true, prompt_eval_count: 11, eval_count: 7 };

describe('OllamaProvider', () => {
  it('streams text, strips <think>, reports usage, and sends the configured options', async () => {
    srv = await startServer((req, res) => ndjson(res, [chunk('<think>hmm'), chunk('</think>Hello '), chunk('world'), done], 25));
    const { providers } = makeEnv({ ollama: { endpoint: srv.url, model: 'qwen3:4b', think: 'off' }, model: { contextSize: 4096, temperature: 0.1 } });
    const r = await collect(providers.ollama.chat([userMsg('hi')], {}));
    expect(r.text).toBe('Hello world');
    expect(r.events.at(-1)).toEqual({ type: 'done', usage: { inputTokens: 11, outputTokens: 7 } });
    const body = srv.requests[0].body;
    expect(srv.requests[0].url).toBe('/api/chat');
    expect(body).toMatchObject({ model: 'qwen3:4b', stream: true, think: false, options: { num_ctx: 4096, temperature: 0.1 } });
  });

  it('sends tools and parses native tool calls; converts tool results', async () => {
    srv = await startServer((req, res) => ndjson(res, [chunk('', { tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a.ts' } } }] }), done]));
    const { providers } = makeEnv({ ollama: { endpoint: srv.url } });
    const tools = [{ name: 'read_file', description: 'read', parameters: { type: 'object' as const, properties: { path: { type: 'string' as const } } } }];
    const r = await collect(providers.ollama.chat([
      userMsg('go'),
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'search', arguments: { q: 'x' } }] },
      { role: 'tool', content: 'result', name: 'search', toolCallId: 'c1' },
    ], { tools }));
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]).toMatchObject({ name: 'read_file', arguments: { path: 'a.ts' } });
    const body = srv.requests[0].body;
    expect(body.tools[0]).toMatchObject({ type: 'function', function: { name: 'read_file' } });
    expect(body.messages[1].tool_calls[0].function).toEqual({ name: 'search', arguments: { q: 'x' } });
    expect(body.messages[2]).toEqual({ role: 'tool', content: 'result', tool_name: 'search' });
  });

  it('retries without "think" when the model rejects it', async () => {
    let n = 0;
    srv = await startServer((req, res) => {
      if (n++ === 0) return json(res, { error: 'registry.ollama.ai/x does not support thinking' }, 400);
      ndjson(res, [chunk('ok'), done]);
    });
    const { providers } = makeEnv({ ollama: { endpoint: srv.url, think: 'off' } });
    const r = await collect(providers.ollama.chat([userMsg('hi')]));
    expect(r.text).toBe('ok');
    expect(srv.requests[0].body.think).toBe(false);
    expect(srv.requests[1].body.think).toBeUndefined();
  });

  it('throws NativeToolsUnsupportedError and remembers it', async () => {
    srv = await startServer((req, res) => {
      if (req.url === '/api/show') return json(res, { capabilities: ['completion', 'tools'] });
      json(res, { error: 'registry.ollama.ai/library/gemma:2b does not support tools' }, 400);
    });
    const { providers } = makeEnv({ ollama: { endpoint: srv.url, model: 'gemma:2b' } });
    expect(await providers.ollama.supportsNativeTools()).toBe(true);
    await expect(collect(providers.ollama.chat([userMsg('x')], { tools: [{ name: 't', description: 'd', parameters: { type: 'object' } }] }))).rejects.toBeInstanceOf(NativeToolsUnsupportedError);
    expect(await providers.ollama.supportsNativeTools()).toBe(false);
  });

  it('detects capabilities via /api/show and falls back to name heuristics', async () => {
    srv = await startServer((req, res) => (req.url === '/api/show' ? json(res, { capabilities: ['completion'] }) : json(res, {})));
    const a = makeEnv({ ollama: { endpoint: srv.url, model: 'qwen3:4b' } });
    expect(await a.providers.ollama.supportsNativeTools()).toBe(false);
    await srv.close();
    srv = await startServer((req, res) => json(res, {}, 404));
    const b = makeEnv({ ollama: { endpoint: srv.url, model: 'qwen3:4b' } });
    expect(await b.providers.ollama.supportsNativeTools()).toBe(true);
  });

  it('maps a missing model to MODEL_MISSING', async () => {
    srv = await startServer((req, res) => json(res, { error: "model 'qwen3:4b' not found" }, 404));
    const { providers } = makeEnv({ ollama: { endpoint: srv.url } });
    await expect(collect(providers.ollama.chat([userMsg('x')]))).rejects.toMatchObject({ code: 'MODEL_MISSING' });
  });

  it('reports connection errors instead of hanging or falling back', async () => {
    const { providers } = makeEnv({ ollama: { endpoint: 'http://127.0.0.1:1' } });
    await expect(collect(providers.ollama.chat([userMsg('x')]))).rejects.toBeInstanceOf(AssistantError);
    const st = await providers.ollama.checkStatus();
    expect(st.ok).toBe(false);
    expect(st.details).toMatchObject({ running: false });
    expect(st.message).toContain('ollama serve');
  });

  it('checkStatus: running + model installed / running + model missing', async () => {
    srv = await startServer((req, res) => (req.url === '/api/version' ? json(res, { version: '0.9.0' }) : json(res, { models: [{ name: 'qwen3:4b' }, { name: 'llama3.2:latest' }] })));
    const ok = await makeEnv({ ollama: { endpoint: srv.url, model: 'qwen3:4b' } }).providers.ollama.checkStatus();
    expect(ok).toMatchObject({ ok: true, details: { running: true, modelInstalled: true } });
    const latest = await makeEnv({ ollama: { endpoint: srv.url, model: 'llama3.2' } }).providers.ollama.checkStatus();
    expect(latest.ok).toBe(true);
    const missing = await makeEnv({ ollama: { endpoint: srv.url, model: 'qwen3:8b' } }).providers.ollama.checkStatus();
    expect(missing).toMatchObject({ ok: false, details: { running: true, modelInstalled: false } });
    expect(missing.message).toContain('Download Ollama Model');
  });

  it('pullModel streams progress and surfaces errors', async () => {
    srv = await startServer((req, res) => ndjson(res, [{ status: 'pulling manifest' }, { status: 'pulling', completed: 50, total: 100 }, { status: 'success' }]));
    const { providers } = makeEnv({ ollama: { endpoint: srv.url } });
    const seen: any[] = [];
    await providers.ollama.pullModel('qwen3:4b', (p) => seen.push(p));
    expect(seen.map((s) => s.status)).toEqual(['pulling manifest', 'pulling', 'success']);
    expect(srv.requests[0].body).toEqual({ model: 'qwen3:4b', stream: true });
    await srv.close();
    srv = await startServer((req, res) => ndjson(res, [{ error: 'pull model manifest: file does not exist' }]));
    await expect(makeEnv({ ollama: { endpoint: srv.url } }).providers.ollama.pullModel('nope', () => {})).rejects.toThrow('does not exist');
  });

  it('cancellation via AbortSignal ends the stream with CANCELLED', async () => {
    srv = await startServer((req, res) => { res.write(JSON.stringify(chunk('partial')) + '\n'); /* never ends */ });
    const { providers } = makeEnv({ ollama: { endpoint: srv.url } });
    const ac = new AbortController();
    const p = collect(providers.ollama.chat([userMsg('x')], { signal: ac.signal }));
    setTimeout(() => ac.abort(), 100);
    await expect(p).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});
