import fs from 'node:fs';
import path from 'node:path';

/** Directories never worth scanning even when the user did not list them. */
const ALWAYS_SKIP = new Set(['.git', '.sqry', 'node_modules', '__pycache__', '.venv', '.next', '.gradle', '.idea']);
const MAX_FILE_BYTES = 1_000_000;

export interface WalkOptions { excludes?: string[]; maxFiles?: number; signal?: AbortSignal }

export function excludeSet(excludes: string[] = []): Set<string> {
  const s = new Set(ALWAYS_SKIP);
  for (const e of excludes) { const n = e.trim().replace(/\\/g, '/').replace(/^\.?\/+|\/+$/g, ''); if (n && !n.includes('/')) s.add(n); }
  return s;
}

/** Iterative directory walk returning root-relative POSIX paths. */
export function walkFiles(root: string, o: WalkOptions = {}): string[] {
  const skip = excludeSet(o.excludes);
  const max = o.maxFiles ?? 20_000;
  const out: string[] = [];
  const stack: string[] = [''];
  while (stack.length && out.length < max) {
    if (o.signal?.aborted) break;
    const rel = stack.pop()!;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { continue; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!skip.has(e.name)) stack.push(childRel); }
      else if (e.isFile()) out.push(childRel);
      if (out.length >= max) break;
    }
  }
  return out.sort();
}

export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') { re += '.*'; i++; if (glob[i + 1] === '/') i++; } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if ('.+^${}()|[]\\'.includes(c)) re += '\\' + c;
    else re += c;
  }
  // A bare pattern like "*.ts" matches in any directory.
  const anchored = glob.includes('/') ? `^${re}$` : `(^|/)${re}$`;
  return new RegExp(anchored);
}

export function isProbablyBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 4000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

export function readTextFile(abs: string): string | undefined {
  try {
    const st = fs.statSync(abs);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return undefined;
    const buf = fs.readFileSync(abs);
    return isProbablyBinary(buf) ? undefined : buf.toString('utf8');
  } catch { return undefined; }
}

export interface TextMatch { file: string; line: number; text: string }

export interface SearchOptions extends WalkOptions {
  regex?: boolean;
  ignoreCase?: boolean;
  glob?: string;
  maxResults?: number;
  subdir?: string;
}

export function buildMatcher(query: string, o: { regex?: boolean; ignoreCase?: boolean }): RegExp {
  const src = o.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(src, o.ignoreCase === false ? '' : 'i');
}

/** Targeted text search used when sqry cannot answer (or is not ready). */
export function searchText(root: string, query: string, o: SearchOptions = {}): { matches: TextMatch[]; scanned: number; truncated: boolean } {
  const re = buildMatcher(query, o);
  const globRe = o.glob ? globToRegExp(o.glob) : undefined;
  const sub = o.subdir ? o.subdir.replace(/^\.?\/+|\/+$/g, '') : '';
  const max = o.maxResults ?? 40;
  const matches: TextMatch[] = [];
  let scanned = 0;
  let truncated = false;
  for (const rel of walkFiles(root, o)) {
    if (sub && rel !== sub && !rel.startsWith(sub + '/')) continue;
    if (globRe && !globRe.test(rel)) continue;
    const text = readTextFile(path.join(root, rel));
    if (text === undefined) continue;
    scanned++;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i])) {
        matches.push({ file: rel, line: i + 1, text: lines[i].trim().slice(0, 200) });
        if (matches.length >= max) { truncated = true; return { matches, scanned, truncated }; }
      }
    }
    if (o.signal?.aborted) break;
  }
  return { matches, scanned, truncated };
}

const DECL_KEYWORDS = '(class|interface|enum|struct|trait|type|function|def|fn|func|impl|object|record|module|namespace|protocol|const|let|var|val)';
const METHOD_MODS = '(export\\s+)?(default\\s+)?(public|private|protected|static|async|override|abstract|final|\\s)*';

/** Regex matching a single line that DECLARES `name` (function/class/method/variable-assigned function) in many languages. */
export function declarationRegex(name: string): RegExp {
  const n = name.replace(/[^\w$]/g, '');
  return new RegExp(
    `(\\b${DECL_KEYWORDS}\\s+${n}\\b)` +
    `|(^\\s*${METHOD_MODS}${n}\\s*\\([^)]*\\)\\s*(:\\s*[\\w<>\\[\\]|., ?]+)?\\s*\\{)` +
    `|(\\b${n}\\s*[:=]\\s*(async\\s*)?(function\\b|\\([^)]*\\)\\s*=>|\\w+\\s*=>))`,
  );
}

/** Heuristic declaration finder across many languages (fallback for symbol lookup). */
export function findDefinitionsText(root: string, name: string, o: WalkOptions & { maxResults?: number } = {}): TextMatch[] {
  const n = name.split(/::|\./).pop()!.replace(/[^\w$]/g, '');
  if (!n) return [];
  const decl = declarationRegex(n);
  const out: TextMatch[] = [];
  const max = o.maxResults ?? 10;
  for (const rel of walkFiles(root, o)) {
    const text = readTextFile(path.join(root, rel));
    if (text === undefined) continue;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (decl.test(lines[i]) && !/^\s*(\/\/|#|\*)/.test(lines[i])) { out.push({ file: rel, line: i + 1, text: lines[i].trim().slice(0, 200) }); if (out.length >= max) return out; }
    }
  }
  return out;
}

/** Declarations whose NAME CONTAINS `part` (case-insensitive); fallback for broad symbol searches that sqry's cost gate rejects. */
export function findDeclarationsLike(root: string, part: string, o: WalkOptions & { maxResults?: number } = {}): TextMatch[] {
  const q = part.replace(/[^\w$]/g, '');
  if (!q) return [];
  const re = new RegExp(`(\\b${DECL_KEYWORDS}\\s+[\\w$]*${q}[\\w$]*)|(^\\s*${METHOD_MODS}[\\w$]*${q}[\\w$]*\\s*\\([^)]*\\)\\s*\\{)|(\\b[\\w$]*${q}[\\w$]*\\s*[:=]\\s*(async\\s*)?(function\\b|\\([^)]*\\)\\s*=>|\\w+\\s*=>))`, 'i');
  const out: TextMatch[] = [];
  const max = o.maxResults ?? 20;
  for (const rel of walkFiles(root, o)) {
    const text = readTextFile(path.join(root, rel));
    if (text === undefined) continue;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i]) && !/^\s*(\/\/|#|\*)/.test(lines[i])) { out.push({ file: rel, line: i + 1, text: lines[i].trim().slice(0, 200) }); if (out.length >= max) return out; }
    }
  }
  return out;
}
