import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { hasSqry, SQRY_BIN, makeFixtureRepo, tmpDir } from '../helpers/fixtureRepo';
import { SqryManager } from '../../src/sqry/SqryManager';
import { StaticConfigSource } from '../../src/config/Settings';
import { Logger } from '../../src/utils/Logger';
import { LocalModeGuard } from '../../src/security/LocalModeGuard';
import { MemoryStateStore } from '../../src/indexing/StateStore';
import path from 'node:path';

const d = describe.skipIf(!hasSqry);

d('SqryQueryEngine (real sqry on fixture repo)', () => {
  let mgr: SqryManager; let root: string;
  beforeAll(async () => {
    root = makeFixtureRepo();
    const config = new StaticConfigSource({ sqry: { path: SQRY_BIN ?? '' } });
    const log = new Logger().scope('q');
    mgr = new SqryManager({ config, guard: new LocalModeGuard(config, log), log, storageDir: tmpDir(), stateStore: new MemoryStateStore() });
    await mgr.start([root], false);
  });
  afterAll(() => mgr.dispose());
  const rel = (f: string) => path.relative(root, f);

  it('reports capabilities of the installed sqry', async () => {
    expect(await mgr.query.capabilities(root)).toEqual({ overview: true, explain: true, impact: true, graph: true, query: true });
  });

  it('searchSymbols: case-insensitive regex, exact, kind filter and limit', async () => {
    const loose = await mgr.query.searchSymbols(root, 'LOGIN');
    expect(loose.map((h) => h.name)).toContain('login');
    expect(loose.map((h) => h.name)).toContain('handleLogin');
    const exact = await mgr.query.searchSymbols(root, 'hashPassword', { exact: true });
    expect(exact.length).toBeGreaterThan(0);
    expect(exact.every((h) => h.name === 'hashPassword')).toBe(true);
    const methods = await mgr.query.searchSymbols(root, '^get$', { kind: 'method' });
    expect(methods.map((h) => h.qualifiedName)).toEqual(['HttpClient.get']);
    const ifaces = await mgr.query.searchSymbols(root, 'user', { kind: 'interface' });
    expect(ifaces.map((h) => h.name)).toEqual(['User']);
    expect((await mgr.query.searchSymbols(root, 'logi', { limit: 1 })).length).toBe(1);
    await expect(mgr.query.searchSymbols(root, '.')).rejects.toMatchObject({ sqryCode: 'sqry::query_too_broad' }); // sqry's cost gate, mapped to an actionable message
    expect(await mgr.query.searchSymbols(root, 'zzzNoSuchSymbol')).toEqual([]);
  });

  it('findDefinitions returns declarations, not call sites or imports', async () => {
    const defs = await mgr.query.findDefinitions(root, 'login');
    expect(defs).toHaveLength(1);
    expect(rel(defs[0].file)).toBe('src/auth.js');
    expect(defs[0].isDefinition).toBe(true);
    // sqry's JS plugin emits no `class` node (only a line-0 export node), so this is empty here and the
    // tool layer falls back to a targeted text search (covered in tools tests).
    expect(await mgr.query.findDefinitions(root, 'HttpClient')).toEqual([]);
    for (const spelling of ['HttpClient::send', 'HttpClient.send']) {
      const method = await mgr.query.findDefinitions(root, spelling);
      expect(method.map((h) => h.qualifiedName)).toEqual(['HttpClient.send']);
    }
    const iface = await mgr.query.findDefinitions(root, 'User');
    expect(iface.map((h) => [rel(h.file), h.kind])).toEqual([['src/types.ts', 'interface']]);
  });

  it('callers / callees', async () => {
    const callers = await mgr.query.findCallers(root, 'login');
    expect(callers.map((c) => c.name)).toContain('handleLogin');
    const callees = await mgr.query.findCallees(root, 'login');
    expect(callees.map((c) => c.name)).toContain('validateCredentials');
    for (const spelling of ['HttpClient::send', 'HttpClient.send']) {
      expect((await mgr.query.findCallers(root, spelling)).map((c) => c.qualifiedName.replace('::', '.'))).toContain('HttpClient.get');
    }
    expect(await mgr.query.findCallers(root, 'noSuchSymbol')).toEqual([]);
  });

  it('findReferences combines callers, dependents and usages', async () => {
    const refs = await mgr.query.findReferences(root, 'login');
    expect(refs.callers.map((c) => c.name)).toContain('handleLogin');
    const files = new Set([...refs.callers.map((c) => rel(c.file)), ...refs.usages.map((u) => rel(u.file))]);
    expect(files.has('src/http.js')).toBe(true);
    expect(refs.usages.every((u) => !u.isDefinition)).toBe(true);
  });

  it('explain returns the symbol body and relations', async () => {
    const ctx = await mgr.query.explain(root, 'src/auth.js', 'login');
    expect(ctx?.code).toContain('function login');
    expect(ctx?.callees.map((c) => c.name)).toContain('validateCredentials');
    expect(await mgr.query.explain(root, 'src/auth.js', 'nope')).toBeUndefined();
  });

  it('fileDependencies: imports and dependents', async () => {
    const http = await mgr.query.fileDependencies(root, 'src/http.js');
    expect(http.imports.join(' ')).toMatch(/auth/);
    const auth = await mgr.query.fileDependencies(root, 'src/auth.js');
    expect(auth.dependents).toContain('src/http.js');
  });

  it('overview summarises the repository', async () => {
    const ov = await mgr.query.overview(root);
    expect(ov.summary.totalFiles).toBe(4);
    expect(ov.summary.languages.length).toBeGreaterThan(0);
    expect(ov.hubs.length).toBeGreaterThan(0);
  });

  it('rejects non-identifier input instead of building a query from it (no query injection)', async () => {
    await expect(mgr.query.searchSymbols(root, 'x AND kind:function', { exact: true, kind: 'function' })).rejects.toMatchObject({ code: 'TOOL_VALIDATION' });
    await expect(mgr.query.searchSymbols(root, 'foo', { kind: 'function OR kind:class' })).rejects.toMatchObject({ code: 'TOOL_VALIDATION' });
    // Without a kind the pattern is passed as a plain argv value to `sqry search`, never parsed as query language.
    expect(await mgr.query.searchSymbols(root, 'x AND kind:function', { exact: true })).toEqual([]);
    await expect(mgr.query.findDefinitions(root, 'a b')).rejects.toMatchObject({ code: 'TOOL_VALIDATION' });
  });
});
