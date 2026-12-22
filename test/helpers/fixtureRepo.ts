import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const SQRY_BIN = process.env.SQRY_BIN ?? ['/home/claude/bin/sqry', path.join(os.homedir(), '.local/bin/sqry')].find((p) => fs.existsSync(p));
export const hasSqry = !!SQRY_BIN;

// CI sets LAI_REQUIRE_SQRY=1 so the sqry-backed tests can never be silently skipped.
if (process.env.LAI_REQUIRE_SQRY && !hasSqry) {
  throw new Error('LAI_REQUIRE_SQRY is set but no sqry binary was found (set SQRY_BIN).');
}

export function tmpDir(prefix = 'lai-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function write(root: string, rel: string, content: string) {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
}

/** A small TypeScript project with auth + http client code, a node-test-runnable test, and a git repo. */
export function makeFixtureRepo(opts: { git?: boolean } = {}): string {
  const root = tmpDir('lai-repo-');
  write(root, 'package.json', JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { test: 'node --test' } }, null, 2));
  write(root, 'src/auth.js', `
function hashPassword(p) { return p.split('').reverse().join(''); }
function validateCredentials(user, pass) {
  return hashPassword(pass).length > 3 && user.length > 0;
}
function login(user, pass) {
  if (!validateCredentials(user, pass)) return null;
  return { id: '1', name: user };
}
module.exports = { hashPassword, validateCredentials, login };
`);
  write(root, 'src/http.js', `
const { login } = require('./auth');
class HttpClient {
  async get(url) { return this.send('GET', url); }
  async send(method, url) { return fetchImpl(method, url); }
}
async function fetchImpl(method, url) { return method + ' ' + url; }
function handleLogin(u, p) { return login(u, p); }
module.exports = { HttpClient, handleLogin };
`);
  write(root, 'src/types.ts', `
export interface User { id: string; name: string }
export type Role = 'admin' | 'user';
export function describeUser(u: User): string { return u.name; }
`);
  write(root, 'test/auth.test.js', `
const test = require('node:test');
const assert = require('node:assert');
const { login } = require('../src/auth');
test('login works', () => { assert.ok(login('bob', 'secret')); });
test('login rejects short password', () => { assert.strictEqual(login('bob', 'x'), null); });
`);
  write(root, 'README.md', '# Fixture\n');
  if (opts.git !== false) {
    execFileSync('git', ['init', '-q'], { cwd: root });
  }
  return root;
}

export async function waitFor<T>(fn: () => T | Promise<T>, pred: (v: T) => boolean, timeoutMs = 20000, stepMs = 50): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (pred(v)) return v;
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor timed out; last value: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, stepMs));
  }
}
