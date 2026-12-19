import type { ToolSpec } from '../types';
import type { Tool, ToolCategory } from '../tools/ToolTypes';

export class ToolRegistry {
  private tools = new Map<string, Tool>();

  register(tool: Tool): this {
    if (this.tools.has(tool.spec.name)) throw new Error(`Duplicate tool ${tool.spec.name}`);
    this.tools.set(tool.spec.name, tool);
    return this;
  }
  get(name: string): Tool | undefined { return this.tools.get(name); }
  all(): Tool[] { return [...this.tools.values()]; }
  names(): string[] { return [...this.tools.keys()]; }

  specs(categories?: ToolCategory[]): ToolSpec[] {
    return this.all().filter((t) => !categories || categories.includes(t.category)).map((t) => t.spec);
  }

  /** Resolve sloppy names from small models: readFile → read_file, "Read_File", "functions.read_file". */
  resolveName(raw: string): string | undefined {
    const norm = (s: string) => s.replace(/^functions?[./]/i, '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[-\s.]+/g, '_').toLowerCase();
    const n = norm(raw);
    for (const name of this.tools.keys()) if (norm(name) === n) return name;
    let best: { name: string; d: number } | undefined;
    for (const name of this.tools.keys()) { const d = levenshtein(n, name); if (!best || d < best.d) best = { name, d }; }
    return best && best.d <= 2 ? best.name : undefined;
  }
}

export function levenshtein(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length][b.length];
}
