import type { CheckpointTurnDriver } from './service.js';

/**
 * Caller-specific required views over CheckpointTurnDriver.
 *
 * CheckpointTurnDriver remains the legacy-compatible seam; callers still guard optional
 * capabilities before narrowing to these views. These types perform no runtime checks and
 * intentionally omit loadTurn, isAccepted, restore, readBlob and clearTurn.
 */

/** Baseline capture and Prompt dispatch; markPromptSent must not be silently skipped. */
export type CheckpointCapturePort = Required<
  Pick<CheckpointTurnDriver, 'createBaseline' | 'markPromptSent' | 'reconcile'>
>;

/** Read-only recovery discovery; legacy loadTurn/isAccepted fallback stays in an adapter. */
export type CheckpointRecoveryPort = Required<
  Pick<CheckpointTurnDriver, 'listRecoveryCandidates' | 'getRecoveryCandidate'>
>;

/** Review acceptance and caller-confirmed turn deletion (force semantics stay in the driver). */
export type CheckpointReviewPort = Required<
  Pick<CheckpointTurnDriver, 'markAccepted' | 'deleteTurn'>
>;

/** Explicit file/turn restore; generic restore routing stays in an adapter. */
export type CheckpointRestorePort = Required<
  Pick<CheckpointTurnDriver, 'restoreFile' | 'restoreTurn'>
>;

/** Frozen diff reads; raw CAS readBlob is intentionally not exposed here. */
export type CheckpointDiffPort = Required<
  Pick<CheckpointTurnDriver, 'loadDiffPair' | 'readDiffContent'>
>;

/** Accepted-turn cleanup and blob GC; callers keep both operations behind one I/O barrier. */
export type CheckpointMaintenancePort = Required<
  Pick<CheckpointTurnDriver, 'clearAcceptedTurns' | 'pruneUnreferencedBlobs'>
>;
