import { describe, it, expect } from 'vitest';
import { parseToolCalls, parseLooseJson } from '../../src/agent/ToolCallParser';
import { ConversationManager } from '../../src/agent/ConversationManager';

const known = (n: string) => ['read_file', 'edit_file', 'run_tests', 'search_symbols'].includes(n);
const parse = (t: string) => parseToolCalls(t, known);

describe('parseToolCalls (structured-output fallback for models without reliable tool calling)', () => {
  it('Qwen/Hermes <tool_call> blocks, several per message, surrounding prose preserved', () => {
    const r = parse('Let me look.\n<tool_call>\n{"name": "read_file", "arguments": {"path": "a.ts"}}\n</tool_call>\n<tool_call>{"name":"search_symbols","arguments":{"query":"auth"}}</tool_call>');
    expect(r.calls).toEqual([{ name: 'read_file', arguments: { path: 'a.ts' } }, { name: 'search_symbols', arguments: { query: 'auth' } }]);
    expect(r.text).toBe('Let me look.');
  });
  it('tolerates an unterminated final block (truncated generation)', () => {
    expect(parse('<tool_call>{"name":"run_tests","arguments":{}}').calls).toEqual([{ name: 'run_tests', arguments: {} }]);
  });
  it('fenced JSON with alternative key names (tool/args, function/parameters)', () => {
    expect(parse('```json\n{"tool": "read_file", "args": {"path": "x"}}\n```').calls[0]).toEqual({ name: 'read_file', arguments: { path: 'x' } });
    expect(parse('```\n{"function": "edit_file", "parameters": {"path": "x", "old_string": "a", "new_string": "b"}}\n```').calls[0].name).toBe('edit_file');
  });
  it('bare JSON naming a known tool; ignores JSON that is just data', () => {
    expect(parse('{"name":"read_file","arguments":{"path":"p"}}').calls).toHaveLength(1);
    const data = parse('The config is {"name":"my-app","version":"1.0.0"} and that is it.');
    expect(data.calls).toHaveLength(0);
    expect(data.text).toContain('my-app');
  });
  it('OpenAI style tool_calls envelope with stringified arguments', () => {
    const r = parse('{"tool_calls":[{"function":{"name":"read_file","arguments":"{\\"path\\":\\"z.ts\\"}"}}]}');
    expect(r.calls).toEqual([{ name: 'read_file', arguments: { path: 'z.ts' } }]);
  });
  it('repairs common small-model JSON mistakes', () => {
    expect(parse("<tool_call>{'name': 'read_file', 'arguments': {'path': 'a'}}</tool_call>").calls[0].arguments).toEqual({ path: 'a' });
    expect(parse('<tool_call>{name: "read_file", arguments: {path: "a",},}</tool_call>').calls[0].arguments).toEqual({ path: 'a' });
    expect(parse('<tool_call>{“name”: “read_file”, “arguments”: {“path”: “a”}}</tool_call>').calls).toHaveLength(1);
  });
  it('reports malformed blocks instead of silently dropping them', () => {
    const r = parse('<tool_call>this is not json at all</tool_call>');
    expect(r.calls).toHaveLength(0);
    expect(r.problems[0]).toContain('valid JSON');
    expect(parse('<tool_call>{"foo": 1}</tool_call>').problems[0]).toContain('no "name"');
  });
  it('strips leftover <think> blocks and returns plain answers untouched', () => {
    const r = parse('<think>hmm</think>The answer is 42.');
    expect(r.text).toBe('The answer is 42.');
    expect(r.calls).toHaveLength(0);
  });
  it('code examples in prose are not executed', () => {
    const r = parse('Use it like:\n```js\nconst x = {"name":"read_file"};\n```');
    expect(r.calls).toHaveLength(0);
  });
  it('parseLooseJson returns undefined for hopeless input', () => { expect(parseLooseJson('nope')).toBeUndefined(); });
});

describe('ConversationManager', () => {
  it('keeps recent turns within a token budget, newest first priority, and clears', () => {
    const c = new ConversationManager();
    for (let i = 0; i < 10; i++) c.add(`question ${i}`, `answer ${i} ` + 'x'.repeat(400));
    const h = c.history(400);
    expect(h.length).toBeGreaterThan(0);
    expect(h.at(-1)!.content).toContain('answer 9');
    expect(h.length).toBeLessThan(20);
    c.clear();
    expect(c.history(1000)).toEqual([]);
  });
  it('annotates changed files', () => {
    const c = new ConversationManager(); c.add('fix', 'done', ['a.ts']);
    expect(c.history(1000)[1].content).toContain('Files changed: a.ts');
  });
});
