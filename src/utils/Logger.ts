export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LogSink {
  append(line: string): void;
}

const SECRET_PATTERNS: RegExp[] = [
  /sk-ant-[A-Za-z0-9_\-]{8,}/g,
  /sk-[A-Za-z0-9_\-]{12,}/g,
  /AIza[0-9A-Za-z_\-]{20,}/g,
  /gsk_[A-Za-z0-9]{10,}/g,
  /(Bearer\s+)[A-Za-z0-9._\-]{8,}/gi,
  /((?:api[_-]?key|x-api-key|x-goog-api-key|authorization)["']?\s*[:=]\s*["']?)[^\s"',}]{6,}/gi,
];

/** Remove anything that looks like an API key/token from a log line. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (m, p1) => (typeof p1 === 'string' && m.startsWith(p1) && p1.length < m.length ? `${p1}[REDACTED]` : '[REDACTED]'));
  }
  return out;
}

/**
 * Central logger. Writes to a pluggable sink (VS Code OutputChannel in production) and keeps
 * a bounded in-memory ring buffer used by "Export Diagnostic Logs".
 * Prompt/response contents are only recorded when logPrompts is enabled.
 */
export class Logger {
  private buffer: string[] = [];
  private sinks: LogSink[] = [];
  level: LogLevel = 'info';
  logPrompts = false;
  constructor(private readonly maxLines = 5000) {}

  addSink(sink: LogSink): void {
    this.sinks.push(sink);
  }

  scope(name: string): ScopedLogger {
    return new ScopedLogger(this, name);
  }

  write(level: LogLevel, scope: string, message: string, extra?: unknown): void {
    if (ORDER[level] < ORDER[this.level]) return;
    let line = `${new Date().toISOString()} [${level.toUpperCase()}] [${scope}] ${message}`;
    if (extra !== undefined) {
      line += ' ' + (extra instanceof Error ? extra.stack ?? extra.message : safeStringify(extra));
    }
    line = redactSecrets(line);
    this.buffer.push(line);
    if (this.buffer.length > this.maxLines) this.buffer.splice(0, this.buffer.length - this.maxLines);
    for (const s of this.sinks) {
      try {
        s.append(line);
      } catch {
        /* never let logging break the extension */
      }
    }
  }

  dump(): string {
    return this.buffer.join('\n') + '\n';
  }

  clear(): void {
    this.buffer = [];
  }
}

export class ScopedLogger {
  constructor(private readonly root: Logger, private readonly name: string) {}
  debug(m: string, e?: unknown) { this.root.write('debug', this.name, m, e); }
  info(m: string, e?: unknown) { this.root.write('info', this.name, m, e); }
  warn(m: string, e?: unknown) { this.root.write('warn', this.name, m, e); }
  error(m: string, e?: unknown) { this.root.write('error', this.name, m, e); }
  /** Logs prompt/response content only if the user opted in. */
  content(label: string, body: string) {
    if (this.root.logPrompts) this.root.write('debug', this.name, `${label}: ${body.slice(0, 4000)}`);
  }
}

function safeStringify(v: unknown): string {
  try {
    return typeof v === 'string' ? v : JSON.stringify(v);
  } catch {
    return String(v);
  }
}

export const nullLogger = new Logger(10);
