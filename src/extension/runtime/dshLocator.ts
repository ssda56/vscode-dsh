import fs from 'node:fs';
import { win32 as path } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import satisfies from 'semver/functions/satisfies.js';
import { containsPath, isLocalPath } from './workspace.js';

export interface DshLaunchTarget {
  command: string;
  args: string[];
  displayPath: string;
  version?: string;
  nodeVersion?: string;
}

export interface RuntimePaths { nodePath?: string; patchPath?: string }

export class LocateError extends Error {
  constructor(readonly reason: 'path' | 'node' | 'patch') { super(reason); }
}

function regularFile(p: string) {
  try { return fs.statSync(p).isFile() ? fs.realpathSync.native(p) : undefined; }
  catch { return undefined; }
}

const run = promisify(execFile);
const localSystem = {
  resolve: regularFile,
  read: (p: string) => fs.readFileSync(p, 'utf8'),
  nodeVersion: async (command: string) => (await run(command, ['--version'], {
    windowsHide: true, timeout: 5000, maxBuffer: 4096, encoding: 'utf8',
  })).stdout.trim(),
};

/** Windows-only P0.5. Never execute a shell shim or the Electron host. */
export async function locateDsh(root: string, configuredPath: string,
  env: NodeJS.ProcessEnv = process.env, system = localSystem, paths: RuntimePaths = {}): Promise<DshLaunchTarget | null> {
  const explicit = configuredPath.trim();
  const dirs = [...new Set((env.PATH ?? env.Path ?? '').split(';')
    .map(d => d.trim().replace(/^"|"$/g, '')).filter(isLocalPath))];
  const safeFile = (candidate: string) => {
    if (!isLocalPath(candidate) || containsPath(root, candidate)) return;
    const actual = system.resolve(candidate);
    return actual && isLocalPath(actual) && !containsPath(root, actual) ? actual : undefined;
  };
  const args = ['--profile', 'acp'];
  // A DSH patch can load executable plugins. Only accept an explicit, external user file.
  const patch = paths.patchPath?.trim();
  if (patch) {
    const file = safeFile(patch);
    if (!file || !/\.ya?ml$/i.test(file)) throw new LocateError('patch');
    args.push('--patch', file);
  }
  const bin = (dir: string) => path.join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
  const candidates = explicit ? [explicit] : dirs.flatMap(d => [bin(d), path.join(d, 'dsh.exe')]);
  if (!explicit && env.APPDATA) candidates.push(bin(path.join(env.APPDATA, 'npm')));
  if (!explicit && env.LOCALAPPDATA) candidates.push(bin(path.join(env.LOCALAPPDATA, 'pnpm', 'global', '5')));

  for (const candidate of candidates) {
    const entry = safeFile(candidate);
    if (!entry) continue;
    if (path.basename(entry).toLowerCase() === 'dsh.exe') {
      return { command: entry, args, displayPath: entry };
    }
    if (path.basename(entry).toLowerCase() !== 'bin.js') continue;
    const packageDir = path.dirname(path.dirname(entry));
    const manifest = safeFile(path.join(packageDir, 'package.json'));
    if (!manifest) continue;
    let meta: { name?: string; bin?: { dsh?: string }; version?: string; engines?: { node?: string } };
    try { meta = JSON.parse(system.read(manifest)); } catch { continue; }
    if (meta?.name !== '@deepseek-ai/dsh' || typeof meta.bin?.dsh !== 'string' ||
        path.relative(entry, path.resolve(packageDir, meta.bin.dsh)) !== '') continue;
    const preferred = paths.nodePath?.trim();
    for (const candidateNode of preferred ? [preferred] : dirs.map(dir => path.join(dir, 'node.exe'))) {
      const node = safeFile(candidateNode);
      if (!node || path.basename(node).toLowerCase() !== 'node.exe') continue;
      try {
        const version = await system.nodeVersion(node);
        if (satisfies(version, meta.engines?.node ?? '>=24')) {
          const cliVersion = typeof meta.version === 'string' && /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][\w.+-]+)?$/.test(meta.version)
            ? meta.version : undefined;
          return { command: node, args: [entry, ...args], displayPath: entry, version: cliVersion, nodeVersion: version };
        }
      } catch { /* another PATH entry may be usable */ }
    }
    throw new LocateError('node');
  }
  if (explicit) throw new LocateError('path');
  return null;
}
