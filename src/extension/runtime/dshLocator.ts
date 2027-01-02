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

interface FileStamp {
  mtimeMs: number;
  size: number;
  ctimeMs: number;
}

function readFileStamp(p: string): FileStamp | undefined {
  try {
    const stat = fs.statSync(p);
    return stat.isFile() ? { mtimeMs: stat.mtimeMs, size: stat.size, ctimeMs: stat.ctimeMs } : undefined;
  } catch {
    return undefined;
  }
}

function sameFileStamp(a: FileStamp | undefined, b: FileStamp | undefined): boolean {
  return !!a && !!b && a.mtimeMs === b.mtimeMs && a.size === b.size && a.ctimeMs === b.ctimeMs;
}

function regularFile(p: string) {
  try { return fs.statSync(p).isFile() ? fs.realpathSync.native(p) : undefined; }
  catch { return undefined; }
}

const run = promisify(execFile);

/** File-stamp-validated cache for node --version so reconnects skip spawning node.exe when unchanged. */
const nodeVersionCache = new Map<string, { stamp: FileStamp; version: string }>();

async function cachedNodeVersion(command: string): Promise<string> {
  const stamp = readFileStamp(command);
  if (stamp) {
    const hit = nodeVersionCache.get(command);
    if (hit && sameFileStamp(hit.stamp, stamp)) {
      return hit.version;
    }
  } else {
    nodeVersionCache.delete(command);
  }
  let version: string;
  try {
    version = (await run(command, ['--version'], {
      windowsHide: true, timeout: 5000, maxBuffer: 4096, encoding: 'utf8',
    })).stdout.trim();
  } catch (error) {
    nodeVersionCache.delete(command);
    throw error;
  }
  if (stamp && version) {
    if (nodeVersionCache.size >= 16) {
      const oldest = nodeVersionCache.keys().next().value;
      if (oldest !== undefined) nodeVersionCache.delete(oldest);
    }
    nodeVersionCache.set(command, { stamp, version });
  }
  return version;
}

const localSystem = {
  resolve: regularFile,
  read: (p: string) => fs.readFileSync(p, 'utf8'),
  nodeVersion: cachedNodeVersion,
};

interface ResolvedLocateMeta {
  target: DshLaunchTarget;
  candidateEntry: string;
  entryStamp?: FileStamp;
  manifestPath?: string;
  manifestStamp?: FileStamp;
  nodeCandidate?: string;
  nodeStamp?: FileStamp;
  patchPath?: string;
  patchStamp?: FileStamp;
}

interface LocateCacheEntry {
  key: string;
  at: number;
  promise: Promise<ResolvedLocateMeta | null>;
  meta?: ResolvedLocateMeta;
}

/** Bounded in-flight/recent cache for default localSystem locateDsh calls to overlap with startup discovery. */
let locateCache: LocateCacheEntry | undefined;
const LOCATE_CACHE_TTL_MS = 10_000;

export function clearLocateDshCache(): void {
  locateCache = undefined;
}

export function clearNodeVersionCache(): void {
  nodeVersionCache.clear();
}

function cloneTarget(target: DshLaunchTarget): DshLaunchTarget {
  return { ...target, args: [...target.args] };
}

function makeSafeFile(root: string, resolve: (p: string) => string | undefined) {
  return (candidate: string) => {
    if (!isLocalPath(candidate) || containsPath(root, candidate)) return;
    const actual = resolve(candidate);
    return actual && isLocalPath(actual) && !containsPath(root, actual) ? actual : undefined;
  };
}

/** Re-validates cached CLI, manifest, Node, and Patch paths and file stamps before reusing a launch target. */
function isCachedLocateStillValid(
  meta: ResolvedLocateMeta,
  root: string,
  configuredPath: string,
  paths: RuntimePaths,
): boolean {
  const safeFile = makeSafeFile(root, localSystem.resolve);

  // Re-validate patch file if configured (must stay an external regular .yml/.yaml file with unchanged stamp).
  const rawPatch = paths.patchPath?.trim();
  if (rawPatch) {
    const resolvedPatch = safeFile(rawPatch);
    if (!resolvedPatch || !/\.ya?ml$/i.test(resolvedPatch) || resolvedPatch !== meta.patchPath) return false;
    if (!sameFileStamp(readFileStamp(resolvedPatch), meta.patchStamp)) return false;
  } else if (meta.patchPath !== undefined) {
    return false;
  }

  // Re-validate CLI entry (explicit configured path or matched auto-detected candidate).
  const entryCandidate = configuredPath.trim() || meta.candidateEntry;
  const resolvedEntry = safeFile(entryCandidate);
  if (!resolvedEntry || resolvedEntry !== meta.target.displayPath) return false;
  if (!sameFileStamp(readFileStamp(resolvedEntry), meta.entryStamp)) return false;

  if (path.basename(resolvedEntry).toLowerCase() === 'dsh.exe') {
    return true;
  }

  // Re-validate package.json manifest (unchanged realpath outside workspace and unchanged file stamp).
  if (!meta.manifestPath) return false;
  const resolvedManifest = safeFile(meta.manifestPath);
  if (!resolvedManifest || resolvedManifest !== meta.manifestPath) return false;
  if (!sameFileStamp(readFileStamp(resolvedManifest), meta.manifestStamp)) return false;

  // Re-validate Node executable (explicit or matched PATH entry, unchanged realpath outside workspace and stamp).
  const nodeCandidate = paths.nodePath?.trim() || meta.nodeCandidate;
  if (!nodeCandidate) return false;
  const resolvedNode = safeFile(nodeCandidate);
  if (!resolvedNode || path.basename(resolvedNode).toLowerCase() !== 'node.exe' || resolvedNode !== meta.target.command) {
    return false;
  }
  if (!sameFileStamp(readFileStamp(resolvedNode), meta.nodeStamp)) return false;

  return true;
}

/**
 * Starts a read-only DSH location probe in the background (best-effort, never throws).
 * Reused automatically by locateDsh() when called shortly after with identical parameters.
 */
export function prewarmLocateDsh(
  root: string,
  configuredPath: string,
  paths: RuntimePaths = {},
  env: NodeJS.ProcessEnv = process.env,
): void {
  void locateDsh(root, configuredPath, env, localSystem, paths).catch(() => {});
}

/** Windows-only P0.5. Never execute a shell shim or the Electron host. */
export async function locateDsh(root: string, configuredPath: string,
  env: NodeJS.ProcessEnv = process.env, system = localSystem, paths: RuntimePaths = {}): Promise<DshLaunchTarget | null> {
  const useCache = system === localSystem && env === process.env;
  if (!useCache) {
    const resolved = await locateDshUncached(root, configuredPath, env, system, paths, false);
    return resolved ? cloneTarget(resolved.target) : null;
  }
  const cacheKey = JSON.stringify([
    root,
    configuredPath.trim(),
    paths.nodePath?.trim() ?? '',
    paths.patchPath?.trim() ?? '',
    env.PATH ?? env.Path ?? '',
    env.APPDATA ?? '',
    env.LOCALAPPDATA ?? '',
  ]);
  const cached = locateCache;
  if (cached && cached.key === cacheKey && Date.now() - cached.at < LOCATE_CACHE_TTL_MS) {
    const resolved = cached.meta ?? await cached.promise;
    if (resolved && isCachedLocateStillValid(resolved, root, configuredPath, paths)) {
      return cloneTarget(resolved.target);
    }
    // Cached files changed, vanished, or redirected: invalidate and fall through to a fresh check.
    if (locateCache === cached) locateCache = undefined;
  }
  const promise = locateDshUncached(root, configuredPath, env, system, paths, true);
  const entry: LocateCacheEntry = { key: cacheKey, at: Date.now(), promise };
  locateCache = entry;
  void promise.then(
    resolved => {
      if (locateCache !== entry) return;
      // Do not cache missing CLI results so user installs are picked up immediately on retry.
      if (!resolved) {
        locateCache = undefined;
        return;
      }
      entry.meta = resolved;
    },
    () => { if (locateCache === entry) locateCache = undefined; },
  );
  const resolved = await promise;
  if (!resolved) return null;
  if (locateCache === entry && !isCachedLocateStillValid(resolved, root, configuredPath, paths)) {
    locateCache = undefined;
    const retried = await locateDshUncached(root, configuredPath, env, system, paths, true);
    return retried ? cloneTarget(retried.target) : null;
  }
  return cloneTarget(resolved.target);
}

async function locateDshUncached(root: string, configuredPath: string,
  env: NodeJS.ProcessEnv, system: typeof localSystem, paths: RuntimePaths, captureStamps: boolean): Promise<ResolvedLocateMeta | null> {
  const explicit = configuredPath.trim();
  const dirs = [...new Set((env.PATH ?? env.Path ?? '').split(';')
    .map(d => d.trim().replace(/^"|"$/g, '')).filter(isLocalPath))];
  const safeFile = makeSafeFile(root, system.resolve);
  const args = ['--profile', 'acp'];
  // A DSH patch can load executable plugins. Only accept an explicit, external user file.
  const patch = paths.patchPath?.trim();
  let resolvedPatch: string | undefined;
  let patchStamp: FileStamp | undefined;
  if (patch) {
    const file = safeFile(patch);
    if (!file || !/\.ya?ml$/i.test(file)) throw new LocateError('patch');
    resolvedPatch = file;
    patchStamp = captureStamps ? readFileStamp(file) : undefined;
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
      const target: DshLaunchTarget = { command: entry, args, displayPath: entry };
      return {
        target,
        candidateEntry: candidate,
        entryStamp: captureStamps ? readFileStamp(entry) : undefined,
        patchPath: resolvedPatch,
        patchStamp,
      };
    }
    if (path.basename(entry).toLowerCase() !== 'bin.js') continue;
    const packageDir = path.dirname(path.dirname(entry));
    const manifest = safeFile(path.join(packageDir, 'package.json'));
    if (!manifest) continue;
    const manifestStamp = captureStamps ? readFileStamp(manifest) : undefined;
    let meta: { name?: string; bin?: { dsh?: string }; version?: string; engines?: { node?: string } };
    try { meta = JSON.parse(system.read(manifest)); } catch { continue; }
    if (meta?.name !== '@deepseek-ai/dsh' || typeof meta.bin?.dsh !== 'string' ||
        path.relative(entry, path.resolve(packageDir, meta.bin.dsh)) !== '') continue;
    const preferred = paths.nodePath?.trim();
    for (const candidateNode of preferred ? [preferred] : dirs.map(dir => path.join(dir, 'node.exe'))) {
      const node = safeFile(candidateNode);
      if (!node || path.basename(node).toLowerCase() !== 'node.exe') continue;
      const nodeStamp = captureStamps ? readFileStamp(node) : undefined;
      try {
        const version = await system.nodeVersion(node);
        if (satisfies(version, meta.engines?.node ?? '>=24')) {
          const cliVersion = typeof meta.version === 'string' && /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][\w.+-]+)?$/.test(meta.version)
            ? meta.version : undefined;
          const target: DshLaunchTarget = { command: node, args: [entry, ...args], displayPath: entry, version: cliVersion, nodeVersion: version };
          return {
            target,
            candidateEntry: candidate,
            entryStamp: captureStamps ? readFileStamp(entry) : undefined,
            manifestPath: manifest,
            manifestStamp,
            nodeCandidate: candidateNode,
            nodeStamp,
            patchPath: resolvedPatch,
            patchStamp,
          };
        }
      } catch { /* another PATH entry may be usable */ }
    }
    throw new LocateError('node');
  }
  if (explicit) throw new LocateError('path');
  return null;
}
