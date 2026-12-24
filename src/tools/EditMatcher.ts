/**
 * Apply a "replace this block with that block" edit the way a small model writes it: indentation is often off,
 * trailing spaces differ, blank lines are dropped, or line-number prefixes are copied from tool output.
 * Every strategy requires a UNIQUE match, so tolerance never turns into editing the wrong place.
 */
export type MatchStrategy = 'exact' | 'trailing-space' | 'indentation' | 'blank-lines' | 'similar';

export interface ReplaceOk { ok: true; content: string; startLine: number; endLine: number; strategy: MatchStrategy }
export interface ReplaceFail {
  ok: false;
  reason: 'empty' | 'not-found' | 'ambiguous';
  /** The most similar region of the file, to show the model what it should have copied. */
  closest?: { startLine: number; endLine: number; text: string; score: number };
}

const LINE_NO = /^\s*\d+\s*\|( |$)/;
const indentOf = (l: string) => /^[ \t]*/.exec(l)![0];
const isBlank = (l: string) => !l.trim();

function stripLineNumbers(block: string): string {
  const lines = block.split('\n');
  const content = lines.filter((l) => !isBlank(l));
  if (!content.length || !content.every((l) => LINE_NO.test(l))) return block;
  return lines.map((l) => l.replace(/^\s*\d+\s*\| ?/, '')).join('\n');
}

/** Remove blank lines at the edges of the search block, and the same ones from the replacement. */
function trimEdges(search: string[], replace: string[]): void {
  while (search.length && isBlank(search[0])) { search.shift(); if (replace.length && isBlank(replace[0])) replace.shift(); }
  while (search.length && isBlank(search[search.length - 1])) { search.pop(); if (replace.length && isBlank(replace[replace.length - 1])) replace.pop(); }
}

/** Sørensen–Dice similarity on character bigrams (cheap enough to scan whole files). */
export function similarity(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const grams = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) { const g = a.slice(i, i + 2); grams.set(g, (grams.get(g) ?? 0) + 1); }
  let common = 0;
  for (let i = 0; i < b.length - 1; i++) { const g = b.slice(i, i + 2); const n = grams.get(g); if (n) { common++; grams.set(g, n - 1); } }
  return (2 * common) / (a.length + b.length - 2);
}

/** Start indexes where `block` matches `file` line by line under `key`. */
function findAll(file: string[], block: string[], key: (l: string) => string): number[] {
  const f = file.map(key); const b = block.map(key);
  const hits: number[] = [];
  for (let i = 0; i + b.length <= f.length; i++) {
    let ok = true;
    for (let k = 0; k < b.length; k++) if (f[i + k] !== b[k]) { ok = false; break; }
    if (ok) hits.push(i);
  }
  return hits;
}

/** The model lost all indentation: rebuild it from the brackets, anchored on the first matched line. */
function rebuild(replace: string[], matched: string[]): string[] {
  const widths = [...new Set(matched.map((l) => indentOf(l).length))].sort((a, b) => a - b);
  const width = Math.min(...widths.slice(1).map((w, i) => w - widths[i]));
  const step = (matched.some((l) => indentOf(l).includes('\t')) ? '\t' : ' ').repeat(width);
  const base = indentOf(matched[0]);
  const brackets = replace.some((l) => /[{}[\]]\s*[;,)]*$/.test(l.trim()));
  let depth = 0;
  let solid = 0;
  return replace.map((line) => {
    if (isBlank(line)) return '';
    const t = line.trim();
    const position = solid++;
    // No brackets (e.g. Python) and the same number of lines: copy the shape line by line.
    if (!brackets && replace.filter((l) => !isBlank(l)).length === matched.length) return indentOf(matched[position]) + t;
    if (/^[}\])]/.test(t)) depth--;
    const indent = depth >= 0 ? base + step.repeat(depth) : base.slice(0, Math.max(0, base.length + depth * step.length));
    if (/([{[(]|:)\s*(\/\/.*|#.*)?$/.test(t)) depth++;
    return indent + t;
  });
}

/**
 * Give the replacement the file's indentation. `search` and `matched` are corresponding non-blank lines.
 * Indentation levels are mapped one to one; deeper lines keep their offset relative to the nearest known level.
 */
function reindent(replace: string[], search: string[], matched: string[]): string[] {
  const levels = new Map<string, string>();
  const byContent = new Map<string, string>();
  for (let i = 0; i < search.length; i++) {
    if (!levels.has(indentOf(search[i]))) levels.set(indentOf(search[i]), indentOf(matched[i]));
    byContent.set(search[i].trim(), indentOf(matched[i]));
  }
  if ([...levels].every(([a, b]) => a === b)) return replace;
  const flat = levels.size === 1;
  const flatReplacement = new Set(replace.filter((l) => !isBlank(l)).map(indentOf)).size <= 1;
  if (flat && flatReplacement && new Set(matched.map(indentOf)).size > 1) return rebuild(replace, matched);
  const tabs = matched.some((l) => indentOf(l).includes('\t'));
  const widths = [...new Set(replace.filter((l) => !isBlank(l)).map((l) => indentOf(l).length))].sort((a, b) => a - b);
  const unit = Math.max(1, Math.min(...widths.slice(1).map((w, i) => w - widths[i]), 4)) || 2;
  const adapt = (rel: string) => (tabs && !rel.includes('\t') ? '\t'.repeat(Math.round(rel.length / unit)) : rel);
  const known = [...levels.keys()].sort((a, b) => b.length - a.length);
  return replace.map((line) => {
    if (isBlank(line)) return '';
    const t = line.trim(); const ind = indentOf(line);
    // A model that flattened the block: distinctive unchanged lines still tell us where they belong.
    if (flat && t.length >= 8 && byContent.has(t)) return byContent.get(t)! + t;
    if (levels.has(ind)) return levels.get(ind)! + t;
    const below = known.find((k) => ind.startsWith(k));
    if (below !== undefined) return levels.get(below)! + adapt(ind.slice(below.length)) + t;
    const shallowest = known[known.length - 1];
    const base = levels.get(shallowest)!;
    return base.slice(0, Math.max(0, base.length - (shallowest.length - ind.length))) + t;
  });
}

export function replaceBlock(original: string, search: string, replace: string, o: { fuzzy?: boolean } = {}): ReplaceOk | ReplaceFail {
  const crlf = original.includes('\r\n');
  const file = original.replace(/\r\n/g, '\n').split('\n');
  let s = stripLineNumbers(search.replace(/\r\n/g, '\n'));
  let r = stripLineNumbers(replace.replace(/\r\n/g, '\n'));
  // Double-escaped blocks ("a\\nb" on one line) show up when a model treats code as a JSON string.
  if (!s.includes('\n') && s.includes('\\n') && !original.includes(s)) {
    const unescape = (x: string) => x.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"');
    s = unescape(s); r = unescape(r);
  }
  const want = s.split('\n');
  const next = r === '' ? [] : r.split('\n');
  trimEdges(want, next);
  if (!want.length) return { ok: false, reason: 'empty' };

  const apply = (start: number, length: number, lines: string[], strategy: MatchStrategy): ReplaceOk => {
    const out = [...file.slice(0, start), ...lines, ...file.slice(start + length)];
    return { ok: true, content: out.join(crlf ? '\r\n' : '\n'), startLine: start + 1, endLine: start + Math.max(1, lines.length), strategy };
  };

  for (const [strategy, key] of [['exact', (l: string) => l], ['trailing-space', (l: string) => l.trimEnd()]] as const) {
    const hits = findAll(file, want, key);
    if (hits.length > 1) return { ok: false, reason: 'ambiguous' };
    if (hits.length === 1) return apply(hits[0], want.length, next, strategy);
  }

  const trimmed = findAll(file, want, (l) => l.trim());
  if (trimmed.length > 1) return { ok: false, reason: 'ambiguous' };
  const wantSolid = want.filter((l) => !isBlank(l));
  if (trimmed.length === 1) {
    const matched = file.slice(trimmed[0], trimmed[0] + want.length).filter((l) => !isBlank(l));
    return apply(trimmed[0], want.length, reindent(next, wantSolid, matched), 'indentation');
  }

  // Ignore blank lines on both sides, then map the hit back to real file lines.
  const solid = file.map((text, i) => ({ text, i })).filter((x) => !isBlank(x.text));
  const solidText = solid.map((x) => x.text);
  const loose = findAll(solidText, wantSolid, (l) => l.trim());
  if (loose.length > 1) return { ok: false, reason: 'ambiguous' };
  if (loose.length === 1) {
    const from = solid[loose[0]].i; const to = solid[loose[0] + wantSolid.length - 1].i;
    return apply(from, to - from + 1, reindent(next, wantSolid, solidText.slice(loose[0], loose[0] + wantSolid.length)), 'blank-lines');
  }

  // Closest window, used both for the last-resort fuzzy match and for the error message.
  const n = wantSolid.length;
  const scores: number[] = [];
  for (let i = 0; i + n <= solid.length; i++) {
    let sum = 0;
    for (let k = 0; k < n; k++) sum += similarity(solidText[i + k].trim(), wantSolid[k].trim());
    scores.push(sum / n);
  }
  if (!scores.length) return { ok: false, reason: 'not-found' };
  const best = scores.indexOf(Math.max(...scores));
  const runnerUp = Math.max(0, ...scores.filter((_, i) => Math.abs(i - best) >= n));
  const from = solid[best].i; const to = solid[best + n - 1].i;
  if (o.fuzzy && n >= 3 && scores[best] >= 0.88 && scores[best] - runnerUp >= 0.05) {
    return apply(from, to - from + 1, reindent(next, wantSolid, solidText.slice(best, best + n)), 'similar');
  }
  return { ok: false, reason: 'not-found', closest: { startLine: from + 1, endLine: to + 1, text: file.slice(from, to + 1).join('\n'), score: scores[best] } };
}
