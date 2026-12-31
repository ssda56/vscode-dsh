import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  CheckpointError,
  type ExcludedEntry,
  type ExcludeReason,
  type ExcludedKind,
  type ScanHooks,
  type ScopePolicy,
  type ScopePolicyInput,
} from './types.js';
import {
  classifyDirectoryName,
  countTextLines,
  decodeUtf8,
  isContainedPath,
  isPlainTextBuffer,
  isPathKeyExcludedByPolicy,
  isSamePath,
  normalizeRelativePath,
  resolveScopePolicy,
} from './scope.js';

export interface ScannedFileMeta {
  pathKey: string;
  sha256: string;
  size: number;
  lineCount: number;
  dev: string;
  ino: string;
  mtimeMs: number;
}

export interface ScannedFileCapture extends ScannedFileMeta {
  /** Exact raw bytes (CRLF, BOM and uncommitted content preserved verbatim). */
  content: Buffer;
}

export interface ScanResult {
  rootPath: string;
  rootIdentity: string;
  files: ScannedFileMeta[];
  excluded: ExcludedEntry[];
  /** Path keys of every traversed real directory (empty directories included; root excluded). */
  directories: string[];
  totalBytes: number;
}

export interface ScanWorkspaceOptions {
  workspaceRoot: string;
  policy?: ScopePolicyInput;
  excludeAbsolutePaths?: string[];
  expectedRootPath?: string;
  expectedRootIdentity?: string;
  signal?: AbortSignal;
  now?: () => number;
  hooks?: ScanHooks;
  /** Called with exact file bytes; exceptions abort the scan (fail-closed). */
  onFile?(capture: ScannedFileCapture): Promise<void> | void;
}

interface DirFrame {
  absDir: string;
  relDir: string;
  realDir: string;
  dev: string;
  ino: string;
  parentReal: string | null;
}

function errnoOf(error: unknown): string | undefined {
  if (error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code;
  }
  return undefined;
}

function asCheckpointScanError(error: unknown, fallbackCode: 'DIR_READ_FAILED' | 'FILE_READ_FAILED', message: string): CheckpointError {
  if (error instanceof CheckpointError) return error;
  const detailCode = errnoOf(error);
  // ENOENT mid-walk (entry vanished after readdir) is scan instability, never clean absence.
  const code = detailCode === 'ENOENT' ? 'SCAN_UNSTABLE' : fallbackCode;
  return new CheckpointError(code, message, { cause: error, ...(detailCode ? { detailCode } : {}) });
}

function sortByPathKey<T extends { pathKey: string }>(items: T[]): T[] {
  items.sort((a, b) => (a.pathKey < b.pathKey ? -1 : a.pathKey > b.pathKey ? 1 : 0));
  return items;
}

/**
 * Strict fail-closed workspace scanner.
 * - lstat + realpath + bigint inode/device identity before/after open and read
 * - never follows symlinks/junctions; links are recorded in excluded[] without reading targets
 * - any non-ENOENT I/O failure, ENOENT mid-walk instability, root/parent identity drift or budget overrun rejects
 */
export async function scanWorkspace(options: ScanWorkspaceOptions): Promise<ScanResult> {
  const policy: ScopePolicy = resolveScopePolicy(options.policy);
  const now = options.now ?? Date.now;
  const startMs = now();
  const hooks = options.hooks ?? {};
  const signal = options.signal;

  const checkBudget = (): void => {
    if (signal?.aborted) {
      throw new CheckpointError('ABORTED', 'scan aborted');
    }
    if (now() - startMs > policy.maxDurationMs) {
      throw new CheckpointError('BUDGET_EXCEEDED', 'scan time budget exceeded');
    }
  };

  if (typeof options.workspaceRoot !== 'string' || !options.workspaceRoot.trim()) {
    throw new CheckpointError('ROOT_INVALID', 'workspaceRoot must be a non-empty path');
  }
  const rootInputAbs = path.resolve(options.workspaceRoot);

  const lstatBig = async (target: string): Promise<import('node:fs').BigIntStats> => {
    return fs.lstat(target, { bigint: true });
  };
  type BigStat = import('node:fs').BigIntStats;

  const safeRealpath = async (target: string, failCode: 'ROOT_INVALID' | 'DIR_READ_FAILED' | 'FILE_READ_FAILED' | 'SCAN_UNSTABLE'): Promise<string> => {
    try {
      return await fs.realpath(target);
    } catch (error) {
      const detailCode = errnoOf(error);
      const code = detailCode === 'ENOENT' && failCode !== 'ROOT_INVALID' ? 'SCAN_UNSTABLE' : failCode;
      throw new CheckpointError(code, `realpath failed for ${target}`, { cause: error, ...(detailCode ? { detailCode } : {}) });
    }
  };

  let rootLstat: BigStat;
  try {
    rootLstat = await lstatBig(rootInputAbs);
  } catch (error) {
    const detailCode = errnoOf(error);
    throw new CheckpointError('ROOT_INVALID', `workspace root lstat failed: ${rootInputAbs}`, { cause: error, ...(detailCode ? { detailCode } : {}) });
  }
  if (!rootLstat.isDirectory() || rootLstat.isSymbolicLink()) {
    throw new CheckpointError('ROOT_INVALID', `workspace root is not a real directory: ${rootInputAbs}`);
  }
  const rootReal = await safeRealpath(rootInputAbs, 'ROOT_INVALID');
  let rootCanonicalLstat: BigStat;
  try {
    rootCanonicalLstat = await lstatBig(rootReal);
  } catch (error) {
    throw asCheckpointScanError(error, 'DIR_READ_FAILED', 'root canonical lstat failed');
  }
  if (!rootCanonicalLstat.isDirectory() || rootCanonicalLstat.isSymbolicLink()) {
    throw new CheckpointError('ROOT_INVALID', 'canonical workspace root is not a real directory');
  }
  const rootIdentity = `${rootCanonicalLstat.dev}:${rootCanonicalLstat.ino}`;
  if (options.expectedRootPath && !isSamePath(rootReal, options.expectedRootPath)) {
    throw new CheckpointError('ROOT_MISMATCH', 'workspace canonical root differs from baseline root');
  }
  if (options.expectedRootIdentity && rootIdentity !== options.expectedRootIdentity) {
    throw new CheckpointError('ROOT_MISMATCH', 'workspace root identity differs from baseline root');
  }

  const excludedAbs: { lexical: string; real: string | null }[] = [];
  for (const raw of options.excludeAbsolutePaths ?? []) {
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new CheckpointError('PATH_INVALID', 'excludeAbsolutePaths entries must be non-empty strings');
    }
    const lexical = path.resolve(raw);
    if (isSamePath(lexical, rootInputAbs) || isSamePath(lexical, rootReal)) {
      throw new CheckpointError('ROOT_INVALID', 'workspace root itself cannot be an exclusion');
    }
    let real: string | null = null;
    try {
      real = await fs.realpath(lexical);
    } catch (error) {
      const detailCode = errnoOf(error);
      if (detailCode !== 'ENOENT') {
        throw new CheckpointError('DIR_READ_FAILED', `cannot resolve exclusion path ${lexical}`, { cause: error, ...(detailCode ? { detailCode } : {}) });
      }
    }
    excludedAbs.push({ lexical, real });
  }

  const isExcludedAbsolute = (absPath: string, realPath: string | null): boolean => {
    for (const ex of excludedAbs) {
      if (isContainedPath(ex.lexical, absPath) && !isSamePath(ex.lexical, rootReal)) return true;
      if (ex.real && realPath && isContainedPath(ex.real, realPath)) return true;
      if (ex.real && isContainedPath(ex.real, absPath)) return true;
    }
    return false;
  };

  const files: ScannedFileMeta[] = [];
  const excluded: ExcludedEntry[] = [];
  const directories: string[] = [];
  const seenLower = new Map<string, string>();
  let scannedEntries = 0;
  let capturedCount = 0;
  let capturedBytes = 0;

  const pushExcluded = (pathKey: string, kind: ExcludedKind, reason: ExcludeReason, st: BigStat | null): void => {
    excluded.push({
      pathKey,
      kind,
      reason,
      size: st && kind !== 'directory' && kind !== 'link' ? Number(st.size) : null,
      mtimeMs: st ? Number(st.mtimeMs) : null,
    });
  };

  const stack: DirFrame[] = [{
    absDir: rootReal,
    relDir: '',
    realDir: rootReal,
    dev: String(rootCanonicalLstat.dev),
    ino: String(rootCanonicalLstat.ino),
    parentReal: null,
  }];

  while (stack.length > 0) {
    const frame = stack.pop() as DirFrame;
    checkBudget();
    try { await hooks.beforeReadDir?.(frame.absDir, frame.relDir); }
    catch (error) { throw asCheckpointScanError(error, 'DIR_READ_FAILED', `beforeReadDir hook failed: ${frame.absDir}`); }

    let stBefore: BigStat;
    try {
      stBefore = await lstatBig(frame.absDir);
    } catch (error) {
      throw asCheckpointScanError(error, 'DIR_READ_FAILED', `directory lstat failed: ${frame.absDir}`);
    }
    if (!stBefore.isDirectory() || stBefore.isSymbolicLink()
      || String(stBefore.dev) !== frame.dev || String(stBefore.ino) !== frame.ino) {
      throw new CheckpointError('SCAN_UNSTABLE', `directory identity changed before read: ${frame.absDir}`);
    }
    const realBefore = await safeRealpath(frame.absDir, 'DIR_READ_FAILED');
    if (!isSamePath(realBefore, frame.realDir) || !isContainedPath(rootReal, realBefore)
      || (frame.parentReal && !isSamePath(path.dirname(realBefore), frame.parentReal))) {
      throw new CheckpointError('SCAN_UNSTABLE', `directory realpath escaped or moved: ${frame.absDir}`);
    }

    let names: string[];
    try {
      names = await fs.readdir(frame.absDir);
    } catch (error) {
      throw asCheckpointScanError(error, 'DIR_READ_FAILED', `readdir failed: ${frame.absDir}`);
    }
    try { await hooks.afterReadDir?.(frame.absDir, frame.relDir); }
    catch (error) { throw asCheckpointScanError(error, 'DIR_READ_FAILED', `afterReadDir hook failed: ${frame.absDir}`); }
    checkBudget();

    let stAfter: BigStat;
    try {
      stAfter = await lstatBig(frame.absDir);
    } catch (error) {
      throw asCheckpointScanError(error, 'DIR_READ_FAILED', `directory post-lstat failed: ${frame.absDir}`);
    }
    if (stBefore.mtimeNs !== stAfter.mtimeNs || String(stBefore.ino) !== String(stAfter.ino)) {
      throw new CheckpointError('SCAN_UNSTABLE', `directory changed during enumeration: ${frame.absDir}`);
    }

    const childFrames: DirFrame[] = [];
    const sortedNames = [...names].sort();
    for (const name of sortedNames) {
      checkBudget();
      scannedEntries++;
      if (scannedEntries > policy.maxScannedEntries) {
        throw new CheckpointError('BUDGET_EXCEEDED', 'scan entry count budget exceeded');
      }
      const childRel = frame.relDir ? `${frame.relDir}/${name}` : name;
      const pathKey = normalizeRelativePath(childRel);
      const lowerKey = pathKey.toLowerCase();
      const prior = seenLower.get(lowerKey);
      if (prior !== undefined && prior !== pathKey) {
        throw new CheckpointError('PATH_AMBIGUOUS', `case-colliding paths cannot coexist safely: ${prior} vs ${pathKey}`, { pathKey });
      }
      seenLower.set(lowerKey, pathKey);

      const childAbs = path.join(frame.absDir, name);
      let st: BigStat;
      try {
        st = await lstatBig(childAbs);
      } catch (error) {
        throw asCheckpointScanError(error, 'FILE_READ_FAILED', `lstat failed for ${childAbs}`);
      }

      const kindForExcluded = (): ExcludedKind => st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'directory' : st.isFile() ? 'file' : 'other';

      // Cheap lexical check first; realpath checked below for non-links before capture.
      if (isExcludedAbsolute(childAbs, null)) {
        pushExcluded(pathKey, kindForExcluded(), 'extension_storage', st);
        continue;
      }

      if (st.isSymbolicLink()) {
        pushExcluded(pathKey, 'link', 'link', st);
        continue;
      }

      if (st.isDirectory()) {
        const dirReason = classifyDirectoryName(name, policy);
        if (dirReason) {
          pushExcluded(pathKey, 'directory', dirReason, st);
          continue;
        }
        const childReal = await safeRealpath(childAbs, 'DIR_READ_FAILED');
        if (!isContainedPath(rootReal, childReal) || !isSamePath(childReal, path.join(frame.realDir, name))) {
          throw new CheckpointError('SCAN_UNSTABLE', `directory realpath does not match lexical parent: ${childAbs}`);
        }
        if (isExcludedAbsolute(childAbs, childReal)) {
          pushExcluded(pathKey, 'directory', 'extension_storage', st);
          continue;
        }
        childFrames.push({
          absDir: childAbs,
          relDir: childRel,
          realDir: childReal,
          dev: String(st.dev),
          ino: String(st.ino),
          parentReal: frame.realDir,
        });
        directories.push(pathKey);
        continue;
      }

      if (!st.isFile()) {
        pushExcluded(pathKey, 'other', 'non_regular', st);
        continue;
      }

      // Use the exact same policy predicate as manifest validation so every emitted file
      // could be accepted by validateBaselineManifest/validateReconciledManifest.
      // Regular files named .git/build/dist/out/target/obj/node_modules are excluded by their
      // directory-class policy (vcs/artifact/dependency), not captured as ordinary text.
      const fileReason = isPathKeyExcludedByPolicy(pathKey, policy);
      if (fileReason) {
        pushExcluded(pathKey, 'file', fileReason, st);
        continue;
      }
      if (st.size > BigInt(policy.maxFileBytes)) {
        pushExcluded(pathKey, 'file', 'too_large', st);
        continue;
      }

      try { await hooks.beforeFileOpen?.(childAbs, pathKey); }
      catch (error) { throw asCheckpointScanError(error, 'FILE_READ_FAILED', `beforeFileOpen hook failed: ${childAbs}`); }
      let handle: import('node:fs/promises').FileHandle | undefined;
      let content: Buffer;
      let openedStat: BigStat;
      try {
        handle = await fs.open(childAbs, fsConstants.O_RDONLY);
        openedStat = await handle.stat({ bigint: true });
        if (!openedStat.isFile() || openedStat.dev !== st.dev || openedStat.ino !== st.ino || openedStat.size !== st.size) {
          throw new CheckpointError('SCAN_UNSTABLE', `file replaced between lstat and open: ${childAbs}`);
        }
        if (openedStat.size > BigInt(policy.maxFileBytes)) {
          throw new CheckpointError('SCAN_UNSTABLE', `file grew past maxFileBytes during scan: ${childAbs}`);
        }
        content = Buffer.allocUnsafe(Number(openedStat.size));
        let offset = 0;
        while (offset < content.length) {
          const { bytesRead } = await handle.read(content, offset, content.length - offset, offset);
          if (bytesRead === 0) {
            throw new CheckpointError('SCAN_UNSTABLE', `unexpected EOF during read: ${childAbs}`);
          }
          offset += bytesRead;
        }
        const extra = Buffer.alloc(1);
        const { bytesRead: extraRead } = await handle.read(extra, 0, 1, content.length);
        if (extraRead !== 0) {
          throw new CheckpointError('SCAN_UNSTABLE', `file grew while reading: ${childAbs}`);
        }
        const afterHandleStat = await handle.stat({ bigint: true });
        if (afterHandleStat.mtimeNs !== openedStat.mtimeNs || afterHandleStat.size !== openedStat.size) {
          throw new CheckpointError('SCAN_UNSTABLE', `file changed while reading: ${childAbs}`);
        }
      } catch (error) {
        throw asCheckpointScanError(error, 'FILE_READ_FAILED', `file read failed: ${childAbs}`);
      } finally {
        if (handle) {
          try { await handle.close(); } catch { /* handle already closed or unreadable; post-checks verify state */ }
        }
      }

      try { await hooks.afterFileRead?.(childAbs, pathKey); }
      catch (error) { throw asCheckpointScanError(error, 'FILE_READ_FAILED', `afterFileRead hook failed: ${childAbs}`); }
      checkBudget();

      // Post-read identity checks catch replacement (delete+recreate), symlink swap and truncation after close.
      let lstAfter: BigStat;
      try {
        lstAfter = await lstatBig(childAbs);
      } catch (error) {
        throw asCheckpointScanError(error, 'FILE_READ_FAILED', `post-read lstat failed: ${childAbs}`);
      }
      if (!lstAfter.isFile() || lstAfter.isSymbolicLink() || lstAfter.dev !== openedStat.dev || lstAfter.ino !== openedStat.ino
        || lstAfter.size !== openedStat.size || lstAfter.mtimeNs !== openedStat.mtimeNs) {
        throw new CheckpointError('SCAN_UNSTABLE', `file identity/content changed after read: ${childAbs}`);
      }
      const parentLstat = await (async (): Promise<BigStat> => {
        try { return await lstatBig(frame.absDir); } catch (error) {
          throw asCheckpointScanError(error, 'DIR_READ_FAILED', 'parent lstat failed after file read');
        }
      })();
      if (String(parentLstat.dev) !== frame.dev || String(parentLstat.ino) !== frame.ino) {
        throw new CheckpointError('SCAN_UNSTABLE', `parent directory identity changed during file read: ${frame.absDir}`);
      }
      const realAfter = await safeRealpath(childAbs, 'FILE_READ_FAILED');
      if (!isSamePath(realAfter, path.join(frame.realDir, name)) || !isContainedPath(rootReal, realAfter)
        || isExcludedAbsolute(childAbs, realAfter)) {
        if (isExcludedAbsolute(childAbs, realAfter)) {
          pushExcluded(pathKey, 'file', 'extension_storage', lstAfter);
          continue;
        }
        throw new CheckpointError('SCAN_UNSTABLE', `file realpath outside expected parent: ${childAbs}`);
      }

      const mtimeMs = Number(openedStat.mtimeMs);
      const size = Number(openedStat.size);
      if (!isPlainTextBuffer(content)) {
        pushExcluded(pathKey, 'file', 'binary', lstAfter);
        continue;
      }

      const text = decodeUtf8(content);
      const sha256 = createHash('sha256').update(content).digest('hex');
      capturedCount++;
      capturedBytes += size;
      if (capturedCount > policy.maxFiles || capturedBytes > policy.maxTotalBytes) {
        throw new CheckpointError('BUDGET_EXCEEDED', 'captured file count or byte budget exceeded');
      }
      const meta: ScannedFileMeta = {
        pathKey,
        sha256,
        size,
        lineCount: countTextLines(text),
        dev: openedStat.dev.toString(),
        ino: openedStat.ino.toString(),
        mtimeMs,
      };
      files.push(meta);
      await options.onFile?.({ ...meta, content });
    }

    // Second readdir comparison: NTFS directory mtime updates can be lazy/deferred, so a second
    // listing is what reliably proves no entries were added/removed during enumeration of this dir.
    checkBudget();
    let namesEnd: string[];
    try {
      namesEnd = await fs.readdir(frame.absDir);
    } catch (error) {
      throw asCheckpointScanError(error, 'DIR_READ_FAILED', `final readdir failed: ${frame.absDir}`);
    }
    if (namesEnd.length !== sortedNames.length) {
      throw new CheckpointError('SCAN_UNSTABLE', `directory entries changed during scan: ${frame.absDir}`);
    }
    const endSet = new Set(namesEnd);
    for (const name of sortedNames) {
      if (!endSet.has(name)) {
        throw new CheckpointError('SCAN_UNSTABLE', `directory entry removed during scan: ${frame.absDir}/${name}`);
      }
    }

    // Push in reverse so next pop processes sorted directories deterministically.
    for (let i = childFrames.length - 1; i >= 0; i--) {
      stack.push(childFrames[i] as DirFrame);
    }
  }

  try { await hooks.beforeScanFinish?.(rootReal); }
  catch (error) { throw asCheckpointScanError(error, 'DIR_READ_FAILED', 'beforeScanFinish hook failed'); }
  checkBudget();
  try {
    const rootEnd = await lstatBig(rootReal);
    const rootEndReal = await fs.realpath(rootInputAbs);
    if (!rootEnd.isDirectory() || rootEnd.isSymbolicLink() || String(rootEnd.dev) + ':' + String(rootEnd.ino) !== rootIdentity
      || !isSamePath(rootEndReal, rootReal)) {
      throw new CheckpointError('ROOT_UNSTABLE', 'workspace root changed identity during scan');
    }
  } catch (error) {
    throw asCheckpointScanError(error, 'DIR_READ_FAILED', 'final root stability check failed');
  }

  return {
    rootPath: rootReal,
    rootIdentity,
    files: sortByPathKey(files),
    excluded: sortByPathKey(excluded),
    directories: directories.sort(),
    totalBytes: capturedBytes,
  };
}
