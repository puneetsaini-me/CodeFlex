import fs from 'node:fs';
import path from 'node:path';
import { AssistantError } from '../utils/ErrorHandler';

export interface ResolvedPath { abs: string; root: string; rel: string }

const PROTECTED_DIRS = new Set(['.git', '.sqry']);

/** Resolves model-supplied paths and guarantees they stay inside the workspace (including through symlinks). */
export class WorkspaceFiles {
  constructor(private readonly getRoots: () => string[]) {}

  roots(): string[] { return this.getRoots().map((r) => path.resolve(r)); }

  resolve(input: string, opts: { write?: boolean } = {}): ResolvedPath {
    const roots = this.roots();
    if (!roots.length) throw new AssistantError('NOT_TRUSTED', 'No workspace folder is open.');
    const cleaned = input.trim().replace(/^file:\/\//, '');
    let abs: string;
    if (path.isAbsolute(cleaned)) abs = path.resolve(cleaned);
    else {
      let base = roots[0];
      let rest = cleaned;
      if (roots.length > 1) {
        const first = cleaned.split(/[\\/]/)[0];
        const match = roots.find((r) => path.basename(r) === first);
        if (match) { base = match; rest = cleaned.slice(first.length + 1); }
      }
      abs = path.resolve(base, rest || '.');
    }
    const root = roots.filter((r) => abs === r || abs.startsWith(r + path.sep)).sort((a, b) => b.length - a.length)[0];
    if (!root) throw new AssistantError('PATH_ESCAPE', `Path "${input}" is outside the workspace.`, 'Use a path relative to the workspace root.');
    // Resolve symlinks of the deepest existing ancestor and re-check containment.
    let probe = abs;
    while (!fs.existsSync(probe) && probe !== path.dirname(probe)) probe = path.dirname(probe);
    try {
      const realProbe = fs.realpathSync(probe);
      const realRoot = fs.realpathSync(root);
      if (realProbe !== realRoot && !realProbe.startsWith(realRoot + path.sep)) {
        throw new AssistantError('PATH_ESCAPE', `Path "${input}" resolves outside the workspace through a symlink.`);
      }
    } catch (e) { if (e instanceof AssistantError) throw e; }
    const rel = path.relative(root, abs).split(path.sep).join('/');
    if (opts.write && PROTECTED_DIRS.has(rel.split('/')[0])) {
      throw new AssistantError('DENIED', `Writing inside ${rel.split('/')[0]}/ is not allowed.`);
    }
    return { abs, root, rel: rel || '.' };
  }

  /** Root-relative display path (with root name prefix when several folders are open). */
  display(abs: string): string {
    const roots = this.roots();
    const root = roots.filter((r) => abs === r || abs.startsWith(r + path.sep)).sort((a, b) => b.length - a.length)[0];
    if (!root) return abs;
    const rel = path.relative(root, abs).split(path.sep).join('/');
    return roots.length > 1 ? `${path.basename(root)}/${rel}` : rel;
  }
}
