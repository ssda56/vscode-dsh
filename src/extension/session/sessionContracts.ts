import type { AgentCapabilities, AgentClient } from '../../protocol/agentClient.js';
import type { SessionState } from '../../shared/messages.js';
import type { DirtyDocumentAdapter } from '../checkpoint/restore.js';
import type { CheckpointTurnDriver } from '../checkpoint/service.js';
import type { HistoryErrorCode } from '../history/historyTypes.js';
import type { SessionHistoryPort } from '../history/ports.js';
import type { OperationGate } from './operationGate.js';

export interface RuntimeConnection {
  client: AgentClient;
  connectionId: string;
  root: string;
  capabilities: AgentCapabilities;
}

export interface SessionControllerOptions {
  createId?: () => string;
  shutdownTimeoutMs?: number;
  log?: (message: string) => void;
  /** Defaults to 1 so direct host callers/tests have a presenting view; DshViewHost reports real counts. */
  initialViewCount?: number;
  /** P3 checkpoint driver; production composition root injects CheckpointService. */
  checkpoint?: CheckpointTurnDriver;
  /** Alias accepted for composition-root wiring. */
  checkpoints?: CheckpointTurnDriver;
  /** Alias accepted for composition-root wiring. */
  checkpointDriver?: CheckpointTurnDriver;
  /** Optional host dirty-document adapter passed to engine restore checks. */
  dirtyDocumentAdapter?: DirtyDocumentAdapter;
  /** Host modal confirmation required before discarding an unaccepted pending review snapshot. */
  confirmCheckpointClear?: (turnId: string) => boolean | Promise<boolean>;
  /**
   * Host modal confirmation for restart-recovery operations. 'reconcile' explicitly materializes
   * an unknown turn after the user has seen its pending review. 'accept'/'clear' are retained in
   * the signature for compatibility only: a pending review rejects both before confirmation,
   * because it has no sealed manifest the user could have reviewed. Never auto-confirmed.
   */
  confirmCheckpointRecovery?: (
    action: 'reconcile' | 'accept' | 'clear', turnId: string,
  ) => boolean | Promise<boolean>;
  /** Host modal confirmation for deleting this workspace's local chat history. Missing fails closed. */
  confirmHistoryClear?: () => boolean | Promise<boolean>;
  /** Host modal confirmation for deleting accepted checkpoint snapshots for this workspace. Missing fails closed. */
  confirmClearAccepted?: () => boolean | Promise<boolean>;
  /** P4 local chat-history port; production composition injects HistoryStore. No-op by default. */
  history?: SessionHistoryPort;
  /** Alias accepted for composition-root wiring. */
  historyStore?: SessionHistoryPort;
  /** Injectable wall clock (ms since epoch) for host-stamped local-history item times. */
  now?: () => number;
  /** Debounce for streaming agent-update history writes, in ms. Defaults to 250. */
  historyDebounceMs?: number;
}

export interface CheckpointTurnIntent {
  turnId: string;
  operationId: string;
  revision: number;
}

export interface CheckpointFileIntent extends CheckpointTurnIntent {
  fileId: string;
}

/**
 * Explicit result of host-awaited checkpoint discovery. Only `applied` may let the host cache
 * the root or start the runtime; `superseded` means reset/dispose/root change/broadcast re-entry
 * invalidated this attempt, and a later serial boot must perform a fresh read-only discovery.
 */
export interface CheckpointDiscoveryResult {
  applied: boolean;
  superseded: boolean;
}

export interface BoundConnection extends RuntimeConnection {
  unsubscribe: () => void;
  closedHandled: boolean;
}

/** Result of the independent local-history clear entry. */
export type HistoryClearOutcome =
  | { status: 'cleared'; displayCleared: boolean; deletedSessions: number; deletedTurns: number }
  | { status: 'blocked'; reason: 'disabled' | 'turn-active' | 'busy' | 'confirmation-unavailable' }
  | { status: 'cancelled' }
  | { status: 'failed'; code: HistoryErrorCode }
  | { status: 'rejected' }
  | { status: 'stale' };

/** Result of the independent accepted-snapshot clear entry. */
export type AcceptedSnapshotClearOutcome =
  | { status: 'cleared'; deletedTurns: number }
  | { status: 'blocked'; reason: 'pending-review' | 'busy' | 'unavailable' | 'confirmation-unavailable' }
  | { status: 'cancelled' }
  | { status: 'failed' }
  | { status: 'rejected' }
  | { status: 'stale' };

export interface AcceptedClearObservation {
  readonly operationId: string;
  started: boolean;
  succeeded: boolean;
  failed: boolean;
  deletedTurns: number;
}

/** Live reads only: the controller still owns state, versioning and broadcasts. */
export interface SessionHost {
  readonly state: Readonly<SessionState>;
  readonly connection: BoundConnection | undefined;
  readonly disposed: boolean;
  readonly shuttingDown: boolean;
  readonly sessionToken: number;
  readonly sessionBusy: boolean;
  readonly operationGate: Pick<OperationGate, 'hasSeen' | 'register' | 'inFlight' | 'generation' | 'opToken'>;
  hasActiveTurn(): boolean;
  commit(patch: Partial<SessionState>, meta?: { operationId?: string }): void;
  receipt(editId?: string, operationId?: string): void;
  log(message: string): void;
}

export function isOperationId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
