/** The model proposes a plan; the harness checks every path and fixes the order before anything is edited. */
import fs from 'node:fs';
import path from 'node:path';
import { isTestPath } from '../../context/CodeRetriever';
import type { WorkspaceFiles } from '../../tools/WorkspaceFiles';
import { errorMessage } from '../../utils/ErrorHandler';

export const MAX_STEPS = 6;

export interface PlanStep { file: string; abs: string; action: 'modify' | 'create'; change: string; uses: string[] }
export interface Plan { understanding: string; steps: PlanStep[] }

const cleanPath = (v: unknown) => String(v ?? '').trim().replace(/^[`'"]+|[`'"]+$/g, '').replace(/^\.\//, '');
const isFile = (p: string) => { try { return fs.statSync(p).isFile(); } catch { return false; } };

export function buildPlan(raw: unknown, o: { files: WorkspaceFiles; known: string[]; wantsTests: boolean }): { plan?: Plan; errors: string[] } {
  const obj: any = Array.isArray(raw) ? { steps: raw } : (raw as any)?.plan ?? raw;
  const list: any[] = Array.isArray(obj?.steps) ? obj.steps : [];
  if (!list.length) return { errors: ['The reply was not a JSON object with a non-empty "steps" array.'] };
  const errors: string[] = [];
  const steps: PlanStep[] = [];

  const locate = (name: string): string | undefined => {
    try { const r = o.files.resolve(name); if (isFile(r.abs)) return r.abs; } catch { return undefined; }
    const same = o.known.filter((k) => path.posix.basename(k) === path.posix.basename(name));
    return same.length === 1 ? o.files.resolve(same[0]).abs : undefined;
  };

  for (const s of list) {
    let file = cleanPath(s?.file ?? s?.path);
    const change = String(s?.change ?? s?.instruction ?? s?.description ?? '').trim();
    if (!file || /[<>]|^path\/to\//.test(file)) { errors.push('Every step needs a real file path in "file".'); continue; }
    if (!change) { errors.push(`The step for ${file} has no "change" instruction.`); continue; }
    let abs: string;
    try { abs = o.files.resolve(file, { write: true }).abs; } catch (e) { errors.push(errorMessage(e)); continue; }
    let action: PlanStep['action'] = s?.action === 'create' ? 'create' : 'modify';
    if (isFile(abs)) action = 'modify';
    else if (action === 'modify') {
      const found = locate(file);
      if (!found) { errors.push(`"${file}" does not exist. Copy a path from the file list, or use action "create" for a new file.`); continue; }
      abs = found;
    } else if (fs.existsSync(abs)) { errors.push(`"${file}" is a directory.`); continue; }
    file = o.files.display(abs);
    const uses = (Array.isArray(s?.uses) ? s.uses : []).map(cleanPath).filter(Boolean);
    const same = steps.find((x) => x.abs === abs);
    if (same) { same.change += ` Also: ${change}`; same.uses.push(...uses); } else steps.push({ file, abs, action, change, uses });
  }

  // Unasked-for test edits are where small models most often write wrong expectations and then "fix" working code.
  const code = o.wantsTests ? steps : steps.filter((s) => !isTestPath(s.file));
  const chosen = (code.length ? code : steps).slice(0, MAX_STEPS);
  if (!chosen.length) return { errors: errors.length ? errors : ['The plan has no usable steps.'] };

  // `uses` may name a file by any reasonable spelling; keep only references to other steps or real files.
  for (const s of chosen) {
    s.uses = [...new Set(s.uses.map((u) => {
      const planned = chosen.find((x) => x.file === u || path.posix.basename(x.file) === path.posix.basename(u));
      if (planned) return planned.file;
      const abs = locate(u);
      return abs ? o.files.display(abs) : '';
    }).filter((u) => u && u !== s.file))];
  }
  return { plan: { understanding: String(obj?.understanding ?? obj?.summary ?? '').trim(), steps: order(chosen) }, errors };
}

/** Stable dependency order: a file is edited after the planned files it uses. Cycles keep the model's order. */
function order(steps: PlanStep[]): PlanStep[] {
  const out: PlanStep[] = [];
  const done = new Set<string>();
  const visiting = new Set<string>();
  const visit = (s: PlanStep) => {
    if (done.has(s.file) || visiting.has(s.file)) return;
    visiting.add(s.file);
    for (const u of s.uses) { const dep = steps.find((x) => x.file === u); if (dep) visit(dep); }
    visiting.delete(s.file);
    done.add(s.file);
    out.push(s);
  };
  steps.forEach(visit);
  return out;
}

export function formatPlan(plan: Plan): string {
  const steps = plan.steps.map((s, i) => `${i + 1}. \`${s.file}\`${s.action === 'create' ? ' (new)' : ''} — ${s.change}`);
  return `## Plan\n${plan.understanding ? `${plan.understanding}\n\n` : ''}${steps.join('\n')}`;
}
