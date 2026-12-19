import fs from 'node:fs';
import path from 'node:path';
import type { AssistantConfig } from '../config/Settings';
import type { SqryManager } from '../sqry/SqryManager';
import type { SymbolHit } from '../sqry/SqryQueryEngine';
import { findDeclarationsLike, findDefinitionsText, readTextFile, searchText } from '../tools/FileSearch';
import type { WorkspaceFiles } from '../tools/WorkspaceFiles';
import { errorMessage } from '../utils/ErrorHandler';
import type { ScopedLogger } from '../utils/Logger';
import type { QueryAnalysis } from './QueryAnalyzer';

export type CandidateKind = 'definition' | 'text' | 'file' | 'caller' | 'callee' | 'test' | 'config';

export interface Candidate {
  root: string;
  /** root-relative POSIX path */
  file: string;
  startLine: number;
  endLine: number;
  name?: string;
  symbolKind?: string;
  kind: CandidateKind;
  reason: string;
  source: 'sqry' | 'filesystem';
  /** exact match of an identifier the user wrote */
  exact?: boolean;
  /** relationship description, e.g. "login ← called by handleLogin" */
  relation?: string;
  score: number;
}

export interface RetrievalEnv {
  files: WorkspaceFiles;
  sqry?: SqryManager;
  config: AssistantConfig;
  log: ScopedLogger;
  signal?: AbortSignal;
  /** how long to wait for an in-progress initial index build (ms) */
  waitForIndexMs?: number;
}

export interface RetrievalResult {
  candidates: Candidate[];
  notes: string[];
  usedSqry: boolean;
}

const KEY_CONFIG = ['package.json', 'tsconfig.json', 'pyproject.toml', 'requirements.txt', 'go.mod', 'Cargo.toml', 'pom.xml', 'build.gradle', 'Makefile'];
const TEST_PATH = /(^|\/)(tests?|__tests__|specs?)(\/|$)|[._-](test|spec)\.[a-z]+$|_test\.(go|py)$/i;
export const isTestPath = (p: string) => TEST_PATH.test(p);

function symbolWindow(h: { line: number; endLine?: number }): [number, number] {
  if (h.endLine && h.endLine > h.line) return [h.line, Math.min(h.endLine, h.line + 59)];
  return [Math.max(1, h.line - 1), h.line + 14];
}

/** Stage 2–6 of the pipeline: find candidate code locations (sqry first, targeted filesystem search as fallback). */
export class CodeRetriever {
  constructor(private readonly env: RetrievalEnv) {}

  async retrieve(a: QueryAnalysis): Promise<RetrievalResult> {
    const out: Candidate[] = []; const notes: string[] = []; let usedSqry = false;
    for (const root of this.env.files.roots()) {
      if (this.env.signal?.aborted) break;
      const ready = this.env.sqry ? await this.env.sqry.queryReady(root, this.env.waitForIndexMs ?? 2500) : false;
      if (this.env.sqry && !ready) {
        const st = this.env.sqry.lifecycle.getState(root);
        notes.push(st?.phase === 'indexing' ? 'Code index is still building; using text search for now.' : `Code index unavailable (${st?.phase ?? 'not started'}); using text search.`);
      }
      const got = await this.retrieveRoot(root, a, ready);
      usedSqry ||= got.usedSqry; out.push(...got.candidates); notes.push(...got.notes);
    }
    return { candidates: out, notes: [...new Set(notes)], usedSqry };
  }

  private async retrieveRoot(root: string, a: QueryAnalysis, ready: boolean): Promise<RetrievalResult> {
    const { sqry, config, log, signal } = this.env;
    const cands: Candidate[] = []; const notes: string[] = []; let usedSqry = false;
    const ex = config.index.exclude;
    const add = (c: Omit<Candidate, 'root' | 'score'>) => cands.push({ ...c, root, score: 0 });
    const fromHit = (h: SymbolHit, extra: Partial<Candidate>) => {
      const [s, e] = symbolWindow(h);
      add({ file: path.relative(root, h.file).split(path.sep).join('/'), startLine: s, endLine: e, name: h.qualifiedName || h.name, symbolKind: h.kind, kind: 'definition', reason: '', source: 'sqry', ...extra });
    };
    const guard = async <T>(fn: () => Promise<T>): Promise<T | undefined> => {
      try { return await fn(); } catch (e) { if ((e as any)?.code === 'CANCELLED') throw e; log.debug(`retrieval sqry query failed: ${errorMessage(e)}`); return undefined; }
    };

    // (a) exact identifiers → definitions
    for (const id of a.identifiers.slice(0, 6)) {
      let found = false;
      if (ready) {
        const defs = await guard(() => sqry!.query.findDefinitions(root, id, signal));
        if (defs?.length) { usedSqry = true; found = true; defs.slice(0, 3).forEach((h) => fromHit(h, { exact: true, reason: `definition of "${id}"` })); }
      }
      if (!found) for (const m of findDefinitionsText(root, id, { excludes: ex, maxResults: 3 })) add({ file: m.file, startLine: Math.max(1, m.line - 1), endLine: m.line + 14, name: id, kind: 'definition', reason: `declaration of "${id}" (text search)`, source: 'filesystem', exact: true });
    }

    // (b) files named in the request
    for (const f of a.files) {
      try {
        const r = this.env.files.resolve(f);
        if (r.root === root && fs.existsSync(r.abs) && fs.statSync(r.abs).isFile()) add({ file: r.rel, startLine: 1, endLine: 60, kind: 'file', reason: 'file mentioned in the request', source: 'filesystem', exact: true });
      } catch { /* not a valid path */ }
    }

    // (c) concept / keyword search
    for (const term of a.concepts.slice(0, 6)) {
      let found = false;
      if (ready && term.length >= 4) {
        const hits = await guard(() => sqry!.query.searchSymbols(root, term, { limit: 8, signal }));
        const defs = hits?.filter((h) => h.isDefinition) ?? [];
        if (defs.length) { usedSqry = true; found = true; defs.slice(0, 5).forEach((h) => fromHit(h, { reason: `symbol matching "${term}"` })); }
      }
      if (!found) for (const m of findDeclarationsLike(root, term, { excludes: ex, maxResults: 5 })) add({ file: m.file, startLine: Math.max(1, m.line - 1), endLine: m.line + 14, kind: 'definition', reason: `declaration matching "${term}" (text search)`, source: 'filesystem' });
    }

    // (d) nothing yet → plain text search on the most specific keywords
    if (!cands.length) {
      for (const k of [...a.keywords].sort((x, y) => y.length - x.length).slice(0, 3)) {
        for (const m of searchText(root, k, { excludes: ex, maxResults: 6, signal }).matches) add({ file: m.file, startLine: Math.max(1, m.line - 2), endLine: m.line + 10, kind: 'text', reason: `text match "${k}"`, source: 'filesystem' });
      }
    }

    // (e) relationships of the strongest symbol hits
    const strongest = cands.filter((c) => c.kind === 'definition' && c.name).sort((x, y) => Number(!!y.exact) - Number(!!x.exact)).slice(0, 3);
    if (ready) {
      for (const s of strongest) {
        const name = s.name!;
        const callers = await guard(() => sqry!.query.findCallers(root, name, 4, signal));
        const callees = await guard(() => sqry!.query.findCallees(root, name, 4, signal));
        for (const c of callers ?? []) { usedSqry = true; add({ file: path.relative(root, c.file).split(path.sep).join('/'), startLine: c.line, endLine: c.line + 9, name: c.qualifiedName, symbolKind: c.kind, kind: 'caller', reason: `calls ${name}`, relation: `${name} ← called by ${c.qualifiedName}`, source: 'sqry' }); }
        for (const c of callees ?? []) { usedSqry = true; add({ file: path.relative(root, c.file).split(path.sep).join('/'), startLine: c.line, endLine: c.line + 9, name: c.qualifiedName, symbolKind: c.kind, kind: 'callee', reason: `called by ${name}`, relation: `${name} → calls ${c.qualifiedName}`, source: 'sqry' }); }
      }
    }

    // (f) related tests
    if (a.mentionsTests || ['change', 'debug', 'test'].includes(a.intent)) {
      for (const s of strongest.slice(0, 2)) {
        const bare = s.name!.split(/::|\./).pop()!.replace(/[^\w$]/g, '');
        if (!bare) continue;
        const hits = searchText(root, `\\b${bare}\\b`, { regex: true, excludes: ex, maxResults: 40, signal }).matches.filter((m) => isTestPath(m.file));
        const seen = new Set<string>();
        for (const m of hits) { if (seen.has(m.file) || seen.size >= 2) continue; seen.add(m.file); add({ file: m.file, startLine: Math.max(1, m.line - 2), endLine: m.line + 12, kind: 'test', reason: `test referencing ${bare}`, source: 'filesystem' }); }
      }
    }

    // (g) configuration / build files
    if (a.wantsConfig || a.intent === 'change') {
      for (const f of KEY_CONFIG) if (fs.existsSync(path.join(root, f)) && !cands.some((c) => c.file === f)) { add({ file: f, startLine: 1, endLine: 40, kind: 'config', reason: 'project configuration', source: 'filesystem' }); if (cands.filter((c) => c.kind === 'config').length >= 2) break; }
    }
    void readTextFile;
    return { candidates: cands, notes, usedSqry };
  }
}
