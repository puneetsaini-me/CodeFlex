export type ErrorCode =
  | 'SQRY_MISSING' | 'SQRY_INCOMPATIBLE' | 'SQRY_FAILED' | 'SQRY_UNSUPPORTED'
  | 'OLLAMA_UNREACHABLE' | 'MODEL_MISSING' | 'AUTH' | 'PROVIDER_HTTP' | 'LOCAL_MODE_BLOCKED' | 'NO_API_KEY'
  | 'TOOL_VALIDATION' | 'TOOL_FAILED' | 'TIMEOUT' | 'CANCELLED' | 'PATH_ESCAPE' | 'NOT_TRUSTED' | 'DENIED' | 'INTERNAL';

/** Error carrying a stable code plus an actionable hint that can be shown to the user. */
export class AssistantError extends Error {
  constructor(public readonly code: ErrorCode, message: string, public readonly hint?: string, public override readonly cause?: unknown) {
    super(message);
    this.name = 'AssistantError';
  }
}

export function isAbort(err: unknown): boolean {
  return (err instanceof AssistantError && err.code === 'CANCELLED') || (err as any)?.name === 'AbortError';
}

export function toUserMessage(err: unknown): string {
  if (err instanceof AssistantError) return err.hint ? `${err.message}\n→ ${err.hint}` : err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
