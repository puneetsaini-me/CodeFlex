import fs from 'node:fs';
import path from 'node:path';
import { declarationRegex } from '../tools/FileSearch';
import { AssistantError } from '../utils/ErrorHandler';
import type { ScopedLogger } from '../utils/Logger';
import { SqryCommandError, SqryProcessManager } from './SqryProcessManager';

export interface SymbolHit {
  name: string;
  qualifiedName: string;
  kind: string;
  file: string;
  line: number;
  endLine?: number;
  language?: string;
  /** Heuristic: true when this node is a declaration rather than a call-site/import node. */
  isDefinition: boolean;
}

export interface Relation { name: string; qualifiedName: string; kind: string; file: string; line: number; relation?: string }

export interface SymbolContext {
  name: string; qualifiedName: string; kind: string; file: string; line: number; language?: string;
  visibility?: string | null; documentation?: string | null;
  code?: string; startLine?: number; endLine?: number;
  callers: Relation[]; callees: Relation[];
}

export interface References {
  symbol: string;
  callers: Relation[];
  /** Other dependents reported by `sqry impact` (imports/exports/references…). */
  dependents: Relation[];
  /** Name matches that are not the definition (usages found by symbol search). */
  usages: SymbolHit[];
}

export interface FileDependencies { file: string; imports: string[]; exports: string[]; dependents: string[]; note: string }

export interface Overview {
  summary: { totalFiles: number; totalSymbols: number; totalEdges: number; languages: Array<{ language: string; count: number }>; health?: Record<string, number> };
  hubs: Array<{ name: string; kind: string; location: string; fanIn: number; fanOut: number }>;
  subsystems: Array<{ key: string; size: number; representative?: string }>;
  hotspots: Array<{ name: string; kind: string; location: string; score: number }>;
}

export interface Capabilities { overview: boolean; explain: boolean; impact: boolean; graph: boolean; query: boolean }

const DEF_KINDS = new Set(['class', 'interface', 'struct', 'enum', 'trait', 'type', 'module', 'namespace', 'protocol', 'record']);
const IDENT = /^[\w$]+$/;

/** Case-insensitive regex that keeps a leading `^` visible to sqry's query cost gate (it rejects unanchored/unbounded patterns). */
export function ci(pattern: string): string {
  return pattern.startsWith('^') ? `^(?i)${pattern.slice(1)}` : `(?i)${pattern}`;
}

function ensureIdent(s: string, what: string): string {
  if (!IDENT.test(s)) throw new AssistantError('TOOL_VALIDATION', `${what} must be a plain identifier (letters, digits, _ or $), got "${s}"`);
  return s;
}

function toHit(r: any): SymbolHit {
  const kind = String(r.kind ?? '').toLowerCase();
  const multiLine = (r.end_line ?? r.start_line) > r.start_line;
  const hasVisibility = r.metadata?.visibility !== undefined && r.metadata?.visibility !== null;
  return {
    name: r.name, qualifiedName: r.qualified_name ?? r.name, kind,
    file: r.file_path, line: r.start_line, endLine: r.end_line,
    language: r.metadata?.__raw_language,
    isDefinition: kind !== 'import' && r.start_line > 0 && ((DEF_KINDS.has(kind) && (kind !== 'type' || hasVisibility || multiLine)) || multiLine || hasVisibility || kind === 'method'),
  };
}

/** sqry qualifies members with `::` for some languages (TS, Rust) and `.` for others (JS); try both. */
export function symbolVariants(symbol: string): string[] {
  const out = [symbol];
  if (symbol.includes('::')) out.push(symbol.replace(/::/g, '.'));
  else if (/[A-Za-z_$][\w$]*\.[A-Za-z_$]/.test(symbol)) out.push(symbol.replace(/\./g, '::'));
  return out;
}

function toRel(r: any, relation?: string): Relation {
  return { name: r.name, qualifiedName: r.qualified_name ?? r.name, kind: String(r.kind ?? ''), file: r.file ?? r.file_path, line: r.line ?? r.start_line, relation: relation ?? r.relation };
}

/**
 * Query abstraction over sqry. Only operations that sqry really provides are exposed:
 *  search / query (symbols), graph direct-callers / direct-callees / deps, impact, explain, overview.
 * "References" are composed from callers + impact + name matches (sqry has no dedicated references command).
 */
export class SqryQueryEngine {
  private caps: Capabilities | undefined;
  constructor(private readonly proc: SqryProcessManager, private readonly log: ScopedLogger) {}

  async capabilities(root: string): Promise<Capabilities> {
    if (this.caps) return this.caps;
    const probe = async (args: string[]) => (await this.proc.run([...args, '--help'], { cwd: root, timeoutMs: 15_000 })).code === 0;
    const [overview, explain, impact, graph, query] = await Promise.all([probe(['overview']), probe(['explain']), probe(['impact']), probe(['graph', 'direct-callers']), probe(['query'])]);
    this.caps = { overview, explain, impact, graph, query };
    this.log.info(`Sqry capabilities: ${JSON.stringify(this.caps)}`);
    return this.caps;
  }
  resetCapabilities() { this.caps = undefined; }

  private async need(root: string, cap: keyof Capabilities, label: string) {
    if (!(await this.capabilities(root))[cap]) throw new AssistantError('SQRY_UNSUPPORTED', `The installed sqry does not support "${label}".`, 'Upgrade sqry with "Local AI: Install Sqry".');
  }

  async searchSymbols(root: string, pattern: string, o: { exact?: boolean; kind?: string; limit?: number; ignoreCase?: boolean; signal?: AbortSignal } = {}): Promise<SymbolHit[]> {
    const limit = o.limit ?? 30;
    let res: any;
    if (o.kind) {
      await this.need(root, 'query', 'query');
      const k = ensureIdent(o.kind.toLowerCase(), 'kind');
      const nameExpr = o.exact ? `name:${ensureIdent(pattern, 'name')}` : `name~=/${(o.ignoreCase !== false ? ci(pattern) : pattern).replace(/\//g, '\\/')}/`;
      res = await this.proc.json(['query', '--json', `kind:${k} AND ${nameExpr}`, '.'], { cwd: root, signal: o.signal });
    } else {
      const pat = !o.exact && o.ignoreCase !== false ? ci(pattern) : pattern;
      res = await this.proc.json(['search', '--json', ...(o.exact ? ['--exact'] : []), '--limit', String(Math.max(limit * 3, 50)), pat, '.'], { cwd: root, signal: o.signal });
    }
    return this.rank(this.refine(res.results.map(toHit)), pattern).slice(0, limit);
  }

  /**
   * `sqry search` carries no visibility metadata, so single-line declarations (e.g. `function f() {}` in JS) look like
   * call sites. Confirm candidates by testing the actual source line against a declaration pattern.
   */
  private refine(hits: SymbolHit[]): SymbolHit[] {
    const cache = new Map<string, string[] | undefined>();
    for (const h of hits) {
      if (h.isDefinition || h.kind === 'import' || h.line <= 0) continue;
      if (!cache.has(h.file)) { try { cache.set(h.file, fs.readFileSync(h.file, 'utf8').split(/\r?\n/)); } catch { cache.set(h.file, undefined); } }
      const line = cache.get(h.file)?.[h.line - 1];
      if (line !== undefined && !/^\s*(return|if|while|await|new)\b/.test(line) && declarationRegex(h.name).test(line)) h.isDefinition = true;
    }
    return hits;
  }

  private rank(hits: SymbolHit[], pattern: string): SymbolHit[] {
    const p = pattern.toLowerCase();
    const score = (h: SymbolHit) => (h.isDefinition ? 100 : 0) + (h.name.toLowerCase() === p ? 50 : h.name.toLowerCase().includes(p) ? 20 : 0) + (h.kind === 'import' ? -30 : 0);
    const seen = new Set<string>();
    return hits
      .filter((h) => { const k = `${h.file}:${h.line}:${h.name}:${h.kind}`; if (seen.has(k)) return false; seen.add(k); return true; })
      .sort((a, b) => score(b) - score(a) || a.file.localeCompare(b.file) || a.line - b.line);
  }

  async findDefinitions(root: string, symbol: string, signal?: AbortSignal): Promise<SymbolHit[]> {
    const parts = symbol.split(/::|\./);
    const last = ensureIdent(parts[parts.length - 1], 'symbol');
    const res: any = await this.proc.json(['query', '--json', `name:${last}`, '.'], { cwd: root, signal });
    let hits: SymbolHit[] = this.refine(res.results.map(toHit)).filter((h: SymbolHit) => h.isDefinition);
    if (parts.length > 1) { const norm = (x: string) => x.replace(/\./g, '::'); hits = hits.filter((h) => norm(h.qualifiedName).endsWith(norm(symbol))); }
    return this.rank(hits, last);
  }

  private async graphList(root: string, sub: 'direct-callers' | 'direct-callees', symbol: string, limit: number, signal?: AbortSignal): Promise<Relation[]> {
    await this.need(root, 'graph', 'graph');
    for (const sym of symbolVariants(symbol)) {
      try {
        const j: any = await this.proc.json(['graph', sub, '--json', '--limit', String(limit), sym], { cwd: root, signal });
        return (j[sub === 'direct-callers' ? 'callers' : 'callees'] ?? []).map((r: any) => toRel(r));
      } catch (e) {
        if (e instanceof SqryCommandError && /not found/i.test(e.message)) continue;
        throw e;
      }
    }
    return [];
  }

  findCallers(root: string, symbol: string, limit = 50, signal?: AbortSignal) { return this.graphList(root, 'direct-callers', symbol, limit, signal); }
  findCallees(root: string, symbol: string, limit = 50, signal?: AbortSignal) { return this.graphList(root, 'direct-callees', symbol, limit, signal); }

  /** Impact analysis; disambiguates `sqry::ambiguous_symbol` by querying each candidate by line. */
  async impact(root: string, symbol: string, signal?: AbortSignal): Promise<Relation[]> {
    await this.need(root, 'impact', 'impact');
    const collect = (j: any) => [...(j.direct ?? []), ...(j.indirect ?? [])].map((r: any) => toRel(r));
    for (const sym of symbolVariants(symbol)) {
      const run = async (extra: string[]) => this.proc.json<any>(['impact', '--json', ...extra, sym], { cwd: root, signal });
      try {
        return collect(await run([]));
      } catch (e) {
        if (e instanceof SqryCommandError && e.sqryCode.includes('ambiguous') && Array.isArray(e.details?.candidates)) {
          const out: Relation[] = [];
          for (const c of e.details.candidates.slice(0, 3)) out.push(...collect(await run(['--line', String(c.start_line)])));
          return out;
        }
        if (e instanceof SqryCommandError && /not found/i.test(e.message)) continue;
        throw e;
      }
    }
    return [];
  }

  async findReferences(root: string, symbol: string, signal?: AbortSignal): Promise<References> {
    const bare = symbol.split(/::|\./).pop()!;
    const [callers, dependents, hits] = await Promise.all([
      this.findCallers(root, symbol, 100, signal),
      this.impact(root, symbol, signal).catch((e) => { if (e?.code === 'SQRY_UNSUPPORTED') return [] as Relation[]; throw e; }),
      this.searchSymbols(root, ensureIdent(bare, 'symbol'), { exact: true, limit: 100, signal }),
    ]);
    const seen = new Set(callers.map((c) => `${c.file}:${c.line}`));
    return {
      symbol,
      callers,
      dependents: dependents.filter((d) => !seen.has(`${d.file}:${d.line}`) && d.kind.toLowerCase() !== 'module'),
      usages: hits.filter((h) => !h.isDefinition),
    };
  }

  async explain(root: string, file: string, symbol: string, signal?: AbortSignal): Promise<SymbolContext | undefined> {
    await this.need(root, 'explain', 'explain');
    for (const sym of symbolVariants(symbol)) {
    try {
      const j: any = await this.proc.json(['explain', '--json', file, sym], { cwd: root, signal });
      return {
        name: j.name, qualifiedName: j.qualified_name, kind: j.kind, file: j.file, line: j.line, language: j.language,
        visibility: j.visibility, documentation: j.documentation,
        code: j.context?.code, startLine: j.context?.start_line, endLine: j.context?.end_line,
        callers: (j.relations?.callers ?? []).map((r: any) => toRel(r)), callees: (j.relations?.callees ?? []).map((r: any) => toRel(r)),
      };
    } catch (e) {
      if (e instanceof SqryCommandError && /not found/i.test(e.message)) continue;
      throw e;
    }
    }
    return undefined;
  }

  /** Imports/exports of a file via `graph deps` on the module node, plus heuristic dependents derived from import nodes. */
  async fileDependencies(root: string, relFile: string, signal?: AbortSignal): Promise<FileDependencies> {
    await this.need(root, 'graph', 'graph');
    const posix = relFile.split(path.sep).join('/').replace(/^\.\//, '');
    const imports: string[] = [];
    const exports: string[] = [];
    try {
      const j: any = await this.proc.json(['graph', 'deps', '--json', `./${posix}`], { cwd: root, signal });
      for (const e of j.edges ?? []) {
        // ES modules are named by path; CommonJS modules are all called "<module>" (deps starts at this file's module).
        if (e.from !== `./${posix}` && e.from !== '<module>') continue;
        if (String(e.kind).startsWith('Imports') && e.from === `./${posix}`) imports.push(e.to);
        else if (String(e.kind).startsWith('Exports')) exports.push(e.to);
      }
    } catch (e) {
      if (!(e instanceof SqryCommandError)) throw e;
    }
    try {
      const q: any = await this.proc.json(['query', '--json', 'kind:import', '.'], { cwd: root, signal });
      for (const r of q.results ?? []) {
        if (path.relative(root, r.file_path).split(path.sep).join('/') === posix) imports.push(String(r.name));
      }
    } catch { /* imports from graph deps only */ }
    const stem = posix.replace(/\.[^./]+$/, '').replace(/\/index$/, '');
    const dependents = new Set<string>();
    try {
      const q: any = await this.proc.json(['query', '--json', 'kind:import', '.'], { cwd: root, signal });
      for (const r of q.results ?? []) {
        const mod = String(r.name).replace(/^\.\//, '').replace(/\.[^./]+$/, '');
        if (!mod.includes('/') && !mod.includes('.')) continue;
        if (stem === mod || stem.endsWith('/' + mod) || mod.endsWith('/' + stem)) {
          const rel = path.relative(root, r.file_path).split(path.sep).join('/');
          if (rel !== posix) dependents.add(rel);
        }
      }
    } catch { /* dependents are best-effort */ }
    return {
      file: posix, imports: [...new Set(imports)], exports: [...new Set(exports)], dependents: [...dependents].sort(),
      note: 'imports/exports come from sqry graph deps; dependents are derived heuristically by matching import module names to this file path.',
    };
  }

  async overview(root: string, signal?: AbortSignal): Promise<Overview> {
    await this.need(root, 'overview', 'overview');
    const j: any = await this.proc.json(['overview', '--format', 'json', '--top', '10', '.'], { cwd: root, signal, timeoutMs: 60_000 });
    return {
      summary: { totalFiles: j.summary?.total_files ?? 0, totalSymbols: j.summary?.total_symbols ?? 0, totalEdges: j.summary?.total_edges ?? 0, languages: j.summary?.languages ?? [], health: j.summary?.health },
      hubs: (j.hubs ?? []).map((h: any) => ({ name: h.name, kind: h.kind, location: h.location, fanIn: h.fan_in, fanOut: h.fan_out })),
      subsystems: (j.subsystems?.subsystems ?? []).map((s: any) => ({ key: s.key, size: s.size, representative: s.representative })),
      hotspots: (j.hotspots ?? []).map((h: any) => ({ name: h.name, kind: h.kind, location: h.location, score: h.score })),
    };
  }
}
