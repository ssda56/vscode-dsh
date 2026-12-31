/** Narrows the controller dependency to the local-history port (no fs / vscode import). */
import type {
  HistoryClearResult,
  HistoryLoadResult,
  HistorySummary,
  HistoryMetadataPatch,
  HistoryTurn,
} from './historyTypes.js';

export type { HistoryClearResult, HistoryLoadResult, HistorySummary } from './historyTypes.js';

/**
 * Narrow port the SessionController depends on for local chat history.
 *
 * Implementations must resolve (never reject) on ordinary failures: openSession,
 * recordTurn and prune are best-effort; load reports `unreadable` with a fixed
 * redacted code and leaves every file untouched; describe omits unreadable/missing
 * records instead of inventing titles or times; clearWorkspace reports deleted
 * counts or a fixed code. `enabled` is false when no extension storage exists.
 * No method may throw/block a DSH session, turn, approval, checkpoint operation
 * or the controller event loop; callers still guard with try/catch.
 */
export interface SessionHistoryPort {
  /** False when local history has no writable storage location. */
  readonly enabled: boolean;
  /** Create/refresh the session header for a freshly created DSH session. */
  openSession(sessionId: string): Promise<void>;
  /** Atomically replace the turn file with the latest whitelisted projection. */
  recordTurn(turn: HistoryTurn): Promise<void>;
  /** none (missing/expired/cleared), local (ordered turns + coverage) or unreadable. */
  load(sessionId: string): Promise<HistoryLoadResult>;
  /** Optional local-only metadata; omitted by ports without persistence. */
  setMetadata?(sessionId: string, patch: HistoryMetadataPatch): Promise<boolean>;
  /** Bounded (at most 50) local metadata for the requested session ids, in input order. */
  describe(sessionIds: readonly string[]): Promise<HistorySummary[]>;
  /** Delete only this workspace's local chat history (never DSH data or P3 snapshots). */
  clearWorkspace(): Promise<HistoryClearResult>;
  /** Retention/size pruning; deletes whole oldest turns, then whole oldest sessions. */
  prune(): Promise<void>;
}
