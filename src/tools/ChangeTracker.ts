import fs from 'node:fs';
import path from 'node:path';

export interface TrackedChange {
  abs: string;
  /** Content before the first modification in this session; undefined => the file did not exist (it was created). */
  original: string | undefined;
  kind: 'created' | 'modified' | 'deleted';
}

/**
 * Remembers the original content of every file the agent touches so changes can be reviewed (diff)
 * and reverted. Entirely in-memory + filesystem; no editor dependency.
 */
export class ChangeTracker {
  private changes = new Map<string, TrackedChange>();
  private listeners = new Set<() => void>();

  onDidChange(l: () => void) { this.listeners.add(l); return { dispose: () => this.listeners.delete(l) }; }
  private fire() { this.listeners.forEach((l) => l()); }

  /** Call BEFORE modifying a file. */
  snapshot(abs: string): void {
    if (this.changes.has(abs)) return;
    let original: string | undefined;
    try { original = fs.readFileSync(abs, 'utf8'); } catch { original = undefined; }
    this.changes.set(abs, { abs, original, kind: original === undefined ? 'created' : 'modified' });
  }

  /** Call AFTER the modification; updates the change kind (e.g. deleted). */
  finalize(abs: string): void {
    const c = this.changes.get(abs);
    if (!c) return;
    const exists = fs.existsSync(abs);
    if (!exists && c.original === undefined) this.changes.delete(abs); // created then deleted => no net change
    else c.kind = !exists ? 'deleted' : c.original === undefined ? 'created' : 'modified';
    this.fire();
  }

  list(): TrackedChange[] { return [...this.changes.values()]; }
  get(abs: string): TrackedChange | undefined { return this.changes.get(abs); }
  get size(): number { return this.changes.size; }

  revert(abs: string): boolean {
    const c = this.changes.get(abs);
    if (!c) return false;
    if (c.original === undefined) fs.rmSync(abs, { force: true });
    else { fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, c.original); }
    this.changes.delete(abs);
    this.fire();
    return true;
  }

  revertAll(): string[] {
    const reverted: string[] = [];
    for (const c of [...this.changes.values()]) if (this.revert(c.abs)) reverted.push(c.abs);
    return reverted;
  }

  /** Accept (forget) all tracked changes, e.g. after the user reviewed them. */
  clear(): void { this.changes.clear(); this.fire(); }
}
