export type CommandRisk = 'blocked' | 'safe' | 'needs-approval';

export interface CommandClassification {
  risk: CommandRisk;
  destructive: boolean;
  reason: string;
}

export interface ApprovalRequest {
  kind: 'command' | 'delete' | 'plan';
  title: string;
  detail: string;
  destructive?: boolean;
}

/** UI hook: resolves true when the user approves. */
export type ApprovalHandler = (req: ApprovalRequest) => Promise<boolean>;

const BLOCKED: RegExp[] = [
  /\brm\s+(-[a-z]*\s+)*-?[a-z]*[rf][a-z]*\s+(\/|~|\$HOME|\*)(\s|$)/i,
  /:\(\)\s*\{.*\};\s*:/,
  /\bmkfs(\.\w+)?\b/i,
  /\bdd\s+[^|;]*\bof=\/dev\//i,
  />\s*\/dev\/sd[a-z]/i,
  /\b(shutdown|reboot|halt|poweroff)\b/i,
  /\bformat\s+[a-z]:/i,
  /(curl|wget)\b[^|;]*\|\s*(sudo\s+)?(ba|z|k)?sh\b/i,
];

const DESTRUCTIVE: RegExp[] = [
  /\brm\b/i, /\brmdir\b/i, /\bdel\b/i, /\bunlink\b/i, /\bgit\s+(reset|clean|checkout\s+--|restore|push|rebase|branch\s+-D|stash\s+(drop|clear))/i,
  /\bsudo\b/i, /\bchmod\b/i, /\bchown\b/i, /\bmv\b/i, /\btruncate\b/i, /\bkill(all)?\b/i, /\bnpm\s+(publish|unpublish)/i,
  />\s*\S/, /\b(drop|truncate)\s+(table|database)\b/i, /\bfind\b.*(-delete|-exec)/i,
];

const SAFE_PREFIXES: RegExp[] = [
  /^(ls|dir|pwd|cat|head|tail|wc|echo|grep|rg|which|whoami|date|type|tree)(\s|$)/,
  /^git\s+(status|diff|log|show|branch|rev-parse|ls-files|blame)(\s|$)/,
  /^(npm|pnpm|yarn)\s+(test|run\s+(test|build|lint|typecheck|check|compile)[\w:-]*|ci|t)(\s|$)/,
  /^npx\s+(--no-install\s+)?(tsc|eslint|vitest|jest|prettier\s+--check)(\s|$)/,
  /^(tsc|eslint|vitest|jest|pytest|py\.test|mypy|ruff|flake8)(\s|$)/,
  /^(python|python3)\s+-m\s+(pytest|unittest|compileall|mypy)(\s|$)/,
  /^node\s+--test(\s|$)/,
  /^go\s+(test|build|vet|list)(\s|$)/,
  /^cargo\s+(test|check|build|clippy|fmt\s+--check)(\s|$)/,
  /^(mvn|\.\/mvnw)\s+(-q\s+)?(test|compile|verify)(\s|$)/,
  /^(gradle|\.\/gradlew)\s+(test|build|check|compileJava)(\s|$)/,
  /^dotnet\s+(test|build)(\s|$)/,
  /^make\s+(test|check|build|lint)(\s|$)/,
];

const SHELL_META = /[;&|<>`]|\$\(|\r|\n/;

export function classifyCommand(command: string): CommandClassification {
  const cmd = command.trim();
  if (!cmd) return { risk: 'blocked', destructive: false, reason: 'Empty command' };
  for (const re of BLOCKED) {
    if (re.test(cmd)) return { risk: 'blocked', destructive: true, reason: 'Command matches a blocked dangerous pattern' };
  }
  const destructive = DESTRUCTIVE.some((re) => re.test(cmd));
  if (!destructive && !SHELL_META.test(cmd) && SAFE_PREFIXES.some((re) => re.test(cmd))) {
    return { risk: 'safe', destructive: false, reason: 'Read-only / build / test command' };
  }
  return {
    risk: 'needs-approval',
    destructive,
    reason: destructive ? 'Potentially destructive command' : 'Command is not on the auto-approved list',
  };
}

/** Decides whether a terminal command may run, asking the user via the injected handler when needed. */
export class CommandApprovalManager {
  private allowedThisSession = new Set<string>();
  constructor(private handler: ApprovalHandler | undefined) {}

  setHandler(h: ApprovalHandler | undefined) { this.handler = h; }

  async authorize(command: string): Promise<{ allowed: boolean; reason: string }> {
    const c = classifyCommand(command);
    if (c.risk === 'blocked') return { allowed: false, reason: c.reason };
    if (c.risk === 'safe' || this.allowedThisSession.has(command.trim())) return { allowed: true, reason: c.reason };
    if (!this.handler) return { allowed: false, reason: 'Approval required but no approval UI is available' };
    const ok = await this.handler({ kind: 'command', title: c.destructive ? 'Run potentially destructive command?' : 'Run command?', detail: command, destructive: c.destructive });
    return ok ? { allowed: true, reason: 'Approved by user' } : { allowed: false, reason: 'Rejected by user' };
  }

  async authorizeDelete(relPath: string): Promise<boolean> {
    if (!this.handler) return false;
    return this.handler({ kind: 'delete', title: 'Delete file?', detail: relPath, destructive: true });
  }

  async authorizePlan(plan: string): Promise<boolean> {
    if (!this.handler) return false;
    return this.handler({ kind: 'plan', title: 'Approve implementation plan?', detail: plan });
  }
}
