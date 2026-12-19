import fs from 'node:fs';
import path from 'node:path';

export interface IndexRecord {
  /** True while a build/rebuild is in flight; still true on next start => the build was interrupted. */
  building?: boolean;
  sqryVersion?: string;
  lastUpdated?: number;
}

export interface StateStore {
  get(key: string): IndexRecord | undefined;
  set(key: string, value: IndexRecord): void;
}

export class MemoryStateStore implements StateStore {
  private m = new Map<string, IndexRecord>();
  get(k: string) { return this.m.get(k); }
  set(k: string, v: IndexRecord) { this.m.set(k, v); }
}

/** JSON file in the extension's global storage. Survives restarts; written synchronously so an interrupted run leaves its marker. */
export class FileStateStore implements StateStore {
  private data: Record<string, IndexRecord> = {};
  constructor(private readonly file: string) {
    try { this.data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { this.data = {}; }
  }
  get(k: string) { return this.data[k]; }
  set(k: string, v: IndexRecord) {
    this.data[k] = v;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.data, null, 1));
    } catch { /* best effort */ }
  }
}
