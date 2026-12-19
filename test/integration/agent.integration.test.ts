import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { hasSqry, makeFixtureRepo } from '../helpers/fixtureRepo';
import { MockProvider, MockInvocation } from '../helpers/mockProvider';
import { makeAgentHarness, AgentHarness } from '../helpers/agentHarness';
import { NativeToolsUnsupportedError } from '../../src/providers/LLMProvider';
import { AssistantError } from '../../src/utils/ErrorHandler';

const live: AgentHarness[] = [];
afterEach(() => { while (live.length) live.pop()!.h.dispose(); });
const mk = async (...a: Parameters<typeof makeAgentHarness>) => { const x = await makeAgentHarness(...a); live.push(x); return x; };
const toolNames = (inv: MockInvocation) => (inv.tools ?? []).map((t) => t.name);
const lastTool = (inv: MockInvocation) => JSON.parse([...inv.messages].reverse().find((m) => m.role === 'tool')!.content);
const ev = (a: AgentHarness, type: string) => a.events.filter((e) => e.type === type) as any[];

describe.skipIf(!hasSqry)('Agent: read-only questions (multi-step, real sqry)', () => {
  it('"Find where authentication is implemented": retrieves context, calls tools, answers, never offers write tools', async () => {
    const p = new MockProvider((inv) => {
      if (inv.index === 0) return { calls: [{ name: 'find_definition', arguments: { symbol: 'login' } }] };
      if (inv.index === 1) return { calls: [{ name: 'find_callers', arguments: { symbol: 'login' } }] };
      return { text: 'Authentication lives in src/auth.js:6 (`login`), which calls validateCredentials; it is invoked from src/http.js:8.' };
    });
    const a = await mk(makeFixtureRepo(), p, { sqry: true });
    const r = await a.run('Find where authentication is implemented.');
    expect(r.cancelled).toBe(false);
    expect(r.iterations).toBe(3);
    expect(r.toolCalls).toBe(2);
    expect(r.text).toContain('src/auth.js:6');
    expect(ev(a, 'context')[0]).toMatchObject({ intent: 'locate', source: expect.stringMatching(/sqry|mixed/) });
    expect(ev(a, 'context')[0].files.map((f: any) => f.file)).toContain('src/auth.js');
    expect(ev(a, 'toolEnd').map((e) => [e.name, e.ok])).toEqual([['find_definition', true], ['find_callers', true]]);
    // first LLM request: retrieved context is in the user message, write tools are NOT offered
    const first = p.invocations[0];
    expect(first.messages.at(-1)!.content).toContain('# Retrieved repository context');
    expect(first.messages.at(-1)!.content).toMatch(/src\/auth\.js:\d+-\d+/);
    expect(toolNames(first)).toContain('find_definition');
    expect(toolNames(first)).not.toContain('edit_file');
    expect(first.messages[0].content).toContain('do not modify files');
    // tool results are fed back to the model
    expect(lastTool(p.invocations[1]).data.definitions[0].code).toContain('function login');
    expect(lastTool(p.invocations[2]).data.callers.length).toBeGreaterThan(0);
    // conversation memory keeps only the final answer
    expect(a.conversation.all()).toHaveLength(1);
    expect(a.approvals).toHaveLength(0);
  });

  it('"Explain the architecture": overview is injected into the context', async () => {
    const p = new MockProvider([{ text: 'It is a small JS service with auth and http modules.' }]);
    const a = await mk(makeFixtureRepo(), p, { sqry: true });
    await a.run('Explain the architecture of this repository.');
    expect(p.invocations[0].messages.at(-1)!.content).toContain('## Repository overview');
  });
});

describe.skipIf(!hasSqry)('Agent: feature implementation workflow (plan → approve → edit → test → fix → summary)', () => {
  const PLAN = '## Plan\n1. Add a retry loop with backoff to HttpClient.send\n2. Cover it with a test\n## Files\n- src/http.js — retry loop\n- test/http.test.js — new test\n## Tests\n- node --test';

  function featureScript(opts: { breakFirst: boolean }) {
    return (inv: MockInvocation) => {
      const sawNudge = (s: string) => inv.messages.some((m) => m.role === 'user' && m.content.includes(s));
      switch (inv.index) {
        case 0: return { calls: [{ name: 'find_definition', arguments: { symbol: 'HttpClient' } }] };
        case 1: return { calls: [{ name: 'read_file', arguments: { path: 'src/http.js' } }] };
        case 2: return { text: PLAN };
        case 3: return { calls: [{ name: 'edit_file', arguments: { path: 'src/http.js', old_string: "async send(method, url) { return fetchImpl(method, url); }", new_string: `async send(method, url, attempts = 3) {\n    let lastErr;\n    for (let i = 0; i < attempts; i++) {\n      try { return await fetchImpl(method, url${opts.breakFirst ? ', oops' : ''}); } catch (e) { lastErr = e; }\n    }\n    throw lastErr;\n  }` } }] };
        case 4: return { calls: [{ name: 'create_file', arguments: { path: 'test/http.test.js', content: "const test = require('node:test');\nconst assert = require('node:assert');\nconst { HttpClient } = require('../src/http');\ntest('send retries and returns', async () => { assert.strictEqual(await new HttpClient().send('GET', '/x'), 'GET /x'); });\n" } }] };
        case 5: return { text: 'I have implemented the retry logic.' };          // tries to stop without verifying → nudged
        case 6: if (!sawNudge('have not verified')) return { text: 'no nudge?' }; return { calls: [{ name: 'run_tests', arguments: {} }] };
        case 7: return opts.breakFirst ? { text: 'The tests ran; I think we are done.' } /* tries to stop on a red run → must be nudged to fix */ : { text: 'Implemented retry in src/http.js:7 and added test/http.test.js. All tests pass (3 passed).' };
        case 8: if (!opts.breakFirst) return { text: 'unexpected' };
          if (!sawNudge('failed')) return { text: 'finishing despite failure' };
          return { calls: [{ name: 'edit_file', arguments: { path: 'src/http.js', old_string: ', oops', new_string: '' } }] };
        case 9: return { calls: [{ name: 'run_tests', arguments: {} }] };
        default: return { text: 'Implemented retry in src/http.js and added test/http.test.js. All tests pass.' };
      }
    };
  }

  it('happy path: plan shown and approved BEFORE edits, files changed, tests run after changes, nudged to verify', async () => {
    const root = makeFixtureRepo();
    const p = new MockProvider(featureScript({ breakFirst: false }));
    const a = await mk(root, p, { sqry: true, approve: () => true });
    const r = await a.run('Implement retry support in the HTTP client.');

    // planning phase exposed only read tools; acting phase exposes edit tools
    expect(toolNames(p.invocations[0])).not.toContain('edit_file');
    expect(toolNames(p.invocations[0])).not.toContain('create_file');
    expect(toolNames(p.invocations[3])).toContain('edit_file');
    expect(p.invocations[0].messages[0].content).toContain('PLANNING PHASE');

    // plan approval happened, with the plan text, before the first modification
    expect(a.approvals.map((x) => x.kind)).toEqual(['plan']);
    expect(a.approvals[0].detail).toContain('## Plan');
    const order = a.events.map((e) => e.type === 'toolStart' ? (e as any).name : e.type);
    expect(order.indexOf('planDecision')).toBeLessThan(order.indexOf('edit_file'));
    expect(ev(a, 'plan')[0].text).toContain('retry loop');

    // files really changed on disk
    expect(fs.readFileSync(path.join(root, 'src/http.js'), 'utf8')).toContain('attempts = 3');
    expect(fs.existsSync(path.join(root, 'test/http.test.js'))).toBe(true);
    expect([...r.changedFiles].sort()).toEqual(['src/http.js', 'test/http.test.js']);

    // verification was enforced, and the tests actually passed
    const tr = a.events.filter((e) => e.type === 'toolEnd' && (e as any).name === 'run_tests') as any[];
    expect(tr).toHaveLength(1);
    expect(tr[0].summary).toContain('PASSED · 3 passed');
    expect(r.text).toContain('All tests pass');
    expect(a.conversation.all()[0].changedFiles).toEqual(['src/http.js', 'test/http.test.js']);
    expect(a.conversation.history(5000)[1].content).toContain('Files changed: src/http.js, test/http.test.js');
    // changes are tracked (shared tracker) for review / revert
    expect(a.h.ctx.changes.list().map((c) => [path.relative(root, c.abs), c.kind]).sort()).toEqual([['src/http.js', 'modified'], ['test/http.test.js', 'created']]);
  });

  it('error recovery: a failing test run triggers a fix → rerun cycle before finishing', async () => {
    const root = makeFixtureRepo();
    const p = new MockProvider(featureScript({ breakFirst: true }));
    const a = await mk(root, p, { sqry: true, approve: () => true });
    const r = await a.run('Implement retry support in the HTTP client.');
    const runs = a.events.filter((e) => e.type === 'toolEnd' && (e as any).name === 'run_tests') as any[];
    expect(runs.length).toBe(2);
    expect(runs[0].summary).toContain('FAILED');
    expect(runs[1].summary).toContain('PASSED');
    expect(fs.readFileSync(path.join(root, 'src/http.js'), 'utf8')).not.toContain('oops');
    expect(r.text).toContain('All tests pass');
    expect(r.iterations).toBe(11);
  });

  it('plan rejected → no file is modified and the user is told', async () => {
    const root = makeFixtureRepo(); const before = fs.readFileSync(path.join(root, 'src/http.js'), 'utf8');
    const p = new MockProvider(featureScript({ breakFirst: false }));
    const a = await mk(root, p, { sqry: true, approve: () => false });
    const r = await a.run('Implement retry support in the HTTP client.');
    expect(r.planRejected).toBe(true);
    expect(r.changedFiles).toEqual([]);
    expect(fs.readFileSync(path.join(root, 'src/http.js'), 'utf8')).toBe(before);
    expect(r.text).toContain('Plan not approved');
    expect(p.invocations).toHaveLength(3);
  });

  it('requirePlanApproval=false skips the prompt but still runs the plan phase', async () => {
    const root = makeFixtureRepo();
    const p = new MockProvider(featureScript({ breakFirst: false }));
    const a = await mk(root, p, { sqry: true, approve: () => false, cfg: { agent: { requirePlanApproval: false } } });
    const r = await a.run('Implement retry support in the HTTP client.');
    expect(a.approvals).toHaveLength(0);
    expect(r.changedFiles.length).toBe(2);
  });
});

describe('Agent: robustness', () => {
  it('invalid tool arguments produce a structured error the model can recover from', async () => {
    const p = new MockProvider((inv) => inv.index === 0 ? { calls: [{ name: 'read_file', arguments: {} }] }
      : inv.index === 1 ? { calls: [{ name: 'read_file', arguments: { path: 'src/auth.js', endLine: 2 } }] } : { text: 'ok' });
    const a = await mk(makeFixtureRepo(), p);
    await a.run('What is in src/auth.js?');
    expect(lastTool(p.invocations[1])).toMatchObject({ ok: false });
    expect(lastTool(p.invocations[1]).error).toContain('$.path: required');
    expect(lastTool(p.invocations[2]).ok).toBe(true);
    expect(ev(a, 'toolEnd').map((e) => e.ok)).toEqual([false, true]);
  });

  it('prompt-based tool calling for models without native support (system prompt lists tools; <tool_call> text is parsed and executed)', async () => {
    const p = new MockProvider((inv) => inv.index === 0
      ? { text: 'I will read it.\n<tool_call>\n{"name":"read_file","arguments":{"path":"src/auth.js","endLine":3}}\n</tool_call>' }
      : { text: 'It defines hashPassword.' });
    p.native = false;
    const a = await mk(makeFixtureRepo(), p);
    const r = await a.run('What does src/auth.js start with?');
    expect(p.invocations[0].tools).toBeUndefined();
    expect(p.invocations[0].messages[0].content).toContain('<tool_call>');
    expect(p.invocations[0].messages[0].content).toContain('- read_file(path: string');
    expect(r.toolCalls).toBe(1);
    const followUp = p.invocations[1].messages.at(-1)!;
    expect(followUp.role).toBe('user');
    expect(followUp.content).toContain('<tool_response name="read_file">');
    expect(followUp.content).toContain('hashPassword');
    expect(r.text).toBe('It defines hashPassword.');
    // raw tool-call markup is never shown to the user
    expect(ev(a, 'text').map((e) => e.delta).join('')).not.toContain('<tool_call>');
  });

  it('switches to prompt mode mid-run when the model rejects native tools', async () => {
    let first = true;
    const p = new MockProvider((inv) => {
      if (first && inv.tools) { first = false; return { throw: new NativeToolsUnsupportedError() }; }
      return inv.messages.some((m) => m.content.includes('tool_response')) ? { text: 'done' } : { text: '<tool_call>{"name":"list_files","arguments":{}}</tool_call>' };
    });
    const a = await mk(makeFixtureRepo(), p);
    const r = await a.run('List the project files.');
    expect(r.text).toBe('done');
    expect(r.toolCalls).toBe(1);
    expect(ev(a, 'iteration').map((e) => e.mode)).toEqual(['native', 'prompt', 'prompt']); // 1st attempt native → rejected → retried in prompt mode
  });

  it('native-mode safety net: text-formatted tool calls are still executed', async () => {
    const p = new MockProvider((inv) => inv.index === 0 ? { text: '<tool_call>{"name":"read_file","arguments":{"path":"README.md"}}</tool_call>' } : { text: 'It is a fixture.' });
    const a = await mk(makeFixtureRepo(), p);
    const r = await a.run('What is README.md?');
    expect(r.toolCalls).toBe(1);
  });

  it('duplicate calls are short-circuited, and repeated stalling disables tools and forces an answer', async () => {
    const p = new MockProvider((inv) => inv.tools ? { calls: [{ name: 'read_file', arguments: { path: 'README.md' } }] } : { text: 'Final answer from what I know.' });
    const a = await mk(makeFixtureRepo(), p);
    const r = await a.run('What is README.md?');
    expect(lastTool(p.invocations[1]).ok).toBe(true);
    expect(lastTool(p.invocations[2]).error).toContain('Duplicate call');
    expect(r.text).toBe('Final answer from what I know.');
    expect(p.invocations.some((i) => i.messages.some((m) => m.content.includes('repeating yourself')))).toBe(true);
  });

  it('iteration limit ends with a tool-free summary turn', async () => {
    let n = 0;
    const p = new MockProvider((inv) => inv.tools ? { calls: [{ name: 'list_files', arguments: { depth: (n++ % 5) + 1 } }] } : { text: 'Summary: listed files repeatedly.' });
    const a = await mk(makeFixtureRepo(), p, { cfg: { agent: { maxIterations: 3 } } });
    const r = await a.run('List the project files.');
    expect(r.iterations).toBe(3);
    expect(r.text).toContain('Summary');
    expect(p.invocations.at(-1)!.tools).toBeUndefined();
  });

  it('Stop: cancels an in-flight generation and reports cancelled', async () => {
    const p = new MockProvider([{ hang: true }]);
    const a = await mk(makeFixtureRepo(), p);
    const run = a.run('Explain the code.');
    await new Promise((r) => setTimeout(r, 300));
    expect(a.agent.running).toBe(true);
    a.agent.stop();
    const r = await run;
    expect(r.cancelled).toBe(true);
    expect(a.agent.running).toBe(false);
    expect(ev(a, 'done')[0].cancelled).toBe(true);
  });

  it('provider failure is surfaced as an error event (no fallback to another provider)', async () => {
    const p = new MockProvider([{ throw: new AssistantError('OLLAMA_UNREACHABLE', 'Ollama is not reachable at http://localhost:11434.', 'Start it with "ollama serve".') }]);
    const a = await mk(makeFixtureRepo(), p);
    const r = await a.run('Explain the code.');
    expect(ev(a, 'error')[0].message).toContain('not reachable');
    expect(ev(a, 'error')[0].message).toContain('ollama serve');
    expect(r.text).toContain('not reachable');
  });

  it('local mode blocks a cloud provider before any request is made', async () => {
    const p = new MockProvider([{ text: 'should never run' }], 'openai');
    const a = await mk(makeFixtureRepo(), p);
    a.env.providers.register('openai', p);
    a.env.config.update({ provider: 'openai', localMode: true });
    const r = await a.run('Explain the code.');
    expect(ev(a, 'error')[0].message).toContain('Local Mode');
    expect(p.invocations).toHaveLength(0);
    expect(r.text).toContain('Local Mode');
  });

  it('refuses concurrent runs', async () => {
    const p = new MockProvider([{ hang: true }]);
    const a = await mk(makeFixtureRepo(), p);
    const first = a.run('one');
    await new Promise((r) => setTimeout(r, 100));
    await expect(a.run('two')).rejects.toThrow('already running');
    a.agent.stop(); await first;
  });
});
