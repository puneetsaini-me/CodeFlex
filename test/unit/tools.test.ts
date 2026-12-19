import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { makeFixtureRepo, write, tmpDir } from '../helpers/fixtureRepo';
import { makeHarness, Harness } from '../helpers/toolCtx';
import { ToolRegistry } from '../../src/agent/ToolRegistry';
import { ToolExecutor } from '../../src/agent/ToolExecutor';
import { boundJson } from '../../src/tools/OutputLimiter';
import { applyHunks, parsePatch } from '../../src/tools/PatchApplier';
import { parseDiagnostics, parseTestOutput, detectTestCommand } from '../../src/tools/ProjectDetect';
import { ok } from '../../src/tools/ToolTypes';

const live: Harness[] = [];
afterEach(() => { while (live.length) live.pop()!.dispose(); });
const mk = async (...a: Parameters<typeof makeHarness>) => { const h = await makeHarness(...a); live.push(h); return h; };

describe('ToolExecutor: validation, timeouts, bounded output', () => {
  it('returns structured errors for unknown tools (and resolves sloppy names)', async () => {
    const root = makeFixtureRepo(); const h = await mk([root]);
    const bad = await h.call('does_not_exist', {});
    expect(bad.ok).toBe(false);
    expect(bad.hint).toContain('read_file');
    const sloppy = await h.call('readFile', { path: 'README.md' });
    expect(sloppy.ok).toBe(true);
  });
  it('validates arguments with clear messages and coerces string numbers', async () => {
    const root = makeFixtureRepo(); const h = await mk([root]);
    const missing = await h.call('read_file', {});
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain('$.path: required');
    const wrong = await h.call('list_files', { depth: 'abc' });
    expect(wrong.error).toContain('depth');
    const coerced = await h.call('read_file', { path: 'src/auth.js', startLine: '2', endLine: '3' });
    expect(coerced.ok).toBe(true);
    expect(coerced.data.startLine).toBe(2);
  });
  it('enforces an execution timeout', async () => {
    const root = makeFixtureRepo(); const h = await mk([root], { cfg: { agent: { toolTimeoutMs: 1000 } } });
    const reg = new ToolRegistry().register({ category: 'read', spec: { name: 'slow', description: 's', parameters: { type: 'object' } }, run: () => new Promise(() => {}) });
    const r = await new ToolExecutor(reg).execute({ id: '1', name: 'slow', arguments: {} }, { ...h.ctx, config: { ...h.ctx.config, agent: { ...h.ctx.config.agent, toolTimeoutMs: 100 } } });
    expect(r.result.ok).toBe(false);
    expect((r.result as any).error).toContain('timed out');
  });
  it('bounds output size but keeps it valid JSON', async () => {
    const big = { entries: Array.from({ length: 5000 }, (_, i) => `file-${i}.ts`), text: 'x'.repeat(50_000) };
    const { json, truncated } = boundJson(big, 3000);
    expect(truncated).toBe(true);
    expect(json.length).toBeLessThanOrEqual(3200);
    expect(() => JSON.parse(json)).not.toThrow();
    const reg = new ToolRegistry().register({ category: 'read', spec: { name: 'big', description: 'b', parameters: { type: 'object' } }, run: async () => ok(big) });
    const root = makeFixtureRepo(); const h = await mk([root]);
    const r = await new ToolExecutor(reg).execute({ id: '1', name: 'big', arguments: {} }, { ...h.ctx, config: { ...h.ctx.config, agent: { ...h.ctx.config.agent, maxToolOutputChars: 2000 } } });
    expect(r.content.length).toBeLessThanOrEqual(2200);
    expect(r.truncated).toBe(true);
  });
  it('disables write/exec tools in untrusted workspaces', async () => {
    const root = makeFixtureRepo(); const h = await mk([root], { trusted: false });
    expect((await h.call('read_file', { path: 'README.md' })).ok).toBe(true);
    const w = await h.call('create_file', { path: 'x.txt', content: 'a' });
    expect(w.ok).toBe(false); expect(w.error).toContain('not trusted');
    expect(fs.existsSync(path.join(root, 'x.txt'))).toBe(false);
    expect((await h.call('execute_terminal_command', { command: 'git status' })).ok).toBe(false);
  });
});

describe('Path sandbox', () => {
  it('rejects traversal, absolute paths outside the workspace, symlink escapes and protected dirs', async () => {
    const root = makeFixtureRepo(); const outside = tmpDir('lai-out-'); write(outside, 'secret.txt', 'top secret');
    fs.symlinkSync(outside, path.join(root, 'link'));
    const h = await mk([root]);
    for (const p of ['../../etc/passwd', outside + '/secret.txt', 'link/secret.txt']) {
      const r = await h.call('read_file', { path: p });
      expect(r.ok, p).toBe(false);
      expect(r.error).toMatch(/outside the workspace/);
    }
    const w = await h.call('create_file', { path: '.git/hooks/pre-commit', content: 'x' });
    expect(w.ok).toBe(false); expect(w.error).toContain('not allowed');
    expect((await h.call('create_file', { path: 'link/new.txt', content: 'x' })).ok).toBe(false);
  });
  it('multi-root: resolves "<rootName>/path" and reports names with a prefix', async () => {
    const a = makeFixtureRepo(); const b = makeFixtureRepo(); const h = await mk([a, b]);
    const r = await h.call('read_file', { path: `${path.basename(b)}/src/auth.js`, endLine: 2 });
    expect(r.ok).toBe(true);
    expect(h.ctx.files.display(path.join(b, 'src/auth.js'))).toBe(`${path.basename(b)}/src/auth.js`);
  });
});

describe('Repository tools', () => {
  it('read_file: numbered ranges, not-found suggestions', async () => {
    const root = makeFixtureRepo(); const h = await mk([root]);
    const r = await h.call('read_file', { path: 'src/auth.js', startLine: 2, endLine: 3 });
    expect(r.data.content).toMatch(/^ ?2\| function hashPassword/);
    expect(r.data.totalLines).toBeGreaterThan(5);
    const nf = await h.call('read_file', { path: 'auth.js' });
    expect(nf.ok).toBe(false); expect(nf.hint).toContain('src/auth.js');
  });
  it('list_files and search_files', async () => {
    const root = makeFixtureRepo(); write(root, 'node_modules/x/index.js', 'login'); const h = await mk([root]);
    const ls = await h.call('list_files', { depth: 2 });
    expect(ls.data.entries).toContain('src/auth.js');
    expect(ls.data.entries.join()).not.toContain('node_modules');
    const g = await h.call('list_files', { glob: '*.ts', depth: 3 });
    expect(g.data.entries).toEqual(['src/types.ts']);
    const s = await h.call('search_files', { pattern: 'validateCredentials', glob: '*.js' });
    expect(s.data.matches.map((m: any) => m.file)).toEqual(['src/auth.js', 'src/auth.js', 'src/auth.js']); // definition, call, export
    expect((await h.call('search_files', { pattern: '([', regex: true })).ok).toBe(false);
  });
});

describe('File modification tools', () => {
  it('edit_file: exact unique replace, failure modes, CRLF, replace_all, change tracking and revert', async () => {
    const root = makeFixtureRepo(); const h = await mk([root]);
    const f = path.join(root, 'src/auth.js');
    const before = fs.readFileSync(f, 'utf8');
    const ok1 = await h.call('edit_file', { path: 'src/auth.js', old_string: 'hashPassword(pass).length > 3', new_string: 'hashPassword(pass).length > 5' });
    expect(ok1.ok).toBe(true);
    expect(ok1.data.preview).toContain('> 5');
    expect(fs.readFileSync(f, 'utf8')).toContain('> 5');
    expect(h.changed).toContain(f);
    expect(h.ctx.state.verifiedSinceChange).toBe(false);

    const multi = await h.call('edit_file', { path: 'src/auth.js', old_string: 'user', new_string: 'u' });
    expect(multi.error).toContain('more than once');
    const none = await h.call('edit_file', { path: 'src/auth.js', old_string: 'function  login(', new_string: 'x' });
    expect(none.error).toContain('not found');
    const near = await h.call('edit_file', { path: 'src/auth.js', old_string: '  return null;\nOOPS', new_string: 'x' });
    expect(near.hint).toMatch(/appears at|Re-read/);
    expect((await h.call('edit_file', { path: 'src/auth.js', old_string: 'a', new_string: 'a' })).ok).toBe(false);

    const all = await h.call('edit_file', { path: 'src/auth.js', old_string: 'user', new_string: 'usr', replace_all: true });
    expect(all.data.replacements).toBeGreaterThan(2);

    write(root, 'crlf.txt', 'one\r\ntwo\r\nthree\r\n');
    await h.call('edit_file', { path: 'crlf.txt', old_string: 'one\ntwo', new_string: 'ONE\nTWO' });
    expect(fs.readFileSync(path.join(root, 'crlf.txt'), 'utf8')).toBe('ONE\r\nTWO\r\nthree\r\n');

    expect(h.ctx.changes.list().map((c) => c.kind).sort()).toEqual(['modified', 'modified']);
    h.ctx.changes.revertAll();
    expect(fs.readFileSync(f, 'utf8')).toBe(before);
    expect(fs.readFileSync(path.join(root, 'crlf.txt'), 'utf8')).toBe('one\r\ntwo\r\nthree\r\n');
  });

  it('create_file refuses to overwrite silently; created files are revertable (removed)', async () => {
    const root = makeFixtureRepo(); const h = await mk([root]);
    const c = await h.call('create_file', { path: 'src/new/feature.js', content: 'module.exports = 1;\n' });
    expect(c.ok).toBe(true);
    expect((await h.call('create_file', { path: 'src/new/feature.js', content: 'x' })).error).toContain('already exists');
    expect((await h.call('create_file', { path: 'src/new/feature.js', content: 'y', overwrite: true })).ok).toBe(true);
    expect(h.ctx.changes.list()[0].kind).toBe('created');
    h.ctx.changes.revertAll();
    expect(fs.existsSync(path.join(root, 'src/new/feature.js'))).toBe(false);
  });

  it('delete_file requires approval and is revertable', async () => {
    const root = makeFixtureRepo();
    const denied = await mk([root], { approve: async () => false });
    const r1 = await denied.call('delete_file', { path: 'README.md' });
    expect(r1.ok).toBe(false);
    expect(fs.existsSync(path.join(root, 'README.md'))).toBe(true);
    const asked: string[] = [];
    const allowed = await mk([root], { approve: async (req) => { asked.push(`${req.kind}:${req.detail}`); return true; } });
    expect((await allowed.call('delete_file', { path: 'README.md' })).ok).toBe(true);
    expect(asked).toEqual(['delete:README.md']);
    expect(fs.existsSync(path.join(root, 'README.md'))).toBe(false);
    allowed.ctx.changes.revertAll();
    expect(fs.readFileSync(path.join(root, 'README.md'), 'utf8')).toBe('# Fixture\n');
  });

  it('apply_patch: multi-hunk with wrong counts, file creation, atomic failure', async () => {
    const root = makeFixtureRepo(); const h = await mk([root]);
    const patch = [
      '--- a/src/auth.js', '+++ b/src/auth.js', '@@ -1,3 +1,3 @@',
      ' ', ' function hashPassword(p) { return p.split(\'\').reverse().join(\'\'); }', '-function validateCredentials(user, pass) {', '+function validateCredentials(user, pass, opts) {',
      '@@ -99,2 +99,2 @@', '   if (!validateCredentials(user, pass)) return null;', '-  return { id: \'1\', name: user };', '+  return { id: \'1\', name: user, ok: true };',
      '--- /dev/null', '+++ b/src/extra.js', '@@ -0,0 +1,2 @@', '+// extra', '+module.exports = {};', '',
    ].join('\n');
    const r = await h.call('apply_patch', { patch });
    expect(r.ok, r.error).toBe(true);
    const text = fs.readFileSync(path.join(root, 'src/auth.js'), 'utf8');
    expect(text).toContain('(user, pass, opts)');
    expect(text).toContain('ok: true');
    expect(fs.readFileSync(path.join(root, 'src/extra.js'), 'utf8')).toBe('// extra\nmodule.exports = {};\n');

    const before = fs.readFileSync(path.join(root, 'src/http.js'), 'utf8');
    const bad = ['--- a/src/http.js', '+++ b/src/http.js', '@@ -1,1 +1,1 @@', '-this line does not exist', '+x', '--- a/src/auth.js', '+++ b/src/auth.js', '@@ -1,1 +1,1 @@', '-// nope', '+// yes'].join('\n');
    const rb = await h.call('apply_patch', { patch: bad });
    expect(rb.ok).toBe(false); expect(rb.error).toContain('does not match');
    expect(fs.readFileSync(path.join(root, 'src/http.js'), 'utf8')).toBe(before);
    expect((await h.call('apply_patch', { patch: 'not a diff at all, just words' })).ok).toBe(false);
  });
});

describe('PatchApplier (pure)', () => {
  it('finds hunks at shifted line numbers and tolerates whitespace drift', () => {
    const src = 'a\nb\n  c  \nd\n';
    const [p] = parsePatch('--- a/f\n+++ b/f\n@@ -40,2 +40,2 @@\n b\n-c\n+C\n');
    expect(applyHunks(src, p.hunks)).toBe('a\nb\nC\nd\n');
  });
  it('pure insertions and preserving a missing final newline', () => {
    const [p] = parsePatch('--- a/f\n+++ b/f\n@@ -1,1 +1,2 @@\n a\n+b\n');
    expect(applyHunks('a', p.hunks)).toBe('a\nb');
  });
});

describe('Terminal tool & approvals', () => {
  it('runs safe commands directly, asks for others, never runs blocked ones, and honours rejection', async () => {
    const root = makeFixtureRepo(); const asked: string[] = [];
    const h = await mk([root], { approve: async (r) => { asked.push(r.detail); return !r.detail.includes('reject-me'); } });
    const safe = await h.call('execute_terminal_command', { command: 'git status' });
    expect(safe.ok).toBe(true); expect(safe.data.exitCode).toBe(0);
    expect(asked).toEqual([]);
    const needs = await h.call('execute_terminal_command', { command: 'echo hello > out.txt && echo done' });
    expect(needs.ok).toBe(true);
    expect(asked).toHaveLength(1);
    expect(fs.readFileSync(path.join(root, 'out.txt'), 'utf8').trim()).toBe('hello');
    const rejected = await h.call('execute_terminal_command', { command: 'touch reject-me' });
    expect(rejected.ok).toBe(false);
    expect(fs.existsSync(path.join(root, 'reject-me'))).toBe(false);
    const blocked = await h.call('execute_terminal_command', { command: 'rm -rf /' });
    expect(blocked.ok).toBe(false); expect(blocked.error).toContain('blocked');
    expect(asked).toHaveLength(2); // blocked commands are never even offered
  });
  it('without an approval UI, non-safe commands are denied', async () => {
    const root = makeFixtureRepo(); const h = await mk([root]);
    expect((await h.call('execute_terminal_command', { command: 'touch x' })).ok).toBe(false);
  });
  it('times out long-running commands and reports it', async () => {
    const root = makeFixtureRepo(); const h = await mk([root], { approve: async () => true, cfg: { agent: { commandTimeoutMs: 1000 } } });
    const r = await h.call('execute_terminal_command', { command: 'sleep 20' });
    expect(r.ok).toBe(true); expect(r.data.timedOut).toBe(true);
  });
  it('rejects cwd outside the workspace', async () => {
    const root = makeFixtureRepo(); const h = await mk([root]);
    expect((await h.call('execute_terminal_command', { command: 'git status', cwd: '/tmp' })).ok).toBe(false);
  });
});

describe('Testing tools', () => {
  it('run_tests detects node:test, reports pass, then detects a regression with failure excerpts', async () => {
    const root = makeFixtureRepo(); const h = await mk([root]);
    const pass = await h.call('run_tests', {});
    expect(pass.ok, pass.error).toBe(true);
    expect(pass.data).toMatchObject({ runner: 'node:test', exitCode: 0, passed: 2, failed: 0 });
    expect(pass.data.summary).toContain('PASSED');
    await h.call('edit_file', { path: 'src/auth.js', old_string: 'hashPassword(pass).length > 3', new_string: 'hashPassword(pass).length > 30' });
    expect(h.ctx.state.verifiedSinceChange).toBe(false);
    const fail = await h.call('run_tests', { files: ['test/auth.test.js'] });
    expect(fail.data.exitCode).not.toBe(0);
    expect(fail.data.failed).toBeGreaterThan(0);
    expect(fail.data.summary).toContain('FAILED');
    expect(fail.data.failures.join('\n')).toMatch(/login works|AssertionError|ok/);
    expect(h.ctx.state.verifiedSinceChange).toBe(true);
    expect(h.ctx.state.lastTest?.failed).toBeGreaterThan(0);
  });
  it('run_tests reports undetectable projects with guidance', async () => {
    const root = tmpDir('lai-empty-'); write(root, 'a.txt', 'x'); const h = await mk([root]);
    const r = await h.call('run_tests', {});
    expect(r.ok).toBe(false); expect(r.hint).toContain('testCommand');
  });
  it('honours a configured test command override', async () => {
    const root = makeFixtureRepo(); const h = await mk([root], { cfg: { agent: { testCommand: 'node --test' } } });
    expect((await h.call('run_tests', {})).data.command).toBe('node --test');
  });
  it('inspect_build_errors returns structured diagnostics', async () => {
    const root = makeFixtureRepo();
    const cmd = `node -e "console.error('src/a.ts(3,5): error TS2322: Type string is not assignable to number.'); console.error('src/b.ts(9,1): error TS1005: ; expected.'); process.exit(2)"`;
    const h = await mk([root], { approve: async () => true, cfg: { agent: { buildCommand: cmd } } });
    const r = await h.call('inspect_build_errors', {});
    expect(r.ok, r.error).toBe(true);
    expect(r.data.exitCode).toBe(2);
    expect(r.data.diagnostics).toEqual([
      { file: 'src/a.ts', line: 3, column: 5, severity: 'error', message: 'TS2322: Type string is not assignable to number.' },
      { file: 'src/b.ts', line: 9, column: 1, severity: 'error', message: 'TS1005: ; expected.' },
    ]);
    expect(h.ctx.state.lastBuild?.errors).toBe(2);
  });
});

describe('ProjectDetect parsers', () => {
  it('parses diagnostics from gcc/go/javac/python styles', () => {
    expect(parseDiagnostics('main.go:12:5: undefined: foo\nsrc/A.java:7: error: cannot find symbol\n  File "x.py", line 4\n    bad\nSyntaxError: invalid syntax')).toEqual([
      expect.objectContaining({ file: 'main.go', line: 12, column: 5 }),
      expect.objectContaining({ file: 'src/A.java', line: 7, severity: 'error' }),
      expect.objectContaining({ file: 'x.py', line: 4 }),
    ]);
  });
  it('parses test summaries (jest, vitest, pytest, cargo, mocha)', () => {
    expect(parseTestOutput('Tests:       1 failed, 2 passed, 3 total', 1)).toMatchObject({ passed: 2, failed: 1 });
    expect(parseTestOutput(' Tests  1 failed | 4 passed (5)', 1)).toMatchObject({ passed: 4, failed: 1 });
    expect(parseTestOutput('2 failed, 5 passed in 0.31s', 1)).toMatchObject({ passed: 5, failed: 2 });
    expect(parseTestOutput('test result: ok. 7 passed; 0 failed; 0 ignored', 0)).toMatchObject({ passed: 7, failed: 0, summary: 'PASSED · 7 passed' });
    expect(parseTestOutput('  3 passing (12ms)\n  1 failing', 1)).toMatchObject({ passed: 3, failed: 1 });
  });
  it('detects runners and builds filtered commands safely', () => {
    const root = tmpDir('lai-det-'); write(root, 'package.json', JSON.stringify({ scripts: { test: 'vitest run' }, devDependencies: { vitest: '1' } }));
    expect(detectTestCommand(root, { files: ['a b.test.ts'], filter: "it's" })?.command).toBe("npm test -- 'a b.test.ts' -t 'it'\\''s'");
  });
});
