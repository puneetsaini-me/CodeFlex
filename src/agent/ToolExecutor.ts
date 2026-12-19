import type { ToolCall } from '../types';
import { AssistantError, errorMessage, isAbort } from '../utils/ErrorHandler';
import { validateArgs } from '../utils/Schema';
import { boundJson } from '../tools/OutputLimiter';
import type { Tool, ToolContext, ToolResult } from '../tools/ToolTypes';
import type { ToolRegistry } from './ToolRegistry';

export interface ExecutedTool {
  call: ToolCall;
  result: ToolResult;
  /** JSON string handed back to the model (bounded). */
  content: string;
  durationMs: number;
  /** One-line description for the UI. */
  summary: string;
  truncated: boolean;
}

/**
 * Runs one tool call: identify tool → validate arguments → enforce trust → execute with timeout and
 * cancellation → bound the output → return a structured JSON result. Never throws (except cancellation).
 */
export class ToolExecutor {
  constructor(private readonly registry: ToolRegistry) {}

  async execute(call: ToolCall, ctx: ToolContext): Promise<ExecutedTool> {
    const started = Date.now();
    const finish = (result: ToolResult, summary?: string): ExecutedTool => {
      const max = ctx.config.agent.maxToolOutputChars;
      const payload = result.ok ? { ok: true, data: result.data } : { ok: false, error: result.error, hint: result.hint, details: result.details };
      const { json, truncated } = boundJson(payload, max);
      return { call, result, content: json, durationMs: Date.now() - started, summary: summary ?? summarize(call, result), truncated };
    };

    const name = this.registry.get(call.name) ? call.name : this.registry.resolveName(call.name);
    const tool = name ? this.registry.get(name) : undefined;
    if (!tool) {
      return finish({ ok: false, error: `Unknown tool "${call.name}".`, hint: `Available tools: ${this.registry.names().join(', ')}` });
    }
    const effective: ToolCall = { ...call, name: tool.spec.name };

    const v = validateArgs(tool.spec.parameters, call.arguments);
    if (!v.ok) {
      return finish({ ok: false, error: `Invalid arguments for ${tool.spec.name}: ${v.errors.join('; ')}`, hint: 'Fix the arguments and call the tool again.', details: { expected: tool.spec.parameters } });
    }
    if ((tool.category === 'write' || tool.category === 'exec') && !ctx.trusted()) {
      return finish({ ok: false, error: `${tool.spec.name} is disabled because this workspace is not trusted.`, hint: 'Trust the workspace to allow edits and commands.' });
    }

    const isExec = tool.category === 'exec';
    // Exec tools enforce commandTimeoutMs themselves (and report timedOut); the executor adds a grace period as a backstop.
    const timeoutMs = isExec ? ctx.config.agent.commandTimeoutMs + 5000 : ctx.config.agent.toolTimeoutMs;
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    ctx.signal?.addEventListener('abort', onAbort, { once: true });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<ToolResult>((resolve) => {
      timer = setTimeout(() => { ac.abort(); resolve({ ok: false, error: `${tool.spec.name} timed out after ${Math.round(timeoutMs / 1000)}s.`, hint: 'Narrow the request or use a more specific query.' }); }, timeoutMs);
    });
    try {
      if (ctx.signal?.aborted) throw new AssistantError('CANCELLED', 'Cancelled');
      const result = await Promise.race([this.safeRun(tool, v.value, { ...ctx, signal: ac.signal }), timeout]);
      return finish(result, summarize(effective, result));
    } finally {
      if (timer) clearTimeout(timer);
      ctx.signal?.removeEventListener('abort', onAbort);
    }
  }

  private async safeRun(tool: Tool, args: unknown, ctx: ToolContext): Promise<ToolResult> {
    try {
      return await tool.run(args, ctx);
    } catch (e) {
      if (isAbort(e) && ctx.signal?.aborted) return { ok: false, error: 'Cancelled.' };
      if (e instanceof AssistantError) return { ok: false, error: e.message, hint: e.hint };
      ctx.log.error(`Tool ${tool.spec.name} crashed`, e);
      return { ok: false, error: `${tool.spec.name} failed: ${errorMessage(e)}` };
    }
  }
}

function summarize(call: ToolCall, r: ToolResult): string {
  const a = call.arguments as Record<string, unknown>;
  const target = String(a.path ?? a.symbol ?? a.query ?? a.pattern ?? a.command ?? a.file ?? '').slice(0, 80);
  if (!r.ok) return `${call.name}${target ? ' ' + target : ''} — ${r.error.slice(0, 100)}`;
  const d = r.data as any;
  const note = d?.summary ?? (Array.isArray(d?.symbols) ? `${d.symbols.length} symbols` : Array.isArray(d?.matches) ? `${d.matches.length} matches` : Array.isArray(d?.entries) ? `${d.entries.length} entries` : '');
  return `${call.name}${target ? ' ' + target : ''}${note ? ' — ' + note : ''}`;
}
