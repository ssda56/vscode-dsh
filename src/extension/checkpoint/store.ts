/**
 * Pure Node content-addressed checkpoint store.
 *
 * Primary APIs for restore / controller:
 *   const store = createCheckpointStore({ rootDir });
 *   await store.createBaseline({ workspaceRoot, turnId, policy?, excludeAbsolutePaths? });
 *   await store.reconcile({ workspaceRoot, turnId, outcome? });
 *   await store.loadBaseline(turnId, { verifyBlobs? });
 *   await store.loadReconcile(turnId);   // cross-checks baselineDigest/root/scopePolicy
 *   await store.loadTurn(turnId);
 *   store.readPromptState(turnId);       // strict UNSENT/SENT/LEGACY_UNKNOWN marker read (synchronous)
 *   store.markPromptSent(turnId);        // synchronous atomic UNSENT/legacy -> SENT before Prompt RPC
 *   await store.readBlob(sha256);        // verifies CAS SHA-256 on every read
 *   await store.verifyTurnBlobs(turnId);
 *   await store.deleteTurn(turnId, { force });
 *   await store.pruneUnreferencedBlobs({ olderThanMs });
 *
 * Commit model: blobs are written to CAS first; the manifest is sealed with a SHA-256
 * digest over canonical JSON and published exclusively with state='COMMITTED'.
 * Any failure before publication leaves NO committed manifest, and loadBaseline fails closed.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  CheckpointError,
  type BaselineManifest,
  type CaptureSource,
  type ChangeStatus,
  type ChangeType,
  type CreateBaselineInput,
  type ExcludedEntry,
  type LoadedTurn,
  type ManifestFile,
  type PromptState,
  type ReconciledManifest,
  type ReconcileInput,
  type ScanHooks,
  type ScopePolicy,
  type StoreHooks,
  type TurnChange,
  type TurnOutcome,
} from './types.js';
import {
  assertValidTurnId,
  computeLineDelta,
  decodeUtf8,
  isContainedPath,
  isSamePath,
  resolveScopePolicy,
} from './scope.js';
import { scanWorkspace } from './scanner.js';
import { GarbageCollector } from './storage/garbageCollector.js';
import {
  assertReconcileBoundToBaseline,
  computeChangeSummary,
  computeFileId,
  computeManifestDigest,
  decodeManifestJson,
  hashScopePolicy,
  isHex64,
  sha256Hex,
  validateBaselineManifest,
  validateReconciledManifest,
} from './storage/manifestCodec.js';
import { PromptMarkerStore } from './storage/promptMarkerStore.js';

// Preserve the store's public exports; the implementations now live in the pure codec.
export { computeFileId, hashScopePolicy, validateBaselineManifest, validateReconciledManifest };
export { PROMPT_STATE_FILE, PROMPT_STATE_MAX_BYTES } from './storage/promptMarkerStore.js';

export const DEFAULT_MIN_FREE_BYTES = 16 * 1024 * 1024;

export interface CheckpointStoreOptions {
  /** Extension-private root directory for this store (e.g. storageUri/checkpoints/<sessionKey>). */
  rootDir: string;
  /** Minimum free disk bytes to retain after writes (default 16 MiB; pass 0 to only check pending bytes). */
  minFreeBytes?: number;
  storeHooks?: StoreHooks;
  scanHooks?: ScanHooks;
}

export interface LoadOptions {
  verifyBlobs?: boolean;
}

export interface DeleteTurnOptions {
  /** Explicit confirmation to discard pending review / recoverable snapshots. */
  force?: boolean;
}

const TURN_OUTCOMES = new Set<TurnOutcome>(['completed', 'cancelled', 'interrupted', 'failed']);
const CAPTURE_SOURCES = new Set<CaptureSource>(['turn_end', 'restart_recovery']);

/** Host-side lookup by turnId + fileId only; forged or cross-turn IDs return undefined. */
export function findTurnChange(
  manifest: ReconciledManifest,
  turnId: string,
  fileId: string,
): TurnChange | undefined {
  if (manifest.turnId !== turnId || typeof fileId !== 'string' || !fileId) return undefined;
  for (const change of manifest.changes) {
    if (change.fileId === fileId && computeFileId(manifest.turnId, change.pathKey) === change.fileId) {
      return change;
    }
  }
  return undefined;
}

function errnoOf(error: unknown): string | undefined {
  if (error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code;
  }
  return undefined;
}

function wrapStorageError(
  error: unknown,
  fallbackCode: 'STORAGE_WRITE_FAILED' | 'STORAGE_READ_FAILED' | 'MANIFEST_INVALID',
  message: string,
): CheckpointError {
  if (error instanceof CheckpointError) return error;
  const detailCode = errnoOf(error);
  if (detailCode === 'ENOSPC') {
    return new CheckpointError('INSUFFICIENT_SPACE', message, { cause: error, detailCode });
  }
  return new CheckpointError(fallbackCode, message, { cause: error, ...(detailCode ? { detailCode } : {}) });
}

function invalidManifest(message: string): never {
  throw new CheckpointError('MANIFEST_INVALID', message);
}

/** Same case-insensitive equal/ancestor cover rule used by restore's findExcludedCover. */
function findExcludedCover(pathKey: string, excluded: readonly ExcludedEntry[]): ExcludedEntry | undefined {
  const lower = pathKey.toLowerCase();
  for (const entry of excluded) {
    const ex = entry.pathKey.toLowerCase();
    if (lower === ex || lower.startsWith(ex + '/')) return entry;
  }
  return undefined;
}

function findPathAncestor(pathKey: string, byLower: ReadonlyMap<string, string>): string | undefined {
  const segments = pathKey.split('/');
  for (let i = 1; i < segments.length; i++) {
    const found = byLower.get(segments.slice(0, i).join('/').toLowerCase());
    if (found !== undefined) return found;
  }
  return undefined;
}

function hasPathDescendant(pathKey: string, items: readonly { pathKey: string }[]): boolean {
  const prefix = pathKey.toLowerCase() + '/';
  return items.some(item => item.pathKey.toLowerCase().startsWith(prefix));
}

export class CheckpointStore {
  readonly rootDir: string;
  readonly defaultMinFreeBytes: number;
  private readonly storeHooks: StoreHooks;
  private readonly scanHooks: ScanHooks;
  private readonly promptMarkers: PromptMarkerStore;
  private readonly garbageCollector: GarbageCollector;
  private canonicalRootPromise: Promise<string> | null = null;

  constructor(options: CheckpointStoreOptions) {
    if (!options || typeof options.rootDir !== 'string' || !options.rootDir.trim()) {
      throw new CheckpointError('STORAGE_WRITE_FAILED', 'CheckpointStore rootDir must be a non-empty path');
    }
    if (options.minFreeBytes !== undefined && (!Number.isSafeInteger(options.minFreeBytes) || options.minFreeBytes < 0)) {
      throw new CheckpointError('STORAGE_WRITE_FAILED', 'minFreeBytes must be a non-negative safe integer');
    }
    this.rootDir = path.resolve(options.rootDir);
    this.defaultMinFreeBytes = options.minFreeBytes ?? DEFAULT_MIN_FREE_BYTES;
    this.storeHooks = options.storeHooks ?? {};
    this.scanHooks = options.scanHooks ?? {};
    this.promptMarkers = new PromptMarkerStore({ rootDir: this.rootDir, storeHooks: this.storeHooks });
    this.garbageCollector = new GarbageCollector({
      getCanonicalRoot: () => this.getCanonicalRoot(),
      turnDir: turnId => this.turnDir(turnId),
      loadBaseline: turnId => this.loadBaseline(turnId),
      readJsonFile: (filePath, missingCode) => this.readJsonFile(filePath, missingCode),
    });
  }

  /** Resolves and caches the canonical realpath of the private storage root. */
  getCanonicalRoot(): Promise<string> {
    if (!this.canonicalRootPromise) {
      this.canonicalRootPromise = (async () => {
        try {
          await fs.mkdir(this.rootDir, { recursive: true });
          const st = await fs.lstat(this.rootDir);
          if (!st.isDirectory()) throw new Error('storage root is not a directory');
          return await fs.realpath(this.rootDir);
        } catch (error) {
          this.canonicalRootPromise = null;
          throw wrapStorageError(error, 'STORAGE_WRITE_FAILED', 'cannot initialize checkpoint storage root');
        }
      })();
    }
    return this.canonicalRootPromise;
  }

  private async turnDir(turnId: string): Promise<string> {
    assertValidTurnId(turnId);
    const root = await this.getCanonicalRoot();
    const dir = path.resolve(root, 'turns', turnId);
    if (!isContainedPath(root, dir) || !isSamePath(path.dirname(dir), path.resolve(root, 'turns'))) {
      throw new CheckpointError('TURN_ID_INVALID', 'turn directory escaped store root');
    }
    return dir;
  }

  /**
   * Strict Prompt dispatch state read; implementation lives in storage/promptMarkerStore.ts.
   * Missing baseline -> BASELINE_NOT_FOUND; missing marker on a sealed baseline -> LEGACY_UNKNOWN.
   */
  readPromptState(turnId: string): PromptState {
    return this.promptMarkers.readPromptState(turnId);
  }

  /**
   * Synchronous Prompt send-state transition; implementation lives in storage/promptMarkerStore.ts.
   * Runs in the caller's JS turn before Prompt RPC and preserves the strict marker semantics.
   */
  markPromptSent(turnId: string): void {
    this.promptMarkers.markPromptSent(turnId);
  }

  /** Retained white-box seam for existing init-vs-init race characterization. */
  private initializePromptMarkerSync(turnId: string, dir: string, baselineDigest: string): void {
    this.promptMarkers.initializePromptMarkerSync(turnId, dir, baselineDigest);
  }

  private blobPath(sha256: string, root: string): string {
    if (!isHex64(sha256)) invalidManifest('blob hash must be lowercase sha256 hex');
    const target = path.resolve(root, 'objects', sha256.slice(0, 2), sha256);
    if (!isContainedPath(path.resolve(root, 'objects'), target)) {
      throw new CheckpointError('BLOB_CORRUPT', 'blob path escaped objects root');
    }
    return target;
  }

  private async ensureFreeSpace(pendingBytes: number, minFreeOverride?: number): Promise<void> {
    const minFree = minFreeOverride ?? this.defaultMinFreeBytes;
    try {
      const root = await this.getCanonicalRoot();
      const st = this.storeHooks.statfs ? await this.storeHooks.statfs(root) : await fs.statfs(root);
      const bavail = typeof st.bavail === 'bigint' ? st.bavail : BigInt(Math.trunc(st.bavail));
      const bsize = typeof st.bsize === 'bigint' ? st.bsize : BigInt(Math.trunc(st.bsize));
      const free = bavail * bsize;
      const required = BigInt(Math.max(0, Math.trunc(pendingBytes))) + BigInt(minFree);
      if (free < required) {
        throw new CheckpointError('INSUFFICIENT_SPACE', `free disk space ${free} below required ${required}`);
      }
    } catch (error) {
      throw wrapStorageError(error, 'STORAGE_WRITE_FAILED', 'statfs free-space check failed');
    }
  }

  private async writeTempAndRename(dir: string, baseName: string, data: string | Buffer, beforeRename?: (tmp: string) => Promise<void>): Promise<void> {
    await fs.mkdir(dir, { recursive: true });
    const tmpName = `.${baseName}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
    const tmpPath = path.join(dir, tmpName);
    let renamed = false;
    try {
      const handle = await fs.open(tmpPath, 'wx');
      try {
        await handle.writeFile(data);
        await handle.sync();
      } finally {
        await handle.close();
      }
      if (beforeRename) await beforeRename(tmpPath);
      await fs.rename(tmpPath, path.join(dir, baseName));
      renamed = true;
    } catch (error) {
      throw wrapStorageError(error, 'STORAGE_WRITE_FAILED', `atomic write failed for ${baseName}`);
    } finally {
      if (!renamed) {
        try { await fs.unlink(tmpPath); } catch { /* already removed or never created */ }
      }
    }
  }

  /**
   * Writes and fsyncs a private temp file, then publishes it with an exclusive hard link.
   * Returns false when another writer already published the exact target path (EEXIST).
   */
  private async writeTempAndLinkExclusive(
    dir: string,
    baseName: string,
    data: string | Buffer,
    beforePublish?: (tmp: string) => Promise<void>,
  ): Promise<boolean> {
    await fs.mkdir(dir, { recursive: true });
    const targetPath = path.join(dir, baseName);
    const tmpName = `.${baseName}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
    const tmpPath = path.join(dir, tmpName);
    let tempCreated = false;
    try {
      const handle = await fs.open(tmpPath, 'wx');
      tempCreated = true;
      try {
        await handle.writeFile(data);
        await handle.sync();
      } finally {
        await handle.close();
      }
      if (beforePublish) await beforePublish(tmpPath);
      try {
        await fs.link(tmpPath, targetPath);
        return true;
      } catch (error) {
        if (errnoOf(error) === 'EEXIST') return false;
        throw error;
      }
    } catch (error) {
      throw wrapStorageError(error, 'STORAGE_WRITE_FAILED', `atomic publish failed for ${baseName}`);
    } finally {
      if (tempCreated) {
        try { await fs.unlink(tmpPath); } catch { /* published hard link is authoritative; leftover temp is prunable */ }
      }
    }
  }

  private async writeTempAndPublishExclusive(
    dir: string,
    baseName: string,
    data: string | Buffer,
    existsCode: 'BASELINE_EXISTS' | 'RECONCILE_EXISTS',
    beforePublish?: (tmp: string) => Promise<void>,
  ): Promise<void> {
    const created = await this.writeTempAndLinkExclusive(dir, baseName, data, beforePublish);
    if (!created) {
      throw new CheckpointError(existsCode, `${baseName} is already sealed`, { detailCode: 'EEXIST' });
    }
  }

  private async afterManifestCommitted(kind: 'baseline' | 'reconcile', turnId: string): Promise<void> {
    try {
      await this.storeHooks.afterManifestCommit?.(kind);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const detailCode = errnoOf(error);
      throw new CheckpointError(
        'POST_COMMIT_HOOK_FAILED',
        `${kind} manifest for turn ${turnId} was COMMITTED; afterManifestCommit hook failed: ${detail}`,
        { cause: error, committed: true, ...(detailCode ? { detailCode } : {}) },
      );
    }
  }

  private async putBlob(content: Buffer, minFreeBytes?: number): Promise<string> {
    const sha256 = sha256Hex(content);
    const root = await this.getCanonicalRoot();
    const target = this.blobPath(sha256, root);
    const dir = path.dirname(target);

    // Content-addressed dedup: reuse an existing object only after re-hashing it.
    try {
      const st = await fs.lstat(target);
      if (st.isSymbolicLink()) {
        throw new CheckpointError('BLOB_CORRUPT', `CAS object path is a symlink: ${sha256}`);
      }
      if (st.isFile() && st.size === content.length) {
        const existing = await fs.readFile(target);
        if (sha256Hex(existing) === sha256) {
          await this.storeHooks.afterBlobWrite?.(sha256);
          return sha256;
        }
      }
    } catch (error) {
      if (errnoOf(error) !== 'ENOENT') throw wrapStorageError(error, 'STORAGE_READ_FAILED', `CAS precheck failed for ${sha256}`);
    }

    await this.ensureFreeSpace(content.length, minFreeBytes);
    await this.storeHooks.beforeBlobWrite?.(sha256);
    try {
      const created = await this.writeTempAndLinkExclusive(dir, sha256, content);
      // Both branches fully re-hash the CAS bytes: concurrent writers converge on one object,
      // while a wrong/corrupt object already occupying the address fails closed (BLOB_CORRUPT).
      const stored = await this.readBlob(sha256);
      if (stored.length !== content.length || !stored.equals(content)) {
        throw new CheckpointError('BLOB_CORRUPT', `CAS object verification failed after ${created ? 'write' : 'concurrent publish'}: ${sha256}`);
      }
    } catch (error) {
      throw wrapStorageError(error, 'STORAGE_WRITE_FAILED', `CAS write failed for ${sha256}`);
    }
    await this.storeHooks.afterBlobWrite?.(sha256);
    return sha256;
  }

  async readBlob(sha256: string): Promise<Buffer> {
    if (!isHex64(sha256)) throw new CheckpointError('BLOB_CORRUPT', 'blob reference must be 64 lowercase hex chars');
    const root = await this.getCanonicalRoot();
    const target = this.blobPath(sha256, root);
    let st;
    try {
      st = await fs.lstat(target);
    } catch (error) {
      if (errnoOf(error) === 'ENOENT') throw new CheckpointError('BLOB_NOT_FOUND', `CAS blob missing: ${sha256}`, { cause: error });
      throw wrapStorageError(error, 'STORAGE_READ_FAILED', `CAS lstat failed: ${sha256}`);
    }
    if (!st.isFile() || st.isSymbolicLink()) {
      throw new CheckpointError('BLOB_CORRUPT', `CAS blob is not a regular file: ${sha256}`);
    }
    let data: Buffer;
    try {
      data = await fs.readFile(target);
    } catch (error) {
      if (errnoOf(error) === 'ENOENT') throw new CheckpointError('BLOB_NOT_FOUND', `CAS blob missing: ${sha256}`, { cause: error });
      throw wrapStorageError(error, 'STORAGE_READ_FAILED', `CAS read failed: ${sha256}`);
    }
    if (sha256Hex(data) !== sha256) {
      throw new CheckpointError('BLOB_CORRUPT', `CAS blob hash mismatch: ${sha256}`);
    }
    return data;
  }

  private async readJsonFile(filePath: string, missingCode: 'BASELINE_NOT_FOUND' | 'RECONCILE_NOT_FOUND'): Promise<unknown> {
    let text: string;
    try {
      text = await fs.readFile(filePath, 'utf8');
    } catch (error) {
      if (errnoOf(error) === 'ENOENT') throw new CheckpointError(missingCode, `manifest not found: ${path.basename(filePath)}`, { cause: error });
      throw wrapStorageError(error, 'STORAGE_READ_FAILED', 'manifest read failed');
    }
    return decodeManifestJson(missingCode === 'BASELINE_NOT_FOUND' ? 'baseline' : 'reconcile', text);
  }

  async loadBaseline(turnId: string, options: LoadOptions = {}): Promise<BaselineManifest> {
    assertValidTurnId(turnId);
    const dir = await this.turnDir(turnId);
    const raw = await this.readJsonFile(path.join(dir, 'baseline.json'), 'BASELINE_NOT_FOUND');
    const manifest = validateBaselineManifest(raw, turnId);
    if (options.verifyBlobs) await this.verifyBlobRefs(manifest.files.map(f => ({ sha256: f.sha256, size: f.size })));
    return manifest;
  }

  async loadReconcile(turnId: string, options: LoadOptions = {}): Promise<ReconciledManifest> {
    assertValidTurnId(turnId);
    const baseline = await this.loadBaseline(turnId);
    return this.loadReconcileWithBaseline(baseline, options);
  }

  private async loadReconcileWithBaseline(baseline: BaselineManifest, options: LoadOptions = {}): Promise<ReconciledManifest> {
    const dir = await this.turnDir(baseline.turnId);
    const raw = await this.readJsonFile(path.join(dir, 'reconcile.json'), 'RECONCILE_NOT_FOUND');
    const manifest = validateReconciledManifest(raw, baseline.turnId);
    assertReconcileBoundToBaseline(baseline, manifest);
    if (options.verifyBlobs) {
      const refs: { sha256: string; size: number }[] = manifest.files.map(f => ({ sha256: f.sha256, size: f.size }));
      for (const c of manifest.changes) {
        if (c.beforeBlob && c.beforeSize !== null) refs.push({ sha256: c.beforeBlob, size: c.beforeSize });
        if (c.afterBlob && c.afterSize !== null) refs.push({ sha256: c.afterBlob, size: c.afterSize });
      }
      await this.verifyBlobRefs(refs);
    }
    return manifest;
  }

  private async verifyBlobRefs(refs: readonly { sha256: string; size: number }[]): Promise<void> {
    const seen = new Set<string>();
    for (const ref of refs) {
      if (seen.has(ref.sha256)) continue;
      seen.add(ref.sha256);
      const data = await this.readBlob(ref.sha256);
      if (data.length !== ref.size) {
        throw new CheckpointError('BLOB_CORRUPT', `blob size mismatch for ${ref.sha256}`);
      }
    }
  }

  async loadTurn(turnId: string): Promise<LoadedTurn> {
    const baseline = await this.loadBaseline(turnId);
    let reconcile: ReconciledManifest | null = null;
    try {
      reconcile = await this.loadReconcileWithBaseline(baseline);
    } catch (error) {
      if (error instanceof CheckpointError && error.code === 'RECONCILE_NOT_FOUND') reconcile = null;
      else throw error;
    }
    return { baseline, reconcile };
  }

  /** Full CAS integrity verification of every byte reference needed by restore. */
  async verifyTurnBlobs(turnId: string): Promise<void> {
    const baseline = await this.loadBaseline(turnId);
    await this.verifyBlobRefs(baseline.files.map(f => ({ sha256: f.sha256, size: f.size })));
    try {
      await this.loadReconcileWithBaseline(baseline, { verifyBlobs: true });
    } catch (error) {
      if (!(error instanceof CheckpointError && error.code === 'RECONCILE_NOT_FOUND')) throw error;
    }
  }

  private resolveExcludePaths(rootDirResolved: string, extra: readonly string[] = []): string[] {
    const out = new Set<string>();
    for (const p of [rootDirResolved, this.rootDir, ...extra]) {
      if (typeof p !== 'string' || !p || !path.isAbsolute(p)) {
        throw new CheckpointError('PATH_INVALID', `excludeAbsolutePaths must be absolute: ${String(p)}`);
      }
      out.add(path.resolve(p));
    }
    return [...out].sort();
  }

  async createBaseline(input: CreateBaselineInput): Promise<BaselineManifest> {
    const turnId = assertValidTurnId(input.turnId);
    const policy = resolveScopePolicy(input.policy);
    const canonicalRoot = await this.getCanonicalRoot();
    const turnDir = await this.turnDir(turnId);
    const targetPath = path.join(turnDir, 'baseline.json');

    // Refuse to clobber an existing committed baseline; also surface non-ENOENT stat errors.
    try {
      const st = await fs.lstat(targetPath);
      if (st) throw new CheckpointError('BASELINE_EXISTS', `baseline already committed for turn ${turnId}`);
    } catch (error) {
      if (error instanceof CheckpointError) throw error;
      if (errnoOf(error) !== 'ENOENT') throw wrapStorageError(error, 'STORAGE_READ_FAILED', 'cannot stat baseline target');
    }

    const excludeAbsolutePaths = this.resolveExcludePaths(canonicalRoot, input.excludeAbsolutePaths);
    const files: ManifestFile[] = [];
    const policyHash = hashScopePolicy(policy);
    await this.ensureFreeSpace(policy.maxFileBytes, input.minFreeBytes);

    try {
      const scan = await scanWorkspace({
        workspaceRoot: input.workspaceRoot,
        policy,
        excludeAbsolutePaths,
        signal: input.signal,
        ...(input.now ? { now: input.now } : {}),
        hooks: this.scanHooks,
        onFile: async capture => {
          await this.putBlob(capture.content, input.minFreeBytes);
          files.push({
            fileId: computeFileId(turnId, capture.pathKey),
            pathKey: capture.pathKey, sha256: capture.sha256, size: capture.size,
            lineCount: capture.lineCount, dev: capture.dev, ino: capture.ino, mtimeMs: capture.mtimeMs,
          });
        },
      });

      const manifest: BaselineManifest = {
        schemaVersion: 1,
        kind: 'baseline',
        state: 'COMMITTED',
        turnId,
        createdAt: new Date((input.now ?? Date.now)()).toISOString(),
        rootPath: scan.rootPath,
        rootIdentity: scan.rootIdentity,
        scopePolicy: policy,
        scopePolicyHash: policyHash,
        excludeAbsolutePaths,
        files: [...files].sort((a, b) => (a.pathKey < b.pathKey ? -1 : a.pathKey > b.pathKey ? 1 : 0)),
        excluded: [...scan.excluded].sort((a, b) => (a.pathKey < b.pathKey ? -1 : a.pathKey > b.pathKey ? 1 : 0)),
        digest: '',
      };
      manifest.digest = computeManifestDigest(manifest);
      validateBaselineManifest(manifest, turnId);

      const serialized = JSON.stringify(manifest, null, 2) + '\n';
      await this.ensureFreeSpace(Buffer.byteLength(serialized), input.minFreeBytes);
      await this.writeTempAndPublishExclusive(turnDir, 'baseline.json', serialized, 'BASELINE_EXISTS', async tmp => {
        await this.storeHooks.beforeManifestCommit?.('baseline', tmp);
      });
      // The baseline is now exclusively COMMITTED. Create its strict UNSENT marker without overwriting
      // before this method can return (and before any Prompt dispatch is allowed). A failure here is
      // post-commit: the baseline remains sealed, this call publishes no SENT, and any valid marker
      // published concurrently is preserved. A missing marker is treated as legacy/unknown by discovery.
      try {
        this.initializePromptMarkerSync(turnId, turnDir, manifest.digest);
      } catch (error) {
        const wrapped = wrapStorageError(error, 'STORAGE_WRITE_FAILED', `createBaseline prompt state initialization failed for turn ${turnId}`);
        throw new CheckpointError(wrapped.code, wrapped.message, {
          cause: wrapped.cause ?? wrapped,
          ...(wrapped.detailCode ? { detailCode: wrapped.detailCode } : {}),
          committed: true,
        });
      }
    } catch (error) {
      throw wrapStorageError(error, 'STORAGE_WRITE_FAILED', `createBaseline failed for turn ${turnId}`);
    }

    // This hook runs strictly after the exclusive publication. Its failure must never be
    // misreported as an uncommitted baseline; the sealed baseline remains loadable.
    await this.afterManifestCommitted('baseline', turnId);

    // Read back and verify the committed on-disk manifest before allowing prompt dispatch.
    return this.loadBaseline(turnId);
  }

  async reconcile(input: ReconcileInput): Promise<ReconciledManifest> {
    const turnId = assertValidTurnId(input.turnId);
    const baseline = await this.loadBaseline(turnId);
    const outcome: TurnOutcome = input.outcome ?? 'completed';
    if (!TURN_OUTCOMES.has(outcome)) throw new CheckpointError('MANIFEST_INVALID', `invalid outcome ${outcome}`);
    const captureSource: CaptureSource = input.captureSource === undefined ? 'turn_end' : input.captureSource;
    if (!CAPTURE_SOURCES.has(captureSource)) throw new CheckpointError('MANIFEST_INVALID', `invalid captureSource ${String(captureSource)}`);

    const turnDir = await this.turnDir(turnId);
    const targetPath = path.join(turnDir, 'reconcile.json');
    try {
      await fs.lstat(targetPath);
      throw new CheckpointError('RECONCILE_EXISTS', `reconcile already sealed for turn ${turnId}`);
    } catch (error) {
      if (error instanceof CheckpointError) throw error;
      if (errnoOf(error) !== 'ENOENT') throw wrapStorageError(error, 'STORAGE_READ_FAILED', 'cannot stat reconcile target');
    }

    const baselineByPath = new Map(baseline.files.map(f => [f.pathKey, f]));
    const modifiedAfterBuffers = new Map<string, Buffer>();
    const endFiles: ManifestFile[] = [];

    let scan;
    try {
      scan = await scanWorkspace({
        workspaceRoot: input.workspaceRoot,
        policy: baseline.scopePolicy,
        excludeAbsolutePaths: baseline.excludeAbsolutePaths,
        expectedRootPath: baseline.rootPath,
        expectedRootIdentity: baseline.rootIdentity,
        signal: input.signal,
        ...(input.now ? { now: input.now } : {}),
        hooks: this.scanHooks,
        onFile: async capture => {
          await this.putBlob(capture.content, input.minFreeBytes);
          endFiles.push({
            fileId: computeFileId(turnId, capture.pathKey),
            pathKey: capture.pathKey, sha256: capture.sha256, size: capture.size,
            lineCount: capture.lineCount, dev: capture.dev, ino: capture.ino, mtimeMs: capture.mtimeMs,
          });
          const before = baselineByPath.get(capture.pathKey);
          if (before && before.sha256 !== capture.sha256) {
            modifiedAfterBuffers.set(capture.pathKey, capture.content);
          }
        },
      });
    } catch (error) {
      throw wrapStorageError(error, 'STORAGE_READ_FAILED', `reconcile scan failed for turn ${turnId}`);
    }

    const endByPath = new Map(endFiles.map(f => [f.pathKey, f]));
    const bExcludedExact = new Map(baseline.excluded.map(e => [e.pathKey, e]));
    const eExcludedExact = new Map(scan.excluded.map(e => [e.pathKey, e]));
    const endByLower = new Map<string, string>();
    for (const k of endByPath.keys()) endByLower.set(k.toLowerCase(), k);
    const baselineByLower = new Map<string, string>();
    for (const k of baselineByPath.keys()) baselineByLower.set(k.toLowerCase(), k);
    const directoriesLower = new Set(scan.directories.map(k => k.toLowerCase()));

    const candidateSet = new Set<string>();
    for (const k of baselineByPath.keys()) candidateSet.add(k);
    for (const k of endByPath.keys()) candidateSet.add(k);
    for (const k of bExcludedExact.keys()) candidateSet.add(k);
    for (const k of eExcludedExact.keys()) candidateSet.add(k);
    const candidates = [...candidateSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    const changes: TurnChange[] = [];
    const baseChange = (pathKey: string, changeType: ChangeType, status: ChangeStatus, reason: string | null): TurnChange => ({
      fileId: computeFileId(turnId, pathKey),
      pathKey, changeType, status, recoverable: status === 'ready', reason,
      beforeSha256: null, beforeSize: null, beforeBlob: null,
      afterSha256: null, afterSize: null, afterBlob: null,
      beforeLines: null, afterLines: null, addedLines: null, removedLines: null,
    });

    // On Windows case-insensitive NTFS, a case-only path rename (Foo.txt -> foo.txt) would otherwise
    // produce case-colliding delete+add paths. Collapse it to ONE unrecoverable entry so restore never
    // issues conflicting deletes/creates against the same case-insensitive file.
    const caseSkip = new Set<string>();
    for (const k of baselineByPath.keys()) {
      if (endByPath.has(k)) continue;
      const endTwin = endByLower.get(k.toLowerCase());
      if (endTwin && endTwin !== k && !caseSkip.has(endTwin)) {
        const b = baselineByPath.get(k)!;
        const e = endByPath.get(endTwin)!;
        const entry = baseChange(k, 'modified', 'unrecoverable', 'case_only_path_change');
        entry.beforeSha256 = b.sha256; entry.beforeBlob = b.sha256; entry.beforeSize = b.size; entry.beforeLines = b.lineCount;
        entry.afterSha256 = e.sha256; entry.afterBlob = e.sha256; entry.afterSize = e.size; entry.afterLines = e.lineCount;
        changes.push(entry);
        caseSkip.add(k);
        caseSkip.add(endTwin);
      }
    }

    for (const pathKey of candidates) {
      if (caseSkip.has(pathKey)) continue;
      const b = baselineByPath.get(pathKey);
      const e = endByPath.get(pathKey);
      const bEx = bExcludedExact.get(pathKey);
      const eEx = eExcludedExact.get(pathKey);

      if (b && e) {
        if (b.sha256 === e.sha256) continue; // content hash equality, never mtime-based
        const entry = baseChange(pathKey, 'modified', 'ready', null);
        entry.beforeSha256 = b.sha256; entry.beforeBlob = b.sha256; entry.beforeSize = b.size; entry.beforeLines = b.lineCount;
        entry.afterSha256 = e.sha256; entry.afterBlob = e.sha256; entry.afterSize = e.size; entry.afterLines = e.lineCount;
        const beforeBuf = await this.readBlob(b.sha256); // verifies baseline CAS integrity too
        const afterBuf = modifiedAfterBuffers.get(pathKey) ?? (await this.readBlob(e.sha256));
        const delta = computeLineDelta(decodeUtf8(beforeBuf), decodeUtf8(afterBuf));
        entry.addedLines = delta ? delta.addedLines : null;
        entry.removedLines = delta ? delta.removedLines : null;
        changes.push(entry);
        continue;
      }

      if (b && !e) {
        const endCover = findExcludedCover(pathKey, scan.excluded);
        if (endCover) {
          const exactCover = endCover.pathKey.toLowerCase() === pathKey.toLowerCase();
          const entry = baseChange(
            pathKey,
            exactCover ? 'modified' : 'deleted',
            'unrecoverable',
            exactCover ? `after_excluded:${endCover.reason}` : `parent_coverage_incomplete:${endCover.reason}`,
          );
          entry.beforeSha256 = b.sha256; entry.beforeBlob = b.sha256; entry.beforeSize = b.size; entry.beforeLines = b.lineCount;
          changes.push(entry);
          continue;
        }
        if (directoriesLower.has(pathKey.toLowerCase())) {
          const entry = baseChange(pathKey, 'deleted', 'unrecoverable', 'path_type_changed:file_to_directory');
          entry.beforeSha256 = b.sha256; entry.beforeBlob = b.sha256; entry.beforeSize = b.size; entry.beforeLines = b.lineCount;
          changes.push(entry);
          continue;
        }
        const endFileAncestor = findPathAncestor(pathKey, endByLower);
        if (endFileAncestor) {
          const entry = baseChange(pathKey, 'deleted', 'unrecoverable', 'path_type_changed:directory_to_file');
          entry.beforeSha256 = b.sha256; entry.beforeBlob = b.sha256; entry.beforeSize = b.size; entry.beforeLines = b.lineCount;
          changes.push(entry);
          continue;
        }
        const entry = baseChange(pathKey, 'deleted', 'ready', null);
        entry.beforeSha256 = b.sha256; entry.beforeBlob = b.sha256; entry.beforeSize = b.size; entry.beforeLines = b.lineCount;
        entry.addedLines = 0; entry.removedLines = b.lineCount;
        changes.push(entry);
        continue;
      }

      if (!b && e) {
        // Covers both exact prior exclusions and an excluded FILE replaced by a directory:
        // restore's findExcludedCover rejects equal/prefix matches regardless of entry kind.
        const baselineCover = findExcludedCover(pathKey, baseline.excluded);
        if (baselineCover) {
          const exactCover = baselineCover.pathKey.toLowerCase() === pathKey.toLowerCase();
          const entry = baseChange(
            pathKey,
            exactCover ? 'modified' : 'added',
            'unrecoverable',
            exactCover ? `previously_excluded:${baselineCover.reason}` : `baseline_parent_excluded:${baselineCover.reason}`,
          );
          entry.afterSha256 = e.sha256; entry.afterBlob = e.sha256; entry.afterSize = e.size; entry.afterLines = e.lineCount;
          changes.push(entry);
          continue;
        }
        const baselineFileAncestor = findPathAncestor(pathKey, baselineByLower);
        if (baselineFileAncestor) {
          const entry = baseChange(pathKey, 'added', 'unrecoverable', 'path_type_changed:file_to_directory');
          entry.afterSha256 = e.sha256; entry.afterBlob = e.sha256; entry.afterSize = e.size; entry.afterLines = e.lineCount;
          changes.push(entry);
          continue;
        }
        if (hasPathDescendant(pathKey, baseline.files) || hasPathDescendant(pathKey, baseline.excluded)) {
          const entry = baseChange(pathKey, 'added', 'unrecoverable', 'path_type_changed:directory_to_file');
          entry.afterSha256 = e.sha256; entry.afterBlob = e.sha256; entry.afterSize = e.size; entry.afterLines = e.lineCount;
          changes.push(entry);
          continue;
        }
        const entry = baseChange(pathKey, 'added', 'ready', null);
        entry.afterSha256 = e.sha256; entry.afterBlob = e.sha256; entry.afterSize = e.size; entry.afterLines = e.lineCount;
        entry.addedLines = e.lineCount; entry.removedLines = 0;
        changes.push(entry);
        continue;
      }

      // Neither captured at baseline nor at end: excluded-only boundary tracking.
      if (bEx && !eEx) {
        changes.push(baseChange(pathKey, 'deleted', 'excluded', 'excluded_entry_removed'));
      } else if (!bEx && eEx) {
        changes.push(baseChange(pathKey, 'added', 'excluded', `new_excluded:${eEx.reason}`));
      } else if (bEx && eEx) {
        if (bEx.kind !== eEx.kind || bEx.reason !== eEx.reason || bEx.size !== eEx.size || bEx.mtimeMs !== eEx.mtimeMs) {
          changes.push(baseChange(pathKey, 'modified', 'excluded', 'excluded_entry_changed'));
        }
      }
    }
    modifiedAfterBuffers.clear();

    const sortedChanges = [...changes].sort((a, b) => (a.pathKey < b.pathKey ? -1 : a.pathKey > b.pathKey ? 1 : 0));
    const manifest: ReconciledManifest = {
      schemaVersion: 1,
      kind: 'reconcile',
      state: 'COMMITTED',
      turnId,
      createdAt: new Date((input.now ?? Date.now)()).toISOString(),
      outcome,
      captureSource,
      baselineDigest: baseline.digest,
      rootPath: scan.rootPath,
      rootIdentity: scan.rootIdentity,
      scopePolicy: baseline.scopePolicy,
      scopePolicyHash: baseline.scopePolicyHash,
      files: [...endFiles].sort((a, b) => (a.pathKey < b.pathKey ? -1 : a.pathKey > b.pathKey ? 1 : 0)),
      excluded: [...scan.excluded].sort((a, b) => (a.pathKey < b.pathKey ? -1 : a.pathKey > b.pathKey ? 1 : 0)),
      changes: sortedChanges,
      summary: computeChangeSummary(sortedChanges),
      digest: '',
    };
    manifest.digest = computeManifestDigest(manifest);
    validateReconciledManifest(manifest, turnId);
    // Cross-verify against baseline in memory before writing, then write atomically and read back.
    const bMap = new Map(baseline.files.map(f => [f.pathKey, f]));
    for (const c of manifest.changes) {
      const bEntry = bMap.get(c.pathKey);
      if (c.beforeSha256 !== null && (!bEntry || bEntry.sha256 !== c.beforeSha256)) {
        throw new CheckpointError('MANIFEST_INVALID', 'internal reconcile before hash mismatch');
      }
    }

    const serialized = JSON.stringify(manifest, null, 2) + '\n';
    try {
      await this.ensureFreeSpace(Buffer.byteLength(serialized), input.minFreeBytes);
      await this.writeTempAndPublishExclusive(turnDir, 'reconcile.json', serialized, 'RECONCILE_EXISTS', async tmp => {
        await this.storeHooks.beforeManifestCommit?.('reconcile', tmp);
      });
    } catch (error) {
      throw wrapStorageError(error, 'STORAGE_WRITE_FAILED', `reconcile commit failed for turn ${turnId}`);
    }
    await this.afterManifestCommitted('reconcile', turnId);
    return this.loadReconcile(turnId);
  }

  async listTurnIds(): Promise<string[]> {
    const root = await this.getCanonicalRoot();
    const turnsPath = path.join(root, 'turns');
    let entries;
    try {
      entries = await fs.readdir(turnsPath, { withFileTypes: true });
    } catch (error) {
      if (errnoOf(error) === 'ENOENT') return [];
      throw wrapStorageError(error, 'STORAGE_READ_FAILED', 'listTurnIds failed');
    }
    const out: string[] = [];
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.isSymbolicLink() && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(entry.name)) {
        out.push(entry.name);
      }
    }
    return out.sort();
  }

  /**
   * Records that review for this turn was explicitly accepted (does NOT modify workspace bytes).
   * Only turns with an accepted marker matching their baselineDigest may be non-force deleted.
   */
  async markAccepted(turnId: string): Promise<void> {
    const baseline = await this.loadBaseline(turnId);
    const turnDir = await this.turnDir(turnId);
    const payload = JSON.stringify({ turnId, baselineDigest: baseline.digest, acceptedAt: new Date().toISOString() }, null, 2) + '\n';
    await this.writeTempAndRename(turnDir, 'accepted.json', payload);
  }

  /**
   * Deletes a turn's manifests directory only. Refuses to silently discard reviewable
   * changes unless either markAccepted() recorded acceptance for this exact baseline or
   * force=true is explicitly passed (explicit confirmation of losing recovery). Never follows links.
   */
  async deleteTurn(turnId: string, options: DeleteTurnOptions = {}): Promise<void> {
    await this.garbageCollector.deleteTurn(turnId, options);
  }

  /**
   * Removes unreferenced CAS objects and stale .tmp files inside store only.
   * Every manifest is read and strictly validated before any blob/temp deletion. Any readdir or
   * manifest failure aborts the whole prune, so an unknown reference set can never delete live CAS bytes.
   */
  async pruneUnreferencedBlobs(options: { olderThanMs?: number } = {}): Promise<{ removedBlobs: number; removedTempFiles: number; keptBlobs: number }> {
    return this.garbageCollector.pruneUnreferencedBlobs(options);
  }
}

export function createCheckpointStore(options: CheckpointStoreOptions): CheckpointStore {
  return new CheckpointStore(options);
}

export async function createBaseline(store: CheckpointStore, input: CreateBaselineInput): Promise<BaselineManifest> {
  return store.createBaseline(input);
}

export async function reconcile(store: CheckpointStore, input: ReconcileInput): Promise<ReconciledManifest> {
  return store.reconcile(input);
}
