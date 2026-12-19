// Activates the PRODUCTION bundle (dist/extension.js) in plain Node with a mocked `vscode` module.
// Usage: SQRY_BIN=/path/to/sqry node scripts/smoke-bundle.mjs
import { build } from 'esbuild';
import Module from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const root = process.env.LAI_ROOT ? path.resolve(process.env.LAI_ROOT) : repoRoot;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lai-smoke-'));
await build({ entryPoints: [path.join(repoRoot, 'test/helpers/vscodeMock.ts')], bundle: true, platform: 'node', format: 'cjs', outfile: path.join(tmp, 'vscode.cjs'), logLevel: 'silent' });
const mock = require(path.join(tmp, 'vscode.cjs'));
const origLoad = Module._load;
Module._load = function (request, ...rest) { return request === 'vscode' ? mock : origLoad.call(this, request, ...rest); };

const repo = path.join(tmp, 'repo');
fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
fs.writeFileSync(path.join(repo, 'src/a.js'), 'function hello() { return 1; }\nfunction caller() { return hello(); }\nmodule.exports = { hello, caller };\n');
execFileSync('git', ['init', '-q'], { cwd: repo });
if (process.env.SQRY_BIN) mock.configValues.set('localAI.sqry.path', process.env.SQRY_BIN);
mock.mockState.folders = [{ uri: mock.Uri.file(repo), name: 'repo', index: 0 }];

const ext = require(path.join(root, 'dist/extension.js'));
const pkg = require(path.join(root, 'package.json'));
const ctx = { subscriptions: [], secrets: { get: async () => undefined, store: async () => {}, delete: async () => {} }, globalStorageUri: mock.Uri.file(path.join(tmp, 'gs')), extensionUri: mock.Uri.file(root), extension: { packageJSON: pkg } };
const api = await ext.activate(ctx);
const fail = (m) => { console.error('SMOKE FAIL:', m); process.exit(1); };

const declared = pkg.contributes.commands.map((c) => c.command).sort();
const registered = [...mock.commandsRegistry.keys()].sort();
if (JSON.stringify(declared) !== JSON.stringify(registered)) fail(`commands mismatch\n${declared}\n${registered}`);
if (!mock.registeredViewProviders.has('localAI.chat')) fail('chat view provider missing');

if (process.env.SQRY_BIN) {
  const t0 = Date.now();
  for (;;) {
    const st = api.sqry.lifecycle.getState(repo);
    if (st?.phase === 'ready') break;
    if (st?.phase === 'error' || Date.now() - t0 > 30000) fail(`index not ready: ${JSON.stringify(st)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  const hits = await api.sqry.query.findDefinitions(repo, 'hello');
  if (hits.length !== 1) fail(`expected 1 definition, got ${hits.length}`);
  console.log(`indexed ${api.sqry.lifecycle.getState(repo).fileCount} file(s); sqry query OK`);
}
console.log(`bundle OK: ${registered.length} commands, view provider registered, size ${(fs.statSync(path.join(root, 'dist/extension.js')).size / 1024).toFixed(0)} KB`);
ctx.subscriptions.forEach((s) => s.dispose());
ext.deactivate();
process.exit(0);
