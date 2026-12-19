import { AssistantError, errorMessage } from '../utils/ErrorHandler';
import type { ScopedLogger } from '../utils/Logger';
import type { SqryProcessManager } from './SqryProcessManager';

export interface IndexStatus {
  exists: boolean;
  fileCount?: number;
  symbolCount?: number;
  languages?: string[];
  createdAt?: number;
  stale?: boolean;
  supportsRelations?: boolean;
}

export interface BuildOptions { force?: boolean; threads?: number; signal?: AbortSignal }

/** Thin wrapper over sqry's index-lifecycle commands: `index`, `index --status`, `update`, `repair`. */
export class SqryIndexer {
  constructor(private readonly proc: SqryProcessManager, private readonly log: ScopedLogger) {}

  async status(root: string, signal?: AbortSignal): Promise<IndexStatus> {
    const j = await this.proc.json<any>(['index', '--status', '--json', '.'], { cwd: root, timeoutMs: 30_000, signal });
    return {
      exists: !!j.exists,
      fileCount: j.file_count,
      symbolCount: j.symbol_count,
      languages: j.languages,
      createdAt: j.created_at ? Date.parse(j.created_at) : undefined,
      stale: j.stale,
      supportsRelations: j.supports_relations,
    };
  }

  /**
   * `index --status` only reads metadata, so it reports a corrupted snapshot as "exists". Loading the graph
   * with a trivial exact-match search proves the snapshot is actually readable.
   */
  async validate(root: string, signal?: AbortSignal): Promise<{ ok: boolean; reason?: string }> {
    try {
      await this.proc.json(['search', '--json', '--exact', '--limit', '1', '__local_ai_probe__', '.'], { cwd: root, timeoutMs: 60_000, signal });
      return { ok: true };
    } catch (e) {
      if (e instanceof AssistantError && (e.code === 'CANCELLED' || e.code === 'SQRY_MISSING')) throw e;
      return { ok: false, reason: errorMessage(e) };
    }
  }

  private threadArgs(o: BuildOptions): string[] { return o.threads && o.threads > 0 ? ['--threads', String(o.threads)] : []; }

  private async exec(args: string[], root: string, o: BuildOptions, label: string) {
    const res = await this.proc.run(args, { cwd: root, timeoutMs: 45 * 60_000, signal: o.signal });
    if (res.aborted) throw new AssistantError('CANCELLED', `${label} cancelled`);
    if (res.timedOut) throw new AssistantError('TIMEOUT', `${label} timed out`);
    if (res.code !== 0) throw new AssistantError('SQRY_FAILED', `${label} failed (exit ${res.code}): ${(res.stderr || res.stdout).trim().slice(-600)}`);
    const m = /Corpus:\s*(\d+)\s+files/.exec(res.stdout);
    this.log.info(`${label} OK in ${res.durationMs}ms${m ? ` (${m[1]} files)` : ''} @ ${root}`);
    return res;
  }

  /** Build the index from scratch. `force` rebuilds even if one exists. */
  build(root: string, o: BuildOptions = {}) {
    return this.exec(['index', ...(o.force ? ['--force'] : []), ...this.threadArgs(o), '.'], root, o, o.force ? 'Index rebuild' : 'Index build');
  }

  /** `sqry update`: refresh an existing index. NOTE: Sqry re-parses all files on update; there is no per-file incremental mode. */
  update(root: string, o: BuildOptions = {}) {
    return this.exec(['update', ...this.threadArgs(o), '.'], root, o, 'Index update');
  }

  repair(root: string, o: BuildOptions = {}) {
    return this.exec(['repair', '.'], root, o, 'Index repair');
  }
}
