import type { ChatMessage } from '../types';

/**
 * Token accounting without a tokenizer: ~3.5 characters per token is a conservative estimate for code.
 * Over-estimating is safe; under-estimating would overflow a small model's context window.
 */
export const CHARS_PER_TOKEN = 3.5;

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

export function estimateMessageTokens(m: ChatMessage): number {
  let n = estimateTokens(m.content) + 6;
  for (const c of m.toolCalls ?? []) n += estimateTokens(c.name + JSON.stringify(c.arguments)) + 4;
  return n;
}

export function truncateToTokens(text: string, tokens: number): string {
  const max = Math.max(0, Math.floor(tokens * CHARS_PER_TOKEN));
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const nl = cut.lastIndexOf('\n');
  return (nl > max * 0.6 ? cut.slice(0, nl) : cut) + '\n…[truncated]';
}

const COMPACT_MARK = '[older tool output omitted';

/** Keeps a conversation inside a token budget (system prompt + latest turns are preserved). */
export class TokenBudgetManager {
  /** Tokens used by a message list. */
  total(messages: ChatMessage[]): number {
    return messages.reduce((a, m) => a + estimateMessageTokens(m), 0);
  }

  /**
   * Returns a copy of `messages` that fits `maxTokens`:
   *  1. shrink old tool results (oldest first),
   *  2. drop the oldest messages - earlier turns first, then this turn's old exchanges (never splitting a tool call
   *     from its results),
   *  3. as a last resort truncate the current request (its retrieved context).
   * The system message(s), the current request (`pinned`, else the first user message) and the latest exchange are kept.
   */
  fit(messages: ChatMessage[], maxTokens: number): ChatMessage[] {
    const out = messages.map((m) => ({ ...m }));
    if (this.total(out) <= maxTokens) return out;

    const pinned = out.findIndex((m) => m.pinned);
    let anchor = pinned !== -1 ? pinned : out.findIndex((m) => m.role === 'user');
    const lastAssistant = () => { for (let i = out.length - 1; i >= 0; i--) if (out[i].role === 'assistant') return i; return -1; };

    // 1. compact old tool outputs
    const latest = lastAssistant();
    for (let i = anchor + 1; i < out.length && this.total(out) > maxTokens; i++) {
      const m = out[i];
      if (m.role === 'tool' && i < latest && m.content.length > 300 && !m.content.startsWith(COMPACT_MARK)) {
        m.content = `${COMPACT_MARK}: ${m.content.length} chars] ${m.content.slice(0, 160).replace(/\s+/g, ' ')}…`;
      }
    }
    // 2. drop the oldest messages
    while (this.total(out) > maxTokens) {
      const keepFrom = lastAssistant();
      const start = out.findIndex((m, i) => i !== anchor && m.role !== 'system');
      if (start === -1 || (keepFrom !== -1 && start >= keepFrom) || (keepFrom === -1 && start >= out.length - 1)) break;
      let end = start + 1;
      if (out[start].role === 'assistant' && out[start].toolCalls?.length) while (end < out.length && out[end].role === 'tool') end++;
      if (keepFrom !== -1 && end > keepFrom) break;
      out.splice(start, end - start);
      if (start < anchor) anchor -= Math.min(end, anchor) - start;
    }
    // 3. truncate the current request
    if (this.total(out) > maxTokens && anchor >= 0) {
      const others = this.total(out) - estimateMessageTokens(out[anchor]);
      out[anchor].content = truncateToTokens(out[anchor].content, Math.max(300, maxTokens - others));
    }
    return out;
  }
}
