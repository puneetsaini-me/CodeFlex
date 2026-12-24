/** Deterministic preparation: decide which files the model gets to see, so it never has to go looking. */
import fs from 'node:fs';
import path from 'node:path';
import { isTestPath } from '../../context/CodeRetriever';
import type { ContextPackage } from '../../context/ContextBuilder';
import { declarations, formatOutline, localImports } from '../../context/Outline';
import type { QueryAnalysis } from '../../context/QueryAnalyzer';
import { readTextFile, walkFiles } from '../../tools/FileSearch';
import { detectTestCommand } from '../../tools/ProjectDetect';
import type { WorkspaceFiles } from '../../tools/WorkspaceFiles';

const SOURCE = /\.(js|jsx|mjs|cjs|ts|tsx|py|java|kt|go|rs|c|h|cc|cpp|hpp|cs|rb|php|swift|scala|vue|svelte|html|css|scss|sql|sh|json|ya?ml|toml|gradle|xml)$/i;
const NOISE = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|[^/]*\.min\.(js|css)|[^/]*\.map|[^/]*\.d\.ts)$/;
const CONFIG_FILE = /(^|\/)(package\.json|tsconfig[^/]*\.json|pyproject\.toml|go\.mod|Cargo\.toml|pom\.xml|[^/]*\.config\.(js|ts|mjs|cjs))$/;
const ENTRY = /(^|\/)(index|main|app|cli|server)\.[a-z]+$/i;
const FULL_FILE_LINES = 80;

export interface SourceFile { path: string; abs: string; root: string; rel: string; content: string }
export interface Project { candidates: SourceFile[]; allPaths: string[]; tree: string; facts: string }

export const lineCount = (s: string) => (s ? s.replace(/\n$/, '').split('\n').length : 0);

export function gatherProject(o: {
  files: WorkspaceFiles; analysis: QueryAnalysis; pkg: ContextPackage; previousFiles: string[]; excludes: string[]; testCommand: string; signal?: AbortSignal;
}): Project {
  const { files, analysis } = o;
  const all: Array<{ root: string; rel: string; abs: string; path: string }> = [];
  for (const root of files.roots()) {
    for (const rel of walkFiles(root, { excludes: o.excludes, maxFiles: 4000, signal: o.signal })) {
      if (!SOURCE.test(rel) || NOISE.test(rel)) continue;
      const abs = path.join(root, rel);
      all.push({ root, rel, abs, path: files.display(abs) });
    }
  }
  const score = new Map<string, number>();
  const bump = (name: string, n: number) => { try { const abs = files.resolve(name).abs; score.set(abs, (score.get(abs) ?? 0) + n); } catch { /* not a workspace path */ } };
  for (const f of analysis.files) bump(f, 100);
  for (const f of o.previousFiles) bump(f, 40);
  [...new Set(o.pkg.snippets.map((s) => s.file))].forEach((f, i) => bump(f, Math.max(10, 40 - i * 4)));

  const words = new Set([...analysis.keywords, ...analysis.identifiers.map((i) => i.toLowerCase())].flatMap((w) => [w, w.replace(/s$/, ''), `${w}s`]));
  const terms = [...new Set([...analysis.concepts, ...analysis.keywords])];
  let scanned = 0;
  for (const f of all) {
    let s = score.get(f.abs) ?? 0;
    const base = path.basename(f.rel).replace(/(\.(test|spec))?\.[^.]+$/, '').toLowerCase();
    if (words.has(base)) s += 30;
    else if (f.rel.toLowerCase().split(/[/.\-_]/).some((part) => words.has(part))) s += 12;
    if (scanned < 1500) {
      const text = readTextFile(f.abs);
      if (text !== undefined && text.length < 100_000) {
        scanned++;
        const lower = text.toLowerCase();
        s += Math.min(30, analysis.identifiers.filter((id) => text.includes(id)).length * 15);
        s += Math.min(8, terms.filter((t) => lower.includes(t)).length) * 2;
      }
    }
    if (ENTRY.test(f.rel)) s += 6;
    if (isTestPath(f.rel) && !analysis.mentionsTests) s -= 25;
    if (CONFIG_FILE.test(f.rel) && !analysis.wantsConfig) s -= 40;
    score.set(f.abs, s);
  }

  const load = (abs: string): SourceFile | undefined => {
    const hit = all.find((f) => f.abs === abs);
    const content = hit ? readTextFile(abs) : undefined;
    return hit && content !== undefined ? { ...hit, content } : undefined;
  };
  const ranked = [...all].sort((a, b) => (score.get(b.abs)! - score.get(a.abs)!) || a.rel.localeCompare(b.rel));
  const chosen = ranked.filter((f) => score.get(f.abs)! > 0).slice(0, 7).map((f) => f.abs);
  // What the best candidates import is what the change will most likely have to call.
  for (const abs of chosen.slice(0, 4)) {
    const f = load(abs);
    if (!f) continue;
    for (const rel of localImports(f.root, f.rel, f.content)) {
      const dep = path.join(f.root, rel);
      if (chosen.length < 10 && !chosen.includes(dep)) chosen.push(dep);
    }
  }
  for (const f of ranked) if (chosen.length < 3 && !chosen.includes(f.abs) && !isTestPath(f.rel)) chosen.push(f.abs);
  const candidates = chosen.map(load).filter((f): f is SourceFile => !!f);

  return { candidates, allPaths: all.map((f) => f.path), tree: tree(all.map((f) => f.path), new Set(candidates.map((c) => path.posix.dirname(c.path)))), facts: facts(files, all, candidates, o.testCommand) };
}

function tree(paths: string[], focus: Set<string>): string {
  if (paths.length <= 120) return paths.join('\n') || '(empty)';
  const counts = new Map<string, number>();
  const lines: string[] = [];
  for (const p of paths) {
    const dir = path.posix.dirname(p);
    if (focus.has(dir) && lines.length < 100) lines.push(p);
    else counts.set(dir, (counts.get(dir) ?? 0) + 1);
  }
  return [...lines, ...[...counts].slice(0, 40).map(([d, n]) => `${d}/ (${n} more files)`)].join('\n');
}

function facts(files: WorkspaceFiles, all: Array<{ rel: string; path: string }>, candidates: SourceFile[], testCommand: string): string {
  const root = candidates[0]?.root ?? files.roots()[0];
  const has = (re: RegExp) => all.filter((f) => re.test(f.rel)).length;
  const counts: Array<[string, number]> = [['TypeScript', has(/\.tsx?$/)], ['JavaScript', has(/\.(jsx?|mjs|cjs)$/)], ['Python', has(/\.py$/)], ['Java', has(/\.java$/)], ['Go', has(/\.go$/)], ['Rust', has(/\.rs$/)]];
  const lang = counts.sort((a, b) => b[1] - a[1])[0];
  const out = [`Language: ${lang[1] ? lang[0] : 'unknown'}`];
  if (lang[0] === 'JavaScript' && lang[1]) {
    let type: string | undefined;
    try { type = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).type; } catch { /* no package.json */ }
    const commonJs = type !== 'module' && candidates.some((c) => /\brequire\(|module\.exports/.test(c.content));
    out.push(commonJs ? 'Modules: CommonJS (require / module.exports)' : 'Modules: ES modules (import / export)');
  }
  try {
    const test = detectTestCommand(root, {}, testCommand);
    const testFiles = all.filter((f) => isTestPath(f.rel)).slice(0, 5).map((f) => f.path);
    out.push(test ? `Test command: ${test.command} (${test.runner})${testFiles.length ? `; tests in ${testFiles.join(', ')}` : ''}` : 'No test command.');
  } catch { /* unreadable root */ }
  return out.join('\n');
}

/** Full text for small files, an outline for larger ones, within a character budget. */
export function describeFiles(sources: SourceFile[], budget: number): string {
  const out: string[] = [];
  let used = 0;
  for (const f of sources) {
    const n = lineCount(f.content);
    const full = `## ${f.path} (${n} lines)\n\`\`\`\n${f.content.replace(/\n$/, '')}\n\`\`\``;
    const outline = `## ${f.path} (${n} lines, outline)\n${formatOutline(f.content)}`;
    const block = n <= FULL_FILE_LINES && used + full.length <= budget ? full : used + outline.length <= budget ? outline : `## ${f.path} (${n} lines)`;
    used += block.length + 2;
    out.push(block);
  }
  return out.join('\n\n') || '(no source files found)';
}

/**
 * For a file too large to send: the header, the parts that match the change, and the exports, in file order.
 * Gap markers are deliberately not valid code, so a SEARCH block can never accidentally include one and match.
 */
export function relevantView(content: string, focus: string, budget: number): string {
  const lines = content.split(/\r?\n/);
  const starts = [...new Set([0, ...declarations(content).map((d) => d.line - 1)])].sort((a, b) => a - b);
  const chunks = starts.map((from, i) => ({ from, to: (starts[i + 1] ?? lines.length) - 1 }));
  const words = [...new Set(focus.toLowerCase().match(/[a-z_$][\w$]{2,}/g) ?? [])];
  const rank = chunks.map((c, i) => {
    const head = lines[c.from].toLowerCase();
    const body = lines.slice(c.from, c.to + 1).join('\n').toLowerCase();
    const named = words.filter((w) => head.includes(w)).length;
    const exports = /module\.exports|^export\s*\{/m.test(body);
    return { i, score: (i === 0 ? 1000 : 0) + (exports ? 500 : 0) + named * 20 + words.filter((w) => body.includes(w)).length };
  }).sort((a, b) => b.score - a.score || a.i - b.i);
  const keep = new Set<number>();
  let used = 0;
  for (const { i } of rank) {
    const size = lines.slice(chunks[i].from, chunks[i].to + 1).join('\n').length + 1;
    if (used + size > budget && keep.size) continue;
    keep.add(i); used += size;
  }
  const out: string[] = [];
  let skippedFrom: number | undefined;
  chunks.forEach((c, i) => {
    if (keep.has(i)) {
      if (skippedFrom !== undefined) { out.push(`⋯ lines ${skippedFrom + 1}-${c.from} not shown ⋯`); skippedFrom = undefined; }
      out.push(...lines.slice(c.from, c.to + 1));
    } else skippedFrom ??= c.from;
  });
  if (skippedFrom !== undefined) out.push(`⋯ lines ${skippedFrom + 1}-${lines.length} not shown ⋯`);
  return out.join('\n');
}
