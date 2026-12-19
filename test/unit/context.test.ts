import { describe, it, expect } from 'vitest';
import { analyzeQuery } from '../../src/context/QueryAnalyzer';
import { TokenBudgetManager, estimateTokens, truncateToTokens } from '../../src/context/TokenBudgetManager';
import { rankCandidates } from '../../src/context/ContextRanker';
import type { Candidate } from '../../src/context/CodeRetriever';
import type { ChatMessage } from '../../src/types';

describe('QueryAnalyzer (query understanding)', () => {
  it.each([
    ['Implement retry support in the HTTP client.', 'change'],
    ['Explain the architecture of this repository.', 'architecture'],
    ['Find where authentication is implemented.', 'locate'],
    ['Implement a new feature in the existing authentication flow.', 'change'],
    ['Why does `parseConfig` throw an exception on empty input?', 'debug'],
    ['How does the session cache work?', 'explain'],
    ['Where is HttpClient.send called?', 'locate'],
  ])('%s → %s', (q, intent) => { expect(analyzeQuery(q).intent).toBe(intent); });

  it('extracts identifiers (backticks, camelCase, Pascal, snake, qualified) and file paths', () => {
    const a = analyzeQuery('In `src/api/user_service.ts` the getUserById function and UserRepository::findAll misuse retry_count; see utils/helpers.py');
    expect(a.identifiers).toEqual(expect.arrayContaining(['getUserById', 'UserRepository::findAll', 'retry_count', 'UserRepository']));
    expect(a.files).toEqual(expect.arrayContaining(['src/api/user_service.ts', 'utils/helpers.py']));
    expect(a.identifiers).not.toContain('user_service.ts');
  });
  it('expands domain concepts into >=4-char search terms', () => {
    const a = analyzeQuery('Find where authentication is implemented.');
    expect(a.concepts).toEqual(expect.arrayContaining(['auth', 'login', 'session', 'token']));
    expect(a.concepts.every((c) => c.length >= 4)).toBe(true);
    expect(analyzeQuery('Implement retry support in the HTTP client.').concepts).toEqual(expect.arrayContaining(['retry', 'backoff', 'http', 'client']));
  });
  it('flags tests and configuration interest', () => {
    expect(analyzeQuery('Add a unit test for the parser').mentionsTests).toBe(true);
    expect(analyzeQuery('Update the tsconfig build settings').wantsConfig).toBe(true);
    expect(analyzeQuery('Rename the helper').wantsConfig).toBe(false);
  });
});

describe('TokenBudgetManager', () => {
  const big = 'x'.repeat(8000);
  const convo = (): ChatMessage[] => [
    { role: 'system', content: 'SYSTEM' },
    { role: 'user', content: 'ORIGINAL REQUEST + context' },
    { role: 'assistant', content: '', toolCalls: [{ id: '1', name: 'read_file', arguments: { path: 'a' } }] },
    { role: 'tool', content: big, toolCallId: '1', name: 'read_file' },
    { role: 'assistant', content: '', toolCalls: [{ id: '2', name: 'read_file', arguments: { path: 'b' } }] },
    { role: 'tool', content: big, toolCallId: '2', name: 'read_file' },
    { role: 'assistant', content: '', toolCalls: [{ id: '3', name: 'read_file', arguments: { path: 'c' } }] },
    { role: 'tool', content: 'LATEST RESULT ' + 'y'.repeat(500), toolCallId: '3', name: 'read_file' },
  ];
  it('is a no-op when within budget', () => {
    const tb = new TokenBudgetManager();
    expect(tb.fit(convo(), 100_000)).toEqual(convo());
  });
  it('compacts old tool outputs first, preserving the system prompt, the request and the latest exchange', () => {
    const tb = new TokenBudgetManager();
    const fitted = tb.fit(convo(), 1500);
    expect(tb.total(fitted)).toBeLessThanOrEqual(1500);
    expect(fitted[0].content).toBe('SYSTEM');
    expect(fitted[1].content).toContain('ORIGINAL REQUEST');
    expect(fitted.at(-1)!.content).toContain('LATEST RESULT');
    expect(fitted.some((m) => m.content.startsWith('[older tool output omitted'))).toBe(true);
  });
  it('drops whole old exchanges (never orphaning a tool result) under heavy pressure', () => {
    const tb = new TokenBudgetManager();
    const fitted = tb.fit(convo(), 400);
    for (let i = 0; i < fitted.length; i++) if (fitted[i].role === 'tool') {
      const prev = fitted[i - 1];
      expect(prev.role === 'assistant' || prev.role === 'tool').toBe(true);
    }
    expect(fitted.at(-1)!.content).toContain('LATEST RESULT');
    expect(tb.total(fitted)).toBeLessThanOrEqual(400);
  });
  it('truncates text on a line boundary', () => {
    const t = truncateToTokens(Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n'), 50);
    expect(estimateTokens(t)).toBeLessThanOrEqual(60);
    expect(t.endsWith('…[truncated]')).toBe(true);
  });
});

describe('ContextRanker', () => {
  const base = (o: Partial<Candidate>): Candidate => ({ root: '/r', file: 'a.ts', startLine: 1, endLine: 10, kind: 'definition', reason: 'r', source: 'sqry', score: 0, ...o });
  const a = analyzeQuery('Implement retry support in the HTTP client.');
  it('prefers exact definitions, callers/callees, then text matches; tests rank up for change intent', () => {
    const r = rankCandidates([
      base({ file: 'text.ts', kind: 'text' }), base({ file: 'exact.ts', exact: true, name: 'HttpClient', symbolKind: 'class' }),
      base({ file: 'caller.ts', kind: 'caller', name: 'use' }), base({ file: 'x.test.ts', kind: 'test' }), base({ file: 'cfg.json', kind: 'config' }),
    ], a);
    expect(r.map((c) => c.file)).toEqual(['exact.ts', 'caller.ts', 'x.test.ts', 'cfg.json', 'text.ts']);
  });
  it('merges overlapping/adjacent ranges in a file (dedupe) and keeps reasons', () => {
    const r = rankCandidates([base({ startLine: 5, endLine: 20, reason: 'A' }), base({ startLine: 18, endLine: 30, reason: 'B' }), base({ startLine: 200, endLine: 210, reason: 'C' })], a);
    expect(r).toHaveLength(2);
    expect(r.find((c) => c.startLine === 5)).toMatchObject({ endLine: 30, reason: 'A; B' });
  });
  it('caps snippets per file and total', () => {
    const many = Array.from({ length: 8 }, (_, i) => base({ startLine: i * 100 + 1, endLine: i * 100 + 10 }));
    expect(rankCandidates(many, a, { perFile: 3 })).toHaveLength(3);
    const files = Array.from({ length: 10 }, (_, i) => base({ file: `f${i}.ts` }));
    expect(rankCandidates(files, a, { maxTotal: 4 })).toHaveLength(4);
  });
});
