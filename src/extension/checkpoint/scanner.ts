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

type BigStat = import('node:fs').BigIntStats;

interface AbsoluteExclusion { lexical: string; real: string | null }

/** One scan owns the budgets, case-collision index and output across all directories. */
interface ScanContext {
  options: ScanWorkspaceOptions;
  policy: ScopePolicy;
  hooks: ScanHooks;
  checkBudget: () => void;
  excludedAbs: AbsoluteExclusion[];
  seenLower: Map<string, string>;
  scannedEntries: number;
  result: ScanResult;
}

interface ScanEntry {
  frame: DirFrame;
  name: string;
  childAbs: string;
  childRel: string;
  pathKey: string;
  st: BigStat;
}

async function lstatBig(target: string): Promise<BigStat> {
  return fs.lstat(target, { bigint: true });
}

async function safeRealpath(
  target: string, failCode: 'ROOT_INVALID' | 'DIR_READ_FAILED' | 'FILE_READ_FAILED' | 'SCAN_UNSTABLE',
): Promise<string> {
  try {
    return await fs.realpath(target);
  } catch (error) {
    const detailCode = errnoOf(error);
    const code = detailCode === 'ENOENT' && failCode !== 'ROOT_INVALID' ? 'SCAN_UNSTABLE' : failCode;
    throw new CheckpointError(code, `realpath failed for ${target}`, { cause: error, ...(detailCode ? { detailCode } : {}) });
  }
}

async function resolveRoot(options: ScanWorkspaceOptions, rootInputAbs: string) {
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

  return { rootReal, rootIdentity, rootCanonicalLstat };
}

async function resolveExclusions(
  options: ScanWorkspaceOptions, rootInputAbs: string, rootReal: string,
): Promise<AbsoluteExclusion[]> {
  const excludedAbs: AbsoluteExclusion[] = [];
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
  return excludedAbs;
}

function isExcludedAbsolute(ctx: ScanContext, absPath: string, realPath: string | null): boolean {
  const { rootPath: rootReal } = ctx.result;
  for (const ex of ctx.excludedAbs) {
    if (isContainedPath(ex.lexical, absPath) && !isSamePath(ex.lexical, rootReal)) return true;
    if (ex.real && realPath && isContainedPath(ex.real, realPath)) return true;
    if (ex.real && isContainedPath(ex.real, absPath)) return true;
  }
  return false;
}

function pushExcluded(ctx: ScanContext, pathKey: string, kind: ExcludedKind, reason: ExcludeReason, st: BigStat): void {
  ctx.result.excluded.push({
    pathKey,
    kind,
    reason,
    size: kind !== 'directory' && kind !== 'link' ? Number(st.size) : null,
    mtimeMs: Number(st.mtimeMs),
  });
}

function checkDirectoryPath(frame: DirFrame, realBefore: string, rootReal: string): void {
  if (!isSamePath(realBefore, frame.realDir) || !isContainedPath(rootReal, realBefore)
    || (frame.parentReal && !isSamePath(path.dirname(realBefore), frame.parentReal))) {
    throw new CheckpointError('SCAN_UNSTABLE', `directory realpath escaped or moved: ${frame.absDir}`);
  }
}

async function readDirectory(ctx: ScanContext, frame: DirFrame): Promise<string[]> {
  const { checkBudget, hooks } = ctx;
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
  checkDirectoryPath(frame, realBefore, ctx.result.rootPath);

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
  return [...names].sort();
}

async function verifyDirectoryListing(ctx: ScanContext, frame: DirFrame, sortedNames: string[]): Promise<void> {
  // Second readdir comparison: NTFS directory mtime updates can be lazy/deferred, so a second
  // listing is what reliably proves no entries were added/removed during enumeration of this dir.
  ctx.checkBudget();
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
}

async function queueDirectory(ctx: ScanContext, entry: ScanEntry, childFrames: DirFrame[]): Promise<void> {
  const { frame, name, childAbs, childRel, pathKey, st } = entry;
  const dirReason = classifyDirectoryName(name, ctx.policy);
  if (dirReason) {
    pushExcluded(ctx, pathKey, 'directory', dirReason, st);
    return;
  }
  const childReal = await safeRealpath(childAbs, 'DIR_READ_FAILED');
  if (!isContainedPath(ctx.result.rootPath, childReal) || !isSamePath(childReal, path.join(frame.realDir, name))) {
    throw new CheckpointError('SCAN_UNSTABLE', `directory realpath does not match lexical parent: ${childAbs}`);
  }
  if (isExcludedAbsolute(ctx, childAbs, childReal)) {
    pushExcluded(ctx, pathKey, 'directory', 'extension_storage', st);
    return;
  }
  childFrames.push({
    absDir: childAbs,
    relDir: childRel,
    realDir: childReal,
    dev: String(st.dev),
    ino: String(st.ino),
    parentReal: frame.realDir,
  });
  ctx.result.directories.push(pathKey);
}

function checkOpenedFile(entry: ScanEntry, openedStat: BigStat, policy: ScopePolicy): void {
  const { st, childAbs } = entry;
  if (!openedStat.isFile() || openedStat.dev !== st.dev || openedStat.ino !== st.ino || openedStat.size !== st.size) {
    throw new CheckpointError('SCAN_UNSTABLE', `file replaced between lstat and open: ${childAbs}`);
  }
  if (openedStat.size > BigInt(policy.maxFileBytes)) {
    throw new CheckpointError('SCAN_UNSTABLE', `file grew past maxFileBytes during scan: ${childAbs}`);
  }
}

/** Read exactly the opened size, check for growth, and close before invoking the post-read hook. */
async function readStableFile(ctx: ScanContext, entry: ScanEntry): Promise<{ content: Buffer; openedStat: BigStat }> {
  const { childAbs, pathKey } = entry;
  const { hooks, policy, checkBudget } = ctx;
  try { await hooks.beforeFileOpen?.(childAbs, pathKey); }
  catch (error) { throw asCheckpointScanError(error, 'FILE_READ_FAILED', `beforeFileOpen hook failed: ${childAbs}`); }
  let handle: import('node:fs/promises').FileHandle | undefined;
  let content: Buffer;
  let openedStat: BigStat;
  try {
    handle = await fs.open(childAbs, fsConstants.O_RDONLY);
    openedStat = await handle.stat({ bigint: true });
    checkOpenedFile(entry, openedStat, policy);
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
  return { content, openedStat };
}

function checkReadIdentity(childAbs: string, openedStat: BigStat, lstAfter: BigStat): void {
  if (!lstAfter.isFile() || lstAfter.isSymbolicLink() || lstAfter.dev !== openedStat.dev || lstAfter.ino !== openedStat.ino
    || lstAfter.size !== openedStat.size || lstAfter.mtimeNs !== openedStat.mtimeNs) {
    throw new CheckpointError('SCAN_UNSTABLE', `file identity/content changed after read: ${childAbs}`);
  }
}

async function readParentStat(frame: DirFrame): Promise<BigStat> {
  try { return await lstatBig(frame.absDir); } catch (error) {
    throw asCheckpointScanError(error, 'DIR_READ_FAILED', 'parent lstat failed after file read');
  }
}

// Post-read identity checks catch replacement (delete+recreate), symlink swap and truncation after close.
async function verifyReadPath(ctx: ScanContext, entry: ScanEntry, openedStat: BigStat): Promise<BigStat | undefined> {
  const { frame, name, childAbs, pathKey } = entry;
  let lstAfter: BigStat;
  try {
    lstAfter = await lstatBig(childAbs);
  } catch (error) {
    throw asCheckpointScanError(error, 'FILE_READ_FAILED', `post-read lstat failed: ${childAbs}`);
  }
  checkReadIdentity(childAbs, openedStat, lstAfter);
  const parentLstat = await readParentStat(frame);
  if (String(parentLstat.dev) !== frame.dev || String(parentLstat.ino) !== frame.ino) {
    throw new CheckpointError('SCAN_UNSTABLE', `parent directory identity changed during file read: ${frame.absDir}`);
  }
  const realAfter = await safeRealpath(childAbs, 'FILE_READ_FAILED');
  const inPlace = isSamePath(realAfter, path.join(frame.realDir, name)) && isContainedPath(ctx.result.rootPath, realAfter);
  if (isExcludedAbsolute(ctx, childAbs, realAfter)) {
    pushExcluded(ctx, pathKey, 'file', 'extension_storage', lstAfter);
    return undefined;
  }
  if (!inPlace) {
    throw new CheckpointError('SCAN_UNSTABLE', `file realpath outside expected parent: ${childAbs}`);
  }
  return lstAfter;
}

async function scanRegularFile(ctx: ScanContext, entry: ScanEntry): Promise<void> {
  const { pathKey, st } = entry;
  const { policy, options, result } = ctx;
  // Use the exact same policy predicate as manifest validation so every emitted file
  // could be accepted by validateBaselineManifest/validateReconciledManifest.
  // Regular files named .git/build/dist/out/target/obj/node_modules are excluded by their
  // directory-class policy (vcs/artifact/dependency), not captured as ordinary text.
  const fileReason = isPathKeyExcludedByPolicy(pathKey, policy);
  if (fileReason) {
    pushExcluded(ctx, pathKey, 'file', fileReason, st);
    return;
  }
  if (st.size > BigInt(policy.maxFileBytes)) {
    pushExcluded(ctx, pathKey, 'file', 'too_large', st);
    return;
  }

  const { content, openedStat } = await readStableFile(ctx, entry);
  const lstAfter = await verifyReadPath(ctx, entry, openedStat);
  if (!lstAfter) return;

  const mtimeMs = Number(openedStat.mtimeMs);
  const size = Number(openedStat.size);
  if (!isPlainTextBuffer(content)) {
    pushExcluded(ctx, pathKey, 'file', 'binary', lstAfter);
    return;
  }

  const text = decodeUtf8(content);
  const sha256 = createHash('sha256').update(content).digest('hex');
  result.totalBytes += size;
  if (result.files.length + 1 > policy.maxFiles || result.totalBytes > policy.maxTotalBytes) {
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
  result.files.push(meta);
  await options.onFile?.({ ...meta, content });
}

function registerEntry(ctx: ScanContext, childRel: string): string {
  const { seenLower } = ctx;
  const pathKey = normalizeRelativePath(childRel);
  const lowerKey = pathKey.toLowerCase();
  const prior = seenLower.get(lowerKey);
  if (prior !== undefined && prior !== pathKey) {
    throw new CheckpointError('PATH_AMBIGUOUS', `case-colliding paths cannot coexist safely: ${prior} vs ${pathKey}`, { pathKey });
  }
  seenLower.set(lowerKey, pathKey);
  return pathKey;
}

function excludedKind(st: BigStat): ExcludedKind {
  if (st.isSymbolicLink()) return 'link';
  if (st.isDirectory()) return 'directory';
  return st.isFile() ? 'file' : 'other';
}

async function scanEntry(ctx: ScanContext, frame: DirFrame, name: string, childFrames: DirFrame[]): Promise<void> {
  ctx.checkBudget();
  ctx.scannedEntries++;
  if (ctx.scannedEntries > ctx.policy.maxScannedEntries) {
    throw new CheckpointError('BUDGET_EXCEEDED', 'scan entry count budget exceeded');
  }
  const childRel = frame.relDir ? `${frame.relDir}/${name}` : name;
  const pathKey = registerEntry(ctx, childRel);
  const childAbs = path.join(frame.absDir, name);
  let st: BigStat;
  try {
    st = await lstatBig(childAbs);
  } catch (error) {
    throw asCheckpointScanError(error, 'FILE_READ_FAILED', `lstat failed for ${childAbs}`);
  }

  // Cheap lexical check first; realpath checked below for non-links before capture.
  if (isExcludedAbsolute(ctx, childAbs, null)) {
    pushExcluded(ctx, pathKey, excludedKind(st), 'extension_storage', st);
    return;
  }

  if (st.isSymbolicLink()) {
    pushExcluded(ctx, pathKey, 'link', 'link', st);
    return;
  }

  const entry = { frame, name, childAbs, childRel, pathKey, st };
  if (st.isDirectory()) return queueDirectory(ctx, entry, childFrames);
  if (!st.isFile()) {
    pushExcluded(ctx, pathKey, 'other', 'non_regular', st);
    return;
  }
  return scanRegularFile(ctx, entry);
}

async function verifyRoot(ctx: ScanContext, rootInputAbs: string): Promise<void> {
  const { hooks, checkBudget } = ctx;
  const { rootPath: rootReal, rootIdentity } = ctx.result;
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

  const { rootReal, rootIdentity, rootCanonicalLstat } = await resolveRoot(options, rootInputAbs);
  const excludedAbs = await resolveExclusions(options, rootInputAbs, rootReal);
  const result: ScanResult = {
    rootPath: rootReal, rootIdentity, files: [], excluded: [], directories: [], totalBytes: 0,
  };
  const ctx: ScanContext = {
    options, policy, hooks, checkBudget, excludedAbs, result, seenLower: new Map(), scannedEntries: 0,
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
    const sortedNames = await readDirectory(ctx, frame);
    const childFrames: DirFrame[] = [];
    for (const name of sortedNames) {
      await scanEntry(ctx, frame, name, childFrames);
    }
    await verifyDirectoryListing(ctx, frame, sortedNames);

    // Push in reverse so next pop processes sorted directories deterministically.
    for (let i = childFrames.length - 1; i >= 0; i--) {
      stack.push(childFrames[i] as DirFrame);
    }
  }

  await verifyRoot(ctx, rootInputAbs);
  sortByPathKey(result.files);
  sortByPathKey(result.excluded);
  result.directories.sort();
  return result;
}
