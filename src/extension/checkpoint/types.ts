/**
 * Pure Node P3 checkpoint types (no vscode / SessionController dependency).
 *
 * Storage & restore contract:
 * - fileId is host-issued and deterministically bound to (turnId, pathKey); see computeFileId in store.ts.
 * - CAS object names are the lowercase hex SHA-256 of the exact raw bytes; readBlob re-hashes on every read.
 * - Baseline and end-of-turn (reconcile) manifests are sealed independently and cross-linked by baselineDigest.
 * - Prompt dispatch state is a separate strict marker bound to turnId + baselineDigest; it never changes manifests or CAS.
 */

export type ExcludeReason =
  | 'vcs'
  | 'dependency'
  | 'artifact'
  | 'excluded_dir'
  | 'sensitive'
  | 'excluded_pattern'
  | 'extension_storage'
  | 'link'
  | 'too_large'
  | 'binary'
  | 'non_regular';

export type ExcludedKind = 'file' | 'directory' | 'link' | 'other';

/** JSON-serializable scope policy; identical policy object is reused for baseline and reconcile. */
export interface ScopePolicy {
  /** Single-file byte cap (default 5 MiB); larger files are excluded, not snapshotted. */
  maxFileBytes: number;
  /** Maximum number of captured in-scope text files (exceeding fails closed). */
  maxFiles: number;
  /** Maximum total captured bytes (exceeding fails closed). */
  maxTotalBytes: number;
  /** Maximum directory entries visited (guards pathological excluded trees; fails closed). */
  maxScannedEntries: number;
  /** Wall-clock budget in milliseconds for a single scan (fails closed). */
  maxDurationMs: number;
  vcsDirNames: string[];
  dependencyDirNames: string[];
  artifactDirNames: string[];
  excludeDirNames: string[];
  /** Basename globs (* and ? supported, case-insensitive) for secrets such as .env* and private keys. */
  sensitiveFilePatterns: string[];
  /** Additional non-sensitive basename globs to exclude. */
  excludeFilePatterns: string[];
}

export type ScopePolicyInput = Partial<ScopePolicy>;

export interface ManifestFile {
  fileId: string;
  /** Canonical workspace-relative POSIX path (forward slashes, no traversal, NFC). */
  pathKey: string;
  /** Lowercase hex SHA-256 of exact raw bytes; also the CAS key. */
  sha256: string;
  size: number;
  lineCount: number;
  /** Filesystem device id (decimal string from bigint stat). */
  dev: string;
  /** Inode / file index id (decimal string from bigint stat). */
  ino: string;
  mtimeMs: number;
}

export interface ExcludedEntry {
  pathKey: string;
  kind: ExcludedKind;
  reason: ExcludeReason;
  /** Metadata only; excluded content bytes are never persisted. */
  size: number | null;
  mtimeMs: number | null;
}

export type ChangeType = 'added' | 'modified' | 'deleted';
export type ChangeStatus = 'ready' | 'excluded' | 'unrecoverable';

export interface TurnChange {
  fileId: string;
  pathKey: string;
  changeType: ChangeType;
  /** Only 'ready' entries may be restored automatically. */
  status: ChangeStatus;
  recoverable: boolean;
  reason: string | null;
  beforeSha256: string | null;
  beforeSize: number | null;
  /** CAS reference (= SHA-256 hex) for exact baseline bytes; null when absent or never captured. */
  beforeBlob: string | null;
  afterSha256: string | null;
  afterSize: number | null;
  /** CAS reference (= SHA-256 hex) for exact turn-end bytes; null when absent or excluded. */
  afterBlob: string | null;
  beforeLines: number | null;
  afterLines: number | null;
  /** Computable line deltas; null when line diff is unavailable. */
  addedLines: number | null;
  removedLines: number | null;
}

export interface ChangeSummary {
  added: number;
  modified: number;
  deleted: number;
  ready: number;
  excluded: number;
  unrecoverable: number;
}

export interface BaselineManifest {
  schemaVersion: 1;
  kind: 'baseline';
  state: 'COMMITTED';
  turnId: string;
  createdAt: string;
  /** Canonical realpath of workspace root. */
  rootPath: string;
  /** 'dev:ino' identity of canonical workspace root. */
  rootIdentity: string;
  scopePolicy: ScopePolicy;
  scopePolicyHash: string;
  /** Resolved extension-private paths excluded from scanning. */
  excludeAbsolutePaths: string[];
  files: ManifestFile[];
  excluded: ExcludedEntry[];
  digest: string;
}

export type TurnOutcome = 'completed' | 'cancelled' | 'interrupted' | 'failed';

/**
 * Persisted Prompt dispatch state. SENT only means "may have been sent" (the marker is durable before the RPC).
 * LEGACY_UNKNOWN is never persisted: it is synthesized when a sealed baseline predates/has no prompt marker.
 */
export type PromptState = 'UNSENT' | 'SENT' | 'LEGACY_UNKNOWN';

/** Provenance of a sealed turn-end reconcile capture. */
export type CaptureSource = 'turn_end' | 'restart_recovery';

export interface ReconciledManifest {
  schemaVersion: 1;
  kind: 'reconcile';
  state: 'COMMITTED';
  turnId: string;
  createdAt: string;
  outcome: TurnOutcome;
  /** 'turn_end' for normal turn-end captures (also legacy manifests omitting this field); 'restart_recovery' after restart. */
  captureSource: CaptureSource;
  baselineDigest: string;
  rootPath: string;
  rootIdentity: string;
  scopePolicy: ScopePolicy;
  scopePolicyHash: string;
  /** Full turn-end manifest of captured in-scope text files. */
  files: ManifestFile[];
  excluded: ExcludedEntry[];
  /** A/M/D plus excluded/unrecoverable boundary deltas; rename appears as delete + add. */
  changes: TurnChange[];
  summary: ChangeSummary;
  digest: string;
}

export type CheckpointErrorCode =
  | 'PATH_INVALID'
  | 'PATH_OUTSIDE_ROOT'
  | 'PATH_AMBIGUOUS'
  | 'TURN_ID_INVALID'
  | 'ROOT_INVALID'
  | 'ROOT_UNSTABLE'
  | 'ROOT_MISMATCH'
  | 'SCAN_UNSTABLE'
  | 'DIR_READ_FAILED'
  | 'FILE_READ_FAILED'
  | 'BUDGET_EXCEEDED'
  | 'INSUFFICIENT_SPACE'
  | 'ABORTED'
  | 'BASELINE_EXISTS'
  | 'BASELINE_NOT_FOUND'
  | 'RECONCILE_EXISTS'
  | 'RECONCILE_NOT_FOUND'
  | 'STORAGE_WRITE_FAILED'
  | 'STORAGE_UNAVAILABLE'
  | 'DIRTY_DOCUMENTS'
  | 'DIRTY_STATE_UNAVAILABLE'
  | 'SOURCE_ACK_REQUIRED'
  /** The manifest was already atomically published; an afterManifestCommit hook then failed. */
  | 'POST_COMMIT_HOOK_FAILED'
  | 'STORAGE_READ_FAILED'
  | 'BLOB_NOT_FOUND'
  | 'BLOB_CORRUPT'
  | 'MANIFEST_INVALID'
  | 'TURN_MISMATCH'
  | 'TURN_REVIEW_PENDING'
  | 'CLEANUP_UNSAFE';

export class CheckpointError extends Error {
  readonly code: CheckpointErrorCode;
  readonly pathKey?: string;
  /** Underlying OS errno code (e.g. EACCES, EPERM, ENOSPC) when applicable. */
  readonly detailCode?: string;
  /** True when the failure happened after the sealed manifest was already committed. */
  readonly committed: boolean;

  constructor(
    code: CheckpointErrorCode,
    message: string,
    options: { pathKey?: string; detailCode?: string; cause?: unknown; committed?: boolean } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'CheckpointError';
    this.code = code;
    if (options.pathKey !== undefined) this.pathKey = options.pathKey;
    if (options.detailCode !== undefined) this.detailCode = options.detailCode;
    this.committed = options.committed === true;
  }
}

export interface StoreHooks {
  beforeBlobWrite?(sha256: string): Promise<void> | void;
  afterBlobWrite?(sha256: string): Promise<void> | void;
  /** Fires after CAS blobs are persisted but before exclusive manifest publication (commit point). */
  beforeManifestCommit?(kind: 'baseline' | 'reconcile', tempPath: string): Promise<void> | void;
  afterManifestCommit?(kind: 'baseline' | 'reconcile'): Promise<void> | void;
  /**
   * Deterministic race seam for synchronous Prompt marker publication. Fires after a complete,
   * fsynced temp marker is prepared and before an exclusive create-if-absent or a strictly
   * validated UNSENT->SENT replacement. Test hooks may interleave another writer here.
   */
  beforePromptMarkerPublish?(turnId: string, state: 'UNSENT' | 'SENT'): void;
  statfs?(dirPath: string): Promise<{ bavail: bigint | number; bsize: bigint | number }>;
}

export interface ScanHooks {
  beforeReadDir?(absDir: string, relDir: string): Promise<void> | void;
  afterReadDir?(absDir: string, relDir: string): Promise<void> | void;
  beforeFileOpen?(absPath: string, pathKey: string): Promise<void> | void;
  afterFileRead?(absPath: string, pathKey: string): Promise<void> | void;
  beforeScanFinish?(rootPath: string): Promise<void> | void;
}

export interface CreateBaselineInput {
  workspaceRoot: string;
  turnId: string;
  policy?: ScopePolicyInput;
  /** Extra absolute paths (e.g. extension storageUri) to exclude from workspace scan. */
  excludeAbsolutePaths?: string[];
  signal?: AbortSignal;
  now?: () => number;
  minFreeBytes?: number;
}

export interface ReconcileInput {
  workspaceRoot: string;
  turnId: string;
  outcome?: TurnOutcome;
  /** Defaults to 'turn_end'; restart recovery must pass 'restart_recovery' explicitly. */
  captureSource?: CaptureSource;
  signal?: AbortSignal;
  now?: () => number;
  minFreeBytes?: number;
}

export interface LoadedTurn {
  baseline: BaselineManifest;
  reconcile: ReconciledManifest | null;
}
