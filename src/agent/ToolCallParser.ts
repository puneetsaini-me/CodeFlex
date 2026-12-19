/**
 * Extract tool calls from free-form model text. Needed when a model has no native tool calling, and as a
 * safety net for models (e.g. small Qwen3 variants) that sometimes emit calls as text even when tools are enabled.
 * Accepted shapes (all validated later against the tool schemas):
 *   <tool_call>{"name":"x","arguments":{...}}</tool_call>          (Qwen / Hermes)
 *   ```json {"tool":"x","args":{...}} ```                           (fenced)
 *   {"name":"x","arguments":{...}}  or  [{"name":..}, ...]          (bare JSON, only if the name is a known tool)
 *   {"tool_calls":[{"function":{"name":"x","arguments":"{...}"}}]}  (OpenAI style)
 */
export interface ParsedCall { name: string; arguments: Record<string, unknown> }
export interface ParseResult { calls: ParsedCall[]; text: string; problems: string[] }

/** Lenient JSON: fixes smart quotes, trailing commas, single quotes, unquoted keys, surrounding prose. */
export function parseLooseJson(input: string): unknown | undefined {
  const tries: string[] = [];
  let s = input.trim().replace(/^```(?:json|tool_call|tool)?\s*/i, '').replace(/```$/, '').trim();
  tries.push(s);
  const first = s.search(/[{[]/);
  const last = Math.max(s.lastIndexOf('}'), s.lastIndexOf(']'));
  if (first !== -1 && last > first) tries.push(s.slice(first, last + 1));
  for (const t of tries) {
    try { return JSON.parse(t); } catch { /* try repairs */ }
    let r = t.replace(/[\u201c\u201d]/g, '"').replace(/[\u2018\u2019]/g, "'").replace(/,\s*([}\]])/g, '$1');
    try { return JSON.parse(r); } catch { /* continue */ }
    if (!r.includes('"') && r.includes("'")) { try { return JSON.parse(r.replace(/'/g, '"')); } catch { /* continue */ } }
    r = r.replace(/([{,]\s*)([A-Za-z_][\w]*)\s*:/g, '$1"$2":');
    try { return JSON.parse(r); } catch { /* give up on this candidate */ }
  }
  return undefined;
}

function toCall(obj: any): ParsedCall | undefined {
  if (!obj || typeof obj !== 'object') return undefined;
  const fn = obj.function && typeof obj.function === 'object' ? obj.function : obj;
  const name = fn.name ?? fn.tool ?? fn.tool_name ?? fn.function ?? obj.name ?? obj.tool;
  if (typeof name !== 'string' || !name) return undefined;
  let args = fn.arguments ?? fn.args ?? fn.parameters ?? fn.input ?? obj.arguments ?? obj.args ?? {};
  if (typeof args === 'string') { const p = parseLooseJson(args); args = p && typeof p === 'object' ? p : {}; }
  if (typeof args !== 'object' || Array.isArray(args)) args = {};
  return { name, arguments: args as Record<string, unknown> };
}

function collect(value: unknown, out: ParsedCall[]): void {
  if (Array.isArray(value)) { value.forEach((v) => collect(v, out)); return; }
  if (value && typeof value === 'object' && Array.isArray((value as any).tool_calls)) { collect((value as any).tool_calls, out); return; }
  const c = toCall(value);
  if (c) out.push(c);
}

/** Find balanced top-level {...} spans so bare JSON can be located inside prose. */
function jsonSpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{' && text[i] !== '[') continue;
    let depth = 0; let inStr = false; let esc = false;
    for (let j = i; j < text.length; j++) {
      const ch = text[j];
      if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') inStr = true;
      else if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') { depth--; if (depth === 0) { spans.push([i, j + 1]); i = j; break; } }
    }
  }
  return spans;
}

export function parseToolCalls(text: string, isKnownTool: (name: string) => boolean): ParseResult {
  const calls: ParsedCall[] = [];
  const problems: string[] = [];
  let rest = text;

  // 1. <tool_call> blocks (closing tag optional for a truncated final block)
  rest = rest.replace(/<tool_call>([\s\S]*?)(?:<\/tool_call>|$)/gi, (_m, body: string) => {
    const parsed = parseLooseJson(body);
    if (parsed === undefined) { problems.push('A <tool_call> block did not contain valid JSON.'); return ''; }
    const before = calls.length;
    collect(parsed, calls);
    if (calls.length === before) problems.push('A <tool_call> block had no "name".');
    return '';
  });

  // 2. fenced blocks that look like tool calls
  if (!calls.length) {
    rest = rest.replace(/```(?:json|tool_call|tool|tool_code)?\s*\n([\s\S]*?)```/gi, (m, body: string) => {
      const parsed = parseLooseJson(body);
      const found: ParsedCall[] = [];
      if (parsed !== undefined) collect(parsed, found);
      if (found.length && found.every((c) => isKnownTool(c.name))) { calls.push(...found); return ''; }
      return m;
    });
  }

  // 3. bare JSON object(s) naming a known tool
  if (!calls.length) {
    const remove: Array<[number, number]> = [];
    // Ordinary code fences are examples for the reader, never calls: mask them (same length keeps offsets valid).
    const masked = rest.replace(/```[\s\S]*?```/g, (m) => ' '.repeat(m.length));
    for (const [a, b] of jsonSpans(masked)) {
      const parsed = parseLooseJson(rest.slice(a, b));
      if (parsed === undefined) continue;
      const found: ParsedCall[] = [];
      collect(parsed, found);
      if (found.length && found.every((c) => isKnownTool(c.name))) { calls.push(...found); remove.push([a, b]); }
    }
    for (const [a, b] of remove.reverse()) rest = rest.slice(0, a) + rest.slice(b);
  }

  rest = rest.replace(/<\/?tool_call>/gi, '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/\n{3,}/g, '\n\n').trim();
  return { calls, text: rest, problems };
}
