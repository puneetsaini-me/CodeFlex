/** A scripted stand-in for a small local model, wired into the real agent, tools and approval flow. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentEvent, AgentExecutor } from '../../../src/agent/AgentExecutor';
import { ConversationManager } from '../../../src/agent/ConversationManager';
import { ToolExecutor } from '../../../src/agent/ToolExecutor';
import { DeepPartial, AssistantConfig, StaticConfigSource } from '../../../src/config/Settings';
import type { LLMProvider } from '../../../src/providers/LLMProvider';
import { ProviderManager } from '../../../src/providers/ProviderManager';
import { CommandApprovalManager } from '../../../src/security/CommandApprovalManager';
import { LocalModeGuard } from '../../../src/security/LocalModeGuard';
import { SecretManager } from '../../../src/security/SecretManager';
import { ChangeTracker } from '../../../src/tools/ChangeTracker';
import { createDefaultRegistry } from '../../../src/tools';
import { WorkspaceFiles } from '../../../src/tools/WorkspaceFiles';
import type { ChatMessage, GenerationOptions, ToolCall } from '../../../src/types';
import { Logger } from '../../../src/utils/Logger';

export interface Call { system: string; user: string; messages: ChatMessage[]; options: GenerationOptions; n: number }
export type Reply = string | { text?: string; calls?: ToolCall[]; truncated?: boolean };

export function project(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guided-'));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return root;
}

export const read = (root: string, rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

export function agent(o: { root: string; model: (c: Call) => Reply; approve?: boolean; config?: DeepPartial<AssistantConfig> }) {
  const calls: Call[] = [];
  const events: AgentEvent[] = [];
  const config = new StaticConfigSource(o.config ?? {});
  const log = new Logger().scope('test');
  const guard = new LocalModeGuard(config, log);
  const secrets = new SecretManager({ get: async () => undefined, store: async () => {}, delete: async () => {} } as any);
  const providers = new ProviderManager({ config, guard, secrets, log }, config, log);
  const model: LLMProvider = {
    id: 'ollama', displayName: 'Scripted', isLocal: true, preferGuided: true,
    model: () => 'scripted',
    checkStatus: async () => ({ provider: 'ollama', ok: true, model: 'scripted', message: 'ok' }),
    supportsNativeTools: async () => true,
    async *chat(messages: ChatMessage[], options: GenerationOptions = {}) {
      const call: Call = { system: messages[0].content, user: messages[messages.length - 1].content, messages, options, n: calls.length + 1 };
      calls.push(call);
      const r = o.model(call);
      const reply = typeof r === 'string' ? { text: r } : r;
      if (reply.text) yield { type: 'text' as const, text: reply.text };
      for (const c of reply.calls ?? []) yield { type: 'toolCall' as const, call: c };
      yield { type: 'done' as const, stopReason: reply.truncated ? 'length' : 'stop' };
    },
  };
  providers.register('ollama', model);
  const registry = createDefaultRegistry();
  const changes = new ChangeTracker();
  const approvals = new CommandApprovalManager(async () => o.approve ?? true);
  const executor = new AgentExecutor({
    providers, registry, executor: new ToolExecutor(registry), config, log, files: new WorkspaceFiles(() => [o.root]), approvals, changes,
    conversation: new ConversationManager(), trusted: () => true, notifyChanged: () => {},
  });
  return { calls, events, changes, run: (request: string) => executor.run(request, (e) => events.push(e)) };
}

/** The file a guided edit prompt is about. */
export const target = (c: Call) => /# Your change to (\S+)/.exec(c.user)?.[1];
export const block = (code: string, lang = 'js') => `\`\`\`${lang}\n${code.replace(/\n$/, '')}\n\`\`\``;
export const replace = (search: string, replacement: string, file?: string) => `${file ? `File: ${file}\n` : ''}<<<<<<< SEARCH\n${search}\n=======\n${replacement}\n>>>>>>> REPLACE`;
