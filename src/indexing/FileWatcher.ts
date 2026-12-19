import path from 'node:path';
import type { ConfigSource } from '../config/Settings';
import type { Disposable } from '../types';
import type { ScopedLogger } from '../utils/Logger';
import type { IndexLifecycleManager } from './IndexLifecycleManager';

/** Abstraction over the editor's file watcher so the logic is testable without VS Code. */
export interface FileEventSource {
  /** Emits (workspaceRoot, absoluteFilePath) for create/change/delete events. */
  onDidChange(cb: (root: string, file: string) => void): Disposable;
}

const SOURCE_EXT = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'java', 'kt', 'kts', 'scala', 'go', 'rs', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'cs', 'rb', 'php', 'swift',
  'dart', 'lua', 'pl', 'pm', 'sh', 'bash', 'sql', 'r', 'hs', 'ex', 'exs', 'zig', 'groovy', 'gradle', 'vue', 'svelte', 'html', 'css', 'scss', 'json', 'plsql',
]);

/** Decide whether a changed file should trigger an index refresh. */
export function isIndexable(root: string, file: string, excludes: string[]): boolean {
  const rel = path.relative(root, file);
  if (!rel || rel.startsWith('..')) return false;
  const segs = rel.split(/[\\/]/);
  const dirs = new Set(['.git', '.sqry', ...excludes.map((x) => x.trim().replace(/\\/g, '/').replace(/^\.?\/+|\/+$/g, '')).filter(Boolean)]);
  if (segs.slice(0, -1).some((s) => dirs.has(s))) return false;
  const ext = path.extname(file).slice(1).toLowerCase();
  return SOURCE_EXT.has(ext);
}

/** Forwards relevant source-file changes to the lifecycle manager (which debounces and coalesces them). */
export class FileWatcher implements Disposable {
  private sub: Disposable | undefined;
  constructor(private readonly source: FileEventSource, private readonly lifecycle: IndexLifecycleManager, private readonly config: ConfigSource, private readonly log: ScopedLogger) {}

  start(): void {
    this.sub = this.source.onDidChange((root, file) => {
      if (!isIndexable(root, file, this.config.get().index.exclude)) return;
      this.log.debug(`file change: ${path.relative(root, file)}`);
      this.lifecycle.requestUpdate(root);
    });
  }
  dispose(): void { this.sub?.dispose(); }
}
