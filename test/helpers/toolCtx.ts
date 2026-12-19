import { StaticConfigSource, DeepPartial, AssistantConfig } from '../../src/config/Settings';
import { Logger } from '../../src/utils/Logger';
import { LocalModeGuard } from '../../src/security/LocalModeGuard';
import { CommandApprovalManager, ApprovalHandler } from '../../src/security/CommandApprovalManager';
import { ChangeTracker } from '../../src/tools/ChangeTracker';
import { WorkspaceFiles } from '../../src/tools/WorkspaceFiles';
import { newRunState, ToolContext } from '../../src/tools/ToolTypes';
import { SqryManager } from '../../src/sqry/SqryManager';
import { MemoryStateStore } from '../../src/indexing/StateStore';
import { ToolExecutor } from '../../src/agent/ToolExecutor';
import { createDefaultRegistry } from '../../src/tools';
import { SQRY_BIN, tmpDir } from './fixtureRepo';
import type { ToolCall } from '../../src/types';

export interface Harness {
  ctx: ToolContext;
  exec: ToolExecutor;
  call: (name: string, args: Record<string, unknown>) => Promise<{ ok: boolean; data: any; error?: string; hint?: string; raw: string }>;
  changed: string[];
  approvals: CommandApprovalManager;
  logger: Logger;
  sqry?: SqryManager;
  config: StaticConfigSource;
  dispose(): void;
}

export async function makeHarness(roots: string[], o: { sqry?: boolean; approve?: ApprovalHandler; cfg?: DeepPartial<AssistantConfig>; trusted?: boolean } = {}): Promise<Harness> {
  const config = new StaticConfigSource({ sqry: { path: SQRY_BIN ?? '' }, index: { debounceMs: 60, minUpdateIntervalMs: 0 }, ...o.cfg });
  const logger = new Logger();
  const log = logger.scope('tools');
  let sqry: SqryManager | undefined;
  if (o.sqry) {
    sqry = new SqryManager({ config, guard: new LocalModeGuard(config, log), log, storageDir: tmpDir('lai-store-'), stateStore: new MemoryStateStore() });
    await sqry.start(roots, false);
  }
  const approvals = new CommandApprovalManager(o.approve);
  const changed: string[] = [];
  const ctx: ToolContext = {
    files: new WorkspaceFiles(() => roots), sqry, config: config.get(), log, approvals, changes: new ChangeTracker(), state: newRunState(),
    notifyChanged: (p) => { changed.push(...p); for (const abs of p) { const r = sqry?.rootFor(abs); if (r) sqry!.lifecycle.requestUpdate(r); } },
    trusted: () => o.trusted ?? true,
  };
  const exec = new ToolExecutor(createDefaultRegistry());
  let n = 0;
  const call: Harness['call'] = async (name, args) => {
    ctx.config = config.get();
    const c: ToolCall = { id: `t${++n}`, name, arguments: args };
    const r = await exec.execute(c, ctx);
    const parsed = JSON.parse(r.content);
    return { ok: parsed.ok, data: parsed.data, error: parsed.error, hint: parsed.hint, raw: r.content };
  };
  return { ctx, exec, call, changed, approvals, logger, sqry, config, dispose: () => sqry?.dispose() };
}
