/**
 * Turn cleanup and unreferenced CAS pruning behind the CheckpointStore facade.
 *
 * Receives only the narrow storage operations it needs (canonical root, turn directory, baseline
 * and manifest reads) through explicit dependencies. It keeps the exact pre-extraction deletion
 * checks, accepted-marker read strength, prune validation/order/age semantics, error codes and
 * messages. No module-level mutable state and no on-disk format changes.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  CheckpointError,
  type BaselineManifest,
} from '../types.js';
import { isContainedPath, isSamePath } from '../scope.js';
import {
  isHex64,
  validateBaselineManifest,
  validateReconciledManifest,
} from './manifestCodec.js';
import { matchesAcceptedMarker } from './reviewMarker.js';

export type ManifestMissingCode = 'BASELINE_NOT_FOUND' | 'RECONCILE_NOT_FOUND';

/** Narrow port implemented by the store facade; no filesystem or state ownership is duplicated. */
export interface GarbageCollectorDependencies {
  getCanonicalRoot(): Promise<string>;
  turnDir(turnId: string): Promise<string>;
  loadBaseline(turnId: string): Promise<BaselineManifest>;
  readJsonFile(filePath: string, missingCode: ManifestMissingCode): Promise<unknown>;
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

function collectBlobRefsDeep(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    if (isHex64(value)) out.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectBlobRefsDeep(item, out);
    return;
  }
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectBlobRefsDeep(item, out);
  }
}

export class GarbageCollector {
  private readonly dependencies: GarbageCollectorDependencies;

  constructor(dependencies: GarbageCollectorDependencies) {
    this.dependencies = dependencies;
  }

  /**
   * Deletes a turn's manifests directory only. Refuses to silently discard reviewable
   * changes unless either markAccepted() recorded acceptance for this exact baseline or
   * force=true is explicitly passed (explicit confirmation of losing recovery). Never follows links.
   */
  async deleteTurn(turnId: string, options: { force?: boolean } = {}): Promise<void> {
    const turnDir = await this.dependencies.turnDir(turnId);
    let st;
    try {
      st = await fs.lstat(turnDir);
    } catch (error) {
      if (errnoOf(error) === 'ENOENT') return;
      throw wrapStorageError(error, 'STORAGE_READ_FAILED', 'deleteTurn lstat failed');
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new CheckpointError('CLEANUP_UNSAFE', `refusing to delete non-directory or symlink turn path: ${turnDir}`);
    }
    const root = await this.dependencies.getCanonicalRoot();
    const realTurnDir = await fs.realpath(turnDir);
    if (!isContainedPath(root, realTurnDir) || isSamePath(realTurnDir, root)) {
      throw new CheckpointError('CLEANUP_UNSAFE', 'turn directory resolves outside store root');
    }
    if (!options.force) {
      try {
        const baseline = await this.dependencies.loadBaseline(turnId);
        let accepted = false;
        try {
          const marker = await this.dependencies.readJsonFile(path.join(turnDir, 'accepted.json'), 'BASELINE_NOT_FOUND');
          accepted = matchesAcceptedMarker(marker, { turnId, baselineDigest: baseline.digest });
        } catch (error) {
          if (!(error instanceof CheckpointError && error.code === 'BASELINE_NOT_FOUND')) throw error;
        }
        if (!accepted) {
          throw new CheckpointError('TURN_REVIEW_PENDING', `turn ${turnId} baseline is unaccepted; call markAccepted or pass force to confirm loss`);
        }
      } catch (error) {
        // A turn directory with NO committed baseline is an uncommitted orphan and safe to clean.
        if (!(error instanceof CheckpointError && error.code === 'BASELINE_NOT_FOUND')) throw error;
      }
    }
    try {
      await fs.rm(turnDir, { recursive: true, force: true });
    } catch (error) {
      throw wrapStorageError(error, 'STORAGE_WRITE_FAILED', `deleteTurn failed for ${turnId}`);
    }
  }

  /**
   * Removes unreferenced CAS objects and stale .tmp files inside store only.
   * Every manifest is read and strictly validated before any blob/temp deletion. Any readdir or
   * manifest failure aborts the whole prune, so an unknown reference set can never delete live CAS bytes.
   */
  async pruneUnreferencedBlobs(options: { olderThanMs?: number } = {}): Promise<{ removedBlobs: number; removedTempFiles: number; keptBlobs: number }> {
    const olderThanMs = options.olderThanMs ?? 60_000;
    if (!(olderThanMs >= 0)) throw new CheckpointError('CLEANUP_UNSAFE', 'olderThanMs must be >= 0');
    const root = await this.dependencies.getCanonicalRoot();
    const nowMs = Date.now();
    const referenced = new Set<string>();

    const turnsPath = path.join(root, 'turns');
    let turnEntries: import('node:fs').Dirent[] = [];
    try {
      turnEntries = await fs.readdir(turnsPath, { withFileTypes: true });
    } catch (error) {
      if (errnoOf(error) !== 'ENOENT') throw wrapStorageError(error, 'STORAGE_READ_FAILED', 'prune readdir turns failed');
    }
    const turnDirs: { dir: string; files: string[] }[] = [];
    for (const entry of turnEntries) {
      if (entry.isSymbolicLink()) {
        throw new CheckpointError('CLEANUP_UNSAFE', `refusing symlink turn entry during prune: ${entry.name}`);
      }
      if (!entry.isDirectory()) continue;
      const dir = path.join(turnsPath, entry.name);
      let files: string[];
      try {
        files = await fs.readdir(dir);
      } catch (error) {
        if (errnoOf(error) === 'ENOENT') {
          throw new CheckpointError('CLEANUP_UNSAFE', `turn directory vanished during prune: ${entry.name}`, { cause: error, detailCode: 'ENOENT' });
        }
        throw wrapStorageError(error, 'STORAGE_READ_FAILED', `prune readdir turn failed: ${entry.name}`);
      }
      for (const name of files) {
        if (name !== 'baseline.json' && name !== 'reconcile.json') continue;
        const raw = await this.dependencies.readJsonFile(
          path.join(dir, name),
          name === 'baseline.json' ? 'BASELINE_NOT_FOUND' : 'RECONCILE_NOT_FOUND',
        );
        const manifest = name === 'baseline.json'
          ? validateBaselineManifest(raw, entry.name)
          : validateReconciledManifest(raw, entry.name);
        collectBlobRefsDeep(manifest, referenced);
      }
      turnDirs.push({ dir, files });
    }

    const objectsRoot = path.join(root, 'objects');
    let shardDirs: import('node:fs').Dirent[] = [];
    try {
      shardDirs = await fs.readdir(objectsRoot, { withFileTypes: true });
    } catch (error) {
      if (errnoOf(error) !== 'ENOENT') throw wrapStorageError(error, 'STORAGE_READ_FAILED', 'prune readdir objects failed');
      shardDirs = [];
    }

    let removedTempFiles = 0;
    const removeStaleTemps = async (dir: string, names: readonly string[]): Promise<void> => {
      for (const name of names) {
        if (!name.startsWith('.') || !name.endsWith('.tmp')) continue;
        const full = path.join(dir, name);
        try {
          const st = await fs.lstat(full);
          if (!st.isSymbolicLink() && (olderThanMs === 0 || nowMs - st.mtimeMs >= olderThanMs)) {
            await fs.unlink(full);
            removedTempFiles++;
          }
        } catch { /* best effort temp cleanup; CAS blobs are handled below */ }
      }
    };
    for (const turn of turnDirs) await removeStaleTemps(turn.dir, turn.files);

    let removedBlobs = 0;
    let keptBlobs = 0;
    for (const shard of shardDirs) {
      if (!shard.isDirectory() || shard.isSymbolicLink() || !/^[0-9a-f]{2}$/.test(shard.name)) continue;
      const shardPath = path.join(objectsRoot, shard.name);
      const realShard = await fs.realpath(shardPath);
      if (!isContainedPath(root, realShard)) {
        throw new CheckpointError('CLEANUP_UNSAFE', 'CAS shard realpath escaped store root');
      }
      let names: string[];
      try {
        names = await fs.readdir(shardPath);
      } catch (error) {
        if (errnoOf(error) === 'ENOENT') {
          throw new CheckpointError('CLEANUP_UNSAFE', `CAS shard vanished during prune: ${shard.name}`, { cause: error, detailCode: 'ENOENT' });
        }
        throw wrapStorageError(error, 'STORAGE_READ_FAILED', `prune readdir shard failed: ${shard.name}`);
      }
      await removeStaleTemps(shardPath, names);
      for (const name of names) {
        const full = path.join(shardPath, name);
        if (name.startsWith('.') && name.endsWith('.tmp')) continue;
        if (!isHex64(name)) continue;
        if (referenced.has(name)) { keptBlobs++; continue; }
        try {
          const st = await fs.lstat(full);
          if (!st.isFile() || st.isSymbolicLink()) continue;
          if (olderThanMs !== 0 && nowMs - st.mtimeMs < olderThanMs) { keptBlobs++; continue; }
          await fs.unlink(full);
          removedBlobs++;
        } catch (error) {
          if (errnoOf(error) !== 'ENOENT') throw wrapStorageError(error, 'STORAGE_WRITE_FAILED', 'prune unlink failed');
        }
      }
      try { await fs.rmdir(shardPath); } catch { /* non-empty or in use; keep shard dir */ }
    }
    return { removedBlobs, removedTempFiles, keptBlobs };
  }
}
