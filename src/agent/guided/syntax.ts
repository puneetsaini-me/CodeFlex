/**
 * Per-file syntax check straight after each edit: the cheapest, most precise feedback a small model can get.
 * Returns [] when the file parses OR when no checker is available (the build and tests still run later).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runProcess } from '../../utils/ProcessUtils';

const TS_CHECK = `
const fs=require('fs');let ts;try{ts=require(require.resolve('typescript',{paths:[process.argv[2]]}))}catch(e){process.exit(0)}
const file=process.argv[1];
const r=ts.transpileModule(fs.readFileSync(file,'utf8'),{fileName:process.argv[3]||file,reportDiagnostics:true,compilerOptions:{jsx:ts.JsxEmit.Preserve,target:ts.ScriptTarget.ESNext,experimentalDecorators:true}});
for(const d of r.diagnostics||[]){const at=d.file?d.file.getLineAndCharacterOfPosition(d.start||0).line+1:1;console.log('line '+at+': '+ts.flattenDiagnosticMessageText(d.messageText,' '))}
`;

// `node --check` rejects valid JSX, and ES module syntax in a package that a bundler (not node) runs.
const JSX = /(return|=>)\s*\(?\s*<[A-Za-z>]|<\/[A-Za-z][\w.]*>/;
const ESM = /^\s*(import\s*['"{*\w]|export\s)/m;

export async function syntaxErrors(abs: string, root: string, signal?: AbortSignal): Promise<string[]> {
  const ext = path.extname(abs).toLowerCase();
  // Inside Cursor process.execPath is the editor itself; this flag makes it behave as plain node.
  const node = (args: string[]) => runProcess(process.execPath, args, { cwd: root, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeoutMs: 20_000, signal });
  const tool = (cmd: string, args: string[]) => runProcess(cmd, args, { cwd: root, timeoutMs: 20_000, signal });

  if (ext === '.json') {
    try { JSON.parse(fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, '')); return []; } catch (e) { return [(e as Error).message]; }
  }
  const source = ext === '.js' ? fs.readFileSync(abs, 'utf8') : '';
  if (ext === '.ts' || ext === '.tsx' || ext === '.jsx' || JSX.test(source)) {
    const r = await node(['-e', TS_CHECK, abs, root, ext === '.js' ? 'check.jsx' : abs]);
    return r.spawnError ? [] : r.stdout.split('\n').filter(Boolean).slice(0, 5);
  }
  let r;
  if (ESM.test(source)) {
    const copy = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lai-check-')), 'check.mjs');
    fs.writeFileSync(copy, source);
    try { r = await node(['--check', copy]); } finally { fs.rmSync(path.dirname(copy), { recursive: true, force: true }); }
  } else if (ext === '.js' || ext === '.mjs' || ext === '.cjs') r = await node(['--check', abs]);
  else if (ext === '.py') r = await tool(process.platform === 'win32' ? 'python' : 'python3', ['-c', 'import ast,sys; ast.parse(open(sys.argv[1], encoding="utf-8-sig").read(), sys.argv[1])', abs]);
  else if (ext === '.rb') r = await tool('ruby', ['-c', abs]);
  else if (ext === '.php') r = await tool('php', ['-l', abs]);
  else if (ext === '.go') r = await tool('gofmt', ['-l', '-e', abs]);
  else if (ext === '.sh') r = await tool('bash', ['-n', abs]);
  else return [];
  if (r.spawnError || r.timedOut || r.code === 0 || r.code === null) return [];
  const output = `${r.stderr}\n${r.stdout}`;
  // A Python traceback lists its own frames first; the file's line is the last one. Others report it first.
  const line = ext === '.py' ? [...output.matchAll(/\bline (\d+)/g)].pop()?.[1] : /(?:\bline |:)(\d+)(?=[:,\s]|$)/m.exec(output)?.[1];
  const message = /^\s*((?:\w*Error|PHP Parse error|Parse error)\b.*)$/m.exec(output)?.[1] ?? output.trim().split('\n')[0];
  return [`${line ? `line ${line}: ` : ''}${message.trim()}`.slice(0, 300)];
}
