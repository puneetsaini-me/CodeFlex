/** Keep tool results within a character budget while staying valid, structured JSON. */
export function boundJson(data: unknown, maxChars: number): { json: string; truncated: boolean } {
  let json = safe(data);
  if (json.length <= maxChars) return { json, truncated: false };
  // 1) shrink the largest arrays/strings repeatedly.
  let work: any = JSON.parse(json);
  for (let i = 0; i < 40 && json.length > maxChars; i++) {
    if (!shrinkLargest(work)) break;
    json = safe(work);
  }
  if (json.length <= maxChars) {
    if (work && typeof work === 'object' && !Array.isArray(work)) { work.truncated = true; json = safe(work); }
    return { json, truncated: true };
  }
  // 2) hard cut, but still return valid JSON.
  return { json: safe({ truncated: true, note: 'Output too large; showing the beginning only.', partial: json.slice(0, Math.max(200, maxChars - 120)) }), truncated: true };
}

function safe(v: unknown): string {
  try { return JSON.stringify(v) ?? 'null'; } catch { return JSON.stringify({ error: 'unserialisable result' }); }
}

/** Halve the biggest array (or cut the biggest string) found anywhere in the structure. Returns false when nothing can shrink. */
function shrinkLargest(root: any): boolean {
  let best: { holder: any; key: string | number; size: number; kind: 'array' | 'string' } | undefined;
  const visit = (node: any, holder?: any, key?: string | number) => {
    if (Array.isArray(node)) {
      if (node.length > 1 && (!best || node.length * 50 > best.size)) best = { holder, key: key as any, size: node.length * 50, kind: 'array' };
      node.forEach((c, i) => visit(c, node, i));
    } else if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) visit(v, node, k);
    } else if (typeof node === 'string' && node.length > 400) {
      if (!best || node.length > best.size) best = { holder, key: key as any, size: node.length, kind: 'string' };
    }
  };
  visit(root);
  if (!best) return false;
  const { holder, key, kind } = best;
  const target = holder === undefined ? root : holder[key];
  if (kind === 'array') {
    const keep = Math.max(1, Math.floor(target.length / 2));
    const omitted = target.length - keep;
    target.length = keep;
    if (holder && !Array.isArray(holder)) holder[`${String(key)}_omitted`] = ((holder[`${String(key)}_omitted`] as number) ?? 0) + omitted;
  } else {
    const keepHead = Math.floor(target.length * 0.35);
    holder[key] = target.slice(0, keepHead) + `\n…[${target.length - keepHead} chars omitted]`;
  }
  return true;
}

/** Truncate long command output keeping head and tail (errors are usually at the end). */
export function headTail(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.3);
  const tail = max - head;
  return `${text.slice(0, head)}\n…[${text.length - max} chars omitted]…\n${text.slice(text.length - tail)}`;
}
