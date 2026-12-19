/** Streaming helpers: Server-Sent Events and newline-delimited JSON. */

export interface SseMessage {
  event?: string;
  data: string;
}

async function* chunks(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const dec = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      yield dec.decode(value, { stream: true });
    }
    const tail = dec.decode();
    if (tail) yield tail;
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}

export async function* readSSE(body: ReadableStream<Uint8Array>): AsyncGenerator<SseMessage> {
  let buf = '';
  const flush = function* (block: string): Generator<SseMessage> {
    let event: string | undefined;
    const data: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (!line || line.startsWith(':')) continue;
      const i = line.indexOf(':');
      const field = i === -1 ? line : line.slice(0, i);
      const val = i === -1 ? '' : line.slice(i + 1).replace(/^ /, '');
      if (field === 'event') event = val;
      else if (field === 'data') data.push(val);
    }
    if (data.length) yield { event, data: data.join('\n') };
  };
  for await (const c of chunks(body)) {
    buf += c;
    let m: RegExpExecArray | null;
    while ((m = /\r?\n\r?\n/.exec(buf))) {
      const block = buf.slice(0, m.index);
      buf = buf.slice(m.index + m[0].length);
      yield* flush(block);
    }
  }
  if (buf.trim()) yield* flush(buf);
}

export async function* readNDJSON(body: ReadableStream<Uint8Array>): AsyncGenerator<any> {
  let buf = '';
  for await (const c of chunks(body)) {
    buf += c;
    let i: number;
    while ((i = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) yield JSON.parse(line);
    }
  }
  if (buf.trim()) yield JSON.parse(buf.trim());
}

/** Removes <think>…</think> blocks from a token stream, even when tags are split across chunks. */
export class ThinkStripper {
  private inThink = false;
  private pending = '';
  push(text: string): string {
    let s = this.pending + text;
    this.pending = '';
    let out = '';
    for (;;) {
      if (this.inThink) {
        const end = s.indexOf('</think>');
        if (end === -1) { this.pending = this.holdTail(s, '</think>'); return out; }
        s = s.slice(end + 8).replace(/^\n+/, '');
        this.inThink = false;
      } else {
        const start = s.indexOf('<think>');
        if (start === -1) {
          const held = this.holdTail(s, '<think>');
          out += s.slice(0, s.length - held.length);
          this.pending = held;
          return out;
        }
        out += s.slice(0, start);
        s = s.slice(start + 7);
        this.inThink = true;
      }
    }
  }
  flush(): string {
    const rest = this.inThink ? '' : this.pending;
    this.pending = '';
    return rest;
  }
  /** Longest suffix of s that is a proper prefix of tag. */
  private holdTail(s: string, tag: string): string {
    for (let n = Math.min(tag.length - 1, s.length); n > 0; n--) {
      if (tag.startsWith(s.slice(s.length - n))) return s.slice(s.length - n);
    }
    return '';
  }
}
