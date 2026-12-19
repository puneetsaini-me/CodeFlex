import { describe, it, expect } from 'vitest';
import { IndexLifecycleManager } from '../../src/indexing/IndexLifecycleManager';
import { MemoryStateStore } from '../../src/indexing/StateStore';
import { StaticConfigSource } from '../../src/config/Settings';
import { Logger } from '../../src/utils/Logger';
import { AssistantError } from '../../src/utils/ErrorHandler';
import { isIndexable } from '../../src/indexing/FileWatcher';
import { managedPatterns } from '../../src/indexing/RepositoryManager';
import type { RepoInfo } from '../../src/indexing/RepositoryManager';

const repo: RepoInfo = { root: '/r', name: 'r', key: 'k', ignoreFile: '/r/.git/info/exclude', kind: 'git-exclude', indexPath: '/r/.sqry' };

function fakeIndexer(script: Partial<{ build: any; update: any; repair: any; status: any; validate: any }> = {}) {
  const calls: string[] = [];
  const impl = {
    status: async () => (script.status ? script.status(calls) : { exists: true, fileCount: 3, symbolCount: 9, languages: ['ts'], createdAt: 1 }),
    validate: async () => (script.validate ? script.validate() : { ok: true }),
    build: async (_r: string, o: any) => { calls.push(o.force ? 'build:force' : 'build'); if (script.build) await script.build(calls, o); },
    update: async (_r: string, o: any) => { calls.push('update'); if (script.update) await script.update(calls, o); },
    repair: async () => { calls.push('repair'); if (script.repair) await script.repair(calls); },
  };
  return { impl: impl as any, calls };
}
const repos = { applyExclusions: () => false } as any;
function make(ix: any, over: Partial<{ store: MemoryStateStore; trusted: boolean; available: boolean }> = {}, cfg: any = {}) {
  const store = over.store ?? new MemoryStateStore();
  const config = new StaticConfigSource({ index: { debounceMs: 20, minUpdateIntervalMs: 0 }, ...cfg });
  const lm = new IndexLifecycleManager({ indexer: ix, repos, store, config, log: new Logger().scope('t'), getSqryVersion: () => '9.9.9', isAvailable: () => over.available ?? true, isTrusted: () => over.trusted ?? true, retryDelaysMs: [1, 1] });
  return { lm, store };
}

describe('IndexLifecycleManager (deterministic, fake indexer)', () => {
  it('builds when no index exists, then marks ready and clears the building marker', async () => {
    let built = false;
    const { impl, calls } = fakeIndexer({ status: () => (built ? { exists: true, fileCount: 2 } : { exists: false }), build: () => { built = true; } });
    const { lm, store } = make(impl);
    await lm.initialize(repo);
    expect(calls).toEqual(['build']);
    expect(lm.getState('/r')).toMatchObject({ phase: 'ready', fileCount: 2 });
    expect(store.get('k')).toMatchObject({ building: false, sqryVersion: '9.9.9' });
  });

  it('retries transient failures with backoff', async () => {
    let n = 0;
    const { impl, calls } = fakeIndexer({ status: () => ({ exists: n >= 3, fileCount: 1 }), build: () => { if (++n < 3) throw new AssistantError('SQRY_FAILED', 'boom'); } });
    const { lm } = make(impl);
    await lm.initialize(repo);
    expect(calls.filter((c) => c === 'build')).toHaveLength(3);
    expect(lm.getState('/r')!.phase).toBe('ready');
  });

  it('falls back to repair + forced rebuild when retries are exhausted', async () => {
    let failing = true;
    const { impl, calls } = fakeIndexer({ status: () => ({ exists: !failing, fileCount: 1 }), build: (_c: any, o: any) => { if (!o.force) throw new AssistantError('SQRY_FAILED', 'bad'); failing = false; } });
    const { lm } = make(impl);
    await lm.initialize(repo);
    expect(calls).toEqual(['build', 'build', 'build', 'repair', 'build:force']);
    expect(lm.getState('/r')!.phase).toBe('ready');
  });

  it('reports an error state (no crash, no infinite loop) when recovery fails', async () => {
    const { impl, calls } = fakeIndexer({ status: () => ({ exists: false }), build: () => { throw new AssistantError('SQRY_FAILED', 'disk full'); } });
    const { lm } = make(impl);
    await lm.initialize(repo);
    expect(lm.getState('/r')).toMatchObject({ phase: 'error' });
    expect(lm.getState('/r')!.error).toContain('disk full');
    expect(calls.length).toBeLessThan(10);
  });

  it('cancellation stops an in-flight build and reports "cancelled"', async () => {
    const { impl } = fakeIndexer({ status: () => ({ exists: false }), build: (_c: any, o: any) => new Promise((_res, rej) => o.signal.addEventListener('abort', () => rej(new AssistantError('CANCELLED', 'x')))) });
    const { lm, store } = make(impl);
    const p = lm.initialize(repo);
    await new Promise((r) => setTimeout(r, 30));
    expect(lm.getState('/r')!.phase).toBe('indexing');
    lm.cancel('/r');
    await p;
    expect(lm.getState('/r')!.phase).toBe('cancelled');
    expect(store.get('k')?.building).toBe(true); // partial index => rebuilt next start
  });

  it('interrupted build marker triggers a forced rebuild', async () => {
    const store = new MemoryStateStore(); store.set('k', { building: true });
    const { impl, calls } = fakeIndexer();
    const { lm } = make(impl, { store });
    await lm.initialize(repo);
    expect(calls).toEqual(['build:force']);
  });

  it('unreadable existing index is repaired and rebuilt', async () => {
    const { impl, calls } = fakeIndexer({ validate: () => ({ ok: false, reason: 'corrupt' }) });
    const { lm } = make(impl);
    await lm.initialize(repo);
    expect(calls).toEqual(['repair', 'build:force']);
  });

  it('stale index is refreshed with update (not rebuilt)', async () => {
    const { impl, calls } = fakeIndexer({ status: () => ({ exists: true, fileCount: 1, stale: true }) });
    const { lm } = make(impl);
    await lm.initialize(repo);
    await lm.flush('/r');
    expect(calls).toEqual(['update']);
  });

  it('coalesces bursts of changes, throttles by minUpdateIntervalMs, and re-runs once for changes made during an update', async () => {
    let release!: () => void; let first = true;
    const { impl, calls } = fakeIndexer({ update: () => (first ? (first = false, new Promise<void>((r) => (release = r))) : undefined) });
    const { lm } = make(impl, {}, { index: { debounceMs: 20, minUpdateIntervalMs: 0 } });
    await lm.initialize(repo);
    for (let i = 0; i < 50; i++) lm.requestUpdate('/r');
    await new Promise((r) => setTimeout(r, 80));
    expect(calls).toEqual(['update']);
    expect(lm.getState('/r')!.phase).toBe('updating');
    for (let i = 0; i < 50; i++) lm.requestUpdate('/r'); // arrives mid-update
    release();
    await new Promise((r) => setTimeout(r, 150));
    expect(calls).toEqual(['update', 'update']);
    expect(lm.getState('/r')!.phase).toBe('ready');
  });

  it('ensureReady waits for an initial build, and refuses when unavailable/untrusted', async () => {
    let finish!: () => void; let built = false;
    const { impl } = fakeIndexer({ status: () => ({ exists: built, fileCount: 1 }), build: () => new Promise<void>((r) => (finish = () => { built = true; r(); })) });
    const { lm } = make(impl);
    const init = lm.initialize(repo);
    await new Promise((r) => setTimeout(r, 20));
    expect(await lm.ensureReady('/r', 0)).toBe(false);
    setTimeout(() => finish(), 30);
    expect(await lm.ensureReady('/r', 2000)).toBe(true);
    await init;

    const un = make(fakeIndexer().impl, { available: false });
    await un.lm.initialize(repo);
    expect(un.lm.getState('/r')!.phase).toBe('unavailable');
    const ut = make(fakeIndexer().impl, { trusted: false });
    await ut.lm.initialize(repo);
    expect(ut.lm.getState('/r')!.phase).toBe('untrusted');
  });
});

describe('FileWatcher.isIndexable / managedPatterns', () => {
  const ex = ['node_modules/', '.git/', 'dist/', 'coverage/'];
  it('accepts source files and ignores excluded/non-source paths', () => {
    expect(isIndexable('/r', '/r/src/a.ts', ex)).toBe(true);
    expect(isIndexable('/r', '/r/pkg/deep/b.py', ex)).toBe(true);
    expect(isIndexable('/r', '/r/node_modules/x/y.js', ex)).toBe(false);
    expect(isIndexable('/r', '/r/coverage/lcov.js', ex)).toBe(false);
    expect(isIndexable('/r', '/r/.sqry/graph/snapshot.sqry', ex)).toBe(false);
    expect(isIndexable('/r', '/r/.git/HEAD', ex)).toBe(false);
    expect(isIndexable('/r', '/r/image.png', ex)).toBe(false);
    expect(isIndexable('/r', '/other/a.ts', ex)).toBe(false);
  });
  it('managedPatterns skips sqry built-in defaults, keeps the rest, always adds .sqry/', () => {
    expect(managedPatterns(['node_modules/', 'dist/', 'coverage/', '/out', './tmp/', '# c', ''])).toEqual(['.sqry/', 'coverage/', '/out', 'tmp/']);
  });
});
