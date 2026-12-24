/**
 * Guided implementation: the harness drives, the model fills in.
 *
 *   gather files → plan (JSON, validated) → approve → one file per call (retry with precise feedback, syntax-checked,
 *   restored if still broken) → editor diagnostics, build and tests (new failures only) → targeted repair → summary
 *
 * A free tool-calling loop asks a 4B model to remember the plan, pick from many tools, copy text exactly and decide
 * when it is done. Here each of those is the harness's job.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AssistantConfig } from '../../config/Settings';
import { isTestPath } from '../../context/CodeRetriever';
import type { ContextPackage } from '../../context/ContextBuilder';
import { formatOutline, localImports } from '../../context/Outline';
import type { QueryAnalysis } from '../../context/QueryAnalyzer';
import { estimateTokens } from '../../context/TokenBudgetManager';
import type { LLMProvider } from '../../providers/LLMProvider';
import { classifyCommand, CommandApprovalManager } from '../../security/CommandApprovalManager';
import { replaceBlock } from '../../tools/EditMatcher';
import { markChanged, write } from '../../tools/FileOperationTools';
import { readTextFile } from '../../tools/FileSearch';
import { headTail } from '../../tools/OutputLimiter';
import { detectBuildCommand, detectTestCommand } from '../../tools/ProjectDetect';
import type { ToolContext } from '../../tools/ToolTypes';
import type { WorkspaceFiles } from '../../tools/WorkspaceFiles';
import type { JsonSchema } from '../../types';
import { AssistantError, errorMessage } from '../../utils/ErrorHandler';
import type { ScopedLogger } from '../../utils/Logger';
import type { AgentEvent } from '../AgentExecutor';
import type { Turn } from '../ConversationManager';
import type { Phase } from '../Prompts';
import { parseLooseJson } from '../ToolCallParser';
import type { ToolExecutor } from '../ToolExecutor';
import { applyReply, explainFailure } from './apply';
import { buildPlan, formatPlan, Plan, PlanStep } from './plan';
import { describeFiles, gatherProject, lineCount, Project, relevantView } from './project';
import { EDITOR_SYSTEM, EditFormat, editPrompt, PLAN_SCHEMA, PLANNER_SYSTEM, plannerPrompt, repairPrompt } from './prompts';
import { editBlocks, elisionIn, stripReasoning } from './reply';
import { syntaxErrors } from './syntax';

/** Files up to this many lines are rewritten whole (the most reliable format for small models). */
const WHOLE_FILE_LINES = 120;
const ATTEMPTS = 3;
const REPAIR_ROUNDS = 2;
const MENTIONED_FILE = /(?:[A-Za-z]:)?[\w./\\@-]+\.(?:js|jsx|mjs|cjs|ts|tsx|py|java|kt|go|rs|rb|php|json)\b/g;

const GENERATED = /(^|\/)(dist|build|out|coverage|vendor|target|\.next)\/|\.min\.|lock\.(json|yaml)$|\.lock$/;

export interface DiagnosticItem { file: string; line: number; message: string }

export interface GuidedDeps {
  provider: LLMProvider;
  config: AssistantConfig;
  files: WorkspaceFiles;
  log: ScopedLogger;
  approvals: CommandApprovalManager;
  executor: ToolExecutor;
  toolContext: ToolContext;
  emit: (e: AgentEvent) => void;
  signal: AbortSignal;
  /** Errors the editor's language services report for these files (VS Code only). */
  diagnose?: (absPaths: string[]) => Promise<DiagnosticItem[]>;
}

export interface GuidedOutcome { handled: boolean; text: string; planRejected: boolean; llmCalls: number; toolCalls: number }

interface StepResult { step: PlanStep; ok: boolean; reason?: string; added?: string }
export interface Check { kind: 'build' | 'tests'; command: string; ok: boolean; summary: string; failed?: number; diagnostics: string[]; tail: string }
interface Report { summary: string; problems: string[] }

const clip = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max)}\n…`);
const fenced = (s: string) => `\`\`\`\n${s.replace(/\n$/, '')}\n\`\`\``;

/** Lines that are new in `after`, shown to later steps so they call what actually exists. */
export function addedLines(before: string, after: string): string {
  if (!before && lineCount(after) > 40) return formatOutline(after);
  const left = new Map<string, number>();
  for (const l of before.split(/\r?\n/)) left.set(l.trim(), (left.get(l.trim()) ?? 0) + 1);
  return after.split(/\r?\n/).filter((l) => {
    const n = left.get(l.trim()) ?? 0;
    if (n > 0) { left.set(l.trim(), n - 1); return false; }
    return !!l.trim();
  }).slice(0, 40).join('\n');
}

const sameDiagnostic = (a: string, b: string) => a.replace(/:\d+:/, ':') === b.replace(/:\d+:/, ':');

/** What is wrong now that was not already wrong before the change. */
export function newProblems(now: Check[], before: Check[]): { problems: string[]; preexisting: string[] } {
  const problems: string[] = [];
  const preexisting: string[] = [];
  for (const c of now.filter((x) => !x.ok)) {
    const base = before.find((b) => b.kind === c.kind && b.command === c.command);
    if (c.kind === 'build') {
      const fresh = c.diagnostics.filter((d) => !base?.diagnostics.some((b) => sameDiagnostic(b, d)));
      if (fresh.length) problems.push(...fresh.slice(0, 8).map((d) => `Build error: ${d}`));
      else if (!base || base.ok) problems.push(`The build failed (${c.command}):\n${headTail(c.tail, 1200)}`);
      else preexisting.push('the build was already failing');
    } else if (base && !base.ok && (c.failed ?? 0) <= (base.failed ?? 0)) preexisting.push(`tests were already failing (${base.summary})`);
    else problems.push(`Tests failed (${c.summary}):\n${headTail(c.tail, 1800)}`);
  }
  return { problems, preexisting };
}

export class GuidedImplementer {
  private llmCalls = 0;
  private toolCalls = 0;
  private seq = 0;
  private cap = 0;
  private readonly ctxTokens: number;

  constructor(private readonly d: GuidedDeps) {
    this.ctxTokens = d.provider.isLocal ? d.config.model.contextSize : Math.max(d.config.model.contextSize, 32_000);
  }

  async run(task: string, analysis: QueryAnalysis, pkg: ContextPackage, history: Turn[]): Promise<GuidedOutcome> {
    const { config, files, signal } = this.d;
    this.cap = config.agent.maxIterations;
    const project = gatherProject({ files, analysis, pkg, previousFiles: history.at(-1)?.changedFiles ?? [], excludes: config.index.exclude, testCommand: config.agent.testCommand, signal });

    this.status('Planning the change…');
    const plan = await this.plan(task, analysis, project, history);
    if (!plan) return this.outcome(false, '');
    const planText = formatPlan(plan);
    this.d.emit({ type: 'plan', text: planText });
    const approved = config.agent.requirePlanApproval ? await this.d.approvals.authorizePlan(planText) : true;
    this.d.emit({ type: 'planDecision', approved });
    if (!approved) {
      const text = `${planText}\n\nPlan not approved — no files were changed. Tell me what to adjust and I will revise it.`;
      this.d.emit({ type: 'text', delta: 'Plan not approved — no files were changed. Tell me what to adjust and I will revise it.' });
      return this.outcome(true, text, true);
    }

    this.cap = config.agent.maxIterations + plan.steps.length * 2;
    const roots = [...new Set(plan.steps.map((s) => files.resolve(s.abs).root))];
    const baseline = await this.checks(roots, true);
    const baselineDiagnostics = await this.diagnostics(plan.steps.map((s) => s.abs));

    const results: StepResult[] = [];
    const failed = new Set<string>();
    for (const [i, step] of plan.steps.entries()) {
      this.throwIfAborted();
      const blocked = step.uses.find((u) => failed.has(u));
      let result: StepResult;
      if (blocked) result = { step, ok: false, reason: `skipped because ${blocked} was not changed` };
      else if (this.llmCalls >= this.cap) result = { step, ok: false, reason: 'step limit reached' };
      else {
        this.status(`Step ${i + 1}/${plan.steps.length}: ${step.action === 'create' ? 'creating' : 'editing'} ${step.file}`);
        result = await this.implement(task, plan, i, results);
      }
      if (!result.ok) failed.add(step.file);
      results.push(result);
    }

    const report = await this.verify(task, results, baseline, baselineDiagnostics);
    const text = this.summary(plan, results, report);
    this.d.emit({ type: 'text', delta: text });
    return this.outcome(true, text);
  }

  // ---- model calls ------------------------------------------------------------------------------------------

  private async ask(system: string, user: string, o: { temperature: number; maxTokens: number; format?: JsonSchema; phase?: Phase }): Promise<{ text: string; truncated: boolean }> {
    this.throwIfAborted();
    this.llmCalls++;
    this.d.emit({ type: 'iteration', n: this.llmCalls, max: this.cap, phase: o.phase ?? 'act', mode: 'prompt' });
    const { config, provider, log, signal } = this.d;
    if (config.logging.logPrompts) log.debug(`guided prompt:\n${system}\n---\n${user}`);
    let text = '';
    let truncated = false;
    for await (const ev of provider.chat([{ role: 'system', content: system }, { role: 'user', content: user }], { signal, temperature: o.temperature, maxTokens: o.maxTokens, contextSize: config.model.contextSize, format: o.format })) {
      if (ev.type === 'text') text += ev.text;
      else if (ev.type === 'done') truncated = ev.stopReason === 'length';
    }
    if (config.logging.logPrompts) log.debug(`guided reply (truncated=${truncated}):\n${text}`);
    log.debug(`guided call ${this.llmCalls}: in≈${estimateTokens(system + user)} tokens, out≈${estimateTokens(text)}${truncated ? ' (cut off)' : ''}`);
    return { text: stripReasoning(text), truncated };
  }

  /** Characters of input that leave room for `outputTokens` of reply. Code averages about 3 characters per token. */
  private room(outputTokens: number): number {
    const reserve = this.d.provider.reasoningReserve?.() ?? 0;
    return Math.max(3000, (this.ctxTokens - outputTokens - reserve - 300) * 3);
  }

  private async plan(task: string, analysis: QueryAnalysis, project: Project, history: Turn[]): Promise<Plan | undefined> {
    const maxTokens = Math.min(1400, this.d.config.model.maxOutputTokens);
    const last = history.at(-1);
    const previous = last ? `Previous request: ${clip(last.user, 300)}\nFiles changed then: ${last.changedFiles?.join(', ') || 'none'}` : undefined;
    const files = describeFiles(project.candidates, this.room(maxTokens) - task.length - project.tree.length - 2000);
    let errors: string[] | undefined;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const reply = await this.ask(PLANNER_SYSTEM, plannerPrompt({ task, facts: project.facts, tree: project.tree, files, previous, errors }), { temperature: attempt === 1 ? 0.2 : 0.5, maxTokens, format: PLAN_SCHEMA, phase: 'plan' });
      const built = buildPlan(parseLooseJson(reply.text), { files: this.d.files, known: project.allPaths, wantsTests: analysis.mentionsTests });
      if (built.plan && (!built.errors.length || attempt === 2)) return built.plan;
      errors = built.errors;
      this.d.log.info(`guided: plan attempt ${attempt} rejected: ${errors.join(' | ')}`);
    }
    return undefined;
  }

  // ---- one step ---------------------------------------------------------------------------------------------

  private async implement(task: string, plan: Plan, index: number, done: StepResult[]): Promise<StepResult> {
    const step = plan.steps[index];
    const { files, signal } = this.d;
    const root = files.resolve(step.abs).root;
    const existed = fs.existsSync(step.abs);
    const before = existed ? fs.readFileSync(step.abs, 'utf8') : '';
    const tracked = !!this.d.toolContext.changes.get(step.abs);
    const brokenBefore = existed && (await syntaxErrors(step.abs, root, signal)).length > 0;

    const id = `g${++this.seq}`;
    const tool = existed ? 'edit_file' : 'create_file';
    const started = Date.now();
    this.toolCalls++;
    this.d.emit({ type: 'toolStart', id, name: tool, args: { path: step.file, change: step.change }, category: 'write' });
    const end = (ok: boolean, note: string) => this.d.emit({ type: 'toolEnd', id, name: tool, ok, summary: `${tool} ${step.file} — ${note}`, durationMs: Date.now() - started, truncated: false });

    const lines = lineCount(before);
    const wholeTokens = Math.max(this.d.config.model.maxOutputTokens, Math.ceil(estimateTokens(before) * 1.4) + 600);
    const wholeFits = (max: number) => lines <= max && wholeTokens <= this.ctxTokens / 2 && before.length < this.room(wholeTokens) * 0.7;
    let format: EditFormat = !existed ? 'create' : wholeFits(WHOLE_FILE_LINES) ? 'whole' : 'blocks';
    let feedback: string | undefined;

    for (let attempt = 1; attempt <= ATTEMPTS && this.llmCalls < this.cap; attempt++) {
      // Last try on a medium file: rewriting it whole is the format small models fail at least.
      if (attempt === ATTEMPTS && format === 'blocks' && wholeFits(WHOLE_FILE_LINES * 3)) format = 'whole';
      const maxTokens = format === 'blocks' ? this.d.config.model.maxOutputTokens : wholeTokens;
      const prompt = this.editPromptFor(task, plan, index, done, format, before, maxTokens, feedback);
      const reply = await this.ask(EDITOR_SYSTEM, prompt, { temperature: attempt === 1 ? 0.1 : 0.15 + 0.2 * (attempt - 1), maxTokens });
      const applied = applyReply({ format, text: reply.text, truncated: reply.truncated, before, file: step.file, change: step.change, task });
      if (!applied.ok) {
        feedback = applied.error;
        if (applied.cutOff && format === 'whole') format = 'blocks';
        this.d.log.info(`guided: ${step.file} attempt ${attempt} rejected: ${applied.error.split('\n')[0]}`);
        continue;
      }
      let content = applied.content;
      let errors: string[] = [];
      let kept = false;
      try {
        this.save(step.abs, content);
        errors = brokenBefore ? [] : await syntaxErrors(step.abs, root, signal);
        if (errors.length) {
          const fixed = await this.fixSyntax(task, step, root, content, errors);
          if (fixed !== undefined) { content = fixed; errors = []; }
        }
        kept = !errors.length;
      } finally {
        // Never leave a file that does not parse, including when the user presses Stop mid-repair.
        if (!kept) this.restore(step.abs, before, existed, tracked);
      }
      if (!kept) {
        feedback = `Your code had a syntax error (${errors.join('; ')}).`;
        this.d.log.info(`guided: ${step.file} attempt ${attempt} rejected: ${feedback}`);
        continue;
      }
      end(true, `${existed ? 'edited' : 'created'}${attempt > 1 ? ` on attempt ${attempt}` : ''}`);
      return { step, ok: true, added: addedLines(before, content) };
    }
    const reason = feedback?.split('\n')[0] ?? 'step limit reached';
    end(false, reason);
    return { step, ok: false, reason };
  }

  private editPromptFor(task: string, plan: Plan, index: number, done: StepResult[], format: EditFormat, before: string, maxTokens: number, feedback?: string): string {
    const step = plan.steps[index];
    const room = this.room(maxTokens);
    const planText = plan.steps.map((s, i) => `${i + 1}. ${i < index ? '(done) ' : i === index ? '(THIS STEP) ' : ''}${s.file}: ${s.change}`).join('\n');
    const added = done.filter((r) => r.ok && r.added).map((r) => `## ${r.step.file}\n${fenced(r.added!)}`).join('\n');
    const view = format === 'blocks' && before.length > room * 0.55 ? relevantView(before, `${step.change} ${task}`, Math.floor(room * 0.55)) : before.replace(/\n$/, '');
    return editPrompt({ task, plan: planText, done: clip(added, 2500), references: this.references(step, before, Math.min(3000, room * 0.2)), file: step.file, change: step.change, format, view, feedback: feedback && clip(feedback, 2000) });
  }

  /** The current code of the files this step calls into: what stops a small model inventing function names. */
  private references(step: PlanStep, before: string, budget: number): string {
    const { files } = this.d;
    const { root, rel } = files.resolve(step.abs);
    const wanted = new Set<string>();
    for (const u of step.uses) { try { wanted.add(files.resolve(u).abs); } catch { /* ignore */ } }
    for (const r of localImports(root, rel, before)) wanted.add(path.join(root, r));
    wanted.delete(step.abs);
    const out: string[] = [];
    let used = 0;
    for (const abs of wanted) {
      const text = readTextFile(abs);
      if (text === undefined) continue;
      const block = lineCount(text) <= 60 ? `## ${files.display(abs)}\n${fenced(text)}` : `## ${files.display(abs)} (outline)\n${formatOutline(text)}`;
      if (used + block.length > budget) continue;
      out.push(block); used += block.length;
    }
    return out.join('\n');
  }

  private async fixSyntax(task: string, step: PlanStep, root: string, content: string, errors: string[]): Promise<string | undefined> {
    if (this.llmCalls >= this.cap) return undefined;
    const maxTokens = this.d.config.model.maxOutputTokens;
    const line = Number(/line (\d+)/.exec(errors[0])?.[1] ?? 1);
    const view = content.length <= this.room(maxTokens) - 2500 ? content : content.split(/\r?\n/).slice(Math.max(0, line - 40), line + 40).join('\n');
    const reply = await this.ask(EDITOR_SYSTEM, repairPrompt({ task, problems: errors.map((e) => `${step.file} ${e}`).join('\n'), files: `## ${step.file}\n${fenced(view)}` }), { temperature: 0.1, maxTokens });
    const fixed = applyReply({ format: 'blocks', text: reply.text, truncated: reply.truncated, before: content, file: step.file, change: step.change, task });
    if (!fixed.ok) return undefined;
    this.save(step.abs, fixed.content);
    return (await syntaxErrors(step.abs, root, this.d.signal)).length ? undefined : fixed.content;
  }

  private save(abs: string, content: string): void {
    const ctx = this.d.toolContext;
    ctx.changes.snapshot(abs);
    write(abs, content);
    markChanged(ctx, abs);
    ctx.notifyChanged([abs]);
  }

  private restore(abs: string, before: string, existed: boolean, tracked: boolean): void {
    const ctx = this.d.toolContext;
    if (!tracked && ctx.changes.get(abs)) { ctx.changes.revert(abs); ctx.state.filesChanged.delete(abs); }
    else {
      if (existed) write(abs, before); else fs.rmSync(abs, { force: true });
      ctx.changes.finalize(abs);
    }
    ctx.state.changeCount = (ctx.state.changeCount ?? 0) + 1;
    ctx.notifyChanged([abs]);
  }

  // ---- verification and repair --------------------------------------------------------------------------------

  private async checks(roots: string[], onlySafe: boolean): Promise<Check[]> {
    const out: Check[] = [];
    const { config, files, executor, toolContext } = this.d;
    for (const root of roots) {
      const build = detectBuildCommand(root, config.agent.buildCommand);
      const test = detectTestCommand(root, {}, config.agent.testCommand);
      // `node --check .` is not a real build, and Python syntax is already checked per file.
      const wanted = [
        build && build.runner !== 'node' && build.runner !== 'python' ? { kind: 'build' as const, tool: 'inspect_build_errors', command: build.command } : undefined,
        test ? { kind: 'tests' as const, tool: 'run_tests', command: test.command } : undefined,
      ];
      for (const w of wanted) {
        if (!w || (onlySafe && classifyCommand(w.command).risk !== 'safe')) continue;
        this.throwIfAborted();
        const id = `g${++this.seq}`;
        this.d.emit({ type: 'toolStart', id, name: w.tool, args: { command: w.command }, category: 'exec' });
        const ex = await executor.execute({ id, name: w.tool, arguments: path.resolve(root) === files.roots()[0] ? {} : { path: root } }, toolContext);
        this.toolCalls++;
        const data = ex.result.ok ? (ex.result.data as any) : undefined;
        const ok = !!data && data.exitCode === 0;
        this.d.emit({ type: 'toolEnd', id, name: w.tool, ok, summary: data ? `${w.tool} — ${data.summary}` : ex.summary, durationMs: ex.durationMs, truncated: ex.truncated });
        if (data) out.push({ kind: w.kind, command: w.command, ok, summary: data.summary, failed: data.failed, diagnostics: (data.diagnostics ?? []).map((x: any) => `${x.file}:${x.line}: ${x.message}`), tail: String(data.outputTail ?? '') });
      }
    }
    return out;
  }

  private async diagnostics(paths: string[]): Promise<DiagnosticItem[]> {
    const existing = paths.filter((p) => fs.existsSync(p));
    if (!this.d.diagnose || !existing.length) return [];
    try { return await this.d.diagnose(existing); } catch (e) { this.d.log.warn(`Editor diagnostics unavailable: ${errorMessage(e)}`); return []; }
  }

  private async verify(task: string, results: StepResult[], baseline: Check[], baselineDiagnostics: DiagnosticItem[]): Promise<Report> {
    const changed = results.filter((r) => r.ok).map((r) => r.step);
    if (!changed.length) return { summary: 'nothing was changed', problems: [] };
    const roots = [...new Set(changed.map((s) => this.d.files.resolve(s.abs).root))];
    let undo: { files: Map<string, string>; score: number; report: Report } | undefined;

    for (let round = 0; ; round++) {
      this.throwIfAborted();
      const checks = await this.checks(roots, false);
      const editor = (await this.diagnostics(changed.map((s) => s.abs)))
        .filter((d) => !baselineDiagnostics.some((b) => b.file === d.file && b.message === d.message))
        .map((d) => `${this.d.files.display(d.file)}:${d.line}: ${d.message}`);
      const { problems, preexisting } = newProblems(checks, baseline);
      const all = [...editor.slice(0, 8), ...problems];
      const score = editor.length + checks.reduce((n, c) => n + (c.ok ? 0 : c.kind === 'tests' ? c.failed || 1 : c.diagnostics.length || 1), 0);
      const parts = ['syntax ok', ...checks.map((c) => `${c.kind}: ${c.summary}`), ...(checks.length ? [] : ['no build or test command found']), ...(editor.length ? [`${editor.length} editor error(s)`] : []), ...preexisting];
      const report: Report = { summary: parts.join(' · '), problems: all };

      if (undo && score > undo.score) {
        for (const [abs, content] of undo.files) this.save(abs, content);
        return { ...undo.report, summary: `${undo.report.summary} · an attempted fix made things worse and was undone` };
      }
      if (!all.length || round >= REPAIR_ROUNDS || this.llmCalls >= this.cap) return report;
      this.status(`Verification found ${all.length} problem(s); fixing…`);
      const before = await this.repair(task, changed, all);
      if (!before) return report;
      undo = { files: before, score, report };
    }
  }

  /** One targeted fix across the implicated files. Returns their previous contents, or undefined if nothing was applied. */
  private async repair(task: string, changed: PlanStep[], problems: string[]): Promise<Map<string, string> | undefined> {
    const { files } = this.d;
    const text = problems.join('\n');
    const mentioned: string[] = [];
    for (const m of text.matchAll(MENTIONED_FILE)) {
      if (m[0].includes('node_modules')) continue;
      const abs = this.locate(m[0]);
      if (abs && !mentioned.includes(abs)) mentioned.push(abs);
    }
    // Tests are evidence, not something to edit, unless the plan itself wrote them.
    const editable = new Map<string, string>(changed.map((s) => [s.file, s.abs]));
    for (const abs of mentioned) if (!isTestPath(files.display(abs)) && editable.size < changed.length + 2) editable.set(files.display(abs), abs);
    const evidence = mentioned.filter((abs) => isTestPath(files.display(abs)) && ![...editable.values()].includes(abs)).slice(0, 1);

    const maxTokens = this.d.config.model.maxOutputTokens;
    const each = Math.floor((this.room(maxTokens) - Math.min(text.length, 3000) - 2500) / (editable.size + evidence.length));
    const show = (abs: string) => {
      const content = readTextFile(abs) ?? '';
      if (content.length <= each) return content;
      const line = Number(new RegExp(`${path.basename(abs).replace(/\./g, '\\.')}:(\\d+)`).exec(text)?.[1] ?? 0);
      return line ? content.split(/\r?\n/).slice(Math.max(0, line - 25), line + 25).join('\n') : relevantView(content, text, each);
    };
    const sections = [
      ...[...editable].map(([name, abs]) => `## ${name}\n${fenced(show(abs))}`),
      ...evidence.map((abs) => `## ${files.display(abs)} (test, read only)\n${fenced(show(abs))}`),
    ].join('\n\n');

    let feedback: string | undefined;
    for (let attempt = 1; attempt <= 2 && this.llmCalls < this.cap; attempt++) {
      const reply = await this.ask(EDITOR_SYSTEM, repairPrompt({ task, problems: clip(text, 3000), files: sections, feedback }), { temperature: 0.2 * attempt, maxTokens });
      const { blocks } = editBlocks(reply.text);
      const next = new Map<string, string>();
      const errors: string[] = blocks.length ? [] : ['No complete SEARCH/REPLACE block was found.'];
      for (const b of blocks) {
        const named = b.file ? [...editable].find(([name]) => name === b.file || path.basename(name) === path.basename(b.file!)) : undefined;
        const probe = b.search.split('\n').find((l) => l.trim())?.trim() ?? '';
        const abs = named?.[1] ?? (editable.size === 1 ? [...editable.values()][0] : [...editable.values()].find((p) => probe && (readTextFile(p) ?? '').includes(probe)));
        if (!abs) { errors.push(`Unknown file for a block${b.file ? ` (${b.file})` : ''}: only ${[...editable.keys()].join(', ')} may be edited.`); continue; }
        const current = next.get(abs) ?? readTextFile(abs) ?? '';
        const r = replaceBlock(current, b.search, b.replace, { fuzzy: true });
        if (!r.ok) errors.push(explainFailure(r, b.search));
        else if (elisionIn(b.replace, current)) errors.push('Write every line; do not abbreviate code with comments like "...".');
        else next.set(abs, r.content);
      }
      if (!errors.length && next.size) {
        const before = new Map([...next.keys()].map((abs) => [abs, readTextFile(abs) ?? ''] as const));
        const broken: string[] = [];
        for (const [abs, content] of next) {
          this.save(abs, content);
          broken.push(...(await syntaxErrors(abs, files.resolve(abs).root, this.d.signal)).map((e) => `${files.display(abs)} ${e}`));
        }
        if (!broken.length) return before;
        for (const [abs, content] of before) this.save(abs, content);
        errors.push(...broken);
      }
      feedback = errors.join('\n');
      this.d.log.info(`guided: repair attempt ${attempt} rejected: ${errors[0]?.split('\n')[0]}`);
    }
    return undefined;
  }

  /**
   * The workspace file a path in test or compiler output refers to. Printed paths may go through symlinks or be cut at
   * a space in a folder name, so shorter and shorter suffixes are tried. Build output is never a repair target.
   */
  private locate(mention: string): string | undefined {
    const parts = mention.split(/[\\/]+/);
    for (let i = 0; i === 0 || parts.length - i >= 2; i++) {
      try {
        const r = this.d.files.resolve(parts.slice(i).join('/'), { write: true });
        if (fs.statSync(r.abs).isFile()) return GENERATED.test(r.rel) ? undefined : r.abs;
      } catch { /* try a shorter suffix */ }
    }
    return undefined;
  }

  // ---- reporting --------------------------------------------------------------------------------------------

  private summary(plan: Plan, results: StepResult[], report: Report): string {
    const ok = results.filter((r) => r.ok).length;
    const head = ok === results.length ? (report.problems.length ? 'Changes made, but verification found problems.' : 'Done.') : ok ? `Partly done: ${ok} of ${results.length} steps.` : 'No changes were made.';
    const lines = [`**${head}**${plan.understanding ? ` ${plan.understanding}` : ''}`, ''];
    for (const r of results) lines.push(r.ok ? `- \`${r.step.file}\`${r.step.action === 'create' ? ' (new)' : ''}: ${r.step.change}` : `- \`${r.step.file}\`: **not changed** — ${r.reason}`);
    if (ok) lines.push('', `**Verification:** ${report.summary}`);
    for (const p of report.problems.slice(0, 3)) lines.push('', fenced(headTail(p, 600)));
    if (ok) lines.push('', 'Use **Review Changes** to see the diffs, or **Revert All** to undo.');
    return lines.join('\n');
  }

  private status(message: string): void { this.d.emit({ type: 'status', message }); }
  private throwIfAborted(): void { if (this.d.signal.aborted) throw new AssistantError('CANCELLED', 'Stopped'); }
  private outcome(handled: boolean, text: string, planRejected = false): GuidedOutcome { return { handled, text, planRejected, llmCalls: this.llmCalls, toolCalls: this.toolCalls }; }
}
