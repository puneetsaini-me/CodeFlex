import path from 'node:path';
import type { ConfigSource } from '../config/Settings';
import { ContextBuilder, ContextPackage } from '../context/ContextBuilder';
import { analyzeQuery } from '../context/QueryAnalyzer';
import { TokenBudgetManager, estimateTokens } from '../context/TokenBudgetManager';
import { NativeToolsUnsupportedError } from '../providers/LLMProvider';
import type { ProviderManager } from '../providers/ProviderManager';
import type { CommandApprovalManager } from '../security/CommandApprovalManager';
import type { SqryManager } from '../sqry/SqryManager';
import type { ChangeTracker } from '../tools/ChangeTracker';
import { newRunState, ToolContext } from '../tools/ToolTypes';
import type { WorkspaceFiles } from '../tools/WorkspaceFiles';
import type { ChatMessage, ToolCall, ToolSpec } from '../types';
import { AssistantError, isAbort, toUserMessage } from '../utils/ErrorHandler';
import type { ScopedLogger } from '../utils/Logger';
import { AgentPlanner } from './AgentPlanner';
import type { ConversationManager } from './ConversationManager';
import { DiagnosticItem, GuidedImplementer } from './guided/GuidedImplementer';
import { NUDGE_FAILURES, NUDGE_FIX, NUDGE_STOP, NUDGE_VERIFY, PLAN_APPROVED, Phase, systemPrompt } from './Prompts';
import { renderForModel } from './ResultFormatter';
import { parseToolCalls } from './ToolCallParser';
import type { ExecutedTool, ToolExecutor } from './ToolExecutor';
import type { ToolRegistry } from './ToolRegistry';

export type AgentEvent =
  | { type: 'status'; message: string }
  | { type: 'context'; source: string; intent: string; tokens: number; files: Array<{ file: string; startLine: number; endLine: number; reason: string }>; notes: string[] }
  | { type: 'iteration'; n: number; max: number; phase: Phase; mode: 'native' | 'prompt' }
  | { type: 'text'; delta: string }
  | { type: 'plan'; text: string }
  | { type: 'planDecision'; approved: boolean }
  | { type: 'toolStart'; id: string; name: string; args: Record<string, unknown>; category: string }
  | { type: 'toolEnd'; id: string; name: string; ok: boolean; summary: string; durationMs: number; truncated: boolean }
  | { type: 'done'; text: string; changedFiles: string[]; iterations: number; toolCalls: number; cancelled: boolean; planRejected: boolean }
  | { type: 'error'; message: string };

export interface AgentResult {
  text: string;
  iterations: number;
  toolCalls: number;
  changedFiles: string[];
  cancelled: boolean;
  planRejected: boolean;
}

export interface AgentDeps {
  providers: ProviderManager;
  registry: ToolRegistry;
  executor: ToolExecutor;
  config: ConfigSource;
  log: ScopedLogger;
  files: WorkspaceFiles;
  sqry?: SqryManager;
  approvals: CommandApprovalManager;
  changes: ChangeTracker;
  conversation: ConversationManager;
  trusted: () => boolean;
  notifyChanged: (abs: string[]) => void;
  /** Errors from the editor's language services, used to verify changes (only available inside VS Code). */
  diagnose?: (absPaths: string[]) => Promise<DiagnosticItem[]>;
}

const MAX_CALLS_PER_TURN = 4;
/** When tool schemas would eat too much of a small context window, only the core tools are offered. */
const CORE_TOOLS = new Set(['read_file', 'search_files', 'list_files', 'search_symbols', 'find_definition', 'find_references', 'get_symbol_context', 'get_repository_structure', 'edit_file', 'create_file', 'run_tests', 'execute_terminal_command']);
/** A small model chooses far better from a short menu. */
const SMALL_READ_TOOLS = ['read_file', 'search_files', 'list_files', 'find_definition', 'find_references', 'get_symbol_context'];
const SMALL_ACT_TOOLS = [...SMALL_READ_TOOLS, 'edit_file', 'create_file', 'run_tests', 'inspect_build_errors', 'execute_terminal_command'];

export class AgentExecutor {
  private readonly planner = new AgentPlanner();
  private readonly budget = new TokenBudgetManager();
  private current: AbortController | undefined;

  constructor(private readonly d: AgentDeps) {}

  get running(): boolean { return !!this.current; }
  stop(): void { this.current?.abort(); }

  async run(request: string, onEvent: (e: AgentEvent) => void, externalSignal?: AbortSignal): Promise<AgentResult> {
    if (this.current) throw new AssistantError('INTERNAL', 'The agent is already running.', 'Stop it first or wait for it to finish.');
    const ac = new AbortController();
    this.current = ac;
    const onExternalAbort = () => ac.abort();
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
    try {
      return await this.runInner(request, onEvent, ac.signal);
    } finally {
      externalSignal?.removeEventListener('abort', onExternalAbort);
      this.current = undefined;
    }
  }

  private async runInner(request: string, emit: (e: AgentEvent) => void, signal: AbortSignal): Promise<AgentResult> {
    const { log, config, providers } = this.d;
    const cfg = () => config.get();
    const state = newRunState();
    const result: AgentResult = { text: '', iterations: 0, toolCalls: 0, changedFiles: [], cancelled: false, planRejected: false };
    const finish = (text: string): AgentResult => {
      result.text = text;
      result.changedFiles = [...state.filesChanged].map((abs) => this.d.files.display(abs));
      emit({ type: 'done', text, changedFiles: result.changedFiles, iterations: result.iterations, toolCalls: result.toolCalls, cancelled: result.cancelled, planRejected: result.planRejected });
      if (text.trim()) this.d.conversation.add(request, text, result.changedFiles);
      return result;
    };

    try {
      const provider = providers.active(); // throws LOCAL_MODE_BLOCKED for cloud providers in local mode
      log.info(`Agent run started (provider=${provider.id}, model=${provider.model()})`);
      const advice = provider.modelAdvice?.();
      if (advice) { log.warn(advice); emit({ type: 'status', message: advice }); }
      const small = !!provider.preferGuided;
      // A bare "yes" answers the previous reply: carry on with that request instead of searching for "yes".
      const previous = this.d.conversation.all().at(-1);
      const agreed = !!previous && /^\W*(yes|yeah|yep|sure|ok|okay|please do)(\s+please)?\W*$/i.test(request);
      const analysis = analyzeQuery(agreed ? previous!.user : request);
      const task = analysis.raw; // without a /code or /ask prefix

      // ---- 1. context --------------------------------------------------------------------------------------
      emit({ type: 'status', message: 'Retrieving relevant code…' });
      const builder = new ContextBuilder({ files: this.d.files, sqry: this.d.sqry, config: cfg(), log, signal });
      const pkg: ContextPackage = await builder.build(task, cfg().context.maxTokens, analysis);
      emit({ type: 'context', source: pkg.source, intent: pkg.intent, tokens: pkg.tokens, files: pkg.snippets.map((s) => ({ file: s.file, startLine: s.startLine, endLine: s.endLine, reason: s.reason })), notes: pkg.notes });
      log.info(`Context: intent=${pkg.intent} source=${pkg.source} snippets=${pkg.snippets.length} tokens=${pkg.tokens}`);

      const toolContext = (): ToolContext => ({
        files: this.d.files, sqry: this.d.sqry, config: cfg(), log, signal, approvals: this.d.approvals, changes: this.d.changes, state,
        notifyChanged: this.d.notifyChanged, trusted: this.d.trusted,
      });

      // ---- 2. guided implementation: the harness drives, the model fills in --------------------------------
      const strategy = cfg().agent.strategy;
      if (analysis.wantsEdit && this.d.trusted() && (strategy === 'guided' || (strategy === 'auto' && small))) {
        const guided = new GuidedImplementer({
          provider, config: cfg(), files: this.d.files, log, approvals: this.d.approvals, executor: this.d.executor,
          toolContext: toolContext(), emit, signal, diagnose: this.d.diagnose,
        });
        const outcome = await guided.run(task, analysis, pkg, this.d.conversation.all());
        result.iterations = outcome.llmCalls;
        result.toolCalls = outcome.toolCalls;
        if (outcome.handled) { result.planRejected = outcome.planRejected; return finish(outcome.text); }
        log.warn('Guided mode could not get a usable plan; falling back to the tool loop.');
        emit({ type: 'status', message: 'Could not build a reliable plan — continuing step by step with tools.' });
      }

      // ---- 3. tool loop: mode + messages -------------------------------------------------------------------
      let mode: 'native' | 'prompt' = (await provider.supportsNativeTools().catch(() => false)) ? 'native' : 'prompt';
      const intent = pkg.intent;
      const readOnly = this.planner.isReadOnly(intent);
      let phase: Phase = !readOnly && this.planner.needsPlanPhase(intent) ? 'plan' : 'act';
      let planApproved = !cfg().agent.requirePlanApproval;
      let planDeclined = false;
      const rootNames = this.d.files.roots().map((r) => path.basename(r));
      const ctxWindow = provider.isLocal ? cfg().model.contextSize : Math.max(cfg().model.contextSize, 32_000);

      const conv: ChatMessage[] = [
        ...this.d.conversation.history(Math.floor(ctxWindow * 0.15)),
        { role: 'user', content: `${task}\n\n${pkg.text}`, pinned: true },
      ];
      const current = conv[conv.length - 1];

      const specsFor = (): ToolSpec[] => {
        const cats = phase === 'plan' ? (['read'] as const) : readOnly ? (['read', 'exec'] as const) : (['read', 'write', 'exec'] as const);
        let specs = this.d.registry.specs([...cats]);
        if (small) {
          const offered = new Set(phase === 'plan' || readOnly ? SMALL_READ_TOOLS : SMALL_ACT_TOOLS);
          if (intent === 'architecture') offered.add('get_repository_structure');
          specs = specs.filter((s) => offered.has(s.name));
        } else if (estimateTokens(JSON.stringify(specs)) > ctxWindow * 0.3) specs = specs.filter((s) => CORE_TOOLS.has(s.name));
        return specs;
      };

      const toWire = (sys: string): ChatMessage[] => {
        const wire: ChatMessage[] = [{ role: 'system', content: sys }];
        for (const m of conv) {
          if (mode === 'native') { wire.push(m); continue; }
          if (m.role === 'assistant' && m.toolCalls?.length) {
            const blocks = m.toolCalls.map((c) => `<tool_call>\n${JSON.stringify({ name: c.name, arguments: c.arguments })}\n</tool_call>`).join('\n');
            wire.push({ role: 'assistant', content: m.content.includes('<tool_call>') ? m.content : `${m.content}\n${blocks}`.trim() });
          } else if (m.role === 'tool') wire.push({ role: 'user', content: `<tool_response name="${m.name}">\n${m.content}\n</tool_response>` });
          else wire.push(m);
        }
        return wire;
      };

      // ---- 4. loop ------------------------------------------------------------------------------------------
      const maxIter = cfg().agent.maxIterations;
      const seen = new Map<string, number>();
      let verifyNudges = 0; let failStreak = 0; let failureNudged = false; let toolsDisabled = false; let stopNudged = false;
      let planPhaseIters = 0;
      let cutOffNudged = false; let emptyNudged = false;

      while (result.iterations < maxIter) {
        if (signal.aborted) throw new AssistantError('CANCELLED', 'Stopped');
        result.iterations++;
        emit({ type: 'iteration', n: result.iterations, max: maxIter, phase, mode });
        const specs = specsFor();
        const sys = systemPrompt({ mode, specs, phase, rootNames, readOnlyIntent: readOnly, localMode: this.d.providers.active().isLocal, small });
        const toolOverhead = mode === 'native' && !toolsDisabled ? estimateTokens(JSON.stringify(specs)) : 0;
        // Small models: keep a margin, because code often costs more tokens than the estimate and Ollama truncates silently.
        const inputBudget = Math.floor((ctxWindow - cfg().model.maxOutputTokens - (provider.reasoningReserve?.() ?? 0)) * (small ? 0.9 : 1)) - toolOverhead - estimateTokens(sys);
        const wire = toWire(sys);
        const system = wire.shift()!;
        const fitted = [system, ...this.budget.fit(wire, Math.max(1000, inputBudget))];

        let text = '';
        const calls: ToolCall[] = [];
        let streamed = '';
        let cutOff = false;
        try {
          for await (const ev of provider.chat(fitted, { tools: mode === 'native' && !toolsDisabled ? specs : undefined, signal, temperature: cfg().model.temperature, maxTokens: cfg().model.maxOutputTokens, contextSize: cfg().model.contextSize })) {
            if (ev.type === 'text') {
              text += ev.text;
              if (mode === 'native' && !text.includes('<tool_call')) { streamed += ev.text; emit({ type: 'text', delta: ev.text }); }
            } else if (ev.type === 'toolCall') calls.push(ev.call);
            else if (ev.type === 'done') cutOff = ev.stopReason === 'length';
          }
        } catch (e) {
          if (e instanceof NativeToolsUnsupportedError) {
            log.warn('Model has no native tool support; switching to prompt-based tool calls.');
            emit({ type: 'status', message: 'Model has no native tool calling — using structured text tool calls.' });
            mode = 'prompt'; result.iterations--; continue;
          }
          throw e;
        }

        // Safety net / fallback: tool calls written as text.
        const parsed = parseToolCalls(text, (n) => !!this.d.registry.get(n) || !!this.d.registry.resolveName(n));
        if (!calls.length && parsed.calls.length && !toolsDisabled) {
          parsed.calls.forEach((c, i) => calls.push({ id: `txt_${result.iterations}_${i}`, name: c.name, arguments: c.arguments }));
        }
        const cleanText = parsed.text;
        if (mode === 'prompt' && cleanText) { emit({ type: 'text', delta: cleanText }); streamed = cleanText; }
        else if (mode === 'native' && !streamed && cleanText) emit({ type: 'text', delta: cleanText });
        log.debug(`iteration ${result.iterations}: text=${cleanText.length} chars, calls=${calls.map((c) => c.name).join(',') || '-'}`);

        // Malformed tool-call text: tell the model exactly what was wrong instead of dropping it.
        if (!calls.length && parsed.problems.length && mode === 'prompt') {
          conv.push({ role: 'assistant', content: text }, { role: 'user', content: `${parsed.problems[0]} Reply with a valid <tool_call> JSON block, or answer in plain text.` });
          continue;
        }

        // A reply that stopped at the output limit, or said nothing, is not an answer.
        if (!calls.length && cutOff && !cutOffNudged && result.iterations < maxIter) {
          cutOffNudged = true;
          conv.push({ role: 'assistant', content: cleanText.slice(0, 600) }, { role: 'user', content: 'Your reply was cut off by the length limit. Make one tool call, or answer briefly.' });
          continue;
        }
        if (!calls.length && !cleanText && small && !emptyNudged && result.iterations < maxIter) {
          emptyNudged = true;
          conv.push({ role: 'user', content: 'Your reply was empty. Make the next tool call, or give your answer.' });
          continue;
        }

        // ---- no tool calls: planning result / verification gate / final answer ---------------------------
        if (!calls.length) {
          if (phase === 'plan') {
            planPhaseIters++;
            const plan = this.planner.formatPlan(cleanText);
            if (!this.planner.looksLikePlan(plan) && planPhaseIters < 2 && result.iterations < maxIter) {
              conv.push({ role: 'assistant', content: cleanText }, { role: 'user', content: 'Please give the plan now in the requested format (## Plan with numbered steps, ## Files, ## Tests), without tool calls.' });
              continue;
            }
            emit({ type: 'plan', text: plan });
            let approved = true;
            if (cfg().agent.requirePlanApproval) approved = await this.d.approvals.authorizePlan(plan);
            emit({ type: 'planDecision', approved });
            if (!approved) { result.planRejected = true; return finish(`${plan}\n\nPlan not approved — no files were changed. Tell me what to adjust and I will revise it.`); }
            planApproved = true; phase = 'act';
            // Keep the approved plan inside the pinned request so trimming can never lose it.
            current.content = `${task}\n\n## Approved plan\n${plan}\n\n${pkg.text}`;
            conv.push({ role: 'assistant', content: cleanText }, { role: 'user', content: PLAN_APPROVED });
            continue;
          }
          if (state.filesChanged.size > 0 && verifyNudges < 2 && result.iterations < maxIter) {
            const failed = (state.lastTest && (state.lastTest.exitCode !== 0 || (state.lastTest.failed ?? 0) > 0)) || (state.lastBuild && state.lastBuild.exitCode !== 0);
            if (!state.verifiedSinceChange) { verifyNudges++; conv.push({ role: 'assistant', content: cleanText }, { role: 'user', content: NUDGE_VERIFY }); continue; }
            if (failed) { verifyNudges++; conv.push({ role: 'assistant', content: cleanText }, { role: 'user', content: NUDGE_FIX }); continue; }
          }
          return finish(cleanText || this.fallbackSummary(state, result));
        }

        // ---- tool calls ---------------------------------------------------------------------------------
        const batch = calls.slice(0, MAX_CALLS_PER_TURN);
        conv.push({ role: 'assistant', content: cleanText, toolCalls: batch });
        const baseCtx = toolContext();
        for (const call of batch) {
          if (signal.aborted) throw new AssistantError('CANCELLED', 'Stopped');
          const tool = this.d.registry.get(this.d.registry.resolveName(call.name) ?? call.name);
          const category = tool?.category ?? 'read';
          emit({ type: 'toolStart', id: call.id, name: tool?.spec.name ?? call.name, args: call.arguments, category });
          result.toolCalls++;

          let ex: ExecutedTool;
          const sig = `${call.name}:${stableJson(call.arguments)}:${category === 'read' ? state.changeCount : 'x'}`;
          const n = (seen.get(sig) ?? 0) + 1; seen.set(sig, n);

          if (category === 'write' && !planApproved && !planDeclined) {
            const desc = cleanText.trim() || `${call.name} ${JSON.stringify(call.arguments).slice(0, 300)}`;
            emit({ type: 'plan', text: desc });
            const ok = await this.d.approvals.authorizePlan(desc);
            emit({ type: 'planDecision', approved: ok });
            if (ok) planApproved = true; else planDeclined = true;
          }
          if (category === 'write' && planDeclined) {
            ex = this.synthetic(call, false, 'The user declined to allow changes. Do not modify files; explain what you would change instead.');
          } else if (category === 'read' && n >= 2) {
            ex = this.synthetic(call, false, 'Duplicate call: you already made this exact call and have its result above. Use it, or try a different approach.');
            if (n >= 3 && !stopNudged) { stopNudged = true; toolsDisabled = true; }
          } else {
            ex = await this.d.executor.execute(call, baseCtx);
          }
          emit({ type: 'toolEnd', id: call.id, name: ex.call.name, ok: ex.result.ok, summary: ex.summary, durationMs: ex.durationMs, truncated: ex.truncated });
          conv.push({ role: 'tool', content: small ? renderForModel(ex.call.name, ex.result, cfg().agent.maxToolOutputChars) : ex.content, toolCallId: call.id, name: ex.call.name });
          failStreak = ex.result.ok ? 0 : failStreak + 1;
          // After a failed edit the model is told to re-read the file: do not reject that as a duplicate.
          if (category === 'write' && !ex.result.ok) for (const k of [...seen.keys()]) if (k.startsWith('read_file:')) seen.delete(k);
        }
        if (calls.length > MAX_CALLS_PER_TURN) conv.push({ role: 'user', content: `Only the first ${MAX_CALLS_PER_TURN} tool calls were executed; request the rest in the next step if still needed.` });
        if (failStreak >= 4 && !failureNudged) { failureNudged = true; conv.push({ role: 'user', content: NUDGE_FAILURES }); }
        if (toolsDisabled && stopNudged) conv.push({ role: 'user', content: NUDGE_STOP });
        if (planDeclined && !result.planRejected) {
          // fall through: let the model explain; further writes keep being refused
        }
      }

      // iteration budget exhausted → one last tool-free turn that summarises
      log.warn('Iteration limit reached; requesting a final summary.');
      conv.push({ role: 'user', content: 'Step limit reached. Without calling tools, summarise what you did, what is verified, and what remains.' });
      let finalText = '';
      const sys = systemPrompt({ mode: 'native', specs: [], phase: 'act', rootNames, readOnlyIntent: true, localMode: provider.isLocal });
      for await (const ev of provider.chat([{ role: 'system', content: sys }, ...this.budget.fit(conv.map((m) => (m.role === 'tool' ? { role: 'user' as const, content: m.content.slice(0, 600) } : { ...m, toolCalls: undefined })), ctxWindow - cfg().model.maxOutputTokens - 600)], { signal, temperature: cfg().model.temperature, maxTokens: cfg().model.maxOutputTokens, contextSize: cfg().model.contextSize })) {
        if (ev.type === 'text') { finalText += ev.text; emit({ type: 'text', delta: ev.text }); }
      }
      return finish(parseToolCalls(finalText, () => false).text || this.fallbackSummary(state, result));
    } catch (e) {
      if (isAbort(e) || signal.aborted) {
        result.cancelled = true;
        log.info('Agent run cancelled');
        return finish('Stopped.');
      }
      log.error('Agent run failed', e);
      emit({ type: 'error', message: toUserMessage(e) });
      result.text = toUserMessage(e);
      result.changedFiles = [...state.filesChanged].map((abs) => this.d.files.display(abs));
      return result;
    }
  }

  private synthetic(call: ToolCall, ok: boolean, message: string): ExecutedTool {
    const result = { ok, error: message } as any;
    return { call, result, content: JSON.stringify({ ok, error: message }), durationMs: 0, summary: `${call.name} — ${message.slice(0, 80)}`, truncated: false };
  }

  private fallbackSummary(state: ReturnType<typeof newRunState>, r: AgentResult): string {
    const files = [...state.filesChanged].map((f) => this.d.files.display(f));
    const test = state.lastTest ? ` Tests: ${state.lastTest.exitCode === 0 ? 'passed' : 'FAILED'}${state.lastTest.passed !== undefined ? ` (${state.lastTest.passed} passed${state.lastTest.failed ? `, ${state.lastTest.failed} failed` : ''})` : ''}.` : '';
    return files.length ? `Changed ${files.join(', ')}.${test}` : `Finished after ${r.iterations} step(s).`;
  }
}

function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stableJson((v as any)[k])}`).join(',')}}`;
  return JSON.stringify(v);
}
