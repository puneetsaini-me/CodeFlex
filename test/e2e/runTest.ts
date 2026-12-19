/**
 * Real VS Code/Cursor-host end-to-end test. Downloads a VS Code build (needs internet) and runs the suite inside it.
 *   npm run build && npm run test:e2e        (the script compiles test/ first)
 * Set SQRY_BIN to a sqry binary to also exercise automatic indexing.
 */
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { runTests } from '@vscode/test-electron';

async function main() {
  const extensionDevelopmentPath = path.resolve(__dirname, '../../..');
  const extensionTestsPath = path.resolve(__dirname, './suite/index');
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'lai-e2e-'));
  fs.mkdirSync(path.join(workspace, 'src'));
  fs.writeFileSync(path.join(workspace, 'src', 'auth.js'), 'function login(u, p) { return !!u && p.length > 3; }\nmodule.exports = { login };\n');
  execFileSync('git', ['init', '-q'], { cwd: workspace });
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'lai-e2e-ud-'));
  fs.mkdirSync(path.join(userData, 'User'), { recursive: true });
  fs.writeFileSync(path.join(userData, 'User', 'settings.json'), JSON.stringify({ 'localAI.sqry.path': process.env.SQRY_BIN ?? '', 'localAI.sqry.autoInstall': 'never', 'security.workspace.trust.enabled': false }));
  await runTests({ extensionDevelopmentPath, extensionTestsPath, launchArgs: [workspace, '--user-data-dir', userData, '--disable-extensions'], extensionTestsEnv: { LAI_E2E_WORKSPACE: workspace, SQRY_BIN: process.env.SQRY_BIN ?? '' } });
}
main().catch((e) => { console.error('E2E failed', e); process.exit(1); });
