import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { SqryInstaller, assetName } from '../../src/sqry/SqryInstaller';
import { StaticConfigSource } from '../../src/config/Settings';
import { Logger } from '../../src/utils/Logger';
import { LocalModeGuard } from '../../src/security/LocalModeGuard';
import { tmpDir } from '../helpers/fixtureRepo';
import { anySignal } from '../../src/utils/Concurrency';

function setup(fetchImpl: (url: string, init: any) => Promise<Response>) {
  const config = new StaticConfigSource({ localMode: true });
  const log = new Logger().scope('t');
  const guard = new LocalModeGuard(config, log);
  guard.fetch = ((url: string, init: any) => fetchImpl(url, init)) as any;
  const dir = tmpDir('lai-inst-');
  return { inst: new SqryInstaller(log, guard, { managedDir: dir, getConfiguredPath: () => '' }), dir };
}
const fakeBinary = '#!/bin/sh\necho "sqry 99.1.2"\n';
const asset = () => assetName(process.platform, process.arch, 'gnu', '99.1.2');
const sums = (data: string, name = asset()) => `${createHash('sha256').update(data).digest('hex')}  ${name}\n`;
const resp = (body: string | Buffer, init: ResponseInit = {}) => new Response(body as any, init);

describe.skipIf(process.platform === 'win32')('SqryInstaller.install (mocked GitHub)', () => {
  it('downloads, verifies the SHA-256 checksum, installs an executable binary that runs', async () => {
    const urls: string[] = [];
    const { inst, dir } = setup(async (url) => {
      urls.push(url);
      if (url.endsWith('/releases/latest')) return resp('', { status: 302, headers: { location: 'https://github.com/verivus-oss/sqry/releases/tag/v99.1.2' } });
      if (url.endsWith('SHA256SUMS.txt')) return resp(sums(fakeBinary));
      return resp(fakeBinary);
    });
    const progress: string[] = [];
    const target = await inst.install((m) => progress.push(m));
    expect(target).toBe(path.join(dir, 'sqry'));
    expect(fs.statSync(target).mode & 0o111).toBeTruthy();
    expect(urls.every((u) => u.startsWith('https://github.com/verivus-oss/sqry/releases/'))).toBe(true);
    expect(urls.some((u) => u.includes('/download/v99.1.2/'))).toBe(true);
    expect(progress.join(' ')).toContain('Checksum verified');
  });
  it('refuses to install on checksum mismatch and leaves nothing behind', async () => {
    const { inst, dir } = setup(async (url) => {
      if (url.endsWith('/releases/latest')) return resp('', { status: 302, headers: { location: '/verivus-oss/sqry/releases/tag/v99.1.2' } });
      if (url.endsWith('SHA256SUMS.txt')) return resp(sums('something else'));
      return resp(fakeBinary);
    });
    await expect(inst.install()).rejects.toThrow('Checksum mismatch');
    expect(fs.existsSync(path.join(dir, 'sqry'))).toBe(false);
  });
  it('refuses when the release lists no checksum for the asset; surfaces HTTP errors', async () => {
    const a = setup(async (url) => (url.endsWith('/releases/latest') ? resp('', { status: 302, headers: { location: '/x/releases/tag/v1.0.0' } }) : url.endsWith('SHA256SUMS.txt') ? resp(sums(fakeBinary, 'other-asset')) : resp(fakeBinary)));
    await expect(a.inst.install()).rejects.toThrow('No checksum listed');
    const b = setup(async (url) => (url.endsWith('/releases/latest') ? resp('', { status: 302, headers: { location: '/x/releases/tag/v1.0.0' } }) : resp('nope', { status: 404 })));
    await expect(b.inst.install()).rejects.toThrow('Download failed (404)');
    const c = setup(async () => resp('', { status: 200 }));
    await expect(c.inst.install()).rejects.toThrow('latest Sqry release');
  });
  it('the install purpose is exempt from local-mode blocking but nothing else is', async () => {
    const config = new StaticConfigSource({ localMode: true });
    const guard = new LocalModeGuard(config, new Logger().scope('t'));
    expect(() => guard.assertUrlAllowed('https://github.com/verivus-oss/sqry/releases/latest', 'install')).not.toThrow();
    expect(() => guard.assertUrlAllowed('https://api.openai.com/v1/chat/completions', 'cloud-llm')).toThrow(/Local Mode/);
  });
});

// Real network test, opt-in: LAI_LIVE_INSTALL=1 npx vitest run test/unit/installer
describe.skipIf(!process.env.LAI_LIVE_INSTALL || process.platform === 'win32')('SqryInstaller.install (LIVE GitHub release)', () => {
  it('installs the real latest sqry release with checksum verification', async () => {
    const config = new StaticConfigSource({ localMode: true });
    const log = new Logger().scope('t');
    const dir = tmpDir('lai-live-');
    const inst = new SqryInstaller(log, new LocalModeGuard(config, log), { managedDir: dir, getConfiguredPath: () => '' });
    const target = await inst.install((m) => console.log('  ›', m));
    const det = await inst.detect();
    console.log('  installed', target, det.version);
    expect(fs.existsSync(target)).toBe(true);
  }, 180_000);
});

describe('anySignal polyfill', () => {
  it('aborts when any input aborts, immediately if one is already aborted', () => {
    const a = new AbortController(); const b = new AbortController();
    const s = anySignal([a.signal, b.signal]);
    expect(s.aborted).toBe(false);
    b.abort();
    expect(s.aborted).toBe(true);
    const done = new AbortController(); done.abort();
    expect(anySignal([new AbortController().signal, done.signal]).aborted).toBe(true);
  });
});
