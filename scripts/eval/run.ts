/**
 * Run the real agent, with your real model, on feature tasks and count how many hidden tests pass.
 * Use it to compare models and settings instead of judging by feel:  npm run eval -- --runs 3
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentExecutor } from '../../src/agent/AgentExecutor';
import { ConversationManager } from '../../src/agent/ConversationManager';
import { ToolExecutor } from '../../src/agent/ToolExecutor';
import { DEFAULT_CONFIG, StaticConfigSource } from '../../src/config/Settings';
import type { LLMProvider } from '../../src/providers/LLMProvider';
import { ProviderManager } from '../../src/providers/ProviderManager';
import { CommandApprovalManager } from '../../src/security/CommandApprovalManager';
import { LocalModeGuard } from '../../src/security/LocalModeGuard';
import { SecretManager } from '../../src/security/SecretManager';
import { SqryManager } from '../../src/sqry/SqryManager';
import { ChangeTracker } from '../../src/tools/ChangeTracker';
import { createDefaultRegistry } from '../../src/tools';
import { WorkspaceFiles } from '../../src/tools/WorkspaceFiles';
import { Logger } from '../../src/utils/Logger';
import { Task, TASKS } from './tasks';

const args = process.argv.slice(2);
const option = (name: string, fallback: string) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] ? args[i + 1] : fallback; };
const flag = (name: string) => args.includes(`--${name}`);

const model = option('model', DEFAULT_CONFIG.ollama.model);
const strategy = option('strategy', 'auto') as 'auto' | 'guided' | 'loop';
const runs = Number(option('runs', '1'));
const only = option('task', '');
const sqryPath = option('sqry', process.env.SQRY_BIN ?? '');

async function runTask(task: Task) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `eval-${task.id}-`)));
  for (const [rel, content] of Object.entries(task.files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  const config = new StaticConfigSource({
    ollama: { model, endpoint: option('endpoint', DEFAULT_CONFIG.ollama.endpoint), think: option('think', 'off') as 'off' },
    agent: { strategy, commandTimeoutMs: 60_000 },
    sqry: { path: sqryPath },
    logging: { logPrompts: flag('verbose') },
  });
  const logger = new Logger();
  if (flag('verbose')) { logger.level = 'debug'; logger.logPrompts = true; logger.addSink({ append: (l) => console.log(l) }); }
  const log = logger.scope('eval');
  const guard = new LocalModeGuard(config, log);
  const secrets = new SecretManager({ get: async () => undefined, store: async () => {}, delete: async () => {} } as any);
  const providers = new ProviderManager({ config, guard, secrets, log }, config, log);
  const ollama = providers.ollama;
  const status = await ollama.checkStatus();
  if (!status.ok) throw new Error(status.message);

  const usage = { calls: 0, input: 0, output: 0 };
  const counted: LLMProvider = {
    id: 'ollama', displayName: ollama.displayName, isLocal: true, preferGuided: true,
    model: () => ollama.model(), checkStatus: (s) => ollama.checkStatus(s), supportsNativeTools: () => ollama.supportsNativeTools(),
    reasoningReserve: () => ollama.reasoningReserve(), modelAdvice: () => ollama.modelAdvice(),
    async *chat(messages, options) {
      usage.calls++;
      for await (const ev of ollama.chat(messages, options)) {
        if (ev.type === 'done') { usage.input += ev.usage?.inputTokens ?? 0; usage.output += ev.usage?.outputTokens ?? 0; }
        yield ev;
      }
    },
  };
  providers.register('ollama', counted);

  let sqry: SqryManager | undefined;
  if (sqryPath) {
    sqry = new SqryManager({ config, guard, log, storageDir: fs.mkdtempSync(path.join(os.tmpdir(), 'eval-sqry-')), isTrusted: () => true });
    await sqry.start([root], false);
    await sqry.queryReady(root, 30_000);
  }
  const registry = createDefaultRegistry();
  const agent = new AgentExecutor({
    providers, registry, executor: new ToolExecutor(registry), config, log, files: new WorkspaceFiles(() => [root]), sqry,
    // Plans are approved; commands that are not on the safe list are refused.
    approvals: new CommandApprovalManager(async (req) => req.kind === 'plan'),
    changes: new ChangeTracker(), conversation: new ConversationManager(), trusted: () => true, notifyChanged: () => {},
  });

  const started = Date.now();
  let error = '';
  const result = await agent.run(task.request, (e) => {
    if (e.type === 'error') error = e.message;
    if (flag('verbose') && (e.type === 'status' || e.type === 'toolEnd')) console.log(e);
  });
  const seconds = Math.round((Date.now() - started) / 1000);
  sqry?.dispose();

  const [command, ...rest] = task.check.command;
  fs.mkdirSync(path.dirname(path.join(root, task.check.file)), { recursive: true });
  fs.writeFileSync(path.join(root, task.check.file), task.check.code);
  let passed = false;
  let why = error;
  try { execFileSync(command, rest, { cwd: root, stdio: 'pipe', timeout: 60_000 }); passed = true; }
  catch (e: any) { why ||= String(e.stdout ?? e.message).split('\n').filter((l) => /not ok|Error|assert/i.test(l)).slice(0, 2).join(' | ').slice(0, 200); }
  if (flag('keep') || flag('verbose')) console.log(`  workspace: ${root}\n${result.text}`);
  else fs.rmSync(root, { recursive: true, force: true });
  return { passed, seconds, why, ...usage };
}

async function main() {
  const tasks = TASKS.filter((t) => !only || t.id === only);
  console.log(`model=${model} strategy=${strategy} runs=${runs} retrieval=${sqryPath ? 'sqry' : 'filesystem'}\n`);
  let passed = 0;
  let total = 0;
  for (const task of tasks) {
    for (let i = 0; i < runs; i++) {
      const r = await runTask(task);
      total++;
      if (r.passed) passed++;
      console.log(`${r.passed ? 'PASS' : 'FAIL'}  ${task.id.padEnd(14)} ${String(r.seconds).padStart(4)}s  ${r.calls} calls  in ${r.input}  out ${r.output}${r.passed ? '' : `  ${r.why}`}`);
    }
  }
  console.log(`\nPassed ${passed}/${total}`);
}

main().catch((e) => { console.error(e.message ?? e); process.exit(1); });
