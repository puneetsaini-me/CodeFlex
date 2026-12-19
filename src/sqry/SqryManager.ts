import path from 'node:path';
import type { ConfigSource } from '../config/Settings';
import type { LocalModeGuard } from '../security/LocalModeGuard';
import type { Disposable } from '../types';
import { AssistantError, errorMessage } from '../utils/ErrorHandler';
import type { ScopedLogger } from '../utils/Logger';
import { IndexLifecycleManager, IndexState } from '../indexing/IndexLifecycleManager';
import { RepoInfo, RepositoryManager } from '../indexing/RepositoryManager';
import { FileStateStore, StateStore } from '../indexing/StateStore';
import { SqryIndexer } from './SqryIndexer';
import { SqryDetection, SqryInstaller } from './SqryInstaller';
import { SqryProcessManager } from './SqryProcessManager';
import { SqryQueryEngine } from './SqryQueryEngine';

/** UI callbacks, injected so the manager stays editor-agnostic. */
export interface UserPrompter {
  /** Ask whether to download Sqry. */
  confirmInstall(info: { instructions: string; localMode: boolean }): Promise<'install' | 'manual' | 'dismiss'>;
  withProgress<T>(title: string, task: (report: (msg: string) => void) => Promise<T>): Promise<T>;
  notify(level: 'info' | 'warn' | 'error', message: string): void;
}

export const silentPrompter: UserPrompter = {
  confirmInstall: async () => 'dismiss',
  withProgress: (_t, task) => task(() => {}),
  notify: () => {},
};

export interface SqryManagerOptions {
  config: ConfigSource;
  guard: LocalModeGuard;
  log: ScopedLogger;
  /** Extension global storage (state file + managed sqry binary). */
  storageDir: string;
  prompter?: UserPrompter;
  isTrusted?: () => boolean;
  stateStore?: StateStore;
  retryDelaysMs?: number[];
}

export interface SqryStatusSummary {
  sqryAvailable: boolean;
  sqryVersion?: string;
  sqryPath?: string;
  sqryProblem?: string;
  repos: IndexState[];
}

/**
 * Facade for everything sqry: detection/installation, process management, indexing lifecycle and queries.
 * The user never starts sqry or runs its commands; this class does it all.
 */
export class SqryManager {
  readonly process: SqryProcessManager;
  readonly installer: SqryInstaller;
  readonly indexer: SqryIndexer;
  readonly query: SqryQueryEngine;
  readonly repos: RepositoryManager;
  readonly lifecycle: IndexLifecycleManager;
  private detection: SqryDetection = { found: false, tried: [] };
  private repoInfos = new Map<string, RepoInfo>();
  private listeners = new Set<() => void>();
  private subs: Disposable[] = [];
  private prompter: UserPrompter;

  constructor(private readonly o: SqryManagerOptions) {
    this.prompter = o.prompter ?? silentPrompter;
    this.process = new SqryProcessManager(o.log);
    this.installer = new SqryInstaller(o.log, o.guard, { managedDir: path.join(o.storageDir, 'bin'), getConfiguredPath: () => o.config.get().sqry.path });
    this.indexer = new SqryIndexer(this.process, o.log);
    this.query = new SqryQueryEngine(this.process, o.log);
    this.repos = new RepositoryManager(o.log);
    this.lifecycle = new IndexLifecycleManager({
      indexer: this.indexer, repos: this.repos, config: o.config, log: o.log,
      store: o.stateStore ?? new FileStateStore(path.join(o.storageDir, 'index-state.json')),
      getSqryVersion: () => this.detection.version,
      isAvailable: () => this.detection.found && !!this.process.getBinary(),
      isTrusted: o.isTrusted ?? (() => true),
      retryDelaysMs: o.retryDelaysMs,
    });
    this.subs.push(this.lifecycle.onDidChange(() => this.fire()));
  }

  setPrompter(p: UserPrompter) { this.prompter = p; }
  onDidChange(l: () => void): Disposable { this.listeners.add(l); return { dispose: () => this.listeners.delete(l) }; }
  private fire() { for (const l of [...this.listeners]) { try { l(); } catch { /* ignore */ } } }

  getDetection(): SqryDetection { return this.detection; }
  get available(): boolean { return this.detection.found; }
  repoInfoList(): RepoInfo[] { return [...this.repoInfos.values()]; }

  /** Locate sqry. When missing, offer to install (or show instructions) according to settings. */
  async ensureSqry(interactive: boolean): Promise<boolean> {
    const { log, config, guard } = this.o;
    this.detection = await this.installer.detect();
    if (this.detection.found) {
      this.process.setBinary(this.detection.path);
      this.query.resetCapabilities();
      this.fire();
      return true;
    }
    this.fire();
    if (!interactive) return false;
    const detail = this.detection.problem ? `${this.detection.problem}\n` : '';
    if (config.get().sqry.autoInstall === 'never') {
      this.prompter.notify('warn', `${detail}Sqry was not found.\n${this.installer.manualInstructions()}`);
      return false;
    }
    const choice = await this.prompter.confirmInstall({ instructions: this.installer.manualInstructions(), localMode: guard.localMode });
    if (choice === 'manual') { this.prompter.notify('info', this.installer.manualInstructions()); return false; }
    if (choice !== 'install') return false;
    return this.install();
  }

  /** Download + verify the official sqry release into the extension's storage. */
  async install(): Promise<boolean> {
    try {
      await this.prompter.withProgress('Installing Sqry', (report) => this.installer.install(report));
      this.detection = await this.installer.detect();
      if (!this.detection.found) throw new AssistantError('SQRY_FAILED', 'Sqry was installed but could not be executed.');
      this.process.setBinary(this.detection.path);
      this.query.resetCapabilities();
      this.prompter.notify('info', `Sqry ${this.detection.version} installed.`);
      this.fire();
      return true;
    } catch (e) {
      this.o.log.error('Sqry installation failed', e);
      this.prompter.notify('error', `Sqry installation failed: ${errorMessage(e)}\n${this.installer.manualInstructions()}`);
      return false;
    }
  }

  /** Register workspace folders and index them in the background. Resolves when all initial checks finish. */
  async start(folders: string[], interactive = true): Promise<void> {
    const ok = await this.ensureSqry(interactive);
    await Promise.all(folders.map((f) => this.addFolder(f, ok)));
  }

  async addFolder(folder: string, sqryReady = this.available): Promise<RepoInfo> {
    const repo = await this.repos.resolve(folder);
    this.repoInfos.set(repo.root, repo);
    void sqryReady;
    await this.lifecycle.initialize(repo); // records an 'unavailable' state when sqry is missing
    return repo;
  }

  removeFolder(folder: string): void {
    const root = path.resolve(folder);
    this.lifecycle.forget(root);
    this.repoInfos.delete(root);
    this.fire();
  }

  /** Index root that contains `file` (longest match), if any. */
  rootFor(file: string): string | undefined {
    const abs = path.resolve(file);
    return [...this.repoInfos.keys()].filter((r) => abs === r || abs.startsWith(r + path.sep)).sort((a, b) => b.length - a.length)[0];
  }

  async indexNow(folder: string, force = false): Promise<void> {
    if (!this.available && !(await this.ensureSqry(true))) return;
    const repo = this.repoInfos.get(path.resolve(folder)) ?? (await this.addFolder(folder, true));
    const st = this.lifecycle.getState(repo.root);
    if (!force && st?.phase === 'ready') {
      // An index already exists: refresh it (sqry update) instead of failing on "index exists".
      this.lifecycle.requestUpdate(repo.root);
      await this.lifecycle.flush(repo.root, 30 * 60_000);
      return;
    }
    await this.lifecycle.build(repo, force || st?.phase === 'error' || st?.phase === 'cancelled');
  }

  /** Query gate: true when sqry can answer for `root` (waits for an in-progress initial build up to waitMs, flushes pending edits). */
  async queryReady(root: string, waitMs = 0): Promise<boolean> {
    if (!this.available) return false;
    if (!(await this.lifecycle.ensureReady(root, waitMs))) return false;
    await this.lifecycle.flush(root);
    return this.lifecycle.getState(root)?.phase === 'ready';
  }

  status(): SqryStatusSummary {
    return {
      sqryAvailable: this.detection.found, sqryVersion: this.detection.version, sqryPath: this.detection.path, sqryProblem: this.detection.problem,
      repos: this.lifecycle.states(),
    };
  }

  dispose(): void {
    this.subs.forEach((s) => s.dispose());
    this.lifecycle.dispose();
    this.process.dispose();
    this.listeners.clear();
  }
}
