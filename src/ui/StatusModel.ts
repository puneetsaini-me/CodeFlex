import type { ProviderStatus } from '../types';
import type { IndexState } from '../indexing/IndexLifecycleManager';

export interface StatusSnapshot {
  provider: ProviderStatus;
  providerLabel: string;
  model: string;
  localMode: boolean;
  sqry: { available: boolean; version?: string; path?: string; problem?: string; repos: IndexState[] };
  changes: Array<{ file: string; kind: string }>;
}

/** Compact text for the status bar. */
export function statusBarText(s: StatusSnapshot): { text: string; tooltip: string } {
  const indexing = s.sqry.repos.find((r) => r.phase === 'indexing' || r.phase === 'updating');
  const files = s.sqry.repos.reduce((a, r) => a + (r.fileCount ?? 0), 0);
  let sqry: string;
  if (!s.sqry.available) sqry = '$(warning) Sqry missing';
  else if (indexing) sqry = `$(sync~spin) ${indexing.phase === 'indexing' ? 'Indexing' : 'Updating'}…`;
  else if (s.sqry.repos.some((r) => r.phase === 'error')) sqry = '$(error) Index error';
  else if (s.sqry.repos.length && s.sqry.repos.every((r) => r.phase === 'ready')) sqry = `$(database) ${files} files`;
  else sqry = '$(circle-slash) not indexed';
  const prov = s.provider.ok ? '$(check)' : '$(error)';
  const text = `$(sparkle) ${s.model} ${prov} · ${sqry}`;
  const tooltip = [
    `Provider: ${s.providerLabel} — ${s.provider.message}`,
    `Mode: ${s.localMode ? 'Local only (no cloud requests)' : 'Cloud providers allowed'}`,
    `Sqry: ${s.sqry.available ? `v${s.sqry.version} (${s.sqry.path})` : s.sqry.problem ?? 'not found'}`,
    ...s.sqry.repos.map((r) => `Index ${r.name}: ${r.phase}${r.fileCount !== undefined ? `, ${r.fileCount} files` : ''}${r.lastUpdated ? `, updated ${new Date(r.lastUpdated).toLocaleTimeString()}` : ''}${r.message && r.phase !== 'ready' ? ` — ${r.message}` : ''}`),
    'Click to open the chat.',
  ].join('\n');
  return { text, tooltip };
}
