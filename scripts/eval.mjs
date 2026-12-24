// Usage: npm run eval -- [--model <tag>] [--strategy auto|guided|loop] [--runs 3] [--task <id>] [--sqry <path>] [--verbose]
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lai-eval-'));
const outfile = path.join(dir, 'eval.cjs');
await build({ entryPoints: [path.join(here, 'eval', 'run.ts')], bundle: true, platform: 'node', format: 'cjs', outfile, logLevel: 'error' });
const run = spawnSync(process.execPath, [outfile, ...process.argv.slice(2)], { stdio: 'inherit' });
fs.rmSync(dir, { recursive: true, force: true });
process.exit(run.status ?? 1);
