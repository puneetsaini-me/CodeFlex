/** Turning a small model's free text into something safe to apply. */

/** Remove reasoning that leaked into the reply (paired, orphaned or unterminated <think> tags). */
export function stripReasoning(text: string): string {
  let t = text.replace(/<think>[\s\S]*?<\/think>/gi, '');
  const orphan = t.lastIndexOf('</think>');
  if (orphan !== -1) t = t.slice(orphan + '</think>'.length);
  return t.replace(/<think>[\s\S]*$/i, '').trim();
}

export interface CodeBlock { code: string; closed: boolean }

export function codeBlocks(text: string): CodeBlock[] {
  const out: CodeBlock[] = [];
  let fence: string | undefined;
  let buf: string[] = [];
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    if (fence === undefined) {
      const open = /^\s*(`{3,}|~{3,})/.exec(line);
      if (open) { fence = open[1]; buf = []; }
    } else if (line.trim().startsWith(fence) && !line.trim().replace(/[`~]/g, '')) {
      out.push({ code: buf.join('\n'), closed: true });
      fence = undefined;
    } else buf.push(line);
  }
  if (fence !== undefined && buf.length) out.push({ code: buf.join('\n'), closed: false });
  return out;
}

export interface EditBlock { file?: string; search: string; replace: string }

const OPEN = /^\s*<{5,9}\s*SEARCH\b/;
const DIVIDER = /^\s*={5,9}\s*$/;
const CLOSE = /^\s*>{5,9}(\s*REPLACE\b.*)?\s*$/;
const FILE_HINT = /^\s*(?:#{1,4}\s*)?(?:\*\*)?(?:(?:file|path)\s*[:=]\s*)?`?([\w@./\\-]+\.[A-Za-z0-9]+)`?(?:\*\*)?\s*:?\s*$/i;

/** Parse SEARCH/REPLACE blocks. `unfinished` means the reply stopped in the middle of a block. */
export function editBlocks(text: string): { blocks: EditBlock[]; unfinished: boolean } {
  const blocks: EditBlock[] = [];
  let state: 'out' | 'search' | 'replace' = 'out';
  let search: string[] = [];
  let replace: string[] = [];
  let hint: string | undefined;
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    if (state === 'out') {
      if (OPEN.test(line)) { state = 'search'; search = []; replace = []; }
      else { const m = FILE_HINT.exec(line); if (m) hint = m[1]; }
    } else if (state === 'search') {
      if (DIVIDER.test(line)) state = 'replace';
      else search.push(line);
    } else if (CLOSE.test(line)) {
      blocks.push({ file: hint, search: search.join('\n'), replace: replace.join('\n') });
      state = 'out';
    } else replace.push(line);
  }
  return { blocks, unfinished: state !== 'out' };
}

const COMMENT = /^\s*(\/\/|#|\/\*|\*|<!--|--)/;
const ELIDED = /(^\s*(\/\/|#|\/\*|<!--|\*)\s*(\.{3}|…))|\b(rest of (the |your )?(file|code|class|function|module|methods)|(existing|remaining|previous|other) (code|implementation|functions|methods|imports|logic|content)\b|(code|file) (remains|stays) (the same|unchanged)|unchanged|omitted for brevity|same as (before|above)|goes here)\b/i;

/** The first "I left this out" placeholder that the original file did not already contain. */
export function elisionIn(code: string, original: string): string | undefined {
  const had = new Set(original.split(/\r?\n/).map((l) => l.trim()));
  return code.split(/\r?\n/).find((l) => {
    const t = l.trim();
    if (!t || had.has(t)) return false;
    if (t === '...' || t === '…') return true;
    return COMMENT.test(l) && ELIDED.test(l);
  })?.trim();
}
