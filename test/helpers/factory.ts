import { StaticConfigSource, DeepPartial, AssistantConfig } from '../../src/config/Settings';
import { Logger } from '../../src/utils/Logger';
import { LocalModeGuard } from '../../src/security/LocalModeGuard';
import { MemorySecretStore, SecretManager } from '../../src/security/SecretManager';
import { ProviderManager } from '../../src/providers/ProviderManager';
import type { StreamEvent, ChatMessage } from '../../src/types';

export function makeEnv(patch: DeepPartial<AssistantConfig> = {}) {
  const config = new StaticConfigSource(patch);
  const logger = new Logger();
  const log = logger.scope('test');
  const guard = new LocalModeGuard(config, log);
  const store = new MemorySecretStore();
  const secrets = new SecretManager(store);
  const deps = { config, guard, secrets, log };
  const providers = new ProviderManager(deps, config, log);
  return { config, logger, log, guard, secrets, deps, providers };
}

export async function collect(it: AsyncIterable<StreamEvent>) {
  const events: StreamEvent[] = [];
  for await (const e of it) events.push(e);
  const text = events.filter((e): e is Extract<StreamEvent, { type: 'text' }> => e.type === 'text').map((e) => e.text).join('');
  const calls = events.filter((e): e is Extract<StreamEvent, { type: 'toolCall' }> => e.type === 'toolCall').map((e) => e.call);
  return { events, text, calls };
}

export const userMsg = (content: string): ChatMessage => ({ role: 'user', content });
