/**
 * Regex-level view of a source file: enough to give a small model a map of the code without sending the whole file,
 * and to notice when a rewrite silently dropped something.
 */
import fs from 'node:fs';
import path from 'node:path';

export interface Declaration { name: string; line: number; text: string }

const PATTERNS: RegExp[] = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:default\s+)?(?:public\s+|abstract\s+|final\s+)*(?:class|interface|enum|struct|trait|record)\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*[=<]/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::\s*[^=]+?)?=>|[A-Za-z_$][\w$]*\s*=>)/,
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:def|fn|func)\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/,
  /^\s+(?:(?:public|private|protected|static|async|override|readonly|final|get|set)\s+)*\*?([A-Za-z_$][\w$]*)\s*\([^()]*(?:\([^()]*\))?[^()]*\)\s*(?::\s*[^{;=]+)?\{\s*\}?\s*$/,
  /^\s*(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/,
];
const NOT_A_NAME = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'else', 'do', 'try', 'with']);

export function declarations(content: string): Declaration[] {
  const out: Declaration[] = [];
  content.split(/\r?\n/).forEach((text, i) => {
    for (const re of PATTERNS) {
      const m = re.exec(text);
      if (m && !NOT_A_NAME.has(m[1])) { out.push({ name: m[1], line: i + 1, text: text.trim().replace(/\s*\{\s*\}?$/, '').slice(0, 140) }); break; }
    }
  });
  return out;
}

/** Names listed in `module.exports = {…}` or `export {…}`. */
export function exportedNames(content: string): string[] {
  const names: string[] = [];
  for (const m of content.matchAll(/(?:module\.exports\s*=|\bexport)\s*\{([^{}]*)\}/g)) {
    for (const part of m[1].split(',')) {
      const name = part.trim().split(/\s*:\s*|\s+as\s+/).pop()!.trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) names.push(name);
    }
  }
  return names;
}

export function formatOutline(content: string, max = 30): string {
  const decls = declarations(content);
  const lines = decls.slice(0, max).map((d) => `  line ${d.line}: ${d.text}`);
  if (decls.length > max) lines.push(`  … ${decls.length - max} more`);
  const exported = exportedNames(content);
  if (exported.length) lines.push(`  exports: ${exported.join(', ')}`);
  return lines.join('\n') || '  (no functions or classes)';
}

const EXTENSIONS = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '/index.ts', '/index.js'];

/** Workspace files imported by `rel` (relative JS/TS imports and local Python modules). Paths are root-relative. */
export function localImports(root: string, rel: string, content: string): string[] {
  const dir = path.posix.dirname(rel);
  const specs: string[] = [];
  for (const m of content.matchAll(/(?:from\s+|require\(\s*|import\(\s*|^\s*import\s+)['"](\.{1,2}\/[^'"]+)['"]/gm)) specs.push(path.posix.join(dir, m[1]));
  if (rel.endsWith('.py')) {
    for (const m of content.matchAll(/^\s*(?:from\s+(\.*[\w.]+)\s+import|import\s+([\w.]+))/gm)) {
      const name = m[1] ?? m[2];
      const relative = name.startsWith('.');
      const asPath = name.replace(/^\.+/, '').replace(/\./g, '/');
      specs.push(path.posix.join(relative ? dir : '.', asPath));
      if (!relative) specs.push(path.posix.join(dir, asPath));
    }
  }
  const found = new Set<string>();
  for (const spec of specs) {
    // TypeScript ESM imports say "./x.js" for x.ts.
    const bases = [spec, spec.replace(/\.(js|mjs|cjs)$/, '')];
    const hit = bases.flatMap((b) => EXTENSIONS.map((e) => b + e)).find((c) => { try { return fs.statSync(path.join(root, c)).isFile(); } catch { return false; } });
    if (hit && hit !== rel && !hit.startsWith('..')) found.add(hit);
  }
  return [...found];
}
