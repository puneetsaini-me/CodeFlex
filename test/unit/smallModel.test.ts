import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { applyReply } from '../../src/agent/guided/apply';
import { codeBlocks, editBlocks, stripReasoning } from '../../src/agent/guided/reply';
import { StaticConfigSource } from '../../src/config/Settings';
import { analyzeQuery } from '../../src/context/QueryAnalyzer';
import { TokenBudgetManager } from '../../src/context/TokenBudgetManager';
import { OllamaProvider } from '../../src/providers/OllamaProvider';
import { LocalModeGuard } from '../../src/security/LocalModeGuard';
import { replaceBlock } from '../../src/tools/EditMatcher';
import type { ChatMessage } from '../../src/types';
import { Logger } from '../../src/utils/Logger';
import { agent, project, read } from './support/scripted';

describe('intent detection', () => {
  it.each([
    'Could you please add a --json flag to the CLI?', 'I would like you to add pagination to the list endpoint',
    'New feature: users should be able to export reports as CSV', 'We need an endpoint that returns the health status',
    'Now the service should also cache results for 5 minutes', 'Can we have a dark mode toggle?', 'find the bug and fix it',
    'When a user logs out, clear the session cache', '/code the health check', 'yes, do it',
  ])('treats %j as a change', (q) => expect(analyzeQuery(q).wantsEdit).toBe(true));

  it.each([
    'Where is the retry logic?', 'How do I add a new route?', 'Should I use Redis here?', 'Why is login failing?',
    'Can you explain how caching works?', 'I need to understand how billing works', 'thanks, that should work', '/ask add retry support',
  ])('treats %j as a question', (q) => expect(analyzeQuery(q).wantsEdit).toBe(false));
});

describe('tolerant matching', () => {
  const file = 'class A {\n  run() {\n    const x = 1;\n    return x;\n  }\n}\n';
  it('re-indents a flattened block', () => {
    const r = replaceBlock(file, 'run() {\nconst x = 1;\nreturn x;\n}', 'run() {\nconst x = 2;\nif (x) {\nreturn x;\n}\nreturn 0;\n}');
    expect(r.ok && r.content).toBe('class A {\n  run() {\n    const x = 2;\n    if (x) {\n      return x;\n    }\n    return 0;\n  }\n}\n');
  });
  it('drops copied line numbers and keeps CRLF', () => {
    const r = replaceBlock(file.replace(/\n/g, '\r\n'), '  3|     const x = 1;', '  3|     const x = 9;');
    expect(r.ok && r.content).toContain('    const x = 9;\r\n');
  });
  it('refuses ambiguous and unrelated blocks', () => {
    expect(replaceBlock('a();\nb();\na();\n', 'a();', 'c();')).toMatchObject({ ok: false, reason: 'ambiguous' });
    expect(replaceBlock(file, 'totally different line', 'x', { fuzzy: true })).toMatchObject({ ok: false, reason: 'not-found' });
  });
});

describe('reply handling', () => {
  const base = { truncated: false, file: 'a.js', change: 'add g', task: 'add g', before: 'function f() {}\n' };
  it('reads fences, blocks and reasoning leftovers', () => {
    expect(codeBlocks('```js\nx\n```\n```\ny')).toEqual([{ code: 'x', closed: true }, { code: 'y', closed: false }]);
    expect(editBlocks('File: src/a.js\n<<<<<<< SEARCH\na\n=======\nb\n>>>>>>> REPLACE').blocks).toEqual([{ file: 'src/a.js', search: 'a', replace: 'b' }]);
    expect(stripReasoning('thinking about it</think>\nanswer')).toBe('answer');
  });
  it('rejects truncated, unchanged, duplicate and elided replies', () => {
    expect(applyReply({ ...base, format: 'whole', truncated: true, text: '```js\nfunction f() {' })).toMatchObject({ ok: false, cutOff: true });
    expect(applyReply({ ...base, format: 'whole', text: '```js\nfunction f() {}\n```' })).toMatchObject({ ok: false, error: expect.stringContaining('did not change') });
    expect(applyReply({ ...base, format: 'whole', text: '```js\nfunction f() {}\nfunction f() { return 1; }\n```' })).toMatchObject({ ok: false, error: expect.stringContaining('defined twice') });
    expect(applyReply({ ...base, format: 'whole', text: '```js\n// ... existing code ...\nfunction g() {}\n```' })).toMatchObject({ ok: false, error: expect.stringContaining('left code out') });
  });
  it('allows removing code only when the request says so', () => {
    const before = 'function f() {}\nfunction legacy() {}\n';
    const text = '```js\nfunction f() {}\n```';
    expect(applyReply({ ...base, before, format: 'whole', text, change: 'remove completed items from the list', task: 'x' }).ok).toBe(false);
    expect(applyReply({ ...base, before, format: 'whole', text, change: 'delete the legacy helper', task: 'x' }).ok).toBe(true);
  });
});

describe('history trimming', () => {
  it('never drops the current request, even behind long earlier turns', () => {
    const long = (s: string) => `${s} ${'x'.repeat(3000)}`;
    const messages: ChatMessage[] = [
      { role: 'user', content: long('OLD') }, { role: 'assistant', content: long('old answer') },
      { role: 'user', content: long('CURRENT'), pinned: true },
      { role: 'assistant', content: '', toolCalls: [{ id: '1', name: 'read_file', arguments: {} }] }, { role: 'tool', content: 'ok', toolCallId: '1' },
    ];
    const fitted = new TokenBudgetManager().fit(messages, 1200);
    expect(fitted.map((m) => m.content.slice(0, 7))).toContain('CURRENT');
    expect(fitted.some((m) => m.content.startsWith('OLD'))).toBe(false);
  });
});

describe('thinking-only models', () => {
  async function chat(model: string, thinking: string) {
    const bodies: any[] = [];
    const server = http.createServer((req, res) => {
      let data = '';
      req.on('data', (c) => (data += c));
      req.on('end', () => {
        bodies.push(JSON.parse(data));
        res.end(`${JSON.stringify({ message: { thinking, content: 'hi' } })}\n${JSON.stringify({ done: true, done_reason: 'length' })}\n`);
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const config = new StaticConfigSource({ ollama: { endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, model } });
    const log = new Logger().scope('t');
    const provider = new OllamaProvider({ config, guard: new LocalModeGuard(config, log), secrets: {} as any, log });
    const events: any[] = [];
    for (let i = 0; i < 2; i++) for await (const e of provider.chat([{ role: 'user', content: 'x' }])) events.push(e);
    server.close();
    return { provider, bodies, events };
  }

  it('gives qwen3:4b room to think and recommends the instruct build', async () => {
    const { provider, bodies, events } = await chat('qwen3:4b', 'hmm');
    expect(bodies[0].options.num_predict).toBeGreaterThan(2048);
    expect(bodies[0].keep_alive).toBe('30m');
    expect(provider.modelAdvice()).toContain('qwen3:4b-instruct-2507-q4_K_M');
    expect(events.filter((e) => e.type === 'done')[0].stopReason).toBe('length');
  });

  it('keeps the normal budget for the instruct build, and learns when a model thinks anyway', async () => {
    const quiet = await chat('qwen3:4b-instruct-2507-q4_K_M', '');
    expect(quiet.bodies[1].options.num_predict).toBe(2048);
    expect(quiet.provider.modelAdvice()).toBeUndefined();
    const noisy = await chat('some-model:4b', 'reasoning');
    expect(noisy.bodies[0].options.num_predict).toBe(2048);
    expect(noisy.bodies[1].options.num_predict).toBeGreaterThan(2048);
  });
});

describe('tool loop with a small model', () => {
  it('shows code as text and allows re-reading after a failed edit', async () => {
    const root = project({ 'src/a.js': 'const value = "one";\nmodule.exports = { value };\n' });
    const script = [
      { calls: [{ id: '1', name: 'read_file', arguments: { path: 'src/a.js' } }] },
      { calls: [{ id: '2', name: 'edit_file', arguments: { path: 'src/a.js', old_string: 'nope', new_string: 'x' } }] },
      { calls: [{ id: '3', name: 'read_file', arguments: { path: 'src/a.js' } }] },
      'done',
    ];
    const a = agent({ root, config: { agent: { strategy: 'loop' } }, model: (c) => script[c.n - 1] ?? 'done' });
    await a.run('/ask what is value?');
    const results = a.calls[3].messages.filter((m) => m.role === 'tool').map((m) => m.content);
    expect(results[0]).toContain('src/a.js lines 1-3 of 3');
    expect(results[0]).toContain('1| const value = "one";');
    expect(results[1]).toMatch(/^ERROR: /);
    expect(results[2]).not.toContain('Duplicate');
    expect(a.calls[0].options.tools!.map((t) => t.name)).not.toContain('apply_patch');
    expect(read(root, 'src/a.js')).toContain('"one"');
  });
});
