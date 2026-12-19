import { describe, it, expect, afterEach } from 'vitest';
import { hasSqry, makeFixtureRepo, write } from '../helpers/fixtureRepo';
import { makeHarness, Harness } from '../helpers/toolCtx';
import { ContextBuilder } from '../../src/context/ContextBuilder';

const live: Harness[] = [];
afterEach(() => { while (live.length) live.pop()!.dispose(); });
async function builderFor(root: string, sqry: boolean) {
  const h = await makeHarness([root], { sqry }); live.push(h);
  return { h, b: new ContextBuilder({ files: h.ctx.files, sqry: h.sqry, config: h.config.get(), log: h.ctx.log }) };
}

describe.skipIf(!hasSqry)('ContextBuilder with sqry', () => {
  it('"Find where authentication is implemented." retrieves the auth code with paths and line numbers, not the whole repo', async () => {
    const root = makeFixtureRepo();
    write(root, 'src/unrelated.js', 'function renderChart() { return 1; }\n'.repeat(1) + 'module.exports = { renderChart };');
    const { b } = await builderFor(root, true);
    const pkg = await b.build('Find where authentication is implemented.', 3500);
    expect(pkg.source).not.toBe('filesystem');
    expect(pkg.snippets.map((s) => s.file)).toContain('src/auth.js');
    expect(pkg.text).toMatch(/src\/auth\.js:\d+-\d+/);
    expect(pkg.text).toMatch(/\n\s*6\| function login/);
    expect(pkg.text).not.toContain('renderChart');
    expect(pkg.tokens).toBeLessThanOrEqual(3500);
  });

  it('"Implement retry support in the HTTP client." finds the client, related callers/callees and config', async () => {
    const { b } = await builderFor(makeFixtureRepo(), true);
    const pkg = await b.build('Implement retry support in the HTTP client.', 3500);
    expect(pkg.intent).toBe('change');
    expect(pkg.snippets.map((s) => s.file)).toEqual(expect.arrayContaining(['src/http.js', 'package.json']));
    expect(pkg.text).toContain('class HttpClient');
    expect(pkg.text).toContain('## Relationships');
  });

  it('"Explain the architecture of this repository." includes an overview from sqry plus key files', async () => {
    const { b } = await builderFor(makeFixtureRepo(), true);
    const pkg = await b.build('Explain the architecture of this repository.', 3500);
    expect(pkg.intent).toBe('architecture');
    expect(pkg.text).toContain('## Repository overview');
    expect(pkg.text).toMatch(/Languages: .*(JavaScript|TypeScript)/i);
    expect(pkg.text).toContain('package.json');
  });

  it('exact identifiers beat everything; mentioned files are included', async () => {
    const { b } = await builderFor(makeFixtureRepo(), true);
    const pkg = await b.build('What does `validateCredentials` do, see src/types.ts', 3500);
    expect(pkg.snippets[0].file).toBe('src/auth.js');
    expect(pkg.snippets.map((s) => s.file)).toContain('src/types.ts');
  });

  it('respects a small token budget and reports truncation', async () => {
    const { b } = await builderFor(makeFixtureRepo(), true);
    const pkg = await b.build('Explain the architecture of this repository.', 350);
    expect(pkg.tokens).toBeLessThanOrEqual(400);
    expect(pkg.truncated || pkg.snippets.length <= 2).toBe(true);
  });
});

describe('ContextBuilder without sqry (filesystem fallback)', () => {
  it('still retrieves relevant code and says why', async () => {
    const { b } = await builderFor(makeFixtureRepo(), false);
    const pkg = await b.build('Find where authentication is implemented.', 3500);
    expect(pkg.source).toBe('filesystem');
    expect(pkg.snippets.map((s) => s.file)).toContain('src/auth.js');
    const arch = await b.build('Explain the architecture of this repository.', 3500);
    expect(arch.text).toContain('## Repository overview');
  });
  it('returns an explicit "nothing found" hint instead of padding with random files', async () => {
    const { b } = await builderFor(makeFixtureRepo(), false);
    const pkg = await b.build('zzzqqq flurble?', 3500);
    expect(pkg.snippets).toHaveLength(0);
    expect(pkg.text).toContain('No matching code was found');
  });
});
