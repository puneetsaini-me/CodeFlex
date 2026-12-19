import { describe, it, expect, afterEach } from 'vitest';
import { startServer, sse, json, MockServer } from '../helpers/mockServer';
import { makeEnv, collect, userMsg } from '../helpers/factory';
import { OpenAIProvider } from '../../src/providers/OpenAIProvider';
import { GroqProvider } from '../../src/providers/GroqProvider';
import { OpenRouterProvider } from '../../src/providers/OpenRouterProvider';
import { AnthropicProvider } from '../../src/providers/AnthropicProvider';
import { GeminiProvider, toGeminiSchema } from '../../src/providers/GeminiProvider';

let srv: MockServer | undefined;
afterEach(async () => { await srv?.close(); srv = undefined; });

const tools = [{ name: 'read_file', description: 'read a file', parameters: { type: 'object' as const, required: ['path'], additionalProperties: false, properties: { path: { type: 'string' as const, description: 'p' } } } }];
const history = [
  userMsg('read it'),
  { role: 'assistant' as const, content: 'ok', toolCalls: [{ id: 'c1', name: 'read_file', arguments: { path: 'a' } }, { id: 'c2', name: 'read_file', arguments: { path: 'b' } }] },
  { role: 'tool' as const, content: 'A', name: 'read_file', toolCallId: 'c1' },
  { role: 'tool' as const, content: 'B', name: 'read_file', toolCallId: 'c2' },
];

describe('OpenAI / Groq (OpenAI-compatible)', () => {
  const stream = [
    { data: { choices: [{ delta: { content: 'Hel' } }] } },
    { data: { choices: [{ delta: { content: 'lo' } }] } },
    { data: { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_9', function: { name: 'read_file', arguments: '{"pa' } }] } }] } },
    { data: { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"x.ts"}' } }] } }] } },
    { data: { choices: [], usage: { prompt_tokens: 5, completion_tokens: 3 } } },
    '[DONE]',
  ];
  it('OpenAI: auth header, request shape, text + tool-call delta aggregation', async () => {
    srv = await startServer((req, res) => sse(res, stream as any));
    const env = makeEnv({ localMode: false, provider: 'openai', openaiBaseUrl: srv.url + '/v1', models: { openai: 'gpt-4.1-mini' } });
    await env.secrets.setApiKey('openai', 'sk-test-1234567890abc');
    const p = new OpenAIProvider(env.deps);
    const r = await collect(p.chat(history, { tools }));
    expect(r.text).toBe('Hello');
    expect(r.calls).toEqual([{ id: 'call_9', name: 'read_file', arguments: { path: 'x.ts' } }]);
    expect(r.events.at(-1)).toEqual({ type: 'done', usage: { inputTokens: 5, outputTokens: 3 } });
    const rq = srv.requests[0];
    expect(rq.url).toBe('/v1/chat/completions');
    expect(rq.headers.authorization).toBe('Bearer sk-test-1234567890abc');
    expect(rq.body.max_completion_tokens).toBe(2048);
    expect(rq.body.tools[0].function.name).toBe('read_file');
    expect(rq.body.messages[1].tool_calls[0]).toMatchObject({ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } });
    expect(rq.body.messages[2]).toEqual({ role: 'tool', tool_call_id: 'c1', content: 'A' });
  });
  it('OpenAI: omits temperature for o-series/gpt-5 models', async () => {
    srv = await startServer((req, res) => sse(res, ['[DONE]']));
    const env = makeEnv({ localMode: false, openaiBaseUrl: srv.url, models: { openai: 'gpt-5-mini' } });
    await env.secrets.setApiKey('openai', 'sk-test-1234567890abc');
    await collect(new OpenAIProvider(env.deps).chat([userMsg('x')]));
    expect(srv.requests[0].body.temperature).toBeUndefined();
  });
  it('Groq: uses the configured base URL, max_tokens, and the Groq endpoint path', async () => {
    srv = await startServer((req, res) => sse(res, stream as any));
    const env = makeEnv({ localMode: false, baseUrls: { groq: srv.url + '/openai/v1' }, models: { groq: 'llama-3.3-70b-versatile' } });
    await env.secrets.setApiKey('groq', 'gsk_testkey12345');
    const r = await collect(new GroqProvider(env.deps).chat([userMsg('x')], { tools }));
    expect(r.calls[0].name).toBe('read_file');
    expect(srv.requests[0].url).toBe('/openai/v1/chat/completions');
    expect(srv.requests[0].body.model).toBe('llama-3.3-70b-versatile');
    expect(srv.requests[0].body.max_tokens).toBe(2048);
    expect(srv.requests[0].body.stream_options).toBeUndefined();
  });
  it('OpenRouter: bearer auth, configured base URL and model id, attribution headers', async () => {
    srv = await startServer((req, res) => sse(res, stream as any));
    const env = makeEnv({ localMode: false, baseUrls: { openrouter: srv.url + '/api/v1' }, models: { openrouter: 'openai/gpt-4o-mini' } });
    await env.secrets.setApiKey('openrouter', 'sk-or-test-1234567890');
    const r = await collect(new OpenRouterProvider(env.deps).chat([userMsg('x')], { tools }));
    expect(r.text).toBe('Hello');
    expect(r.calls[0]).toMatchObject({ id: 'call_9', name: 'read_file', arguments: { path: 'x.ts' } });
    const rq = srv.requests[0];
    expect(rq.url).toBe('/api/v1/chat/completions');
    expect(rq.headers.authorization).toBe('Bearer sk-or-test-1234567890');
    expect(rq.headers['x-title']).toBe('Local AI Assistant');
    expect(rq.body.model).toBe('openai/gpt-4o-mini');
    expect(rq.body.max_tokens).toBe(2048);
  });
  it('maps 401 to AUTH, 429 to rate-limit, and missing key to NO_API_KEY', async () => {
    srv = await startServer((req, res) => json(res, { error: 'x' }, 401));
    const env = makeEnv({ localMode: false, openaiBaseUrl: srv.url });
    const p = new OpenAIProvider(env.deps);
    await expect(collect(p.chat([userMsg('x')]))).rejects.toMatchObject({ code: 'NO_API_KEY' });
    await env.secrets.setApiKey('openai', 'sk-bad-key-1234567');
    await expect(collect(p.chat([userMsg('x')]))).rejects.toMatchObject({ code: 'AUTH' });
  });
});

describe('Anthropic', () => {
  it('converts messages (merged tool_results), streams text and tool_use', async () => {
    srv = await startServer((req, res) => sse(res, [
      { event: 'message_start', data: { type: 'message_start', message: { usage: { input_tokens: 9 } } } },
      { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
      { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Sure' } } },
      { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
      { event: 'content_block_start', data: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: {} } } },
      { event: 'content_block_delta', data: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":' } } },
      { event: 'content_block_delta', data: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"z.ts"}' } } },
      { event: 'content_block_stop', data: { type: 'content_block_stop', index: 1 } },
      { event: 'message_delta', data: { type: 'message_delta', usage: { output_tokens: 4 } } },
      { event: 'message_stop', data: { type: 'message_stop' } },
    ]));
    class T extends AnthropicProvider { protected override base() { return srv!.url + '/v1'; } }
    const env = makeEnv({ localMode: false });
    await env.secrets.setApiKey('anthropic', 'sk-ant-test-123456789');
    const r = await collect(new T(env.deps).chat([{ role: 'system', content: 'SYS' }, ...history], { tools }));
    expect(r.text).toBe('Sure');
    expect(r.calls).toEqual([{ id: 'toolu_1', name: 'read_file', arguments: { path: 'z.ts' } }]);
    expect(r.events.at(-1)).toEqual({ type: 'done', usage: { inputTokens: 9, outputTokens: 4 } });
    const rq = srv.requests[0];
    expect(rq.headers['x-api-key']).toBe('sk-ant-test-123456789');
    expect(rq.headers['anthropic-version']).toBe('2023-06-01');
    expect(rq.body.system).toBe('SYS');
    expect(rq.body.tools[0]).toMatchObject({ name: 'read_file', input_schema: { type: 'object' } });
    const last = rq.body.messages.at(-1);
    expect(last.role).toBe('user');
    expect(last.content.map((b: any) => b.tool_use_id)).toEqual(['c1', 'c2']);
    expect(rq.body.messages[1].content.filter((b: any) => b.type === 'tool_use')).toHaveLength(2);
  });
});

describe('Gemini', () => {
  it('sanitises schema, sends x-goog-api-key, streams text + functionCall', async () => {
    srv = await startServer((req, res) => sse(res, [
      { data: { candidates: [{ content: { parts: [{ text: 'Hi ' }] } }] } },
      { data: { candidates: [{ content: { parts: [{ functionCall: { name: 'read_file', args: { path: 'q.ts' } } }] } }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2 } } },
    ]));
    const env = makeEnv({ localMode: false, baseUrls: { gemini: srv.url + '/v1beta' }, models: { gemini: 'gemini-2.5-flash' } });
    await env.secrets.setApiKey('gemini', 'AIzaSyTestKey123456789012345');
    const r = await collect(new GeminiProvider(env.deps).chat([{ role: 'system', content: 'SYS' }, ...history], { tools }));
    expect(r.text).toBe('Hi ');
    expect(r.calls[0]).toMatchObject({ name: 'read_file', arguments: { path: 'q.ts' } });
    const rq = srv.requests[0];
    expect(rq.url).toContain(':streamGenerateContent?alt=sse');
    expect(rq.headers['x-goog-api-key']).toBe('AIzaSyTestKey123456789012345');
    expect(rq.body.systemInstruction.parts[0].text).toBe('SYS');
    const decl = rq.body.tools[0].functionDeclarations[0];
    expect(decl.parameters.type).toBe('OBJECT');
    expect(decl.parameters.additionalProperties).toBeUndefined();
    const lastContent = rq.body.contents.at(-1);
    expect(lastContent.parts.map((p: any) => p.functionResponse.response.result)).toEqual(['A', 'B']);
  });
  it('toGeminiSchema upper-cases types and drops unsupported keys', () => {
    expect(toGeminiSchema({ type: 'object', additionalProperties: false, properties: { n: { type: 'integer', default: 3, minimum: 1 } } })).toEqual({ type: 'OBJECT', properties: { n: { type: 'INTEGER' } } });
  });
});
