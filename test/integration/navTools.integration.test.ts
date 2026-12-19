import { describe, it, expect, afterEach } from 'vitest';
import { hasSqry, makeFixtureRepo } from '../helpers/fixtureRepo';
import { makeHarness, Harness } from '../helpers/toolCtx';

const live: Harness[] = [];
afterEach(() => { while (live.length) live.pop()!.dispose(); });
const mk = async (...a: Parameters<typeof makeHarness>) => { const h = await makeHarness(...a); live.push(h); return h; };

describe.skipIf(!hasSqry)('Code navigation tools with sqry', () => {
  it('search_symbols / find_definition use sqry and include code snippets', async () => {
    const h = await mk([makeFixtureRepo()], { sqry: true });
    const s = await h.call('search_symbols', { query: 'handleLogin', exact: true });
    expect(s.data.source).toBe('sqry');
    expect(s.data.symbols[0]).toMatchObject({ name: 'handleLogin', file: 'src/http.js', definition: true });
    const d = await h.call('find_definition', { symbol: 'login' });
    expect(d.data.source).toBe('sqry');
    expect(d.data.definitions).toHaveLength(1);
    expect(d.data.definitions[0]).toMatchObject({ file: 'src/auth.js', line: 6 });
    expect(d.data.definitions[0].code).toContain('function login');
  });

  it('falls back to a targeted text search where sqry has no node (JS class) and says so', async () => {
    const h = await mk([makeFixtureRepo()], { sqry: true });
    const d = await h.call('find_definition', { symbol: 'HttpClient' });
    expect(d.ok).toBe(true);
    expect(d.data.source).toBe('filesystem');
    expect(d.data.definitions[0]).toMatchObject({ file: 'src/http.js', line: 3 });
    expect(d.data.definitions[0].code).toContain('class HttpClient');
    expect(d.data.note).toContain('text search');
  });

  it("falls back when sqry's cost gate rejects a broad pattern", async () => {
    const h = await mk([makeFixtureRepo()], { sqry: true });
    const s = await h.call('search_symbols', { query: 'log' });
    expect(s.ok).toBe(true);
    expect(s.data.source).toBe('filesystem');
    expect(JSON.stringify(s.data.symbols)).toContain('login');
    expect(s.data.note).toContain('too broad');
  });

  it('find_references / callers / callees / file dependencies / symbol context / repository structure', async () => {
    const h = await mk([makeFixtureRepo()], { sqry: true });
    const refs = await h.call('find_references', { symbol: 'login' });
    expect(refs.data.source).toBe('sqry');
    expect(refs.data.references.map((r: any) => r.file)).toContain('src/http.js');
    expect((await h.call('find_callers', { symbol: 'login' })).data.callers.map((c: any) => c.name)).toContain('handleLogin');
    expect((await h.call('find_callees', { symbol: 'login' })).data.callees.map((c: any) => c.name)).toContain('validateCredentials');
    const deps = await h.call('get_file_dependencies', { path: 'src/auth.js' });
    expect(deps.data.dependents).toContain('src/http.js');
    const ctx = await h.call('get_symbol_context', { symbol: 'login' });
    expect(ctx.data).toMatchObject({ source: 'sqry', file: 'src/auth.js' });
    expect(ctx.data.code).toContain('function login');
    expect(ctx.data.callees.map((c: any) => c.name)).toContain('validateCredentials');
    const structure = await h.call('get_repository_structure', {});
    expect(structure.data.repositories[0]).toMatchObject({ source: 'sqry' });
    expect(structure.data.repositories[0].keyFiles).toContain('package.json');
    expect(structure.data.repositories[0].languages.length).toBeGreaterThan(0);
  });

  it('edits become visible to symbol queries immediately (pending index update is flushed)', async () => {
    const root = makeFixtureRepo();
    const h = await mk([root], { sqry: true, cfg: { index: { debounceMs: 60_000, minUpdateIntervalMs: 0 } } });
    expect((await h.call('find_definition', { symbol: 'retryWithBackoff' })).ok).toBe(false);
    await h.call('edit_file', { path: 'src/http.js', old_string: 'function handleLogin', new_string: 'function retryWithBackoff(fn) {\n  return fn();\n}\nfunction handleLogin' });
    const after = await h.call('find_definition', { symbol: 'retryWithBackoff' });
    expect(after.ok, after.error).toBe(true);
    expect(after.data.source).toBe('sqry');
    expect(after.data.definitions[0].file).toBe('src/http.js');
  });
});

describe('Code navigation tools WITHOUT sqry (filesystem fallback)', () => {
  it('every navigation tool still answers, flagged as filesystem/heuristic', async () => {
    const h = await mk([makeFixtureRepo()], { sqry: false });
    const d = await h.call('find_definition', { symbol: 'login' });
    expect(d.data).toMatchObject({ source: 'filesystem' });
    expect(d.data.definitions[0]).toMatchObject({ file: 'src/auth.js', line: 6 });
    expect((await h.call('search_symbols', { query: 'handleLogin' })).data.source).toBe('filesystem');
    const refs = await h.call('find_references', { symbol: 'login' });
    expect(refs.data.references.map((r: any) => r.file)).toContain('src/http.js');
    expect(refs.data.references.some((r: any) => r.file === 'src/auth.js' && r.line === 6)).toBe(false); // definition line excluded
    expect((await h.call('find_callers', { symbol: 'login' })).data.callers.map((c: any) => c.file)).toContain('src/http.js');
    expect((await h.call('find_callees', { symbol: 'login' })).data.callees.map((c: any) => c.name)).toContain('validateCredentials');
    const deps = await h.call('get_file_dependencies', { path: 'src/http.js' });
    expect(deps.data.imports).toContain('./auth');
    expect((await h.call('get_file_dependencies', { path: 'src/auth.js' })).data.dependents).toContain('src/http.js');
    expect((await h.call('get_symbol_context', { symbol: 'login' })).data.code).toContain('function login');
    const st = await h.call('get_repository_structure', {});
    expect(st.data.repositories[0].source).toBe('filesystem');
    expect(st.data.repositories[0].layout.join()).toContain('src/');
  });
});
