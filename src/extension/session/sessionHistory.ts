import type { SessionHistoryCoverage, SessionItem, SessionState } from '../../shared/messages.js';
import { projectHistoryTurnsToDisplay, projectLiveTurn } from '../history/historyProjection.js';
import type {
  HistoryClearResult, HistoryErrorCode, HistoryLoadResult, HistoryTurnOutcome,
} from '../history/historyTypes.js';
import type { SessionHistoryPort } from '../history/ports.js';
import type { SessionCatalog } from './sessionCatalog.js';
import type { BoundConnection, SessionHost } from './sessionContracts.js';
import type { TurnAbandonment } from './turnCoordinator.js';

const HISTORY_ERROR_CODES: readonly string[] = [
  'HISTORY_DISABLED', 'HISTORY_IO', 'HISTORY_CORRUPT', 'HISTORY_SCHEMA', 'HISTORY_CLEAR_FAILED',
];
const DEFAULT_HISTORY_DEBOUNCE_MS = 250;

/** Narrow no-op port: local history is optional and must never block a DSH session. */
export const NOOP_SESSION_HISTORY: SessionHistoryPort = {
  enabled: false,
  openSession: async () => {},
  recordTurn: async () => {},
  load: async () => ({ status: 'none' }),
  describe: async () => [],
  clearWorkspace: async () => ({ status: 'failed', code: 'HISTORY_DISABLED' }),
  prune: async () => {},
};

/** The one live prompt turn whose authenticated projection may be written locally. */
interface LiveHistoryTurn {
  readonly turnId: string;
  readonly sessionId: string;
  readonly userItemId: string;
  readonly startedAt: string;
  /** Adoption time (ISO-8601) stamped by the host for each display item id. */
  readonly itemTimes: Record<string, string>;
}

function isNonNegativeCounter(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Owns the history write queue, live projection and generation of pending reads. */
export class SessionHistory {
  private readonly historyDebounceMs: number;
  /** Serializes local-history open/record/prune so a late write never overwrites a newer one. */
  private historyTail: Promise<void> = Promise.resolve();
  /** Session whose local record is currently bound by openSession; stable across disconnects. */
  private historyTargetSessionId?: string;
  private historyTurn?: LiveHistoryTurn;
  private historyTimer?: ReturnType<typeof setTimeout>;
  /** Invalidates an in-flight local-history load when a clear succeeds or a newer load starts. */
  private historyLoadToken = 0;

  constructor(
    private readonly host: SessionHost,
    private readonly history: SessionHistoryPort,
    private readonly catalog: Pick<SessionCatalog, 'refreshSessionMetadata'>,
    private readonly nowIso: () => string,
    debounce?: number,
  ) {
    this.historyDebounceMs = typeof debounce === 'number' && Number.isFinite(debounce)
      ? Math.max(0, Math.floor(debounce)) : DEFAULT_HISTORY_DEBOUNCE_MS;
  }

  get enabled(): boolean { return this.history.enabled; }

  prune(): void { this.enqueueHistory(() => this.history.prune()); }

  invalidateLoads(): void { this.historyLoadToken += 1; }

  discardTurn(): void {
    this.clearHistoryTimer();
    this.historyTurn = undefined;
  }

  reset(): void {
    this.discardTurn();
    this.historyTargetSessionId = undefined;
  }

  historyErrorCode(code: unknown): HistoryErrorCode {
    return typeof code === 'string' && HISTORY_ERROR_CODES.indexOf(code) !== -1
      ? code as HistoryErrorCode : 'HISTORY_IO';
  }

  /** Serializes open/record/prune on one tail; a rejection is logged as a fixed code only. */
  private enqueueHistory(run: () => Promise<void>): void {
    const guarded = async (): Promise<void> => {
      try { await run(); } catch { this.host.log('[history] HISTORY_IO'); }
    };
    this.historyTail = this.historyTail.then(guarded, guarded);
  }

  /** Binds the local record for a newly created or successfully resumed DSH session. */
  bindHistorySession(sessionId: string): void {
    this.clearHistoryTimer();
    this.historyTurn = undefined;
    this.historyTargetSessionId = sessionId;
    if (!this.history.enabled) return;
    this.enqueueHistory(() => this.history.openSession(sessionId));
    void this.catalog.refreshSessionMetadata(sessionId, this.host.sessionToken);
  }

  private clearHistoryTimer(): void {
    if (this.historyTimer === undefined) return;
    clearTimeout(this.historyTimer);
    this.historyTimer = undefined;
  }

  /** Stamps each adopted display item once; persisted `at` is the host adoption time. */
  stampHistoryItemTimes(items: readonly SessionItem[], turnId: string): void {
    const turn = this.historyTurn;
    if (!turn || turn.turnId !== turnId) return;
    let at: string | undefined;
    for (const item of items) {
      if (item.turnId !== turnId || turn.itemTimes[item.id] !== undefined) continue;
      if (at === undefined) at = this.nowIso();
      turn.itemTimes[item.id] = at;
    }
  }

  private scheduleHistoryFlush(): void {
    if (!this.historyTurn) return;
    this.clearHistoryTimer();
    const timer = setTimeout(() => {
      this.historyTimer = undefined;
      this.flushHistoryTurn('open');
    }, this.historyDebounceMs);
    const unref = (timer as { unref?: () => void }).unref;
    if (typeof unref === 'function') unref.call(timer);
    this.historyTimer = timer;
  }

  /**
   * Writes the current live turn projection. 'open' is a debounced/forced snapshot; any other
   * outcome is final, clears the turn and queues bounded pruning after the write.
   */
  private flushHistoryTurn(outcome: HistoryTurnOutcome, itemsOverride?: readonly SessionItem[]): void {
    this.clearHistoryTimer();
    const turn = this.historyTurn;
    if (!turn) return;
    const final = outcome !== 'open';
    const canWrite = this.history.enabled && turn.sessionId === this.historyTargetSessionId &&
      this.host.state.sessionId === turn.sessionId;
    const items = itemsOverride ?? this.host.state.items;
    if (canWrite && items.some(item => item.turnId === turn.turnId)) {
      try {
        const projected = projectLiveTurn({
          turnId: turn.turnId, startedAt: turn.startedAt, updatedAt: this.nowIso(), outcome,
          items, itemTimes: turn.itemTimes,
        });
        this.enqueueHistory(() => this.history.recordTurn(projected));
        if (final) this.enqueueHistory(() => this.history.prune());
      } catch {
        // A local projection failure degrades history only; it never blocks the DSH flow.
        this.host.log('[history] HISTORY_IO');
      }
    }
    if (final) this.historyTurn = undefined;
  }

  /** Authenticated dispatch point: only a prompt actually handed to the client is recorded. */
  onPromptDispatched(turnId: string, sessionId: string, userItemId: string): void {
    if (this.host.disposed || this.host.shuttingDown) return;
    if (this.host.state.sessionId !== sessionId || this.host.state.sessionState !== 'ready' ||
      this.historyTargetSessionId !== sessionId) return;
    const startedAt = this.nowIso();
    this.clearHistoryTimer();
    this.historyTurn = {
      turnId, sessionId, userItemId, startedAt, itemTimes: { [userItemId]: startedAt },
    };
    this.flushHistoryTurn('open');
  }

  /** Authenticated prompt settlement: records the final outcome and actual delivery state. */
  onTurnSettled(
    turnId: string, sessionId: string, outcome: HistoryTurnOutcome, _delivery: 'sent' | 'failed',
  ): void {
    const turn = this.historyTurn;
    if (!turn || turn.turnId !== turnId || turn.sessionId !== sessionId) return;
    this.flushHistoryTurn(outcome);
  }

  /** A dispatched turn abandoned by disconnect/reset/dispose ends as interrupted, once. */
  finalizeAbandonedHistory(turn: TurnAbandonment | undefined, items: readonly SessionItem[]): void {
    if (!turn || !turn.promptSent) return;
    const active = this.historyTurn;
    if (!active || active.turnId !== turn.turnId) return;
    this.flushHistoryTurn('interrupted', items);
  }

  onItemsCommitted(turnId: string, toolChanged: boolean, persistableChange: boolean): void {
    const historyTurn = this.historyTurn;
    if (historyTurn && historyTurn.turnId === turnId && historyTurn.sessionId === this.host.state.sessionId) {
      if (toolChanged) this.flushHistoryTurn('open');
      else if (persistableChange) this.scheduleHistoryFlush();
    }
  }

  private localHistoryCurrent(sessionId: string, sessionToken: number, connection: BoundConnection): boolean {
    return !this.host.disposed && !this.host.shuttingDown && this.host.connection === connection &&
      this.host.sessionToken === sessionToken && this.host.state.sessionId === sessionId &&
      this.host.state.sessionState === 'ready';
  }

  private localHistoryLoadCurrent(
    sessionId: string, sessionToken: number, connection: BoundConnection, loadToken: number,
  ): boolean {
    return this.historyLoadToken === loadToken && this.localHistoryCurrent(sessionId, sessionToken, connection);
  }

  /** The loaded record replaces display only when the target view has not advanced meanwhile. */
  private canApplyLoadedHistory(sessionId: string): boolean {
    return this.host.state.sessionId === sessionId && this.host.state.sessionState === 'ready' &&
      this.host.state.turnState === 'idle' && this.host.state.items.length === 0 &&
      this.host.state.activeTurnId === undefined && !this.host.hasActiveTurn();
  }

  /**
   * Loads local history only after a DSH resume/switch succeeded. The target session is already
   * ready before the read starts, so a pending/failed history read never blocks DSH. Results are
   * token-guarded, and display items are never applied over a turn the user already started.
   */
  async loadLocalHistoryFor(
    sessionId: string, sessionToken: number, connection: BoundConnection,
  ): Promise<void> {
    let result: HistoryLoadResult | undefined;
    const loadToken = ++this.historyLoadToken;
    try {
      // Pending writes for this session land before the read, so the display never lags a flush.
      await this.historyTail;
      if (!this.localHistoryLoadCurrent(sessionId, sessionToken, connection, loadToken)) return;
      result = await this.history.load(sessionId);
    } catch {
      if (!this.localHistoryLoadCurrent(sessionId, sessionToken, connection, loadToken)) return;
      this.host.log('[history] HISTORY_IO');
      this.commitHistoryLoad(sessionId, 'unreadable', []);
      return;
    }
    if (!this.localHistoryLoadCurrent(sessionId, sessionToken, connection, loadToken)) return;
    this.applyHistoryResult(sessionId, result);
  }

  private applyHistoryResult(sessionId: string, result: HistoryLoadResult | undefined): void {
    if (!result || typeof result !== 'object' ||
      (result.status !== 'none' && result.status !== 'local' && result.status !== 'unreadable')) {
      this.host.log('[history] HISTORY_SCHEMA');
      this.commitHistoryLoad(sessionId, 'unreadable', []);
      return;
    }
    if (result.status === 'unreadable') {
      this.host.log(`[history] ${this.historyErrorCode((result as { code?: unknown }).code)}`);
      this.commitHistoryLoad(sessionId, 'unreadable', []);
      return;
    }
    if (result.status === 'none') {
      this.commitHistoryLoad(sessionId, 'none', []);
      return;
    }
    const coverage: SessionHistoryCoverage = result.coverage === 'prefix-unavailable' ? 'prefix-unavailable' : 'local';
    let items: SessionItem[];
    try {
      if (!Array.isArray(result.turns)) throw new Error('invalid turns');
      items = projectHistoryTurnsToDisplay(result.turns).items;
    } catch {
      this.host.log('[history] HISTORY_SCHEMA');
      this.commitHistoryLoad(sessionId, 'unreadable', []);
      return;
    }
    this.commitHistoryLoad(sessionId, coverage, items);
  }

  private commitHistoryLoad(
    sessionId: string, coverage: SessionHistoryCoverage, displayItems: readonly SessionItem[],
  ): void {
    const patch: Partial<SessionState> = {
      history: { coverage },
      // Kept for existing views: only a complete local record supersedes the resume notice.
      historyUnavailable: coverage !== 'local',
    };
    if (this.canApplyLoadedHistory(sessionId)) patch.items = displayItems.slice();
    this.host.commit(patch);
  }

  /** Queues the clear behind any earlier history I/O so a late debounce cannot resurrect records. */
  runQueuedHistoryClear(): Promise<HistoryClearResult> {
    const previous = this.historyTail;
    const run = previous.catch(() => {}).then(async (): Promise<HistoryClearResult> => {
      try {
        const result = await this.history.clearWorkspace();
        if (result?.status === 'cleared' && isNonNegativeCounter(result.deletedSessions) &&
            isNonNegativeCounter(result.deletedTurns)) {
          return { status: 'cleared', deletedSessions: result.deletedSessions, deletedTurns: result.deletedTurns };
        }
        if (result?.status === 'failed') {
          return { status: 'failed', code: this.historyErrorCode(result.code) };
        }
        return { status: 'failed', code: 'HISTORY_SCHEMA' };
      } catch {
        return { status: 'failed', code: 'HISTORY_IO' };
      }
    });
    this.historyTail = run.then(() => undefined, () => undefined);
    return run;
  }
}
