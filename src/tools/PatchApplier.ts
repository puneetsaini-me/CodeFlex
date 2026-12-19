export interface HunkLine { type: ' ' | '-' | '+'; text: string }
export interface Hunk { oldStart: number; lines: HunkLine[] }
export interface FilePatch { oldPath: string | null; newPath: string | null; hunks: Hunk[] }

export class PatchError extends Error {
  constructor(message: string, public readonly file?: string, public readonly hunk?: number) { super(message); }
}

const stripPrefix = (p: string) => (p === '/dev/null' ? null : p.replace(/^[ab]\//, '').replace(/\t.*$/, '').trim());

/** Parse a unified diff. Hunk line counts in the headers are ignored because LLM-written patches often get them wrong. */
export function parsePatch(text: string): FilePatch[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const patches: FilePatch[] = [];
  let cur: FilePatch | undefined;
  let hunk: Hunk | undefined;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith('--- ') && lines[i + 1]?.startsWith('+++ ')) {
      cur = { oldPath: stripPrefix(l.slice(4)), newPath: stripPrefix(lines[i + 1].slice(4)), hunks: [] };
      patches.push(cur); hunk = undefined; i++; continue;
    }
    if (l.startsWith('diff --git') || l.startsWith('index ') || l.startsWith('new file mode') || l.startsWith('deleted file mode') || l.startsWith('similarity ')) continue;
    const h = /^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/.exec(l);
    if (h) {
      if (!cur) throw new PatchError('Hunk found before any "--- / +++" file header');
      hunk = { oldStart: parseInt(h[1], 10), lines: [] };
      cur.hunks.push(hunk);
      continue;
    }
    if (!hunk) continue;
    if (l.startsWith('\\')) continue; // "\ No newline at end of file"
    if (l.startsWith('+')) hunk.lines.push({ type: '+', text: l.slice(1) });
    else if (l.startsWith('-')) hunk.lines.push({ type: '-', text: l.slice(1) });
    else if (l.startsWith(' ')) hunk.lines.push({ type: ' ', text: l.slice(1) });
    else if (l === '') hunk.lines.push({ type: ' ', text: '' }); // blank context line stripped of its leading space
    else if (!l.startsWith('---')) hunk.lines.push({ type: ' ', text: l }); // tolerate missing leading space
  }
  // Trailing empty context lines produced by the final newline of the patch text are noise.
  for (const p of patches) for (const h of p.hunks) while (h.lines.length && h.lines[h.lines.length - 1].type === ' ' && h.lines[h.lines.length - 1].text === '') h.lines.pop();
  if (!patches.length) throw new PatchError('No unified diff found (expected "--- a/file" and "+++ b/file" headers with @@ hunks).');
  return patches;
}

type Cmp = (a: string, b: string) => boolean;
const CMPS: Cmp[] = [(a, b) => a === b, (a, b) => a.trimEnd() === b.trimEnd(), (a, b) => a.trim() === b.trim()];

function findBlock(file: string[], block: string[], from: number, expected: number, cmp: Cmp): number {
  if (block.length === 0) return Math.min(Math.max(expected, 0), file.length);
  const matchesAt = (i: number) => { for (let k = 0; k < block.length; k++) if (!cmp(file[i + k], block[k])) return false; return true; };
  let best = -1; let bestDist = Infinity;
  for (let i = Math.max(0, from); i + block.length <= file.length; i++) {
    if (matchesAt(i)) { const d = Math.abs(i - expected); if (d < bestDist) { best = i; bestDist = d; } if (i >= expected) break; }
  }
  return best;
}

/** Apply hunks to file text. Throws PatchError with a precise message when a hunk cannot be located. */
export function applyHunks(original: string, hunks: Hunk[], fileName?: string): string {
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const hadFinalNewline = original.endsWith('\n');
  const file = original === '' ? [] : original.replace(/\r\n/g, '\n').split('\n');
  if (hadFinalNewline) file.pop();
  let cursor = 0;
  hunks.forEach((h, idx) => {
    const oldBlock = h.lines.filter((l) => l.type !== '+').map((l) => l.text);
    const newBlock = h.lines.filter((l) => l.type !== '-').map((l) => l.text);
    const expected = Math.max(0, h.oldStart - 1);
    let pos = -1;
    for (const cmp of CMPS) { pos = findBlock(file, oldBlock, cursor, expected, cmp); if (pos === -1) pos = findBlock(file, oldBlock, 0, expected, cmp); if (pos !== -1) break; }
    if (pos === -1) {
      const probe = oldBlock.find((l) => l.trim()) ?? '';
      throw new PatchError(`Hunk ${idx + 1} does not match the file (expected to find: "${probe.trim().slice(0, 80)}"). Re-read the file and regenerate the patch with exact context lines.`, fileName, idx + 1);
    }
    file.splice(pos, oldBlock.length, ...newBlock);
    cursor = pos + newBlock.length;
  });
  const out = file.join(eol);
  return hadFinalNewline || original === '' ? out + eol : out;
}
