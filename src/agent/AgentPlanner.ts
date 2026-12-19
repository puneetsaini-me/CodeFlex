import type { Intent } from '../context/QueryAnalyzer';

/**
 * Decides how a request is handled. Only code-changing requests go through an explicit
 * explore → plan → approve → implement → verify sequence; questions are answered read-only.
 */
export class AgentPlanner {
  static readonly READ_ONLY_INTENTS: ReadonlySet<Intent> = new Set<Intent>(['architecture', 'locate', 'explain', 'question']);

  isReadOnly(intent: Intent): boolean { return AgentPlanner.READ_ONLY_INTENTS.has(intent); }

  /** A dedicated planning phase (read tools only) before any modification. */
  needsPlanPhase(intent: Intent): boolean { return intent === 'change'; }

  /** True when the text looks like a usable plan (numbered or bulleted steps). */
  looksLikePlan(text: string): boolean {
    return /(^|\n)\s*(\d+[.)]|[-*])\s+\S/.test(text) && text.length > 40;
  }

  /** Condense the plan for display/approval. */
  formatPlan(text: string): string {
    return text.trim().replace(/\n{3,}/g, '\n\n').slice(0, 3000);
  }
}
