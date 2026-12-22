import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { hasSqry, SQRY_BIN, makeFixtureRepo, tmpDir, write, waitFor } from '../helpers/fixtureRepo';
import { SqryManager } from '../../src/sqry/SqryManager';
import { StaticConfigSource } from '../../src/config/Settings';
import { Logger } from '../../src/utils/Logger';
import { LocalModeGuard } from '../../src/security/LocalModeGuard';
import { MemoryStateStore } from '../../src/indexing/StateStore';
import { SqryInstaller, parseSqryVersion, compareVersions, assetName, MIN_SQRY_VERSION } from '../../src/sqry/SqryInstaller';

const d = describe.skipIf(!hasSqry);
const managers: SqryManager[] = [];

function makeManager(over: { store?: MemoryStateStore; storage?: string; cfg?: any } = {}) {
  const config = new StaticConfigSource({ sqry: { path: SQRY_BIN ?? '' }, index: { debounceMs: 60, minUpdateIntervalMs: 0 }, ...over.cfg });
  const logger = new Logger();
  const log = logger.scope('it');
  const guard = new LocalModeGuard(config, log);
  const store = over.store ?? new MemoryStateStore();
  const mgr = new SqryManager({ config, guard, log, storageDir: over.storage ?? tmpDir('lai-store-'), stateStore: store, retryDelaysMs: [10, 10] });
  managers.push(mgr);
  return { mgr, config, store, logger };
}
const indexCalls = (spy: any) => spy.mock.calls.map((c: any[]) => c[0] as string[]).filter((a: string[]) => a[0] === 'index' && !a.includes('--status'));
const updateCalls = (spy: any) => spy.mock.calls.map((c: any[]) => c[0] as string[]).filter((a: string[]) => a[0] === 'update');

afterEach(() => { while (managers.length) managers.pop()!.dispose(); });

describe('SqryInstaller (pure functions)', () => {
  it('parses and compares versions', () => {
    expect(parseSqryVersion('sqry 33.0.1\n')).toBe('33.0.1');
    expect(parseSqryVersion('nonsense')).toBeUndefined();
    expect(compareVersions('33.0.1', '19.0.0')).toBe(1);
    expect(compareVersions('19.0.0', '19.0.0')).toBe(0);
    expect(compareVersions('8.0.7', '19.0.0')).toBe(-1);
  });
  it('maps platforms to the official release asset names', () => {
    expect(assetName('linux', 'x64', 'gnu', '33.0.1')).toBe('sqry-linux-x86_64');
    expect(assetName('linux', 'arm64', 'musl', '33.0.1')).toBe('sqry-linux-arm64-musl');
    expect(assetName('darwin', 'arm64', 'gnu', '33.0.1')).toBe('sqry-macos-arm64');
    expect(assetName('win32', 'x64', 'gnu', '33.0.1')).toBe('sqry-33.0.1-windows-x86_64.zip');
    expect(() => assetName('freebsd' as any, 'x64', 'gnu', '1.0.0')).toThrow();
  });
});

d('Sqry detection (real binary)', () => {
  it('detects a configured binary, reports version and compatibility', async () => {
    const { mgr } = makeManager();
    expect(await mgr.ensureSqry(false)).toBe(true);
    const det = mgr.getDetection();
    expect(det).toMatchObject({ found: true, compatible: true, source: 'configured', path: SQRY_BIN });
    expect(compareVersions(det.version!, MIN_SQRY_VERSION)).toBeGreaterThanOrEqual(0);
  });
  it('reports not-found (with what was tried) when nothing is installed', async () => {
    const oldPath = process.env.PATH; const oldHome = process.env.HOME;
    process.env.PATH = ''; process.env.HOME = tmpDir('lai-home-');
    try {
      const { mgr } = makeManager({ cfg: { sqry: { path: '/nonexistent/sqry' } } });
      const ok = await mgr.ensureSqry(false);
      expect(ok).toBe(false);
      expect(mgr.getDetection().tried.some((t) => t.includes('/nonexistent/sqry'))).toBe(true);
      expect(mgr.status().sqryAvailable).toBe(false);
    } finally { process.env.PATH = oldPath; process.env.HOME = oldHome; }
  });
  it('rejects sqry versions older than the minimum', async () => {
    const dir = tmpDir('lai-oldsqry-');
    const fake = path.join(dir, 'sqry');
    fs.writeFileSync(fake, '#!/bin/sh\necho "sqry 5.0.1"\n', { mode: 0o755 });
    const config = new StaticConfigSource({ sqry: { path: fake } });
    const log = new Logger().scope('t');
    const inst = new SqryInstaller(log, new LocalModeGuard(config, log), { managedDir: dir, getConfiguredPath: () => fake });
    // Isolate PATH *and* HOME: the detector also probes ~/.local/bin/sqry, where CI (and many users) install the real binary.
    const oldPath = process.env.PATH; const oldHome = process.env.HOME;
    process.env.PATH = ''; process.env.HOME = tmpDir('lai-home-');
    try {
      const det = await inst.detect();
      expect(det.found).toBe(false);
      expect(det.problem).toContain('older than the minimum');
    } finally { process.env.PATH = oldPath; process.env.HOME = oldHome; }
  });
});

d('Automatic indexing lifecycle (real sqry)', () => {
  it('initial index is created automatically in the background, with managed exclusions', async () => {
    const root = makeFixtureRepo();
    write(root, 'coverage/report.js', 'function coverageNoise() {}');
    const { mgr } = makeManager();
    const phases: string[] = [];
    mgr.lifecycle.onDidChange((s) => phases.push(s.phase));
    await mgr.start([root], false);
    const st = mgr.lifecycle.getState(root)!;
    expect(st.phase).toBe('ready');
    expect(st.fileCount).toBe(4); // auth.js, http.js, types.ts, auth.test.js (coverage/ excluded; README not source)
    expect(st.symbolCount).toBeGreaterThan(10);
    expect(phases).toContain('indexing');
    expect(fs.existsSync(path.join(root, '.sqry', 'graph'))).toBe(true);
    const exclude = fs.readFileSync(path.join(root, '.git', 'info', 'exclude'), 'utf8');
    expect(exclude).toContain('coverage/');
    expect(exclude).toContain('.sqry/');
    expect(exclude).not.toContain('node_modules'); // sqry already skips it
    const hits = await mgr.query.searchSymbols(root, 'coverageNoise', { exact: true });
    expect(hits).toHaveLength(0);
  });

  it('works for non-git folders by using a managed .ignore block (and leaves user lines untouched)', async () => {
    const root = makeFixtureRepo({ git: false });
    write(root, '.ignore', 'my-own-pattern\n');
    write(root, 'coverage/x.js', 'function nope() {}');
    const { mgr } = makeManager();
    await mgr.start([root], false);
    const text = fs.readFileSync(path.join(root, '.ignore'), 'utf8');
    expect(text).toContain('my-own-pattern');
    expect(text).toContain('coverage/');
    expect(mgr.lifecycle.getState(root)!.phase).toBe('ready');
  });

  it('reuses an existing index across sessions without rebuilding', async () => {
    const root = makeFixtureRepo();
    const store = new MemoryStateStore();
    const storage = tmpDir('lai-store-');
    const first = makeManager({ store, storage });
    await first.mgr.start([root], false);
    first.mgr.dispose();

    const second = makeManager({ store, storage });
    const spy = vi.spyOn(second.mgr.process, 'run');
    await second.mgr.start([root], false);
    expect(second.mgr.lifecycle.getState(root)).toMatchObject({ phase: 'ready', message: 'Index ready (reused).' });
    expect(indexCalls(spy)).toHaveLength(0);
    expect(updateCalls(spy)).toHaveLength(0);
    expect(second.mgr.lifecycle.getState(root)!.fileCount).toBe(4);
  });

  it('reuses an index that was created outside the extension (CLI) and records its sqry version', async () => {
    const root = makeFixtureRepo();
    const a = makeManager(); await a.mgr.ensureSqry(false);
    await a.mgr.indexer.build(root);
    const b = makeManager(); const spy = vi.spyOn(b.mgr.process, 'run');
    await b.mgr.start([root], false);
    expect(indexCalls(spy)).toHaveLength(0);
    expect(b.store.get(b.mgr.repoInfoList()[0].key)?.sqryVersion).toBe(b.mgr.getDetection().version);
  });

  it('forces a rebuild when the sqry version changed since the index was built', async () => {
    const root = makeFixtureRepo();
    const store = new MemoryStateStore();
    const one = makeManager({ store }); await one.mgr.start([root], false);
    const key = one.mgr.repoInfoList()[0].key;
    store.set(key, { building: false, sqryVersion: '1.0.0' });
    const two = makeManager({ store }); const spy = vi.spyOn(two.mgr.process, 'run');
    await two.mgr.start([root], false);
    const calls = indexCalls(spy);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('--force');
  });

  it('incremental maintenance: many file events → ONE debounced update, and the new symbol becomes searchable', async () => {
    const root = makeFixtureRepo();
    const { mgr } = makeManager();
    await mgr.start([root], false);
    const spy = vi.spyOn(mgr.process, 'run');
    write(root, 'src/extra.js', 'function brandNewFunction() { return 42; }\nmodule.exports = { brandNewFunction };');
    for (let i = 0; i < 25; i++) mgr.lifecycle.requestUpdate(root);
    await waitFor(() => mgr.lifecycle.getState(root)!, (s) => s.phase === 'ready' && updateCalls(spy).length > 0 && s.fileCount === 5);
    await new Promise((r) => setTimeout(r, 300));
    expect(updateCalls(spy)).toHaveLength(1);
    expect(indexCalls(spy)).toHaveLength(0); // never a full rebuild for ordinary edits
    const hits = await mgr.query.searchSymbols(root, 'brandNewFunction', { exact: true });
    expect(hits.length).toBeGreaterThan(0);
  });

  it('flush() makes pending edits visible before a query', async () => {
    const root = makeFixtureRepo();
    const { mgr } = makeManager({ cfg: { index: { debounceMs: 60_000, minUpdateIntervalMs: 0 } } });
    await mgr.start([root], false);
    write(root, 'src/late.js', 'function lateAddedSymbol() {}');
    mgr.lifecycle.requestUpdate(root);
    expect(await mgr.queryReady(root)).toBe(true); // flushes
    expect((await mgr.query.searchSymbols(root, 'lateAddedSymbol', { exact: true })).length).toBeGreaterThan(0);
  });

  it('single-flight: concurrent build requests for one repo run sqry index once', async () => {
    const root = makeFixtureRepo();
    const { mgr } = makeManager();
    await mgr.ensureSqry(false);
    const repo = await mgr.addFolder(root, true); // initial build
    const spy = vi.spyOn(mgr.process, 'run');
    await Promise.all([mgr.lifecycle.build(repo, true), mgr.lifecycle.build(repo, true), mgr.lifecycle.build(repo, true)]);
    expect(indexCalls(spy)).toHaveLength(1);
  });

  it('recovers from an interrupted build (marker left behind) by rebuilding', async () => {
    const root = makeFixtureRepo();
    const store = new MemoryStateStore();
    const one = makeManager({ store }); await one.mgr.start([root], false);
    store.set(one.mgr.repoInfoList()[0].key, { building: true });
    const two = makeManager({ store }); const spy = vi.spyOn(two.mgr.process, 'run');
    await two.mgr.start([root], false);
    expect(indexCalls(spy)[0]).toContain('--force');
    expect(two.mgr.lifecycle.getState(root)!.phase).toBe('ready');
    expect(store.get(two.mgr.repoInfoList()[0].key)?.building).toBe(false);
  });

  it('recovers from a corrupted index snapshot', async () => {
    const root = makeFixtureRepo();
    const store = new MemoryStateStore();
    const one = makeManager({ store }); await one.mgr.start([root], false);
    one.mgr.dispose();
    const snap = path.join(root, '.sqry', 'graph', 'snapshot.sqry');
    expect(fs.existsSync(snap)).toBe(true);
    fs.writeFileSync(snap, 'THIS IS NOT A VALID SNAPSHOT');
    const two = makeManager({ store });
    await two.mgr.start([root], false);
    expect(two.mgr.lifecycle.getState(root)!.phase).toBe('ready');
    const hits = await two.mgr.query.searchSymbols(root, 'login', { exact: true });
    expect(hits.length).toBeGreaterThan(0);
  });

  it('supports multiple workspace folders, each with its own index, never indexing two at once', async () => {
    const a = makeFixtureRepo(); const b = makeFixtureRepo();
    write(b, 'src/only_in_b.js', 'function onlyInB() {}');
    const { mgr } = makeManager();
    let running = 0, maxRunning = 0;
    await mgr.ensureSqry(false);
    const orig = mgr.process.run.bind(mgr.process);
    vi.spyOn(mgr.process, 'run').mockImplementation(async (args, o) => {
      const isBuild = args[0] === 'index' && !args.includes('--status');
      if (isBuild) { running++; maxRunning = Math.max(maxRunning, running); }
      try { return await orig(args, o); } finally { if (isBuild) running--; }
    });
    await Promise.all([mgr.addFolder(a, true), mgr.addFolder(b, true)]);
    expect(mgr.lifecycle.states().map((s) => s.phase)).toEqual(['ready', 'ready']);
    expect(maxRunning).toBe(1);
    expect(mgr.rootFor(path.join(b, 'src', 'x.js'))).toBe(b);
    expect((await mgr.query.searchSymbols(b, 'onlyInB', { exact: true })).length).toBe(1);
    expect((await mgr.query.searchSymbols(a, 'onlyInB', { exact: true })).length).toBe(0);
    mgr.removeFolder(a);
    expect(mgr.lifecycle.roots()).toEqual([b]);
  });

  it('records state "unavailable" (not a crash) when sqry is missing and offers guidance', async () => {
    const root = makeFixtureRepo();
    const oldPath = process.env.PATH; const oldHome = process.env.HOME; process.env.PATH = ''; process.env.HOME = tmpDir('lai-home-');
    try {
      const { mgr } = makeManager({ cfg: { sqry: { path: '' } } });
      const notes: string[] = [];
      mgr.setPrompter({ confirmInstall: async (i) => { notes.push(i.instructions); return 'manual'; }, withProgress: (_t, f) => f(() => {}), notify: (_l, m) => notes.push(m) });
      await mgr.start([root], true);
      expect(mgr.lifecycle.getState(root)).toMatchObject({ phase: 'unavailable' });
      expect(notes.join('\n')).toContain('install.sh');
    } finally { process.env.PATH = oldPath; process.env.HOME = oldHome; }
  });

  it('untrusted workspaces are not indexed', async () => {
    const root = makeFixtureRepo();
    const config = new StaticConfigSource({ sqry: { path: SQRY_BIN ?? '' } });
    const log = new Logger().scope('t');
    const mgr = new SqryManager({ config, guard: new LocalModeGuard(config, log), log, storageDir: tmpDir(), isTrusted: () => false, stateStore: new MemoryStateStore() });
    managers.push(mgr);
    await mgr.start([root], false);
    expect(mgr.lifecycle.getState(root)!.phase).toBe('untrusted');
    expect(fs.existsSync(path.join(root, '.sqry'))).toBe(false);
  });

  it('autoIndex=false leaves the repo in "missing" until indexed explicitly', async () => {
    const root = makeFixtureRepo();
    const { mgr } = makeManager({ cfg: { index: { autoIndex: false } } });
    await mgr.start([root], false);
    expect(mgr.lifecycle.getState(root)!.phase).toBe('missing');
    await mgr.indexNow(root);
    expect(mgr.lifecycle.getState(root)!.phase).toBe('ready');
  });
});
