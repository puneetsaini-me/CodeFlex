/**
 * Turn one reply into the new file content, or into a precise complaint for the next attempt. The checks target what
 * small models actually get wrong: leaving code out, dropping functions while rewriting, defining something twice,
 * stopping half way, and "changing" nothing.
 */
import path from 'node:path';
import { declarations, exportedNames } from '../../context/Outline';
import { replaceBlock, ReplaceFail } from '../../tools/EditMatcher';
import type { EditFormat } from './prompts';
import { codeBlocks, editBlocks, elisionIn } from './reply';

export type Applied = { ok: true; content: string } | { ok: false; error: string; cutOff?: boolean };

export interface ReplyInput { format: EditFormat; text: string; truncated: boolean; before: string; file: string; change: string; task: string }

// "removes completed todos" is about data: code may only disappear when the request names it or talks about code.
const RESHAPE = '(remov|delet|drop|renam|replac|merg|inlin|consolidat|refactor|rewrit|mov|extract|split|simplif)\\w*';
const RESHAPES_CODE = new RegExp(`\\b${RESHAPE}\\b[^.,;]{0,40}\\b(function|method|class|helper|module|component|handler|variable|constant)s?\\b`, 'i');
const mayLose = (name: string, text: string) => RESHAPES_CODE.test(text) || (new RegExp(RESHAPE, 'i').test(text) && new RegExp(`(^|[^\\w$])${name.replace(/\$/g, '\\$')}($|[^\\w$])`).test(text));
const CUT_OFF: Applied = { ok: false, cutOff: true, error: 'Your reply was cut off before it finished. Reply with smaller SEARCH/REPLACE blocks that contain only the lines that change.' };
const FORMAT = '<<<<<<< SEARCH\n(lines copied from the file)\n=======\n(new lines)\n>>>>>>> REPLACE';

export function applyReply(o: ReplyInput): Applied {
  return o.format === 'blocks' ? fromBlocks(o) : fromWholeFile(o);
}

function fromWholeFile(o: ReplyInput): Applied {
  const blocks = codeBlocks(o.text);
  const closed = blocks.filter((b) => b.closed).sort((a, b) => b.code.length - a.code.length)[0];
  let code = closed?.code;
  if (o.format !== 'create' && /^\s*<{5,9}\s*SEARCH/m.test(o.text)) return fromBlocks(o);
  if (code === undefined) {
    if (blocks.length || o.truncated) return CUT_OFF;
    if (!/^\s*(import|from|const|let|var|function|class|export|async|def|package|using|#!|\/\/|\/\*|['"]use strict|<!DOCTYPE|<html|\{)/.test(o.text)) {
      return { ok: false, error: 'Your reply had no code block. Put the complete file content in one ``` block.' };
    }
    code = o.text;
  }
  code = dropPathComment(code, o.file, o.before);
  const elided = elisionIn(code, o.before);
  if (elided) return { ok: false, error: `You left code out with "${elided}". Write every line of the file.` };
  return finish(o, withStyle(code, o.before), o.format === 'whole');
}

function fromBlocks(o: ReplyInput): Applied {
  const { blocks, unfinished } = editBlocks(o.text);
  if (!blocks.length) {
    if (unfinished) return CUT_OFF;
    // Asked for blocks, got the whole file: accept it if it really is the whole file.
    const whole = codeBlocks(o.text).filter((b) => b.closed).sort((a, b) => b.code.length - a.code.length)[0];
    if (whole && looksComplete(whole.code, o.before)) return fromWholeFile({ ...o, format: 'whole' });
    return { ok: false, error: `Your reply had no SEARCH/REPLACE block. Use exactly this format:\n${FORMAT}` };
  }
  let content = o.before;
  const problems: string[] = [];
  for (const b of blocks) {
    const r = replaceBlock(content, b.search, b.replace, { fuzzy: true });
    if (r.ok) content = r.content;
    else if (!(b.replace.trim() && content.replace(/\r\n/g, '\n').includes(b.replace.trim()))) problems.push(explainFailure(r, b.search));
  }
  if (problems.length) return { ok: false, error: problems.join('\n\n') };
  if (unfinished) return CUT_OFF;
  const elided = elisionIn(blocks.map((b) => b.replace).join('\n'), o.before);
  if (elided) return { ok: false, error: `You left code out with "${elided}". Write every line that belongs in REPLACE.` };
  return finish(o, content, true);
}

function finish(o: ReplyInput, content: string, mustKeep: boolean): Applied {
  const flat = (s: string) => s.replace(/\r\n/g, '\n').trimEnd();
  if (flat(content) === flat(o.before)) return { ok: false, error: 'Your reply did not change the file. Make the change that is described.' };
  if (o.before && mustKeep) {
    const asked = `${o.change} ${o.task}`;
    const lost = missingNames(o.before, content).filter((name) => !mayLose(name, asked));
    if (lost.length) return { ok: false, error: `Your version removed ${lost.join(', ')}. Keep everything that the change does not mention.` };
    const solid = (s: string) => s.split('\n').filter((l) => l.trim()).length;
    if (!RESHAPES_CODE.test(asked) && solid(o.before) >= 20 && solid(content) < solid(o.before) * 0.6) return { ok: false, error: 'Most of the file disappeared. Keep all existing code and only add or change what is described.' };
  }
  const twice = definedTwice(o.before, content);
  if (twice.length) return { ok: false, error: `${twice.join(', ')} would be defined twice. Change the existing definition instead of adding another one.` };
  return { ok: true, content };
}

export function explainFailure(r: ReplaceFail, search: string): string {
  const shown = search.split('\n').slice(0, 8).join('\n');
  if (r.reason === 'empty') return 'A SEARCH section was empty. Copy the lines next to where the new code goes.';
  if (r.reason === 'ambiguous') return `This SEARCH text appears more than once, so add more surrounding lines:\n\`\`\`\n${shown}\n\`\`\``;
  const near = r.closest && r.closest.score > 0.4 ? `\nThe closest existing code is below. Copy it exactly:\n\`\`\`\n${r.closest.text}\n\`\`\`` : '';
  return `This SEARCH text is not in the file:\n\`\`\`\n${shown}\n\`\`\`${near}`;
}

/** Definitions and exports the new content lost. Checked separately: a name can stay exported after its code is gone. */
export function missingNames(before: string, after: string): string[] {
  const declared = new Set(declarations(after).map((d) => d.name));
  const exported = new Set(exportedNames(after));
  return [...new Set([
    ...declarations(before).map((d) => d.name).filter((n) => !declared.has(n)),
    ...exportedNames(before).filter((n) => !exported.has(n)),
  ])];
}

function definedTwice(before: string, after: string): string[] {
  const topLevel = (s: string) => {
    const lines = s.split(/\r?\n/);
    const count = new Map<string, number>();
    for (const d of declarations(s)) if (/^\S/.test(lines[d.line - 1]) && !/^(type|interface)\b|^export\s+(type|interface)\b/.test(d.text)) count.set(d.name, (count.get(d.name) ?? 0) + 1);
    return count;
  };
  const was = topLevel(before);
  return [...topLevel(after)].filter(([name, n]) => n > 1 && n > (was.get(name) ?? 0)).map(([name]) => name);
}

const looksComplete = (code: string, before: string) => code.length >= before.length * 0.7 && missingNames(before, code).length <= declarations(before).length * 0.2;

function dropPathComment(code: string, file: string, before: string): string {
  const first = code.split('\n')[0];
  const m = /^\s*(?:\/\/|#)\s*(?:file:\s*)?([\w./\\-]+\.\w+)\s*$/i.exec(first);
  return m && path.basename(m[1]) === path.basename(file) && !before.startsWith(first) ? code.slice(first.length + 1) : code;
}

/** Keep the file's line endings, final newline and byte order mark. */
function withStyle(code: string, before: string): string {
  let out = code.replace(/\r\n/g, '\n').replace(/\s+$/, '') + (before === '' || before.endsWith('\n') ? '\n' : '');
  if (before.includes('\r\n')) out = out.replace(/\n/g, '\r\n');
  return before.startsWith('\uFEFF') && !out.startsWith('\uFEFF') ? `\uFEFF${out}` : out;
}
