import { runShell } from '../utils/ProcessUtils';
import { headTail } from './OutputLimiter';
import { detectBuildCommand, detectTestCommand, parseDiagnostics, parseTestOutput } from './ProjectDetect';
import { fail, ok, Tool } from './ToolTypes';

export const runTests: Tool<{ filter?: string; files?: string[]; path?: string }> = {
  category: 'exec',
  spec: {
    name: 'run_tests',
    description: 'Run the project\'s test suite (auto-detected: npm/jest/vitest/mocha/node:test, pytest, go, cargo, maven, gradle, dotnet) and return a pass/fail summary with failure excerpts.',
    parameters: { type: 'object', properties: {
      files: { type: 'array', items: { type: 'string' }, description: 'Test files to run (relative paths). Omit to run everything.' },
      filter: { type: 'string', description: 'Run only tests whose name matches this text' },
      path: { type: 'string', description: 'Project directory if different from the workspace root' },
    } },
  },
  async run(a, ctx) {
    const dir = ctx.files.resolve(a.path || '.');
    const det = detectTestCommand(dir.abs, { filter: a.filter, files: a.files }, ctx.config.agent.testCommand);
    if (!det) return fail('Could not detect how to run tests in this project.', 'Set "localAI.agent.testCommand" in settings, or use execute_terminal_command.');
    const auth = await ctx.approvals.authorize(det.command);
    if (!auth.allowed) return fail(`Test command not run: ${auth.reason}.`);
    const res = await runShell(det.command, { cwd: dir.abs, timeoutMs: ctx.config.agent.commandTimeoutMs, signal: ctx.signal, maxOutputChars: 2_000_000 });
    if (res.spawnError) return fail(`Could not start tests: ${res.spawnError}`);
    const output = `${res.stdout}\n${res.stderr}`;
    const parsed = parseTestOutput(output, res.timedOut ? null : res.code);
    ctx.state.verifiedSinceChange = true;
    ctx.state.lastTest = { command: det.command, exitCode: res.code, passed: parsed.passed, failed: parsed.failed };
    ctx.log.info(`run_tests "${det.command}" exit=${res.code} ${parsed.summary}`);
    return ok({
      command: det.command, runner: det.runner, exitCode: res.code, timedOut: res.timedOut,
      passed: parsed.passed, failed: parsed.failed, summary: res.timedOut ? 'TIMED OUT' : parsed.summary,
      failures: parsed.failures, outputTail: headTail(output.trim(), Math.floor(ctx.config.agent.maxToolOutputChars * 0.6)),
    });
  },
};

export const inspectBuildErrors: Tool<{ path?: string }> = {
  category: 'exec',
  spec: {
    name: 'inspect_build_errors',
    description: 'Run the project\'s build / type-check (tsc, cargo check, go build, maven, gradle, python compileall…) and return structured compiler diagnostics with file and line.',
    parameters: { type: 'object', properties: { path: { type: 'string', description: 'Project directory if different from the workspace root' } } },
  },
  async run(a, ctx) {
    const dir = ctx.files.resolve(a.path || '.');
    const det = detectBuildCommand(dir.abs, ctx.config.agent.buildCommand);
    if (!det) return fail('Could not detect a build command.', 'Set "localAI.agent.buildCommand" in settings.');
    const auth = await ctx.approvals.authorize(det.command);
    if (!auth.allowed) return fail(`Build command not run: ${auth.reason}.`);
    const res = await runShell(det.command, { cwd: dir.abs, timeoutMs: ctx.config.agent.commandTimeoutMs, signal: ctx.signal, maxOutputChars: 2_000_000 });
    if (res.spawnError) return fail(`Could not start build: ${res.spawnError}`);
    const output = `${res.stdout}\n${res.stderr}`;
    const diagnostics = parseDiagnostics(output).filter((d) => d.severity.startsWith('error') || res.code !== 0);
    ctx.state.verifiedSinceChange = true;
    ctx.state.lastBuild = { command: det.command, exitCode: res.code, errors: diagnostics.filter((d) => d.severity.startsWith('error')).length };
    return ok({
      command: det.command, runner: det.runner, exitCode: res.code, timedOut: res.timedOut,
      summary: res.code === 0 ? 'BUILD OK' : `BUILD FAILED · ${diagnostics.length} diagnostic(s)`,
      diagnostics, outputTail: res.code === 0 ? '' : headTail(output.trim(), Math.floor(ctx.config.agent.maxToolOutputChars * 0.5)),
    });
  },
};

export const testingTools: Tool[] = [runTests, inspectBuildErrors];
