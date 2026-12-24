import fs from 'node:fs';
import path from 'node:path';
import { replaceBlock } from './EditMatcher';
import { applyHunks, parsePatch, PatchError } from './PatchApplier';
import { fail, ok, Tool, ToolContext } from './ToolTypes';

function lineOf(text: string, index: number): number { return text.slice(0, index).split('\n').length; }

function preview(text: string, fromLine: number, toLine: number, pad = 2): string {
  const lines = text.split(/\r?\n/);
  const s = Math.max(1, fromLine - pad); const e = Math.min(lines.length, toLine + pad);
  const w = String(e).length;
  return lines.slice(s - 1, e).map((l, i) => `${String(s + i).padStart(w)}| ${l}`).join('\n');
}

export function markChanged(ctx: ToolContext, abs: string) {
  ctx.changes.finalize(abs);
  ctx.state.filesChanged.add(abs);
  ctx.state.changeCount = (ctx.state.changeCount ?? 0) + 1;
  ctx.state.verifiedSinceChange = false;
}

export function write(abs: string, content: string) {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

export const createFile: Tool<{ path: string; content: string; overwrite: boolean }> = {
  category: 'write',
  spec: {
    name: 'create_file',
    description: 'Create a new file with the given content. Fails if the file exists unless overwrite=true.',
    parameters: { type: 'object', required: ['path', 'content'], properties: {
      path: { type: 'string', description: 'New file path relative to the workspace root' },
      content: { type: 'string' },
      overwrite: { type: 'boolean', default: false },
    } },
  },
  async run(a, ctx) {
    const r = ctx.files.resolve(a.path, { write: true });
    if (fs.existsSync(r.abs) && !a.overwrite) return fail(`${r.rel} already exists.`, 'Use edit_file to change it, or pass overwrite=true to replace it entirely.');
    ctx.changes.snapshot(r.abs);
    write(r.abs, a.content);
    markChanged(ctx, r.abs);
    ctx.notifyChanged([r.abs]);
    return ok({ path: r.rel, created: true, lines: a.content.split('\n').length, summary: `created ${r.rel}` });
  },
};

export const editFile: Tool<{ path: string; old_string: string; new_string: string; replace_all: boolean }> = {
  category: 'write',
  spec: {
    name: 'edit_file',
    description: 'Replace exact text in a file. old_string must match the file exactly (including indentation) and be unique unless replace_all=true. Include 2-3 surrounding lines to make it unique.',
    parameters: { type: 'object', required: ['path', 'old_string', 'new_string'], properties: {
      path: { type: 'string' },
      old_string: { type: 'string', minLength: 1, description: 'Exact existing text to replace' },
      new_string: { type: 'string', description: 'Replacement text' },
      replace_all: { type: 'boolean', default: false },
    } },
  },
  async run(a, ctx) {
    const r = ctx.files.resolve(a.path, { write: true });
    if (!fs.existsSync(r.abs)) return fail(`File not found: ${a.path}`, 'Use create_file for new files.');
    const original = fs.readFileSync(r.abs, 'utf8');
    const crlf = original.includes('\r\n');
    const norm = (s: string) => (crlf ? s.replace(/\r?\n/g, '\r\n') : s);
    const oldS = norm(a.old_string); const newS = norm(a.new_string);
    if (oldS === newS) return fail('old_string and new_string are identical.');
    let count = 0; let idx = -1; let from = 0;
    while ((idx = original.indexOf(oldS, from)) !== -1) { count++; from = idx + Math.max(1, oldS.length); if (count > 1 && !a.replace_all) break; }
    if (count === 0) {
      // Small models often get indentation or trailing spaces slightly wrong; accept that when the match is unique.
      const loose = a.replace_all ? undefined : replaceBlock(original, a.old_string, a.new_string);
      if (loose?.ok) {
        if (loose.content === original) return fail('old_string and new_string are identical.');
        ctx.changes.snapshot(r.abs);
        write(r.abs, loose.content);
        markChanged(ctx, r.abs);
        ctx.notifyChanged([r.abs]);
        return ok({ path: r.rel, replacements: 1, startLine: loose.startLine, endLine: loose.endLine, matched: loose.strategy, preview: preview(loose.content, loose.startLine, loose.endLine), summary: `edited ${r.rel}:${loose.startLine}` });
      }
      if (loose?.reason === 'ambiguous') return fail('old_string matches more than once.', 'Include more surrounding lines so it is unique, or set replace_all=true.');
      const firstLine = a.old_string.split(/\r?\n/).find((l) => l.trim())?.trim() ?? '';
      const lines = original.split(/\r?\n/);
      const near = firstLine ? lines.map((l, i) => ({ l, i })).filter((x) => x.l.includes(firstLine)).slice(0, 3).map((x) => `${x.i + 1}: ${x.l.trim().slice(0, 100)}`) : [];
      return fail('old_string was not found in the file (it must match exactly, including whitespace).', near.length ? `The first line appears at: ${near.join(' | ')}. Re-read that region with read_file and copy the text exactly.` : 'Re-read the file with read_file and copy the text exactly.');
    }
    if (count > 1 && !a.replace_all) return fail('old_string matches more than once.', 'Include more surrounding lines so it is unique, or set replace_all=true.');
    ctx.changes.snapshot(r.abs);
    const updated = a.replace_all ? original.split(oldS).join(newS) : original.replace(oldS, () => newS);
    write(r.abs, updated);
    markChanged(ctx, r.abs);
    ctx.notifyChanged([r.abs]);
    const startLine = lineOf(updated, updated.indexOf(newS) === -1 ? 0 : updated.indexOf(newS));
    const endLine = startLine + newS.split('\n').length - 1;
    return ok({ path: r.rel, replacements: a.replace_all ? original.split(oldS).length - 1 : 1, startLine, endLine, preview: preview(updated, startLine, endLine), summary: `edited ${r.rel}:${startLine}` });
  },
};

export const applyPatch: Tool<{ patch: string }> = {
  category: 'write',
  spec: {
    name: 'apply_patch',
    description: 'Apply a unified diff (--- a/file, +++ b/file, @@ hunks) to one or more files. All files are validated first; nothing is written if any hunk fails.',
    parameters: { type: 'object', required: ['patch'], properties: { patch: { type: 'string', minLength: 10, description: 'Unified diff text' } } },
  },
  async run(a, ctx) {
    let patches;
    try { patches = parsePatch(a.patch); } catch (e) { return fail((e as Error).message, 'Use edit_file for simple replacements.'); }
    const plan: Array<{ abs: string; rel: string; content?: string; remove?: boolean }> = [];
    for (const p of patches) {
      const target = p.newPath ?? p.oldPath;
      if (!target) return fail('Patch has no file path.');
      const r = ctx.files.resolve(target, { write: true });
      if (p.newPath === null) { // deletion
        if (!(await ctx.approvals.authorizeDelete(r.rel))) return fail(`Deleting ${r.rel} was not approved.`);
        plan.push({ abs: r.abs, rel: r.rel, remove: true }); continue;
      }
      const exists = fs.existsSync(r.abs);
      if (p.oldPath === null && exists) return fail(`${r.rel} already exists but the patch creates it.`, 'Use edit_file, or regenerate the patch against the current file.');
      const original = exists ? fs.readFileSync(r.abs, 'utf8') : '';
      try { plan.push({ abs: r.abs, rel: r.rel, content: applyHunks(original, p.hunks, r.rel) }); } catch (e) {
        if (e instanceof PatchError) return fail(`${r.rel}: ${e.message}`, 'No files were changed.');
        throw e;
      }
    }
    for (const step of plan) {
      ctx.changes.snapshot(step.abs);
      if (step.remove) fs.rmSync(step.abs, { force: true }); else write(step.abs, step.content!);
      markChanged(ctx, step.abs);
    }
    ctx.notifyChanged(plan.map((p) => p.abs));
    return ok({ files: plan.map((p) => (p.remove ? `${p.rel} (deleted)` : p.rel)), summary: `patched ${plan.length} file(s)` });
  },
};

export const deleteFile: Tool<{ path: string }> = {
  category: 'write',
  spec: {
    name: 'delete_file',
    description: 'Delete a file. Always requires explicit user approval.',
    parameters: { type: 'object', required: ['path'], properties: { path: { type: 'string' } } },
  },
  async run(a, ctx) {
    const r = ctx.files.resolve(a.path, { write: true });
    if (!fs.existsSync(r.abs)) return fail(`File not found: ${a.path}`);
    if (!fs.statSync(r.abs).isFile()) return fail(`${a.path} is not a file; only single files can be deleted.`);
    if (!(await ctx.approvals.authorizeDelete(r.rel))) return fail(`Deleting ${r.rel} was rejected by the user.`);
    ctx.changes.snapshot(r.abs);
    fs.rmSync(r.abs);
    markChanged(ctx, r.abs);
    ctx.notifyChanged([r.abs]);
    return ok({ path: r.rel, deleted: true, summary: `deleted ${r.rel}` });
  },
};

export const fileOperationTools: Tool[] = [createFile, editFile, applyPatch, deleteFile];
