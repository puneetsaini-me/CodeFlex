import type { ChatMessage } from '../types';
import { estimateTokens } from '../context/TokenBudgetManager';

export interface Turn { user: string; assistant: string; at: number; changedFiles?: string[] }

/**
 * Keeps the visible conversation (user request + final answer per turn). Tool chatter and retrieved context are
 * deliberately NOT kept between turns: they are re-derived per request, which keeps a small model's window free.
 */
export class ConversationManager {
  private turns: Turn[] = [];

  add(user: string, assistant: string, changedFiles?: string[]): void {
    this.turns.push({ user, assistant, at: Date.now(), changedFiles });
  }

  clear(): void { this.turns = []; }
  all(): Turn[] { return [...this.turns]; }

  /** Most recent turns that fit `maxTokens`, as chat messages. */
  history(maxTokens: number): ChatMessage[] {
    const out: ChatMessage[] = [];
    let used = 0;
    for (let i = this.turns.length - 1; i >= 0; i--) {
      const t = this.turns[i];
      const note = t.changedFiles?.length ? `\n\n(Files changed: ${t.changedFiles.join(', ')})` : '';
      const a = t.assistant.length > 1500 ? t.assistant.slice(0, 1500) + '…' : t.assistant;
      const cost = estimateTokens(t.user) + estimateTokens(a + note) + 12;
      if (used + cost > maxTokens) break;
      used += cost;
      out.unshift({ role: 'user', content: t.user }, { role: 'assistant', content: a + note });
    }
    return out;
  }
}
