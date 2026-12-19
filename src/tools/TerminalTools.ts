import { runShell } from '../utils/ProcessUtils';
import { headTail } from './OutputLimiter';
import { fail, ok, Tool } from './ToolTypes';

export const executeTerminalCommand: Tool<{ command: string; cwd?: string; timeoutSeconds?: number }> = {
  category: 'exec',
  spec: {
    name: 'execute_terminal_command',
    description: 'Run a shell command in the workspace and return its output. Read-only/build/test commands run directly; anything else asks the user for approval.',
    parameters: { type: 'object', required: ['command'], properties: {
      command: { type: 'string', minLength: 1, description: 'Command line, e.g. "git status" or "npm run lint"' },
      cwd: { type: 'string', description: 'Working directory relative to the workspace root (default: root)' },
      timeoutSeconds: { type: 'integer', minimum: 1, maximum: 900, description: 'Override the default timeout' },
    } },
  },
  async run(a, ctx) {
    const auth = await ctx.approvals.authorize(a.command);
    if (!auth.allowed) return fail(`Command not run: ${auth.reason}.`, 'Choose a safer command or ask the user to run it.');
    const dir = ctx.files.resolve(a.cwd || '.');
    const timeoutMs = Math.min((a.timeoutSeconds ?? 0) * 1000 || ctx.config.agent.commandTimeoutMs, ctx.config.agent.commandTimeoutMs);
    const res = await runShell(a.command, { cwd: dir.abs, timeoutMs, signal: ctx.signal, maxOutputChars: 1_000_000 });
    const half = Math.floor(ctx.config.agent.maxToolOutputChars / 2);
    ctx.log.info(`command "${a.command.slice(0, 120)}" exit=${res.code} ${res.durationMs}ms`);
    if (res.spawnError) return fail(`Could not start command: ${res.spawnError}`);
    if (!auth.reason.startsWith('Read-only')) ctx.notifyChanged([dir.abs]);
    return ok({ command: a.command, cwd: dir.rel, exitCode: res.code, timedOut: res.timedOut, stdout: headTail(res.stdout, half), stderr: headTail(res.stderr, half), durationMs: res.durationMs, summary: `exit ${res.code}${res.timedOut ? ' (timed out)' : ''}` });
  },
};

export const terminalTools: Tool[] = [executeTerminalCommand];
