import { AgentExecutor, AgentEvent } from '../../src/agent/AgentExecutor';
import { ConversationManager } from '../../src/agent/ConversationManager';
import { makeHarness, Harness } from './toolCtx';
import { makeEnv } from './factory';
import { MockProvider } from './mockProvider';
import type { DeepPartial, AssistantConfig } from '../../src/config/Settings';
import type { ApprovalHandler, ApprovalRequest } from '../../src/security/CommandApprovalManager';

export interface AgentHarness {
  agent: AgentExecutor;
  h: Harness;
  provider: MockProvider;
  events: AgentEvent[];
  approvals: ApprovalRequest[];
  conversation: ConversationManager;
  run: (request: string) => ReturnType<AgentExecutor['run']>;
  env: ReturnType<typeof makeEnv>;
}

export async function makeAgentHarness(root: string, provider: MockProvider, o: { sqry?: boolean; approve?: (r: ApprovalRequest) => boolean; cfg?: DeepPartial<AssistantConfig> } = {}): Promise<AgentHarness> {
  const approvals: ApprovalRequest[] = [];
  const handler: ApprovalHandler = async (r) => { approvals.push(r); return o.approve ? o.approve(r) : true; };
  const h = await makeHarness([root], { sqry: o.sqry, approve: handler, cfg: o.cfg });
  const env = makeEnv({ ...(o.cfg ?? {}) });
  env.config.update({ sqry: h.config.get().sqry });
  env.providers.register('ollama', provider);
  const conversation = new ConversationManager();
  const agent = new AgentExecutor({
    providers: env.providers, registry: h.exec['registry'], executor: h.exec, config: h.config, log: h.ctx.log, files: h.ctx.files, sqry: h.sqry,
    approvals: h.approvals, changes: h.ctx.changes, conversation, trusted: () => true, notifyChanged: h.ctx.notifyChanged,
  });
  // keep the harness config and provider-manager config in sync
  const events: AgentEvent[] = [];
  return { agent, h, provider, events, approvals, conversation, env, run: (req) => agent.run(req, (e) => events.push(e)) };
}
