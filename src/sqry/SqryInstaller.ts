import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LocalModeGuard } from '../security/LocalModeGuard';
import { AssistantError } from '../utils/ErrorHandler';
import type { ScopedLogger } from '../utils/Logger';
import { runProcess } from '../utils/ProcessUtils';

export const SQRY_REPO = 'verivus-oss/sqry';
/** Oldest sqry release whose documented CLI contains the commands this extension uses (index --status --json, graph direct-callers/callees, query, explain). */
export const MIN_SQRY_VERSION = '19.0.0';
/** The release all functionality was verified against. */
export const TESTED_SQRY_VERSION = '33.0.1';

export interface SqryDetection {
  found: boolean;
  path?: string;
  version?: string;
  compatible?: boolean;
  source?: 'configured' | 'managed' | 'path' | 'well-known';
  tried: string[];
  problem?: string;
}

export function parseSqryVersion(output: string): string | undefined {
  const m = /(\d+\.\d+\.\d+(?:[-+][\w.]+)?)/.exec(output);
  return m?.[1];
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.+-]/).slice(0, 3).map((n) => parseInt(n, 10) || 0);
  const pb = b.split(/[.+-]/).slice(0, 3).map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  return 0;
}

export type Libc = 'gnu' | 'musl';

/** Release asset names as published in verivus-oss/sqry releases (see scripts/install.sh / install.ps1). */
export function assetName(platform: NodeJS.Platform, arch: string, libc: Libc, versionNum: string): string {
  const a = arch === 'arm64' || arch === 'aarch64' ? 'arm64' : arch === 'x64' || arch === 'x86_64' ? 'x86_64' : arch;
  if (platform === 'linux') return `sqry-linux-${a}${libc === 'musl' ? '-musl' : ''}`;
  if (platform === 'darwin') return `sqry-macos-${a}`;
  if (platform === 'win32') return `sqry-${versionNum}-windows-x86_64.zip`;
  throw new AssistantError('SQRY_UNSUPPORTED', `Unsupported platform ${platform}/${arch}`);
}

function detectLibc(): Libc {
  if (process.platform !== 'linux') return 'gnu';
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  return fs.existsSync(`/lib/ld-musl-${arch}.so.1`) ? 'musl' : 'gnu';
}

export interface InstallerOptions {
  managedDir: string;
  getConfiguredPath: () => string;
}

export class SqryInstaller {
  constructor(private readonly log: ScopedLogger, private readonly guard: LocalModeGuard, private readonly opts: InstallerOptions) {}

  get exeName(): string { return process.platform === 'win32' ? 'sqry.exe' : 'sqry'; }
  get managedBinary(): string { return path.join(this.opts.managedDir, this.exeName); }

  private candidates(): Array<{ cmd: string; source: NonNullable<SqryDetection['source']> }> {
    const list: Array<{ cmd: string; source: NonNullable<SqryDetection['source']> }> = [];
    const configured = this.opts.getConfiguredPath().trim();
    if (configured) list.push({ cmd: configured, source: 'configured' });
    list.push({ cmd: this.managedBinary, source: 'managed' });
    list.push({ cmd: 'sqry', source: 'path' });
    const home = os.homedir();
    for (const p of [path.join(home, '.local', 'bin', this.exeName), path.join(home, '.cargo', 'bin', this.exeName), '/opt/homebrew/bin/sqry', '/usr/local/bin/sqry']) {
      list.push({ cmd: p, source: 'well-known' });
    }
    return list;
  }

  /** Find a working sqry binary and check its version. */
  async detect(): Promise<SqryDetection> {
    const tried: string[] = [];
    let problem: string | undefined;
    for (const c of this.candidates()) {
      if (path.isAbsolute(c.cmd) && !fs.existsSync(c.cmd)) { tried.push(`${c.cmd} (not found)`); continue; }
      const r = await runProcess(c.cmd, ['--version'], { timeoutMs: 10_000 });
      if (r.spawnError || r.code !== 0) { tried.push(`${c.cmd} (${r.spawnError ?? 'exit ' + r.code})`); continue; }
      const version = parseSqryVersion(r.stdout);
      if (!version) { tried.push(`${c.cmd} (unrecognised --version output)`); continue; }
      const compatible = compareVersions(version, MIN_SQRY_VERSION) >= 0;
      if (!compatible) problem = `sqry ${version} at ${c.cmd} is older than the minimum supported ${MIN_SQRY_VERSION}.`;
      this.log.info(`Sqry detected: ${c.cmd} v${version} (${c.source})${compatible ? '' : ' INCOMPATIBLE'}`);
      if (compatible) return { found: true, path: c.cmd, version, compatible, source: c.source, tried };
      tried.push(`${c.cmd} (v${version} too old)`);
    }
    this.log.warn(`Sqry not found. Tried: ${tried.join('; ')}`);
    return { found: false, tried, problem };
  }

  manualInstructions(): string {
    return [
      'Install Sqry (https://github.com/verivus-oss/sqry) using ONE of:',
      '  • macOS/Linux:  curl -fsSL https://raw.githubusercontent.com/verivus-oss/sqry/main/scripts/install.sh | bash',
      '  • Windows (PowerShell): download scripts/install.ps1 from the repo and run  .\\install.ps1',
      '  • From source:  cargo install --path sqry-cli   (after cloning the repository)',
      'Then run "Local AI: Check Sqry Status", or set "localAI.sqry.path" to the binary.',
    ].join('\n');
  }

  /** Resolve the newest release tag via the releases/latest redirect (avoids GitHub API rate limits). */
  async resolveLatestTag(): Promise<string> {
    const url = `https://github.com/${SQRY_REPO}/releases/latest`;
    const res = await this.guard.fetch(url, { redirect: 'manual' }, 'install');
    const loc = res.headers.get('location') ?? '';
    const m = /\/releases\/tag\/([^/?#]+)/.exec(loc);
    if (!m) throw new AssistantError('SQRY_FAILED', `Could not determine the latest Sqry release (HTTP ${res.status}).`);
    return decodeURIComponent(m[1]);
  }

  private async download(url: string, signal?: AbortSignal): Promise<Buffer> {
    const res = await this.guard.fetch(url, { signal }, 'install');
    if (!res.ok) throw new AssistantError('SQRY_FAILED', `Download failed (${res.status}): ${url}`);
    return Buffer.from(await res.arrayBuffer());
  }

  /**
   * Download the official release binary into the extension's private storage, verifying its SHA-256
   * against the release's SHA256SUMS.txt. Only the Sqry release assets are requested; no user data is sent.
   * Must only be called after the user has agreed to the download.
   */
  async install(onProgress: (msg: string) => void = () => {}, signal?: AbortSignal): Promise<string> {
    const libc = detectLibc();
    onProgress('Resolving latest Sqry release…');
    const tag = await this.resolveLatestTag();
    const versionNum = tag.replace(/^v/, '');
    const asset = assetName(process.platform, process.arch, libc, versionNum);
    const base = `https://github.com/${SQRY_REPO}/releases/download/${tag}`;
    onProgress(`Downloading ${asset} (${tag})…`);
    this.log.info(`Installing sqry ${tag}: ${asset}`);
    const [data, sums] = await Promise.all([this.download(`${base}/${asset}`, signal), this.download(`${base}/SHA256SUMS.txt`, signal)]);
    const expected = sums.toString('utf8').split(/\r?\n/).map((l) => l.trim().split(/\s+/)).find((p) => p.length >= 2 && p[1].replace(/^\*/, '') === asset)?.[0];
    if (!expected) throw new AssistantError('SQRY_FAILED', `No checksum listed for ${asset}; refusing to install.`);
    const actual = createHash('sha256').update(data).digest('hex');
    if (actual.toLowerCase() !== expected.toLowerCase()) throw new AssistantError('SQRY_FAILED', `Checksum mismatch for ${asset}; refusing to install.`);
    onProgress('Checksum verified. Installing…');

    fs.mkdirSync(this.opts.managedDir, { recursive: true });
    const target = this.managedBinary;
    if (asset.endsWith('.zip')) {
      const zip = path.join(this.opts.managedDir, asset);
      fs.writeFileSync(zip, data);
      const r = await runProcess('powershell', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${this.opts.managedDir}' -Force`], { timeoutMs: 120_000 });
      fs.rmSync(zip, { force: true });
      if (r.code !== 0 || !fs.existsSync(target)) throw new AssistantError('SQRY_FAILED', `Could not extract ${asset}: ${r.stderr.slice(0, 300)}`);
    } else {
      const tmp = target + '.download';
      fs.writeFileSync(tmp, data, { mode: 0o755 });
      fs.renameSync(tmp, target);
      fs.chmodSync(target, 0o755);
    }
    const check = await runProcess(target, ['--version'], { timeoutMs: 10_000 });
    if (check.code !== 0) throw new AssistantError('SQRY_FAILED', `Installed binary does not run: ${check.stderr.slice(0, 300)}`);
    this.log.info(`Sqry installed at ${target}: ${check.stdout.trim()}`);
    return target;
  }
}
