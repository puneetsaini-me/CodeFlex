import { isTestPath, Candidate } from './CodeRetriever';
import type { QueryAnalysis } from './QueryAnalyzer';

const GOOD_KINDS = new Set(['class', 'interface', 'function', 'method', 'struct', 'enum', 'trait']);

export function scoreCandidate(c: Candidate, a: QueryAnalysis): number {
  let s = 0;
  switch (c.kind) {
    case 'definition': s = c.exact ? 100 : 45; break;
    case 'file': s = 80; break;
    case 'caller': case 'callee': s = 55; break;
    case 'test': s = a.mentionsTests || a.intent === 'test' || a.intent === 'change' ? 50 : 30; break;
    case 'config': s = a.wantsConfig ? 50 : 25; break;
    case 'text': s = 20; break;
  }
  if (c.symbolKind && GOOD_KINDS.has(c.symbolKind)) s += 10;
  if (c.symbolKind === 'import' || c.symbolKind === 'variable') s -= 15;
  if (isTestPath(c.file) && c.kind !== 'test' && !(a.mentionsTests || a.intent === 'test')) s -= 10;
  // definitions whose name contains more of the user's own words rank higher
  const name = (c.name ?? '').toLowerCase();
  const hits = a.concepts.filter((t) => name.includes(t)).length + a.identifiers.filter((i) => name.includes(i.toLowerCase())).length;
  s += Math.min(hits, 3) * 6;
  return s;
}

/**
 * Rank, merge overlapping ranges in the same file (remove duplicate context), and cap snippets per file.
 * Highest-priority material comes first so truncation to the token budget drops the least useful parts.
 */
export function rankCandidates(cands: Candidate[], a: QueryAnalysis, o: { perFile?: number; maxTotal?: number } = {}): Candidate[] {
  const perFile = o.perFile ?? 3;
  const scored = cands.map((c) => ({ ...c, score: scoreCandidate(c, a) }));
  // merge by (root,file) overlaps
  const byFile = new Map<string, Candidate[]>();
  for (const c of scored) { const k = `${c.root}\0${c.file}`; (byFile.get(k) ?? byFile.set(k, []).get(k)!).push(c); }
  const merged: Candidate[] = [];
  for (const list of byFile.values()) {
    list.sort((x, y) => x.startLine - y.startLine);
    let cur: Candidate | undefined;
    for (const c of list) {
      if (cur && c.startLine <= cur.endLine + 3 && Math.max(cur.endLine, c.endLine) - cur.startLine < 80) {
        const best = c.score > cur.score ? c : cur;
        cur = { ...best, startLine: Math.min(cur.startLine, c.startLine), endLine: Math.max(cur.endLine, c.endLine), score: Math.max(cur.score, c.score) + 5,
          reason: [...new Set([cur.reason, c.reason].filter(Boolean))].join('; '), relation: [cur.relation, c.relation].filter(Boolean).join('; ') || undefined, exact: cur.exact || c.exact };
      } else { if (cur) merged.push(cur); cur = { ...c }; }
    }
    if (cur) merged.push(cur);
  }
  merged.sort((x, y) => y.score - x.score || x.file.localeCompare(y.file) || x.startLine - y.startLine);
  const counts = new Map<string, number>();
  const out: Candidate[] = [];
  for (const c of merged) {
    const k = `${c.root}\0${c.file}`;
    if ((counts.get(k) ?? 0) >= perFile) continue;
    counts.set(k, (counts.get(k) ?? 0) + 1);
    out.push(c);
    if (o.maxTotal && out.length >= o.maxTotal) break;
  }
  return out;
}
