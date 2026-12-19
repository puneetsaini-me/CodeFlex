import path from 'node:path';
import { AssistantError, errorMessage } from '../utils/ErrorHandler';
import type { SqryQueryEngine, SymbolHit } from '../sqry/SqryQueryEngine';
import { findDeclarationsLike, findDefinitionsText, readTextFile, searchText, TextMatch } from './FileSearch';
import { fail, ok, Tool, ToolContext } from './ToolTypes';

/** Roots to query: the one containing `hint` (a path), else all open roots. */
function rootsFor(ctx: ToolContext, hint?: string): string[] {
  if (hint) { try { return [ctx.files.resolve(hint).root]; } catch { /* fall through to all roots */ } }
  return ctx.files.roots();
}

interface SqryAttempt<T> { value?: T; reason?: string }

/** Run a sqry query; any failure except cancellation becomes a reason so the caller can fall back to filesystem search. */
async function trySqry<T>(ctx: ToolContext, root: string, fn: (q: SqryQueryEngine) => Promise<T>): Promise<SqryAttempt<T>> {
  if (!ctx.sqry) return { reason: 'sqry is not available' };
  if (!(await ctx.sqry.queryReady(root, 8000))) {
    const st = ctx.sqry.lifecycle.getState(root);
    return { reason: `code index not ready (${st?.phase ?? 'unknown'})` };
  }
  try { return { value: await fn(ctx.sqry.query) }; } catch (e) {
    if (e instanceof AssistantError && e.code === 'CANCELLED') throw e;
    ctx.log.warn(`sqry query failed, using filesystem fallback: ${errorMessage(e)}`);
    return { reason: errorMessage(e) };
  }
}

const symbolOut = (ctx: ToolContext, h: SymbolHit) => ({ name: h.qualifiedName || h.name, kind: h.kind, file: ctx.files.display(h.file), line: h.line, ...(h.endLine && h.endLine !== h.line ? { endLine: h.endLine } : {}), definition: h.isDefinition });
const textOut = (root: string, ctx: ToolContext, m: TextMatch) => ({ file: ctx.files.display(path.join(root, m.file)), line: m.line, text: m.text });

function snippet(abs: string, line: number, endLine: number | undefined, max = 25): { startLine: number; endLine: number; code: string } | undefined {
  const text = readTextFile(abs);
  if (text === undefined) return undefined;
  const lines = text.split(/\r?\n/);
  const start = Math.max(1, line);
  const end = Math.min(lines.length, endLine && endLine > line ? Math.min(endLine, start + max - 1) : start + Math.min(max, 12) - 1);
  const w = String(end).length;
  return { startLine: start, endLine: end, code: lines.slice(start - 1, end).map((l, i) => `${String(start + i).padStart(w)}| ${l}`).join('\n') };
}

const symbolParam = { type: 'string' as const, minLength: 1, description: 'Symbol name, e.g. "login" or "HttpClient.send" / "HttpClient::send"' };

export const searchSymbols: Tool<{ query: string; kind?: string; exact: boolean; limit: number }> = {
  category: 'read',
  spec: {
    name: 'search_symbols',
    description: 'Find functions, classes, methods, interfaces etc. by name using the code index. Query is a case-insensitive regex (min 4 literal chars) or an exact name.',
    parameters: { type: 'object', required: ['query'], properties: {
      query: { type: 'string', minLength: 1, description: 'Name or regex, e.g. "auth" or "^handle"' },
      kind: { type: 'string', description: 'Optional filter: function, class, method, interface, struct, enum, type, variable, constant' },
      exact: { type: 'boolean', default: false },
      limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
    } },
  },
  async run(a, ctx) {
    const symbols: any[] = []; const notes = new Set<string>(); let source = 'sqry';
    for (const root of rootsFor(ctx)) {
      const r = await trySqry(ctx, root, (q) => q.searchSymbols(root, a.query, { exact: a.exact, kind: a.kind, limit: a.limit, signal: ctx.signal }));
      if (r.value) { symbols.push(...r.value.map((h) => symbolOut(ctx, h))); continue; }
      source = 'filesystem'; notes.add(`sqry unavailable for ${path.basename(root)}: ${r.reason}. Used text search instead.`);
      const ident = /^[\w$]+$/.test(a.query);
      const found = a.exact ? findDefinitionsText(root, a.query, { excludes: ctx.config.index.exclude, maxResults: a.limit }) : ident ? findDeclarationsLike(root, a.query, { excludes: ctx.config.index.exclude, maxResults: a.limit }) : searchText(root, a.query, { regex: true, excludes: ctx.config.index.exclude, maxResults: a.limit, signal: ctx.signal }).matches;
      symbols.push(...found.map((m) => textOut(root, ctx, m)));
    }
    return ok({ source, symbols: symbols.slice(0, a.limit), ...(notes.size ? { note: [...notes].join(' ') } : {}) });
  },
};

export const findDefinition: Tool<{ symbol: string; file?: string }> = {
  category: 'read',
  spec: {
    name: 'find_definition',
    description: 'Locate where a symbol is defined and show its code. Prefer this over reading whole files.',
    parameters: { type: 'object', required: ['symbol'], properties: { symbol: symbolParam, file: { type: 'string', description: 'Optional hint: a file in the same project' } } },
  },
  async run(a, ctx) {
    const defs: any[] = []; let source = 'sqry'; const notes: string[] = [];
    for (const root of rootsFor(ctx, a.file)) {
      const r = await trySqry(ctx, root, (q) => q.findDefinitions(root, a.symbol, ctx.signal));
      let hits: Array<{ abs: string; line: number; endLine?: number; kind?: string; name: string }> = [];
      if (r.value && r.value.length) hits = r.value.map((h) => ({ abs: h.file, line: h.line, endLine: h.endLine, kind: h.kind, name: h.qualifiedName }));
      else {
        if (r.reason) notes.push(`sqry: ${r.reason}`); else notes.push('sqry found no declaration node (some languages emit none for classes); used targeted text search.');
        source = 'filesystem';
        hits = findDefinitionsText(root, a.symbol, { excludes: ctx.config.index.exclude }).map((m) => ({ abs: path.join(root, m.file), line: m.line, name: a.symbol }));
      }
      for (const h of hits.slice(0, 5)) defs.push({ name: h.name, kind: h.kind, file: ctx.files.display(h.abs), line: h.line, ...(snippet(h.abs, h.line, h.endLine) ?? {}) });
    }
    if (!defs.length) return fail(`No definition found for "${a.symbol}".`, 'Try search_symbols with a partial name, or search_files for the text.');
    return ok({ source, definitions: defs, ...(notes.length ? { note: notes.join(' ') } : {}) });
  },
};

export const findReferences: Tool<{ symbol: string; limit: number }> = {
  category: 'read',
  spec: {
    name: 'find_references',
    description: 'Find where a symbol is used: callers, dependents and other usages.',
    parameters: { type: 'object', required: ['symbol'], properties: { symbol: symbolParam, limit: { type: 'integer', minimum: 1, maximum: 100, default: 30 } } },
  },
  async run(a, ctx) {
    const refs: any[] = []; let source = 'sqry'; const notes: string[] = [];
    for (const root of rootsFor(ctx)) {
      const r = await trySqry(ctx, root, (q) => q.findReferences(root, a.symbol, ctx.signal));
      if (r.value) {
        for (const c of r.value.callers) refs.push({ relation: 'caller', name: c.qualifiedName, file: ctx.files.display(c.file), line: c.line });
        for (const d of r.value.dependents) refs.push({ relation: d.relation ?? 'dependent', name: d.qualifiedName, file: ctx.files.display(d.file), line: d.line });
        for (const u of r.value.usages) refs.push({ relation: 'usage', name: u.qualifiedName, file: ctx.files.display(u.file), line: u.line });
      } else {
        source = 'filesystem'; notes.push(`sqry: ${r.reason}`);
        const bare = a.symbol.split(/::|\./).pop()!;
        const defLines = new Set(findDefinitionsText(root, bare, { excludes: ctx.config.index.exclude }).map((d) => `${d.file}:${d.line}`));
        for (const m of searchText(root, `\\b${bare.replace(/[^\w$]/g, '')}\\b`, { regex: true, excludes: ctx.config.index.exclude, maxResults: a.limit + defLines.size, signal: ctx.signal }).matches) {
          if (!defLines.has(`${m.file}:${m.line}`)) refs.push({ relation: 'usage', ...textOut(root, ctx, m) });
        }
      }
    }
    const seen = new Set<string>();
    const unique = refs.filter((r) => { const k = `${r.file}:${r.line}`; if (seen.has(k)) return false; seen.add(k); return true; });
    return ok({ source, symbol: a.symbol, references: unique.slice(0, a.limit), total: unique.length, ...(notes.length ? { note: notes.join(' ') } : {}) });
  },
};

function callGraphTool(kind: 'callers' | 'callees'): Tool<{ symbol: string; limit: number }> {
  return {
    category: 'read',
    spec: {
      name: kind === 'callers' ? 'find_callers' : 'find_callees',
      description: kind === 'callers' ? 'List functions/methods that directly call the given symbol.' : 'List functions/methods that the given symbol directly calls.',
      parameters: { type: 'object', required: ['symbol'], properties: { symbol: symbolParam, limit: { type: 'integer', minimum: 1, maximum: 100, default: 30 } } },
    },
    async run(a, ctx) {
      const items: any[] = []; let source = 'sqry'; const notes: string[] = [];
      for (const root of rootsFor(ctx)) {
        const r = await trySqry(ctx, root, (q) => (kind === 'callers' ? q.findCallers(root, a.symbol, a.limit, ctx.signal) : q.findCallees(root, a.symbol, a.limit, ctx.signal)));
        if (r.value) { items.push(...r.value.map((c) => ({ name: c.qualifiedName, kind: c.kind, file: ctx.files.display(c.file), line: c.line }))); continue; }
        source = 'filesystem'; notes.push(`sqry: ${r.reason}. Results are heuristic text matches.`);
        const bare = a.symbol.split(/::|\./).pop()!.replace(/[^\w$]/g, '');
        if (kind === 'callers') {
          for (const m of searchText(root, `\\b${bare}\\s*\\(`, { regex: true, excludes: ctx.config.index.exclude, maxResults: a.limit, signal: ctx.signal }).matches) items.push(textOut(root, ctx, m));
        } else {
          const def = findDefinitionsText(root, bare, { excludes: ctx.config.index.exclude, maxResults: 1 })[0];
          const text = def ? readTextFile(path.join(root, def.file)) : undefined;
          if (def && text) {
            const body = text.split(/\r?\n/).slice(def.line - 1, def.line + 60).join('\n');
            const KW = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'typeof', 'sizeof', 'def', 'fn', 'func', bare]);
            const names = new Set([...body.matchAll(/([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]).filter((n) => !KW.has(n)));
            items.push(...[...names].slice(0, a.limit).map((n) => ({ name: n, file: ctx.files.display(path.join(root, def.file)), line: def.line })));
          }
        }
      }
      return ok({ source, symbol: a.symbol, [kind]: items.slice(0, a.limit), ...(notes.length ? { note: notes.join(' ') } : {}) });
    },
  };
}
export const findCallers = callGraphTool('callers');
export const findCallees = callGraphTool('callees');

export const getFileDependencies: Tool<{ path: string }> = {
  category: 'read',
  spec: {
    name: 'get_file_dependencies',
    description: 'Show what a file imports and exports, and which files depend on it.',
    parameters: { type: 'object', required: ['path'], properties: { path: { type: 'string', description: 'File path relative to the workspace root' } } },
  },
  async run(a, ctx) {
    const r = ctx.files.resolve(a.path);
    const attempt = await trySqry(ctx, r.root, (q) => q.fileDependencies(r.root, r.rel, ctx.signal));
    if (attempt.value) return ok({ source: 'sqry', ...attempt.value });
    const text = readTextFile(r.abs);
    if (text === undefined) return fail(`Cannot read ${a.path}`);
    const imports = [...text.matchAll(/^\s*(?:import\s+(?:[^'"\n]*?from\s+)?['"]([^'"]+)['"]|(?:const|let|var)\s+[^=\n]+=\s*require\(['"]([^'"]+)['"]\)|from\s+([\w.]+)\s+import|#include\s*[<"]([^>"]+)[>"]|using\s+([\w.]+);|use\s+([\w:]+))/gm)].map((m) => m.slice(1).find(Boolean)!).filter(Boolean);
    const stem = path.basename(r.rel).replace(/\.[^.]+$/, '');
    const dependents = searchText(r.root, `(import|require|from|include|use)[^\\n]*[/'"\\.]${stem}\\b`, { regex: true, excludes: ctx.config.index.exclude, maxResults: 30, signal: ctx.signal }).matches.map((m) => m.file).filter((f) => f !== r.rel);
    return ok({ source: 'filesystem', file: r.rel, imports: [...new Set(imports)], dependents: [...new Set(dependents)], note: `sqry: ${attempt.reason}. Imports/dependents are heuristic text matches.` });
  },
};

export const getSymbolContext: Tool<{ symbol: string; file?: string }> = {
  category: 'read',
  spec: {
    name: 'get_symbol_context',
    description: 'Everything about one symbol in a single call: definition code, callers and callees.',
    parameters: { type: 'object', required: ['symbol'], properties: { symbol: symbolParam, file: { type: 'string', description: 'File containing the symbol (speeds up lookup, disambiguates)' } } },
  },
  async run(a, ctx) {
    for (const root of rootsFor(ctx, a.file)) {
      let file = a.file ? ctx.files.resolve(a.file).rel : undefined;
      if (!file) {
        const d = await trySqry(ctx, root, (q) => q.findDefinitions(root, a.symbol, ctx.signal));
        const hit = d.value?.[0];
        if (hit) file = path.relative(root, hit.file).split(path.sep).join('/');
      }
      if (file) {
        const f = file;
        const r = await trySqry(ctx, root, (q) => q.explain(root, f, a.symbol, ctx.signal));
        if (r.value) {
          const c = r.value;
          return ok({ source: 'sqry', symbol: c.qualifiedName, kind: c.kind, file: ctx.files.display(c.file), line: c.line, startLine: c.startLine, endLine: c.endLine, code: c.code, documentation: c.documentation ?? undefined,
            callers: c.callers.slice(0, 15).map((x) => ({ name: x.qualifiedName, file: ctx.files.display(x.file), line: x.line })),
            callees: c.callees.slice(0, 15).map((x) => ({ name: x.qualifiedName, file: ctx.files.display(x.file), line: x.line })) });
        }
      }
      const def = findDefinitionsText(root, a.symbol, { excludes: ctx.config.index.exclude, maxResults: 1 })[0];
      if (def) { const s = snippet(path.join(root, def.file), def.line, undefined, 40); return ok({ source: 'filesystem', symbol: a.symbol, file: ctx.files.display(path.join(root, def.file)), line: def.line, ...(s ?? {}), note: 'sqry could not provide context; showing a text-search match.' }); }
    }
    return fail(`No context found for "${a.symbol}".`, 'Use search_symbols to find the exact name first.');
  },
};

export const codeNavigationTools: Tool[] = [searchSymbols, findDefinition, findReferences, findCallers, findCallees, getFileDependencies, getSymbolContext];
