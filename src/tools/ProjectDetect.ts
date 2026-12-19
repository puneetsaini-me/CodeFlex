import fs from 'node:fs';
import path from 'node:path';

export interface DetectedCommand { command: string; runner: string }

export function shellQuote(arg: string): string {
  if (/^[\w@%+=:,./-]+$/.test(arg)) return arg;
  return process.platform === 'win32' ? `"${arg.replace(/"/g, '\\"')}"` : `'${arg.replace(/'/g, `'\\''`)}'`;
}

const readJson = (p: string): any => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return undefined; } };
const has = (root: string, f: string) => fs.existsSync(path.join(root, f));

function nodePackageManager(root: string): 'pnpm' | 'yarn' | 'npm' {
  if (has(root, 'pnpm-lock.yaml')) return 'pnpm';
  if (has(root, 'yarn.lock')) return 'yarn';
  return 'npm';
}

export interface TestRequest { filter?: string; files?: string[] }

export function detectTestCommand(root: string, req: TestRequest = {}, override = ''): DetectedCommand | undefined {
  const files = (req.files ?? []).map(shellQuote);
  if (override.trim()) {
    const extra = files.length ? ' ' + files.join(' ') : '';
    return { command: override.trim() + extra, runner: 'custom' };
  }
  const pkg = readJson(path.join(root, 'package.json'));
  if (pkg?.scripts?.test && !/no test specified/i.test(pkg.scripts.test)) {
    const script: string = pkg.scripts.test;
    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    const runner = /vitest/.test(script) || deps.vitest ? 'vitest' : /jest/.test(script) || deps.jest ? 'jest' : /node\s+--test/.test(script) ? 'node:test' : /mocha/.test(script) || deps.mocha ? 'mocha' : 'npm';
    const pm = nodePackageManager(root);
    const parts: string[] = [pm === 'npm' ? 'npm test' : `${pm} test`];
    const extra: string[] = [];
    if (runner === 'node:test') {
      // `node --test <dir>` already runs everything; a file filter must replace the directory argument.
      if (files.length) return { command: `node --test ${files.join(' ')}`, runner };
      if (req.filter) extra.push('--test-name-pattern', shellQuote(req.filter));
    } else {
      extra.push(...files);
      if (req.filter && (runner === 'jest' || runner === 'vitest')) extra.push('-t', shellQuote(req.filter));
      if (req.filter && runner === 'mocha') extra.push('-g', shellQuote(req.filter));
    }
    if (extra.length) parts.push(pm === 'yarn' ? '' : '--', ...extra);
    return { command: parts.filter(Boolean).join(' '), runner };
  }
  const py = process.platform === 'win32' ? 'python' : 'python3';
  if (has(root, 'pytest.ini') || has(root, 'tox.ini') || has(root, 'setup.cfg') || has(root, 'pyproject.toml') || has(root, 'tests')) {
    if (has(root, 'pytest.ini') || has(root, 'pyproject.toml') || has(root, 'tests') || has(root, 'test')) {
      return { command: `${py} -m pytest -q${files.length ? ' ' + files.join(' ') : ''}${req.filter ? ' -k ' + shellQuote(req.filter) : ''}`, runner: 'pytest' };
    }
  }
  if (has(root, 'go.mod')) return { command: `go test ${files.length ? files.join(' ') : './...'}${req.filter ? ' -run ' + shellQuote(req.filter) : ''}`, runner: 'go' };
  if (has(root, 'Cargo.toml')) return { command: `cargo test${req.filter ? ' ' + shellQuote(req.filter) : ''}`, runner: 'cargo' };
  if (has(root, 'pom.xml')) return { command: `mvn -q test${req.filter ? ' -Dtest=' + shellQuote(req.filter) : ''}`, runner: 'maven' };
  if (has(root, 'gradlew')) return { command: `./gradlew test${req.filter ? ' --tests ' + shellQuote(req.filter) : ''}`, runner: 'gradle' };
  if (fs.readdirSync(root).some((f) => /\.(sln|csproj)$/.test(f))) return { command: 'dotnet test', runner: 'dotnet' };
  if (has(root, 'Makefile') && /^test:/m.test(fs.readFileSync(path.join(root, 'Makefile'), 'utf8'))) return { command: 'make test', runner: 'make' };
  return undefined;
}

export function detectBuildCommand(root: string, override = ''): DetectedCommand | undefined {
  if (override.trim()) return { command: override.trim(), runner: 'custom' };
  if (has(root, 'tsconfig.json')) return { command: 'npx --no-install tsc --noEmit -p .', runner: 'tsc' };
  if (has(root, 'Cargo.toml')) return { command: 'cargo check --message-format short', runner: 'cargo' };
  if (has(root, 'go.mod')) return { command: 'go build ./...', runner: 'go' };
  if (has(root, 'pom.xml')) return { command: 'mvn -q compile', runner: 'maven' };
  if (has(root, 'gradlew')) return { command: './gradlew compileJava -q', runner: 'gradle' };
  const pkg = readJson(path.join(root, 'package.json'));
  if (pkg?.scripts?.build) return { command: `${nodePackageManager(root)} run build`, runner: 'npm' };
  if (has(root, 'pyproject.toml') || has(root, 'setup.py') || has(root, 'requirements.txt')) {
    return { command: `${process.platform === 'win32' ? 'python' : 'python3'} -m compileall -q .`, runner: 'python' };
  }
  if (pkg) return { command: 'node --check .', runner: 'node' };
  return undefined;
}

export interface TestSummary { passed?: number; failed?: number; summary: string; failures: string[] }

export function parseTestOutput(output: string, exitCode: number | null): TestSummary {
  const num = (re: RegExp) => { const m = re.exec(output); return m ? parseInt(m[1], 10) : undefined; };
  let passed: number | undefined; let failed: number | undefined;
  // node:test
  const nPass = num(/^[ℹ#]\s*pass\s+(\d+)/m); const nFail = num(/^[ℹ#]\s*fail\s+(\d+)/m);
  if (nPass !== undefined || nFail !== undefined) { passed = nPass; failed = nFail; }
  // jest
  const jest = /Tests:\s+(?:(\d+) failed,\s*)?(?:(\d+) skipped,\s*)?(?:(\d+) passed,\s*)?\d+ total/.exec(output);
  if (jest) { failed = jest[1] ? +jest[1] : 0; passed = jest[3] ? +jest[3] : 0; }
  // vitest
  const vi = /Tests\s+(?:(\d+) failed\s*\|\s*)?(?:(\d+) skipped\s*\|\s*)?(\d+) passed/.exec(output);
  if (vi) { failed = vi[1] ? +vi[1] : 0; passed = +vi[3]; }
  // pytest
  const pyF = num(/(\d+) failed/); const pyP = num(/(\d+) passed/);
  if (/\bin \d+(\.\d+)?s\b/.test(output) && (pyF !== undefined || pyP !== undefined) && passed === undefined) { failed = pyF ?? 0; passed = pyP ?? 0; }
  // cargo
  const cargo = /test result: \w+\. (\d+) passed; (\d+) failed/.exec(output);
  if (cargo) { passed = +cargo[1]; failed = +cargo[2]; }
  // mocha
  const moP = num(/(\d+) passing/); const moF = num(/(\d+) failing/);
  if (moP !== undefined && passed === undefined) { passed = moP; failed = moF ?? 0; }
  // go
  if (passed === undefined && /^(ok|FAIL|---)\s/m.test(output) && /\bgo\b|ok\s+\S+\s+[\d.]+s/.test(output)) {
    failed = (output.match(/^--- FAIL/gm) ?? []).length; passed = (output.match(/^ok\s/gm) ?? []).length;
  }
  const lines = output.split(/\r?\n/);
  const failures: string[] = [];
  for (let i = 0; i < lines.length && failures.length < 40; i++) {
    if (/(✖|✗|×|FAIL|FAILED|AssertionError|AssertionError \[|Error:|panicked|--- FAIL|not ok|Expected|expected)/.test(lines[i])) failures.push(lines[i].trim().slice(0, 240));
  }
  const ok = exitCode === 0;
  const summary = `${ok ? 'PASSED' : 'FAILED'}${passed !== undefined ? ` · ${passed} passed` : ''}${failed ? ` · ${failed} failed` : ''}${exitCode !== 0 && exitCode !== null ? ` (exit ${exitCode})` : ''}`;
  return { passed, failed, summary, failures: ok ? [] : failures };
}

export interface Diagnostic { file: string; line: number; column?: number; severity: string; message: string }

const DIAG_PATTERNS: RegExp[] = [
  /^(?<file>[^\s(][^()]*?)\((?<line>\d+),(?<col>\d+)\):\s*(?<sev>error|warning)\s+(?<msg>.+)$/,           // tsc / msbuild
  /^(?<file>[^\s:][^:]*?):(?<line>\d+):(?<col>\d+):\s*(?<sev>error|warning|fatal error)[:\s]\s*(?<msg>.+)$/, // gcc/clang/go/rustc short
  /^(?<file>[^\s:][^:]*?):(?<line>\d+):\s*(?<sev>error|warning):\s*(?<msg>.+)$/,                            // javac
  /^\s*File "(?<file>[^"]+)", line (?<line>\d+)(?:.*)$/,                                                      // python
  /^(?<file>[^\s:][^:]*\.\w+):(?<line>\d+):(?<col>\d+):\s+(?<msg>.+)$/,                                          // go build (no severity word)
];

export function parseDiagnostics(output: string, max = 30): Diagnostic[] {
  const out: Diagnostic[] = [];
  const lines = output.split(/\r?\n/);
  for (let i = 0; i < lines.length && out.length < max; i++) {
    for (const re of DIAG_PATTERNS) {
      const m = re.exec(lines[i]);
      if (!m?.groups) continue;
      const g = m.groups;
      const isPy = !g.sev;
      out.push({ file: g.file.trim(), line: +g.line, column: g.col ? +g.col : undefined, severity: (g.sev ?? 'error').replace('fatal ', ''), message: (isPy ? (lines[i + 2] ?? lines[i + 1] ?? '') : g.msg).trim().slice(0, 300) });
      break;
    }
  }
  return out;
}
