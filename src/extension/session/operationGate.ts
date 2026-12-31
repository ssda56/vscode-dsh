/**
 * Pure operation-identity state machine for one controller.
 *
 * The gate owns only the bounded seen-operation registry, token minting, the single
 * in-flight owner and the idempotent release. It does not own local I/O settlement,
 * busy projections, SessionState, timers, broadcasts or protocol calls; those remain
 * separate concerns of their existing owners. Every state transition is an explicit
 * method call, and callers can observe state only through immutable values or
 * read-only getters.
 */

export const DEFAULT_SEEN_OPERATION_LIMIT = 1024;

/** Value of the single operation token minted by {OperationGate}. */
export interface OperationToken {
  readonly operationId: string;
  readonly generation: number;
  readonly opToken: number;
}

export interface OperationGateOptions {
  /** Maximum remembered operation ids. Defaults to 1024. */
  readonly seenLimit?: number;
  /**
   * Extra caller-owned liveness predicate consulted by eviction in addition to the gate's
   * own in-flight owner. Lets an owner protect ids tracked outside the gate (for example an
   * active turn or pending configuration intent) on both the register and begin paths.
   */
  readonly isExternallyActive?: (operationId: string) => boolean;
}

/** Requirements applied at a live currency check. Omitted fields are not checked. */
export interface OperationCurrencyRequirements {
  /** Require the token to still own the in-flight slot. Defaults to true. */
  readonly requireInFlight?: boolean;
  /** Required live turn state, when the caller needs a review-stage check. */
  readonly turnState?: string;
  /** Required live review revision, when the caller needs an instance check. */
  readonly revision?: number;
}

/** Live facts observed by the caller at the point of a currency check. */
export interface OperationCurrencyFacts {
  readonly turnState?: string;
  readonly revision?: number;
}

export class OperationGate {
  private readonly seenOperations = new Map<string, true>();
  private readonly seenLimit: number;
  private readonly isExternallyActive?: (operationId: string) => boolean;
  private currentGeneration = 0;
  private currentOpToken = 0;
  /** Last minted operation id; retained through release so stale copies still fail checks. */
  private tokenOwner?: string;
  private operationInFlight = false;
  private ownerOperationId?: string;

  constructor(options: OperationGateOptions = {}) {
    const seenLimit = options.seenLimit ?? DEFAULT_SEEN_OPERATION_LIMIT;
    if (!Number.isSafeInteger(seenLimit) || seenLimit < 1) {
      throw new RangeError('OperationGate seenLimit must be a positive safe integer');
    }
    this.seenLimit = seenLimit;
    this.isExternallyActive = options.isExternallyActive;
  }

  /** Read-only view; callers cannot mutate gate-owned counters through these values. */
  get generation(): number { return this.currentGeneration; }
  get opToken(): number { return this.currentOpToken; }
  get inFlight(): boolean { return this.operationInFlight; }
  get busyOperationId(): string | undefined { return this.ownerOperationId; }
  get seenCount(): number { return this.seenOperations.size; }

  /** Replay guard: true once an operation id has been durably remembered by this gate. */
  hasSeen(operationId: string): boolean {
    return this.seenOperations.has(operationId);
  }

  /** Remember an operation id without minting ownership. Re-registration does not reorder it. */
  register(operationId: string): void {
    if (!this.seenOperations.has(operationId)) this.seenOperations.set(operationId, true);
    this.evictSeenOperations();
  }

  /** True only for the operation that currently owns the single in-flight slot. */
  isActive(operationId: string): boolean {
    return this.operationInFlight && this.ownerOperationId === operationId;
  }

  /**
   * Takes explicit ownership of the single operation slot, remembers the operation id
   * and mints the next frozen token. A still-running older token becomes stale; callers
   * normally release it first, but the gate never lets the older token clear this newer one.
   */
  begin(operationId: string): OperationToken {
    const generation = this.currentGeneration;
    const opToken = this.currentOpToken + 1;
    this.currentOpToken = opToken;
    this.tokenOwner = operationId;
    this.operationInFlight = true;
    this.ownerOperationId = operationId;
    // set ownership before registration so eviction cannot drop this newly active id
    this.register(operationId);
    return Object.freeze({ operationId, generation, opToken });
  }

  /**
   * Clears the in-flight owner only when every ownership field still matches the token
   * and that operation is still in flight. The operation id remains in the seen registry.
   * Returns whether this call actually cleared the slot; repeated calls are no-ops.
   */
  release(token: OperationToken): boolean {
    if (!this.ownsInFlightToken(token)) return false;
    this.operationInFlight = false;
    this.ownerOperationId = undefined;
    return true;
  }

  /** Invalidates every minted token, advancing generation and operation token together. */
  invalidate(): void {
    this.currentGeneration += 1;
    this.currentOpToken += 1;
    this.tokenOwner = undefined;
    this.operationInFlight = false;
    this.ownerOperationId = undefined;
  }

  /** Counter-only currency helper; it intentionally does not require the in-flight flag. */
  isTokenCurrent(token: OperationToken): boolean {
    return this.matchesToken(token);
  }

  /**
   * Live currency check. Generation, operation token and owned operation id must match.
   * The in-flight owner is required by default; pass `requireInFlight: false` for the
   * counter-only form. Turn state and revision are compared only when their requirement
   * is supplied, using the caller's live facts; the gate stores neither value.
   */
  isCurrent(
    token: OperationToken,
    requirements: OperationCurrencyRequirements = {},
    facts: OperationCurrencyFacts = {},
  ): boolean {
    if (!this.matchesToken(token)) return false;
    if ((requirements.requireInFlight ?? true) && !this.ownsInFlightToken(token)) return false;
    if (requirements.turnState !== undefined && facts.turnState !== requirements.turnState) return false;
    if (requirements.revision !== undefined && facts.revision !== requirements.revision) return false;
    return true;
  }

  private matchesToken(token: OperationToken): boolean {
    return token.operationId === this.tokenOwner &&
      token.generation === this.currentGeneration &&
      token.opToken === this.currentOpToken;
  }

  private ownsInFlightToken(token: OperationToken): boolean {
    return this.operationInFlight &&
      this.ownerOperationId === token.operationId &&
      this.matchesToken(token);
  }

  private evictSeenOperations(): void {
    while (this.seenOperations.size > this.seenLimit) {
      let evicted = false;
      for (const operationId of this.seenOperations.keys()) {
        if (this.isActive(operationId) || this.isExternallyActive?.(operationId)) continue;
        this.seenOperations.delete(operationId);
        evicted = true;
        break;
      }
      if (!evicted) return;
    }
  }
}
