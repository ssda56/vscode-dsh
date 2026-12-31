/**
 * Owns the pending approval-decision lifecycle for one SessionController.
 *
 * The controller keeps live authorization, the public permissionDecider/decideApproval
 * entry points, the view count, every SessionState write and every broadcast. This module
 * keeps the pending map, host-issued request ids, bounded card list rules, AbortSignal
 * registration/cleanup, identity-based deduplication and promise settlement. It never
 * allows on its own, never holds view objects or SessionState, and never caches tool
 * trust beyond the card snapshot the controller committed. Every input is passed explicitly;
 * the only reverse notification is for AbortSignal settlement, which has no caller.
 */
import { randomUUID } from 'node:crypto';
import type {
  PermissionDeciderOutcome, PermissionRequest, PermissionToolSummary,
} from '../../protocol/agentClient.js';
import type {
  ApprovalCancelReason, ApprovalDecision, ApprovalRequestState,
} from '../../shared/messages.js';
import { hasReliableApprovalSummary } from '../../shared/messages.js';

export const MAX_STATE_APPROVALS = 64;

/** Opaque pending-decision candidate plus the metadata the controller needs to authorize a click. */
export interface PendingApproval {
  readonly requestId: string;
  readonly turnId: string;
  readonly sessionId: string;
  readonly toolCallId: string;
  readonly connectionId: string;
  readonly options: readonly ApprovalDecision[];
}

/** Complete next approvals card list plus the deferred resolver for one settlement. */
export interface ApprovalChange {
  /** Next approvals array; the controller is the only writer of SessionState and commits it. */
  readonly approvals: ApprovalRequestState[];
  /**
   * Resolves the waiting permission decider with the settled outcome; idempotent.
   * For single-decision paths the controller calls this after committing `approvals`,
   * preserving commit-before-resolve. Batch cancellation resolves before returning instead.
   */
  afterCommit(): void;
}

export interface ApprovalManagerDeps {
  /** Host-owned id source for approval cards; never reuses a request id from the protocol. */
  readonly createRequestId?: () => string;
  /** Current controller-owned approvals array, read at settlement time (never cached). */
  readonly currentApprovals: () => ApprovalRequestState[];
  /**
   * Called when an AbortSignal settles a pending decision. The controller must commit
   * `change.approvals`; after the callback returns the manager resolves the decider via
   * `afterCommit()`. The manager itself never commits or broadcasts.
   */
  readonly onAbortSettled: (change: ApprovalChange) => void;
}

/** Explicit inputs for opening one pending decision; live authorization stays in the controller. */
export interface ApprovalOpenInput {
  readonly request: PermissionRequest;
  readonly turnId: string;
  readonly sessionId: string;
  readonly connectionId: string;
  readonly signal: AbortSignal;
}

export type ApprovalOpenResult =
  | { readonly kind: 'cancelled' }
  /** Abort won synchronously during registration; the promise is settled or in flight. */
  | { readonly kind: 'settled'; readonly outcome: Promise<PermissionDeciderOutcome> }
  | {
    readonly kind: 'pending';
    readonly entry: PendingApproval;
    /** Card appended by the controller via commit({ approvals }). */
    readonly approvals: ApprovalRequestState[];
    readonly outcome: Promise<PermissionDeciderOutcome>;
  };

interface PendingRecord {
  readonly handle: PendingApproval;
  readonly signal: AbortSignal;
  readonly resolve: (outcome: PermissionDeciderOutcome) => void;
  onAbort: () => void;
  /** Set once a settlement has claimed this record (single finish or batch cancel). */
  claimed: boolean;
  /** Ensures the underlying promise resolver is invoked at most once. */
  resolved: boolean;
}

function oneLine(value: string, max: number): string {
  const clean = Array.from(value, ch => {
    const code = ch.charCodeAt(0);
    return code < 32 || (code >= 127 && code <= 159) ? ' ' : ch;
  }).join('').replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, max - 1) + '…' : clean;
}

function copyToolSummary(tool: PermissionToolSummary): PermissionToolSummary {
  const summary: PermissionToolSummary = {
    toolCallId: tool.toolCallId,
    paths: (Array.isArray(tool.paths) ? tool.paths : [])
      .filter((p): p is string => typeof p === 'string' && p.length > 0)
      .slice(0, 8).map(p => oneLine(p, 500)),
  };
  if (typeof tool.title === 'string' && tool.title.trim()) summary.title = oneLine(tool.title, 200);
  if (typeof tool.name === 'string' && tool.name.trim()) summary.name = oneLine(tool.name, 100);
  if (typeof tool.kind === 'string') summary.kind = tool.kind;
  if (typeof tool.command === 'string' && tool.command.trim()) summary.command = oneLine(tool.command, 800);
  if (typeof tool.sandboxPermissions === 'string' && tool.sandboxPermissions.trim()) {
    summary.sandboxPermissions = oneLine(tool.sandboxPermissions, 64);
  }
  if (typeof tool.justification === 'string' && tool.justification.trim()) {
    summary.justification = oneLine(tool.justification, 400);
  }
  return summary;
}

function appendBoundedApprovals(
  list: readonly ApprovalRequestState[],
  item: ApprovalRequestState,
): ApprovalRequestState[] {
  const next = [...list, item];
  while (next.length > MAX_STATE_APPROVALS) {
    const removable = next.findIndex(entry => entry.status !== 'pending');
    next.splice(removable >= 0 ? removable : 0, 1);
  }
  return next;
}

export class ApprovalManager {
  private readonly pending = new Map<string, PendingRecord>();
  private readonly createRequestId: () => string;
  private readonly currentApprovals: () => ApprovalRequestState[];
  private readonly onAbortSettled: (change: ApprovalChange) => void;

  constructor(deps: ApprovalManagerDeps) {
    this.createRequestId = deps.createRequestId ?? randomUUID;
    this.currentApprovals = deps.currentApprovals;
    this.onAbortSettled = deps.onAbortSettled;
  }

  /** Number of pending decisions currently owned; pending cards never exceed the same bound. */
  get size(): number { return this.pending.size; }

  /** Looks up the current pending candidate; a settled entry is never returned. */
  get(requestId: string): PendingApproval | undefined {
    return this.pending.get(requestId)?.handle;
  }

  /**
   * Validates the request summary/options/capacity, copies the bounded tool summary, issues
   * a host request id, registers a once-only abort listener and builds the next card list.
   * Live turn/session/view authorization must already have passed in the controller.
   */
  open(input: ApprovalOpenInput): ApprovalOpenResult {
    const { request, turnId, sessionId, connectionId, signal } = input;
    if (!request || typeof request !== 'object' || !signal || signal.aborted) return { kind: 'cancelled' };
    if (typeof turnId !== 'string' || turnId.length === 0 ||
      typeof sessionId !== 'string' || sessionId.length === 0 ||
      typeof connectionId !== 'string' || connectionId.length === 0) return { kind: 'cancelled' };
    if (typeof request.sessionId !== 'string' || request.sessionId !== sessionId) return { kind: 'cancelled' };
    if (typeof request.toolCallId !== 'string' || request.toolCallId.length === 0 ||
      request.toolCallId.length > 256) return { kind: 'cancelled' };
    if (!hasReliableApprovalSummary(request.tool, request.toolCallId)) return { kind: 'cancelled' };
    const options = (['allow_once', 'reject_once'] as const)
      .filter(kind => Array.isArray(request.options) && request.options.includes(kind));
    if (options.length === 0 || this.pending.size >= MAX_STATE_APPROVALS) return { kind: 'cancelled' };

    const requestId = this.createRequestId();
    if (typeof requestId !== 'string' || requestId.length === 0 || this.pending.has(requestId)) {
      return { kind: 'cancelled' };
    }
    const toolSummary = copyToolSummary(request.tool!);
    if (!hasReliableApprovalSummary(toolSummary, request.toolCallId)) return { kind: 'cancelled' };

    let resolve!: (outcome: PermissionDeciderOutcome) => void;
    const outcome = new Promise<PermissionDeciderOutcome>(r => { resolve = r; });
    const handle: PendingApproval = Object.freeze({
      requestId,
      turnId,
      sessionId,
      toolCallId: request.toolCallId,
      connectionId,
      options: Object.freeze([...options]),
    });
    const record: PendingRecord = {
      handle, signal, resolve, onAbort: () => {}, claimed: false, resolved: false,
    };
    record.onAbort = () => { this.abortRecord(record); };
    this.pending.set(requestId, record);
    signal.addEventListener('abort', record.onAbort, { once: true });

    // A synchronously-aborted signal may have invoked the listener during registration.
    if (this.pending.get(requestId) !== record) return { kind: 'settled', outcome };
    if (signal.aborted) {
      const change = this.settleOne(record, 'cancelled', 'cancelled');
      if (change) this.deliverAbort(change);
      return { kind: 'settled', outcome };
    }

    const card: ApprovalRequestState = {
      requestId, turnId, sessionId, toolCallId: request.toolCallId,
      status: 'pending', options: [...options], tool: toolSummary,
    };
    const approvals = appendBoundedApprovals(this.currentApprovals(), card);
    return { kind: 'pending', entry: handle, approvals, outcome };
  }

  /**
   * Settles exactly the current entry for `outcome`; identity mismatches and options the
   * request did not offer have zero side effects. The caller commits `approvals` then calls
   * `afterCommit()`. Cancellation reasons are carried only by cancelled outcomes.
   */
  finish(
    entry: PendingApproval,
    outcome: PermissionDeciderOutcome,
    reason?: ApprovalCancelReason,
  ): ApprovalChange | undefined {
    const record = this.pending.get(entry.requestId);
    if (!record || record.handle !== entry) return undefined;
    return this.settleOne(record, outcome, reason);
  }

  /**
   * Cancels matching pending decisions, resolves their promises immediately and returns the
   * next approvals list without committing it. No match returns the current list reference.
   */
  cancelWhere(
    predicate: (entry: PendingApproval) => boolean,
    reason: ApprovalCancelReason,
  ): ApprovalRequestState[] {
    const targets: PendingRecord[] = [];
    for (const record of this.pending.values()) {
      if (predicate(record.handle)) targets.push(record);
    }
    if (targets.length === 0) return this.currentApprovals();
    const ids = new Set<string>();
    for (const record of targets) {
      if (!this.claim(record)) continue;
      this.detach(record);
      ids.add(record.handle.requestId);
      this.resolveOnce(record, 'cancelled');
    }
    return this.currentApprovals().map(item =>
      item.status === 'pending' && ids.has(item.requestId)
        ? { ...item, status: 'cancelled', reason }
        : item);
  }

  private settleOne(
    record: PendingRecord,
    outcome: PermissionDeciderOutcome,
    reason?: ApprovalCancelReason,
  ): ApprovalChange | undefined {
    if (this.pending.get(record.handle.requestId) !== record) return undefined;
    if (outcome !== 'cancelled' &&
      ((outcome !== 'allow_once' && outcome !== 'reject_once') ||
        !record.handle.options.includes(outcome))) return undefined;
    if (!this.claim(record)) return undefined;
    this.detach(record);
    const status: ApprovalRequestState['status'] = outcome === 'cancelled' ? 'cancelled' : outcome;
    const approvals = this.currentApprovals().map(item =>
      item.requestId === record.handle.requestId && item.status === 'pending'
        ? { ...item, status, ...(outcome === 'cancelled' && reason ? { reason } : {}) }
        : item);
    let committed = false;
    const afterCommit = (): void => {
      if (committed) return;
      committed = true;
      this.resolveOnce(record, outcome);
    };
    return { approvals, afterCommit };
  }

  private abortRecord(record: PendingRecord): void {
    const change = this.settleOne(record, 'cancelled', 'cancelled');
    if (change) this.deliverAbort(change);
  }

  /** Commit happens in the controller callback; the manager resolves only afterward. */
  private deliverAbort(change: ApprovalChange): void {
    this.onAbortSettled(change);
    change.afterCommit();
  }

  private claim(record: PendingRecord): boolean {
    if (record.claimed) return false;
    record.claimed = true;
    return true;
  }

  private detach(record: PendingRecord): void {
    if (this.pending.get(record.handle.requestId) === record) {
      this.pending.delete(record.handle.requestId);
    }
    record.signal.removeEventListener('abort', record.onAbort);
  }

  private resolveOnce(record: PendingRecord, outcome: PermissionDeciderOutcome): void {
    if (record.resolved) return;
    record.resolved = true;
    try { record.resolve(outcome); } catch { /* ignore */ }
  }
}
