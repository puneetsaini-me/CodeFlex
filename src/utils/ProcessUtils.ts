import { spawn, ChildProcess } from 'node:child_process';

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Maximum characters kept for each of stdout/stderr (extra output is dropped, `truncated` is set). */
  maxOutputChars?: number;
  shell?: boolean;
  stdin?: string;
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  aborted: boolean;
  truncated: boolean;
  /** Set when the process could not be started (e.g. ENOENT). */
  spawnError?: string;
}

/** Tracks live child processes so they can all be killed when the extension deactivates. */
export class ProcessRegistry {
  private live = new Set<ChildProcess>();
  track(p: ChildProcess) {
    this.live.add(p);
    p.once('close', () => this.live.delete(p));
  }
  get size() { return this.live.size; }
  killAll() {
    for (const p of [...this.live]) killTree(p);
    this.live.clear();
  }
}

export const globalRegistry = new ProcessRegistry();

export function killTree(p: ChildProcess): void {
  if (!p.pid || p.killed) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(p.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      try { process.kill(-p.pid, 'SIGTERM'); } catch { p.kill('SIGTERM'); }
      const t = setTimeout(() => { try { process.kill(-p.pid!, 'SIGKILL'); } catch { try { p.kill('SIGKILL'); } catch { /* gone */ } } }, 2000);
      t.unref();
    }
  } catch { /* already exited */ }
}

export function runProcess(command: string, args: string[], opts: RunOptions = {}, registry: ProcessRegistry = globalRegistry): Promise<RunResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    const max = opts.maxOutputChars ?? 2_000_000;
    let stdout = '';
    let stderr = '';
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;

    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        shell: opts.shell ?? false,
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e: any) {
      resolve({ code: null, stdout: '', stderr: '', durationMs: 0, timedOut: false, aborted: false, truncated: false, spawnError: e?.message ?? String(e) });
      return;
    }
    registry.track(child);

    const finish = (code: number | null, spawnError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve({ code, stdout, stderr, durationMs: Date.now() - started, timedOut, aborted, truncated, spawnError });
    };
    const append = (cur: string, chunk: Buffer): string => {
      if (cur.length >= max) { truncated = true; return cur; }
      const s = chunk.toString('utf8');
      if (cur.length + s.length > max) { truncated = true; return cur + s.slice(0, max - cur.length); }
      return cur + s;
    };
    child.stdout?.on('data', (c: Buffer) => { stdout = append(stdout, c); });
    child.stderr?.on('data', (c: Buffer) => { stderr = append(stderr, c); });
    child.once('error', (e) => finish(null, e.message));
    child.once('close', (code) => finish(code));

    const onAbort = () => { aborted = true; killTree(child); };
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer: NodeJS.Timeout = setTimeout(() => { timedOut = true; killTree(child); }, opts.timeoutMs ?? 120_000);
    if (opts.stdin !== undefined) { child.stdin?.end(opts.stdin); } else { child.stdin?.end(); }
  });
}

/** Run a full command line through the platform shell. */
export function runShell(commandLine: string, opts: RunOptions = {}): Promise<RunResult> {
  return runProcess(commandLine, [], { ...opts, shell: true });
}
