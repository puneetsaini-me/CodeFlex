/**
 * How tool results are shown to a small local model: plain text, with code as code. As JSON, a file arrives as one long
 * string full of \n and \" escapes (which small models then copy into their edits), and an over-long result was cut in
 * the middle of the code.
 */
import { headTail } from '../tools/OutputLimiter';
import type { ToolResult } from '../tools/ToolTypes';

const fenced = (code: string) => `\`\`\`\n${code.replace(/\n$/, '')}\n\`\`\``;
const at = (x: { file?: string; line?: number }) => `${x.file}:${x.line}`;

/** Keep whole lines only. */
function wholeLines(text: string, max: number): { text: string; lines: number; cut: boolean } {
  const all = text.split('\n');
  if (text.length <= max) return { text, lines: all.length, cut: false };
  let used = 0;
  let n = 0;
  while (n < all.length && used + all[n].length + 1 <= max) used += all[n++].length + 1;
  n = Math.max(1, n);
  return { text: all.slice(0, n).join('\n'), lines: n, cut: true };
}

export function renderForModel(name: string, result: ToolResult, maxChars: number): string {
  if (!result.ok) return headTail(`ERROR: ${result.error}${result.hint ? `\nHINT: ${result.hint}` : ''}`, maxChars);
  const d = result.data as any;

  if (name === 'read_file' && typeof d?.content === 'string') {
    const body = wholeLines(d.content, maxChars - 200);
    const end = body.cut ? d.startLine + body.lines - 1 : d.endLine;
    const more = end < d.totalLines ? `\nMore lines follow: call read_file with startLine=${end + 1}.` : '';
    return `${d.path} lines ${d.startLine}-${end} of ${d.totalLines} (the "N| " prefix is not part of the file):\n${fenced(body.text)}${more}`;
  }
  let out: string;
  if (Array.isArray(d?.definitions)) {
    out = d.definitions.map((x: any) => `${x.name} at ${at(x)}${x.code ? `\n${fenced(x.code)}` : ''}`).join('\n\n');
  } else if (typeof d?.code === 'string') {
    const links = (label: string, list: any[] | undefined) => (list?.length ? `\n${label}: ${list.map((x) => `${x.name} (${at(x)})`).join(', ')}` : '');
    out = `${d.symbol} at ${at(d)}\n${fenced(d.code)}${links('Called by', d.callers)}${links('Calls', d.callees)}`;
  } else if (Array.isArray(d?.matches)) {
    out = d.matches.length ? d.matches.map((m: any) => `${at(m)}: ${String(m.text).trim()}`).join('\n') : 'No matches.';
  } else if (Array.isArray(d?.symbols) || Array.isArray(d?.references) || Array.isArray(d?.callers) || Array.isArray(d?.callees)) {
    const list: any[] = d.symbols ?? d.references ?? d.callers ?? d.callees;
    out = list.length ? list.map((x) => `${x.relation ?? x.kind ?? ''} ${x.qualifiedName ?? x.name ?? ''} ${at(x)}`.trim()).join('\n') : 'Nothing found.';
  } else if (Array.isArray(d?.entries)) {
    out = `${d.entries.join('\n')}${d.truncated ? `\n… ${d.total - d.entries.length} more` : ''}`;
  } else if (typeof d?.preview === 'string') {
    out = `OK: edited ${d.path}. It now reads:\n${fenced(d.preview)}`;
  } else if (name === 'run_tests' || name === 'inspect_build_errors') {
    const problems = (d.diagnostics ?? []).slice(0, 10).map((x: any) => `${x.file}:${x.line}: ${x.message}`);
    const detail = d.exitCode === 0 ? [] : [...problems, d.outputTail ? headTail(String(d.outputTail), Math.floor(maxChars * 0.7)) : ''];
    out = [`${d.command} → ${d.summary} (exit ${d.exitCode})`, ...detail].filter(Boolean).join('\n');
  } else if (name === 'execute_terminal_command') {
    out = [`$ ${d.command} → exit ${d.exitCode}${d.timedOut ? ' (timed out)' : ''}`, d.stdout, d.stderr].filter(Boolean).join('\n');
  } else if (d?.created) {
    out = `OK: created ${d.path} (${d.lines} lines).`;
  } else {
    out = JSON.stringify(d);
  }
  if (d?.note) out += `\n(${d.note})`;
  const fit = wholeLines(out, maxChars);
  return fit.cut ? `${fit.text}\n… output truncated; narrow the request.` : fit.text;
}
