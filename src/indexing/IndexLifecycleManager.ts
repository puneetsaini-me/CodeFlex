import type { ConfigSource } from '../config/Settings';
import type { Disposable } from '../types';
import { AssistantError, errorMessage } from '../utils/ErrorHandler';
import type { ScopedLogger } from '../utils/Logger';
import { Semaphore, sleep } from '../utils/Concurrency';
import type { SqryIndexer, IndexStatus } from '../sqry/SqryIndexer';
import type { RepoInfo, RepositoryManager } from './RepositoryManager';
import type { StateStore } from './StateStore';
import os from 'node:os';

export type IndexPhase = 'unavailable' | 'disabled' | 'untrusted' | 'checking' | 'missing' | 'indexing' | 'ready' | 'updating' | 'error' | 'cancelled';

export interface IndexState {
  root: string;
  name: string;
  phase: IndexPhase;
  message?: string;
  fileCount?: number;
  symbolCount?: number;
  languages?: string[];
  lastUpdated?: number;
  dirty: boolean;
  indexPath: string;
  operation?: 'build' | 'rebuild' | 'update' | 'repair';
  startedAt?: number;
  error?: string;
}

export interface LifecycleDeps {
  indexer: SqryIndexer;
  repos: RepositoryManager;
  store: StateStore;
  config: ConfigSource;
  log: ScopedLogger;
  getSqryVersion: () => string | undefined;
  isAvailable: () => boolean;
  isTrusted: () => boolean;
  /** Delays between retries of a failed index operation. */
  retryDelaysMs?: number[];
}

interface Entry {
  repo: RepoInfo;
  state: IndexState;
  abort?: AbortController;
  inflight?: Promise<void>;
  timer?: NodeJS.Timeout;
  lastFinished: number;
}

/**
 * Owns the lifecycle of one sqry index per workspace root:
 * detect → reuse/validate → build in background → keep fresh (debounced, throttled, single-flight) → recover.
 * Sqry has no per-file incremental update (every `update` re-parses all files), so updates are coalesced:
 * many file changes cause at most one update, never more often than minUpdateIntervalMs.
 */
export class IndexLifecycleManager {
  private entries = new Map<string, Entry>();
  private listeners = new Set<(s: IndexState) => void>();
  private gate = new Semaphore(1); // one sqry build at a time across roots (RAM friendly)
  private disposed = false;

  constructor(private readonly d: LifecycleDeps) {}

  onDidChange(l: (s: IndexState) => void): Disposable {
    this.listeners.add(l);
    return { dispose: () => this.listeners.delete(l) };
  }

  states(): IndexState[] { return [...this.entries.values()].map((e) => ({ ...e.state })); }
  getState(root: string): IndexState | undefined { const e = this.entries.get(root); return e ? { ...e.state } : undefined; }
  roots(): string[] { return [...this.entries.keys()]; }

  private entry(repo: RepoInfo): Entry {
    let e = this.entries.get(repo.root);
    if (!e) {
      e = { repo, lastFinished: 0, state: { root: repo.root, name: repo.name, phase: 'checking', dirty: false, indexPath: repo.indexPath } };
      this.entries.set(repo.root, e);
    }
    return e;
  }

  private set(e: Entry, patch: Partial<IndexState>) {
    e.state = { ...e.state, ...patch };
    for (const l of [...this.listeners]) { try { l({ ...e.state }); } catch { /* listener errors must not break indexing */ } }
  }

  private threads(): number {
    const t = this.d.config.get().sqry.threads;
    return t > 0 ? t : Math.max(1, Math.floor(os.cpus().length / 2));
  }

  /** Detect → reuse or create the index. Safe to call repeatedly (single-flight). */
  async initialize(repo: RepoInfo): Promise<void> {
    const e = this.entry(repo);
    if (e.inflight) return e.inflight;
    const p = this.doInitialize(e).finally(() => { if (e.inflight === p) e.inflight = undefined; });
    e.inflight = p;
    return p;
  }

  private async doInitialize(e: Entry): Promise<void> {
    const { log, store, indexer, config } = this.d;
    const root = e.repo.root;
    if (!this.d.isAvailable()) return this.set(e, { phase: 'unavailable', message: 'Sqry is not installed.' });
    if (!this.d.isTrusted()) return this.set(e, { phase: 'untrusted', message: 'Workspace is not trusted; indexing is disabled.' });
    this.set(e, { phase: 'checking', message: 'Checking existing index…', error: undefined });

    const exclusionsChanged = this.d.repos.applyExclusions(e.repo, config.get().index.exclude);
    const rec = store.get(e.repo.key);
    const version = this.d.getSqryVersion();

    try {
      if (rec?.building) {
        log.warn(`Previous indexing of ${root} was interrupted; rebuilding.`);
        return await this.runBuild(e, true);
      }
      let status: IndexStatus;
      try {
        status = await indexer.status(root);
      } catch (err) {
        log.warn(`Index status check failed (${errorMessage(err)}); attempting recovery.`);
        return await this.recoverAndRebuild(e);
      }
      if (!status.exists) {
        if (!config.get().index.autoIndex) return this.set(e, { phase: 'missing', message: 'No index yet. Run "Local AI: Index Repository".' });
        return await this.runBuild(e, false);
      }
      const check = await indexer.validate(root);
      if (!check.ok) {
        log.warn(`Existing index is unreadable (${check.reason?.slice(0, 200)}); repairing.`);
        return await this.recoverAndRebuild(e);
      }
      if (rec?.sqryVersion && version && rec.sqryVersion !== version) {
        log.info(`Sqry changed ${rec.sqryVersion} → ${version}; forcing a rebuild of ${root}.`);
        return await this.runBuild(e, true);
      }
      log.info(`Reusing existing index at ${e.repo.indexPath} (${status.fileCount} files)`);
      this.applyStatus(e, status);
      this.set(e, { phase: 'ready', message: 'Index ready (reused).' });
      if (!rec?.sqryVersion && version) store.set(e.repo.key, { ...rec, sqryVersion: version, lastUpdated: status.createdAt });
      if (exclusionsChanged || status.stale) {
        log.info(exclusionsChanged ? 'Exclusions changed; refreshing index.' : 'Index is stale; refreshing.');
        // Not via runUpdate(): we are still inside the initialize() promise, which would be returned as "in flight".
        e.state.dirty = true;
        setImmediate(() => { void this.runUpdate(e).catch(() => { /* state already carries the error */ }); });
      }
    } catch (err) {
      this.fail(e, err);
    }
  }

  private applyStatus(e: Entry, s: IndexStatus) {
    this.set(e, { fileCount: s.fileCount, symbolCount: s.symbolCount, languages: s.languages, lastUpdated: s.createdAt ?? Date.now() });
  }

  private fail(e: Entry, err: unknown) {
    if (err instanceof AssistantError && err.code === 'CANCELLED') return this.set(e, { phase: 'cancelled', message: 'Indexing cancelled.' });
    this.d.log.error(`Indexing failed for ${e.repo.root}`, err);
    this.set(e, { phase: 'error', message: errorMessage(err), error: errorMessage(err), operation: undefined });
  }

  /** Build (or force-rebuild) the index. Single-flight per root, serialised across roots. */
  build(repo: RepoInfo, force = false): Promise<void> {
    const e = this.entry(repo);
    if (e.inflight) return e.inflight;
    const p = this.runBuildSafe(e, force).finally(() => { if (e.inflight === p) e.inflight = undefined; });
    e.inflight = p;
    return p;
  }

  private async runBuildSafe(e: Entry, force: boolean) {
    if (!this.d.isAvailable()) return this.set(e, { phase: 'unavailable', message: 'Sqry is not installed.' });
    if (!this.d.isTrusted()) return this.set(e, { phase: 'untrusted', message: 'Workspace is not trusted; indexing is disabled.' });
    try {
      this.d.repos.applyExclusions(e.repo, this.d.config.get().index.exclude);
      await this.runBuild(e, force);
    } catch (err) { this.fail(e, err); }
  }

  private async withRetry<T>(e: Entry, label: string, signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    const delays = this.d.retryDelaysMs ?? [500, 2000];
    let lastErr: unknown;
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      try { return await fn(); } catch (err) {
        lastErr = err;
        if (err instanceof AssistantError && (err.code === 'CANCELLED' || err.code === 'SQRY_MISSING')) throw err;
        if (signal.aborted) throw new AssistantError('CANCELLED', `${label} cancelled`);
        this.d.log.warn(`${label} attempt ${attempt + 1} failed: ${errorMessage(err)}`);
        if (attempt < delays.length) await sleep(delays[attempt], signal);
      }
    }
    throw lastErr;
  }

  private async runBuild(e: Entry, force: boolean): Promise<void> {
    const { log, store, indexer } = this.d;
    await this.gate.run(async () => {
      const ac = new AbortController();
      e.abort = ac;
      const root = e.repo.root;
      const prev = store.get(e.repo.key);
      this.set(e, { phase: 'indexing', operation: force ? 'rebuild' : 'build', startedAt: Date.now(), message: `Indexing ${e.repo.name}…`, error: undefined });
      store.set(e.repo.key, { ...prev, building: true });
      try {
        try {
          await this.withRetry(e, 'Index build', ac.signal, () => indexer.build(root, { force, threads: this.threads(), signal: ac.signal }));
        } catch (err) {
          if (err instanceof AssistantError && err.code === 'CANCELLED') throw err;
          log.warn('Build failed after retries; trying repair + forced rebuild.');
          this.set(e, { operation: 'repair', message: 'Recovering index…' });
          await indexer.repair(root, { signal: ac.signal }).catch((r) => log.warn(`Repair failed: ${errorMessage(r)}`));
          await indexer.build(root, { force: true, threads: this.threads(), signal: ac.signal });
        }
        const status = await indexer.status(root);
        const now = Date.now();
        store.set(e.repo.key, { building: false, sqryVersion: this.d.getSqryVersion(), lastUpdated: now });
        this.applyStatus(e, status);
        this.set(e, { phase: 'ready', operation: undefined, startedAt: undefined, message: 'Index ready.', lastUpdated: now, dirty: false });
        e.lastFinished = now;
      } catch (err) {
        // Keep the "building" marker only for real interruptions of the process (crash); explicit cancel/failure clears it
        // but forces a rebuild next time because the index may be partial.
        store.set(e.repo.key, { ...prev, building: true });
        throw err;
      } finally { e.abort = undefined; }
    });
    if (e.state.dirty) this.scheduleUpdate(e);
  }

  private async recoverAndRebuild(e: Entry) {
    this.set(e, { phase: 'indexing', operation: 'repair', message: 'Repairing index…' });
    try { await this.d.indexer.repair(e.repo.root); } catch (err) { this.d.log.warn(`Repair failed: ${errorMessage(err)}`); }
    await this.runBuild(e, true);
  }

  // ---- incremental maintenance -------------------------------------------------------------------------

  /** Called for each relevant file change; coalesced into one debounced, throttled update. */
  requestUpdate(root: string): void {
    const e = this.entries.get(root);
    if (!e || this.disposed) return;
    if (!['ready', 'updating', 'indexing'].includes(e.state.phase) && e.state.phase !== 'error') return;
    e.state.dirty = true;
    if (e.state.phase === 'indexing' || e.inflight) return; // picked up when the running op finishes
    this.scheduleUpdate(e);
  }

  private scheduleUpdate(e: Entry) {
    if (e.timer) clearTimeout(e.timer);
    const cfg = this.d.config.get().index;
    const wait = Math.max(cfg.debounceMs, e.lastFinished + cfg.minUpdateIntervalMs - Date.now());
    e.timer = setTimeout(() => { e.timer = undefined; void this.runUpdate(e).catch(() => { /* reported via state */ }); }, wait);
    e.timer.unref?.();
  }

  private runUpdate(e: Entry): Promise<void> {
    if (e.inflight) return e.inflight;
    const p = this.doUpdate(e).finally(() => { if (e.inflight === p) e.inflight = undefined; });
    e.inflight = p;
    return p;
  }

  private async doUpdate(e: Entry): Promise<void> {
    const { indexer, log, store } = this.d;
    if (!this.d.isAvailable() || !this.d.isTrusted()) return;
    await this.gate.run(async () => {
      const ac = new AbortController();
      e.abort = ac;
      const root = e.repo.root;
      e.state.dirty = false;
      this.set(e, { phase: 'updating', operation: 'update', startedAt: Date.now(), message: 'Updating index…' });
      try {
        try {
          await this.withRetry(e, 'Index update', ac.signal, () => indexer.update(root, { threads: this.threads(), signal: ac.signal }));
        } catch (err) {
          if (err instanceof AssistantError && err.code === 'CANCELLED') throw err;
          log.warn('Update failed after retries; repairing and rebuilding.');
          await indexer.repair(root, { signal: ac.signal }).catch(() => undefined);
          await indexer.build(root, { force: true, threads: this.threads(), signal: ac.signal });
        }
        const status = await indexer.status(root);
        const now = Date.now();
        store.set(e.repo.key, { building: false, sqryVersion: this.d.getSqryVersion(), lastUpdated: now });
        this.applyStatus(e, status);
        this.set(e, { phase: 'ready', operation: undefined, startedAt: undefined, message: 'Index up to date.', lastUpdated: now });
        e.lastFinished = now;
      } catch (err) { this.fail(e, err); } finally { e.abort = undefined; }
    });
    if (e.state.dirty && e.state.phase === 'ready') this.scheduleUpdate(e);
  }

  /** Make the index current if changes are pending (used before queries that must see the agent's latest edits). */
  async flush(root: string, maxWaitMs = 20_000): Promise<void> {
    const e = this.entries.get(root);
    if (!e) return;
    if (e.timer) { clearTimeout(e.timer); e.timer = undefined; }
    const work = e.inflight ?? (e.state.dirty ? this.runUpdate(e) : undefined);
    if (!work) return;
    await Promise.race([work.catch(() => undefined), sleep(maxWaitMs)]);
    if (e.state.dirty && !e.inflight && e.state.phase === 'ready') await Promise.race([this.runUpdate(e).catch(() => undefined), sleep(maxWaitMs)]);
  }

  /** True when queries can be served. While an INITIAL build runs, optionally wait up to waitMs for it. */
  async ensureReady(root: string, waitMs = 0): Promise<boolean> {
    const e = this.entries.get(root);
    if (!e) return false;
    const usable = () => e.state.phase === 'ready' || e.state.phase === 'updating';
    if (usable()) return true;
    if (e.state.phase === 'indexing' && waitMs > 0 && e.inflight) await Promise.race([e.inflight.catch(() => undefined), sleep(waitMs)]);
    return usable();
  }

  cancel(root: string): void {
    const e = this.entries.get(root);
    if (e?.timer) { clearTimeout(e.timer); e.timer = undefined; }
    e?.abort?.abort();
  }

  forget(root: string): void {
    this.cancel(root);
    this.entries.delete(root);
  }

  dispose(): void {
    this.disposed = true;
    for (const e of this.entries.values()) { if (e.timer) clearTimeout(e.timer); e.abort?.abort(); }
    this.listeners.clear();
  }
}
