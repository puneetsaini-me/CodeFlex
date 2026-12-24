import fs from 'node:fs';
import path from 'node:path';
import { walkFiles, readTextFile } from '../tools/FileSearch';
import { errorMessage } from '../utils/ErrorHandler';
import { CodeRetriever, RetrievalEnv } from './CodeRetriever';
import { rankCandidates } from './ContextRanker';
import { analyzeQuery, Intent, QueryAnalysis } from './QueryAnalyzer';
import { estimateTokens, truncateToTokens } from './TokenBudgetManager';

export interface ContextSnippet { file: string; startLine: number; endLine: number; reason: string; tokens: number }

export interface ContextPackage {
  text: string;
  tokens: number;
  snippets: ContextSnippet[];
  analysis: QueryAnalysis;
  intent: Intent;
  source: 'sqry' | 'filesystem' | 'mixed';
  notes: string[];
  /** true when the budget forced dropping some retrieved material */
  truncated: boolean;
}

const KEY_FILES = ['README.md', 'package.json', 'tsconfig.json', 'pyproject.toml', 'go.mod', 'Cargo.toml', 'pom.xml', 'build.gradle', 'Makefile'];

function numbered(lines: string[], start: number): string {
  const w = String(start + lines.length - 1).length;
  return lines.map((l, i) => `${String(start + i).padStart(w)}| ${l}`).join('\n');
}

/**
 * Pipeline: understand request → retrieve (sqry) → rank → dedupe/merge → read snippets → fit token budget → compact package.
 * The complete repository is never sent to the model.
 */
export class ContextBuilder {
  constructor(private readonly env: RetrievalEnv) {}

  async build(request: string, maxTokens: number, analysis: QueryAnalysis = analyzeQuery(request)): Promise<ContextPackage> {
    const retriever = new CodeRetriever(this.env);
    const { candidates, notes, usedSqry } = await retriever.retrieve(analysis);
    const ranked = rankCandidates(candidates, analysis, { maxTotal: 14 });

    const header = `# Retrieved repository context (local, ${usedSqry ? 'sqry code index' : 'text search'})\nIntent: ${analysis.intent}. Paths are relative to the workspace root; code lines are prefixed with their line number.\n`;
    let budget = maxTokens - estimateTokens(header) - 40;
    const parts: string[] = [];
    const snippets: ContextSnippet[] = [];
    let truncated = false;

    // Architecture questions get an overview first (bounded to ~40% of the budget).
    if (analysis.intent === 'architecture') {
      const ov = await this.overview(Math.floor(maxTokens * 0.4));
      if (ov) { parts.push(ov); budget -= estimateTokens(ov); }
    }

    const relations: string[] = [];
    const snippetBlocks: string[] = [];
    for (const c of ranked) {
      if (budget < 80) { truncated = true; break; }
      const abs = path.join(c.root, c.file);
      const text = readTextFile(abs);
      if (text === undefined) continue;
      const all = text.split(/\r?\n/);
      const start = Math.max(1, Math.min(c.startLine, all.length));
      const end = Math.min(all.length, Math.max(start, c.endLine));
      let body = numbered(all.slice(start - 1, end), start);
      const label = this.env.files.display(abs);
      const title = `### ${label}:${start}-${end}${c.name ? ` — ${c.symbolKind ? c.symbolKind + ' ' : ''}${c.name}` : ''}\n_${c.reason || c.kind}_`;
      let tokens = estimateTokens(body) + estimateTokens(title) + 8;
      if (tokens > budget) {
        if (budget < 200) { truncated = true; break; }
        body = truncateToTokens(body, budget - estimateTokens(title) - 12);
        tokens = budget; truncated = true;
      }
      snippetBlocks.push(`${title}\n\`\`\`\n${body}\n\`\`\``);
      snippets.push({ file: label, startLine: start, endLine: end, reason: c.reason, tokens });
      budget -= tokens;
      if (c.relation) relations.push(...c.relation.split('; '));
    }
    if (snippetBlocks.length) parts.push(`## Relevant code\n${snippetBlocks.join('\n\n')}`);
    const rel = [...new Set(relations)].slice(0, 10);
    if (rel.length && budget > 40) parts.push(`## Relationships\n${rel.map((r) => `- ${r}`).join('\n')}`);
    if (!snippetBlocks.length && analysis.intent !== 'architecture') parts.push('## Relevant code\nNo matching code was found automatically. Use the search tools (search_symbols, search_files, list_files) to explore.');
    if (notes.length) parts.push(`## Notes\n${notes.map((n) => `- ${n}`).join('\n')}`);

    const text = `${header}\n${parts.join('\n\n')}`.trim();
    const sourceSet = new Set(ranked.map((c) => c.source));
    return { text, tokens: estimateTokens(text), snippets, analysis, intent: analysis.intent, truncated, notes,
      source: sourceSet.size > 1 ? 'mixed' : sourceSet.has('sqry') ? 'sqry' : 'filesystem' };
  }

  /** Repository overview for architecture questions. */
  private async overview(maxTokens: number): Promise<string | undefined> {
    const { files, sqry, config, signal } = this.env;
    const blocks: string[] = [];
    for (const root of files.roots()) {
      const lines: string[] = [`## Repository overview: ${path.basename(root)}`];
      const list = walkFiles(root, { excludes: config.index.exclude, maxFiles: 8000, signal });
      const top = new Map<string, number>();
      for (const f of list) { const seg = f.includes('/') ? f.split('/').slice(0, 2).join('/') + '/' : f; top.set(seg, (top.get(seg) ?? 0) + 1); }
      lines.push(`Files: ${list.length}. Layout: ${[...top.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([p, n]) => (p.endsWith('/') ? `${p}(${n})` : p)).join(', ')}`);
      if (sqry && (await sqry.queryReady(root, 2500))) {
        try {
          const ov = await sqry.query.overview(root, signal);
          lines.push(`Languages: ${ov.summary.languages.map((l) => `${l.language} (${l.count})`).join(', ')}; ${ov.summary.totalSymbols} symbols.`);
          if (ov.subsystems.length) lines.push(`Subsystems: ${ov.subsystems.slice(0, 8).map((s) => `${s.key}${s.representative ? ` [${s.representative}]` : ''}`).join(', ')}`);
          if (ov.hubs.length) lines.push(`Most connected symbols: ${ov.hubs.slice(0, 6).map((h) => `${h.name} ${h.location}`).join('; ')}`);
        } catch (e) { lines.push(`(sqry overview unavailable: ${errorMessage(e)})`); }
      }
      for (const kf of KEY_FILES) {
        const p = path.join(root, kf);
        if (!fs.existsSync(p)) continue;
        const t = readTextFile(p);
        if (t === undefined) continue;
        const take = kf === 'README.md' ? 30 : 25;
        lines.push(`\n### ${kf} (first ${take} lines)\n\`\`\`\n${t.split(/\r?\n/).slice(0, take).join('\n')}\n\`\`\``);
        if (kf !== 'README.md' && lines.length > 12) break;
      }
      blocks.push(lines.join('\n'));
    }
    return blocks.length ? truncateToTokens(blocks.join('\n\n'), maxTokens) : undefined;
  }
}
