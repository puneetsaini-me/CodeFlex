import fs from 'node:fs';
import path from 'node:path';
import { AssistantError } from '../utils/ErrorHandler';
import { errorMessage } from '../utils/ErrorHandler';
import { fail, ok, Tool } from './ToolTypes';
import { globToRegExp, readTextFile, searchText, walkFiles } from './FileSearch';

const KEY_FILES = ['README.md', 'package.json', 'tsconfig.json', 'pyproject.toml', 'requirements.txt', 'go.mod', 'Cargo.toml', 'pom.xml', 'build.gradle', 'Makefile', 'Dockerfile', 'docker-compose.yml'];

export const listFiles: Tool<{ path: string; depth: number; glob?: string; maxEntries: number }> = {
  category: 'read',
  spec: {
    name: 'list_files',
    description: 'List files and folders under a directory (default: workspace root). Use to explore the project layout.',
    parameters: { type: 'object', properties: {
      path: { type: 'string', description: 'Directory relative to the workspace root', default: '.' },
      depth: { type: 'integer', minimum: 1, maximum: 6, description: 'How many directory levels to show', default: 2 },
      glob: { type: 'string', description: 'Optional filter such as "*.ts" or "src/**/*.py"' },
      maxEntries: { type: 'integer', minimum: 10, maximum: 500, default: 150 },
    } },
  },
  async run(a, ctx) {
    const r = ctx.files.resolve(a.path || '.');
    if (!fs.existsSync(r.abs) || !fs.statSync(r.abs).isDirectory()) return fail(`Not a directory: ${a.path}`, 'Use list_files on "." to see the top level.');
    const globRe = a.glob ? globToRegExp(a.glob) : undefined;
    const entries: string[] = [];
    const baseDepth = r.rel === '.' ? 0 : r.rel.split('/').length;
    const files = walkFiles(r.abs, { excludes: ctx.config.index.exclude, signal: ctx.signal });
    const dirs = new Set<string>();
    for (const f of files) {
      const parts = f.split('/');
      for (let i = 1; i < parts.length && i < a.depth; i++) dirs.add(parts.slice(0, i).join('/') + '/');
      if (parts.length <= a.depth && (!globRe || globRe.test(f))) entries.push(f);
    }
    const all = globRe ? entries : [...dirs, ...entries].sort();
    void baseDepth;
    const shown = all.slice(0, a.maxEntries);
    return ok({ path: r.rel, entries: shown, total: all.length, truncated: all.length > shown.length });
  },
};

export const readFile: Tool<{ path: string; startLine: number; endLine?: number }> = {
  category: 'read',
  spec: {
    name: 'read_file',
    description: 'Read a file with line numbers. For large files pass startLine/endLine (max ~300 lines per call).',
    parameters: { type: 'object', required: ['path'], properties: {
      path: { type: 'string', description: 'File path relative to the workspace root' },
      startLine: { type: 'integer', minimum: 1, default: 1 },
      endLine: { type: 'integer', minimum: 1, description: 'Last line to include (inclusive)' },
    } },
  },
  async run(a, ctx) {
    const r = ctx.files.resolve(a.path);
    if (!fs.existsSync(r.abs)) {
      const base = path.basename(a.path).toLowerCase();
      const similar = walkFiles(r.root, { excludes: ctx.config.index.exclude, maxFiles: 5000 }).filter((f) => path.basename(f).toLowerCase() === base).slice(0, 5);
      return fail(`File not found: ${a.path}`, similar.length ? `Did you mean: ${similar.join(', ')}?` : 'Use search_files or list_files to find the right path.');
    }
    const text = readTextFile(r.abs);
    if (text === undefined) return fail(`Cannot read ${a.path}: it is binary or larger than 1 MB.`);
    const lines = text.split(/\r?\n/);
    const start = Math.min(a.startLine ?? 1, Math.max(1, lines.length));
    const end = Math.min(a.endLine ?? start + 249, lines.length, start + 299);
    const width = String(end).length;
    const body = lines.slice(start - 1, end).map((l, i) => `${String(start + i).padStart(width)}| ${l}`).join('\n');
    return ok({ path: r.rel, startLine: start, endLine: end, totalLines: lines.length, truncated: end < lines.length, content: body });
  },
};

export const searchFiles: Tool<{ pattern: string; path?: string; regex: boolean; ignoreCase: boolean; glob?: string; maxResults: number }> = {
  category: 'read',
  spec: {
    name: 'search_files',
    description: 'Text search across files (like grep). Use for strings, comments, config keys, or when symbol search is not enough.',
    parameters: { type: 'object', required: ['pattern'], properties: {
      pattern: { type: 'string', description: 'Text (or regex when regex=true) to look for' },
      path: { type: 'string', description: 'Limit to this sub-directory' },
      regex: { type: 'boolean', default: false },
      ignoreCase: { type: 'boolean', default: true },
      glob: { type: 'string', description: 'File filter such as "*.ts"' },
      maxResults: { type: 'integer', minimum: 1, maximum: 100, default: 30 },
    } },
  },
  async run(a, ctx) {
    const roots = ctx.files.roots();
    const targets = a.path ? [ctx.files.resolve(a.path)] : roots.map((root) => ({ root, rel: '.', abs: root }));
    const out: Array<{ file: string; line: number; text: string }> = [];
    let scanned = 0;
    try {
      for (const t of targets) {
        const res = searchText(t.root, a.pattern, { regex: a.regex, ignoreCase: a.ignoreCase, glob: a.glob, maxResults: a.maxResults - out.length, excludes: ctx.config.index.exclude, subdir: t.rel === '.' ? undefined : t.rel, signal: ctx.signal });
        scanned += res.scanned;
        for (const m of res.matches) out.push({ file: ctx.files.display(path.join(t.root, m.file)), line: m.line, text: m.text });
        if (out.length >= a.maxResults) break;
      }
    } catch (e) { return fail(`Search failed: ${errorMessage(e)}`, a.regex ? 'Check that the regular expression is valid.' : undefined); }
    return ok({ matches: out, filesScanned: scanned, truncated: out.length >= a.maxResults });
  },
};

export const getRepositoryStructure: Tool<{ depth: number }> = {
  category: 'read',
  spec: {
    name: 'get_repository_structure',
    description: 'High-level overview of the repository: languages, main subsystems/hubs (from the code index), top-level layout and key config files. Start here for architecture questions.',
    parameters: { type: 'object', properties: { depth: { type: 'integer', minimum: 1, maximum: 3, default: 2 } } },
  },
  async run(a, ctx) {
    const result: any[] = [];
    for (const root of ctx.files.roots()) {
      const files = walkFiles(root, { excludes: ctx.config.index.exclude, signal: ctx.signal, maxFiles: 8000 });
      const top = new Map<string, number>();
      for (const f of files) { const seg = f.includes('/') ? f.split('/').slice(0, Math.min(a.depth, 2)).join('/') + '/' : f; top.set(seg, (top.get(seg) ?? 0) + 1); }
      const layout = [...top.entries()].sort((x, y) => y[1] - x[1]).slice(0, 40).map(([p, n]) => (p.endsWith('/') ? `${p} (${n} files)` : p));
      const keyFiles = KEY_FILES.filter((f) => fs.existsSync(path.join(root, f)));
      const entry: any = { root: path.basename(root), fileCount: files.length, layout, keyFiles };
      if (ctx.sqry && (await ctx.sqry.queryReady(root, 8000))) {
        try {
          const ov = await ctx.sqry.query.overview(root, ctx.signal);
          entry.source = 'sqry';
          entry.languages = ov.summary.languages;
          entry.symbols = ov.summary.totalSymbols;
          entry.subsystems = ov.subsystems.slice(0, 10);
          entry.hubs = ov.hubs.slice(0, 8).map((h) => `${h.name} (${h.kind}) ${h.location} fan-in ${h.fanIn}`);
        } catch (e) { entry.sqryNote = `sqry overview unavailable: ${errorMessage(e)}`; }
      } else entry.source = 'filesystem';
      result.push(entry);
    }
    if (!result.length) throw new AssistantError('NOT_TRUSTED', 'No workspace folder is open.');
    return ok({ repositories: result });
  },
};

export const repositoryTools: Tool[] = [listFiles, readFile, searchFiles, getRepositoryStructure];
