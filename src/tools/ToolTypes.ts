import type { AssistantConfig } from '../config/Settings';
import type { CommandApprovalManager } from '../security/CommandApprovalManager';
import type { SqryManager } from '../sqry/SqryManager';
import type { ToolSpec } from '../types';
import type { ScopedLogger } from '../utils/Logger';
import type { ChangeTracker } from './ChangeTracker';
import type { WorkspaceFiles } from './WorkspaceFiles';

export type ToolCategory = 'read' | 'write' | 'exec';

export type ToolResult = { ok: true; data: unknown } | { ok: false; error: string; hint?: string; details?: unknown };

export const ok = (data: unknown): ToolResult => ({ ok: true, data });
export const fail = (error: string, hint?: string, details?: unknown): ToolResult => ({ ok: false, error, hint, details });

/** Mutable per-run state shared by tools and the agent loop (used to enforce "verify your changes"). */
export interface AgentRunState {
  filesChanged: Set<string>;
  /** Bumped on every modification, so reading a file again after editing it is never treated as a duplicate. */
  changeCount?: number;
  /** true once tests/build were run after the latest modification */
  verifiedSinceChange: boolean;
  lastTest?: { command: string; exitCode: number | null; passed?: number; failed?: number };
  lastBuild?: { command: string; exitCode: number | null; errors: number };
}

export interface ToolContext {
  files: WorkspaceFiles;
  sqry?: SqryManager;
  config: AssistantConfig;
  log: ScopedLogger;
  signal?: AbortSignal;
  approvals: CommandApprovalManager;
  changes: ChangeTracker;
  state: AgentRunState;
  /** Called after files were modified so the index can be refreshed. */
  notifyChanged(absPaths: string[]): void;
  trusted(): boolean;
}

export interface Tool<A = any> {
  spec: ToolSpec;
  category: ToolCategory;
  run(args: A, ctx: ToolContext): Promise<ToolResult>;
}

export function newRunState(): AgentRunState {
  return { filesChanged: new Set(), verifiedSinceChange: true, changeCount: 0 };
}
