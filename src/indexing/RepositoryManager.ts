import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { runProcess } from '../utils/ProcessUtils';
import type { ScopedLogger } from '../utils/Logger';

/** Directories sqry already skips on its own (verified against sqry 33.0.1). */
export const SQRY_DEFAULT_EXCLUDES = new Set(['node_modules', '.git', 'dist', 'build', 'vendor', '.venv', 'target', '.next']);
const BEGIN = '# >>> local-ai-assistant managed block (do not edit) >>>';
const END = '# <<< local-ai-assistant managed block <<<';

export interface RepoInfo {
  root: string;
  name: string;
  key: string;
  /** File that receives the managed exclusion block. */
  ignoreFile: string;
  kind: 'git-exclude' | 'ignore-file';
  /** Where sqry keeps the index (fixed by sqry: <root>/.sqry). */
  indexPath: string;
}

export function normalizePattern(p: string): string | undefined {
  let s = p.trim().replace(/\\/g, '/');
  if (!s || s.startsWith('#')) return undefined;
  s = s.replace(/^\.\//, '');
  return s;
}

/** Patterns to write: user patterns minus sqry built-in defaults, plus .sqry/ itself. */
export function managedPatterns(userPatterns: string[]): string[] {
  const out = new Set<string>(['.sqry/']);
  for (const raw of userPatterns) {
    const p = normalizePattern(raw);
    if (!p) continue;
    const base = p.replace(/^\/+/, '').replace(/\/+$/, '');
    if (SQRY_DEFAULT_EXCLUDES.has(base)) continue;
    out.add(p);
  }
  return [...out];
}

export class RepositoryManager {
  constructor(private readonly log: ScopedLogger) {}

  /** Workspace folder -> index root. We index the opened folder itself (not the git top-level) so monorepo sub-folders stay cheap. */
  async resolve(folder: string): Promise<RepoInfo> {
    const root = path.resolve(folder);
    const key = createHash('sha1').update(root).digest('hex').slice(0, 12);
    let ignoreFile = path.join(root, '.ignore');
    let kind: RepoInfo['kind'] = 'ignore-file';
    const r = await runProcess('git', ['rev-parse', '--git-path', 'info/exclude'], { cwd: root, timeoutMs: 8000 });
    if (r.code === 0 && r.stdout.trim()) {
      ignoreFile = path.resolve(root, r.stdout.trim());
      kind = 'git-exclude';
    }
    return { root, name: path.basename(root), key, ignoreFile, kind, indexPath: path.join(root, '.sqry') };
  }

  /**
   * Write/refresh the managed exclusion block. We prefer .git/info/exclude (local only, never committed);
   * non-git folders get a managed block in .ignore (honoured by sqry). Returns true when the file changed.
   */
  applyExclusions(repo: RepoInfo, userPatterns: string[]): boolean {
    const block = [BEGIN, ...managedPatterns(userPatterns), END].join('\n');
    let current = '';
    try { current = fs.readFileSync(repo.ignoreFile, 'utf8'); } catch { /* new file */ }
    const re = new RegExp(`${escapeRe(BEGIN)}[\\s\\S]*?${escapeRe(END)}`);
    const next = re.test(current) ? current.replace(re, block) : (current && !current.endsWith('\n') ? current + '\n' : current) + block + '\n';
    if (next === current) return false;
    fs.mkdirSync(path.dirname(repo.ignoreFile), { recursive: true });
    fs.writeFileSync(repo.ignoreFile, next);
    this.log.info(`Updated managed exclusions in ${repo.ignoreFile}`);
    return true;
  }

  removeExclusions(repo: RepoInfo): void {
    try {
      const cur = fs.readFileSync(repo.ignoreFile, 'utf8');
      const re = new RegExp(`\\n?${escapeRe(BEGIN)}[\\s\\S]*?${escapeRe(END)}\\n?`);
      fs.writeFileSync(repo.ignoreFile, cur.replace(re, '\n'));
    } catch { /* nothing to remove */ }
  }
}

function escapeRe(s: string) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
