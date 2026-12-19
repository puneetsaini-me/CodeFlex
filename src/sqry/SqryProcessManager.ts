import { ProcessRegistry, RunOptions, RunResult, globalRegistry, runProcess } from '../utils/ProcessUtils';
import { AssistantError } from '../utils/ErrorHandler';
import type { ScopedLogger } from '../utils/Logger';

/** Error returned by sqry in its JSON error envelope ({"error":{"code","message",...}}). */
export class SqryCommandError extends AssistantError {
  constructor(public readonly sqryCode: string, message: string, public readonly details?: any) {
    super('SQRY_FAILED', message, undefined);
    this.name = 'SqryCommandError';
  }
}

export interface SqryRunOptions extends Omit<RunOptions, 'shell'> {}

/**
 * Runs the sqry CLI. Sqry is a command-based tool (no daemon required), so this class IS the
 * "process lifecycle manager": it resolves the binary, enforces timeouts/cancellation, bounds output
 * and kills any live sqry child process on dispose.
 */
export class SqryProcessManager {
  private binary: string | undefined;
  constructor(private readonly log: ScopedLogger, private readonly registry: ProcessRegistry = globalRegistry) {}

  setBinary(path: string | undefined): void { this.binary = path; }
  getBinary(): string | undefined { return this.binary; }

  async run(args: string[], opts: SqryRunOptions = {}): Promise<RunResult> {
    if (!this.binary) throw new AssistantError('SQRY_MISSING', 'Sqry is not installed.', 'Run "Local AI: Install Sqry".');
    const res = await runProcess(this.binary, args, { timeoutMs: 120_000, maxOutputChars: 8_000_000, ...opts, env: { ...process.env, NO_COLOR: '1', SQRY_LOG: process.env.SQRY_LOG ?? 'warn', ...opts.env } }, this.registry);
    this.log.debug(`sqry ${args.join(' ')} -> rc=${res.code} ${res.durationMs}ms${res.timedOut ? ' TIMEOUT' : ''}${res.aborted ? ' ABORTED' : ''}`);
    if (res.spawnError) throw new AssistantError('SQRY_MISSING', `Could not start sqry: ${res.spawnError}`, 'Check the sqry path or reinstall with "Local AI: Install Sqry".');
    return res;
  }

  /** Run a command that prints JSON on stdout and return the parsed value; maps sqry error envelopes to SqryCommandError. */
  async json<T = any>(args: string[], opts: SqryRunOptions = {}): Promise<T> {
    const res = await this.run(args, opts);
    if (res.aborted) throw new AssistantError('CANCELLED', 'Sqry query cancelled');
    if (res.timedOut) throw new AssistantError('TIMEOUT', `sqry ${args[0]} timed out`);
    let parsed: any;
    const text = res.stdout.trim();
    if (text) { try { parsed = JSON.parse(text); } catch { /* handled below */ } }
    if (parsed && typeof parsed === 'object' && parsed.error) {
      const e = parsed.error;
      const msg = String(e.message ?? 'sqry error');
      if (/query-cost-gate|unbounded over/i.test(msg)) {
        throw new SqryCommandError('sqry::query_too_broad', 'Search pattern is too broad for sqry. Use a more specific name (3+ literal characters, e.g. "^auth"), or add a kind filter.', e);
      }
      throw new SqryCommandError(String(e.code ?? 'sqry::error'), msg, e);
    }
    if (parsed === undefined) {
      throw new AssistantError('SQRY_FAILED', `sqry ${args[0]} failed (exit ${res.code}): ${(res.stderr || res.stdout).trim().slice(0, 400)}`);
    }
    return parsed as T;
  }

  dispose(): void { this.registry.killAll(); }
}
