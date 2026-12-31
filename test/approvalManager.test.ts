import { getEventListeners } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type {
  PermissionDecision, PermissionDeciderOutcome, PermissionRequest, PermissionToolSummary,
} from '../src/protocol/agentClient.js';
import type { ApprovalRequestState } from '../src/shared/messages.js';
import {
  ApprovalManager, MAX_STATE_APPROVALS,
  type ApprovalChange, type ApprovalOpenResult,
} from '../src/extension/session/approvalManager.js';

function permReq(overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  const toolCallId = overrides.toolCallId ?? 'tc-1';
  return {
    requestId: 'protocol-req-' + toolCallId,
    sessionId: 's1',
    toolCallId,
    options: ['allow_once', 'reject_once'],
    tool: { toolCallId, title: 'write', kind: 'edit', paths: ['src/a.ts'] },
    ...overrides,
  };
}

function oldCard(id: string, status: ApprovalRequestState['status']): ApprovalRequestState {
  return {
    requestId: id,
    turnId: 'turn-old',
    sessionId: 's1',
    toolCallId: 'tool-' + id,
    status,
    options: ['allow_once'],
    tool: { toolCallId: 'tool-' + id, paths: ['src/old.ts'] },
  };
}

function makeHarness(deps: { initial?: ApprovalRequestState[]; createRequestId?: () => string } = {}) {
  let approvals = deps.initial ?? [];
  const abortChanges: ApprovalChange[] = [];
  let seq = 0;
  const manager = new ApprovalManager({
    createRequestId: deps.createRequestId ?? (() => `req-${++seq}`),
    currentApprovals: () => approvals,
    onAbortSettled: change => {
      abortChanges.push(change);
      approvals = change.approvals;
    },
  });
  return {
    manager,
    approvals: () => approvals,
    setApprovals: (next: ApprovalRequestState[]) => { approvals = next; },
    commit: (change: ApprovalChange) => { approvals = change.approvals; change.afterCommit(); },
    abortChanges,
    open: (
      overrides: Partial<PermissionRequest> = {},
      options: { signal?: AbortSignal; turnId?: string; sessionId?: string; connectionId?: string } = {},
    ) => {
      const abort = new AbortController();
      const signal = options.signal ?? abort.signal;
      const result = manager.open({
        request: permReq(overrides),
        turnId: options.turnId ?? 'turn-1',
        sessionId: options.sessionId ?? 's1',
        connectionId: options.connectionId ?? 'conn-1',
        signal,
      });
      return { result, signal, abort };
    },
  };
}

function pending(result: ApprovalOpenResult): Extract<ApprovalOpenResult, { kind: 'pending' }> {
  if (result.kind !== 'pending') throw new Error('expected pending approval, got ' + result.kind);
  return result;
}

function watch(promise: Promise<PermissionDeciderOutcome>): PermissionDeciderOutcome[] {
  const seen: PermissionDeciderOutcome[] = [];
  void promise.then(value => { seen.push(value); });
  return seen;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i++) await Promise.resolve();
}

describe('ApprovalManager P3.5.3 pending decision ownership', () => {
  it('issues host request ids and copies bounded sanitized summaries and options', () => {
    const historical = oldCard('old-1', 'allow_once');
    const createRequestId = vi.fn(() => 'host-request-1');
    const h = makeHarness({ initial: [historical], createRequestId });
    const tool: PermissionToolSummary = {
      toolCallId: 'tc-1',
      title: 'Ti\n tle\u0001' + 'x'.repeat(260),
      name: 'na\u009bme' + 'y'.repeat(150),
      kind: 'edit',
      command: ' echo \u0001 hi ' + 'c'.repeat(900),
      paths: ['', ...Array.from({ length: 9 }, (_, i) => 'src/' + i + '/' + 'p'.repeat(600))],
      sandboxPermissions: '  ' + 's'.repeat(100),
      justification: '\n' + 'j'.repeat(500),
    };
    const overrides: Partial<PermissionRequest> = {
      requestId: 'wire-request-should-not-be-used',
      options: ['reject_once', 'allow_once', 'allow_once'] as PermissionDecision[],
      tool,
    };
    const opened = pending(h.open(overrides).result);
    const card = opened.approvals.find(c => c.requestId === opened.entry.requestId)!;
    expect(card).toBeDefined();
    expect(card.requestId).toBe('host-request-1');
    expect(card.requestId).not.toBe('wire-request-should-not-be-used');
    expect(createRequestId).toHaveBeenCalledTimes(1);
    expect(card).toMatchObject({
      turnId: 'turn-1', sessionId: 's1', toolCallId: 'tc-1', status: 'pending',
      options: ['allow_once', 'reject_once'],
    });
    expect('reason' in card).toBe(false);
    expect(JSON.stringify(card)).not.toContain('wire-request-should-not-be-used');
    expect(card.tool.toolCallId).toBe('tc-1');
    expect(card.tool.kind).toBe('edit');
    expect(card.tool.paths).toHaveLength(8);
    for (const path of card.tool.paths) {
      expect(path.length).toBeLessThanOrEqual(500);
      expect(path).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    }
    expect(card.tool.title!.length).toBeLessThanOrEqual(200);
    expect(card.tool.name!.length).toBeLessThanOrEqual(100);
    expect(card.tool.command!.length).toBeLessThanOrEqual(800);
    expect(card.tool.sandboxPermissions!.length).toBeLessThanOrEqual(64);
    expect(card.tool.justification!.length).toBeLessThanOrEqual(400);
    expect(JSON.stringify(card.tool)).not.toMatch(/\\u0001|\\u009b/);
    expect(h.approvals()).toHaveLength(1);
    expect(h.approvals()[0]).toBe(historical);
    expect(opened.approvals).not.toBe(h.approvals());
    expect(opened.approvals[0]).toBe(historical);
    expect(opened.approvals.at(-1)).toBe(card);

    const originalTitle = card.tool.title;
    const originalPath = card.tool.paths[0];
    tool.title = 'mutated';
    tool.paths[0] = 'mutated';
    (overrides.options as PermissionDecision[]).push('allow_once');
    expect(card.tool.title).toBe(originalTitle);
    expect(card.tool.paths[0]).toBe(originalPath);
    expect(card.options).toEqual(['allow_once', 'reject_once']);
    expect(opened.entry).toMatchObject({
      requestId: 'host-request-1', turnId: 'turn-1', sessionId: 's1',
      toolCallId: 'tc-1', connectionId: 'conn-1',
    });
    expect(opened.entry.options).toEqual(['allow_once', 'reject_once']);
    expect(opened.entry.options).not.toBe(card.options);
    expect(Object.isFrozen(opened.entry)).toBe(true);
    expect(Object.isFrozen(opened.entry.options)).toBe(true);
    expect(Object.keys(opened.entry).sort()).toEqual([
      'connectionId', 'options', 'requestId', 'sessionId', 'toolCallId', 'turnId',
    ]);
    expect(JSON.stringify(opened.entry)).not.toContain('src/');
    expect(JSON.stringify(opened.entry)).not.toContain('command');
  });

  it('fails closed without cards, entries or listeners for unreliable, mismatched or unusable requests', () => {
    const createRequestId = vi.fn(() => 'never-used');
    const h = makeHarness({ createRequestId });
    const base = h.approvals();
    const invalid: Array<Partial<PermissionRequest>> = [
      { tool: undefined },
      { tool: { toolCallId: 'tc-1', title: 'Write', name: 'write', paths: [] } },
      { tool: { toolCallId: 'tc-1', command: '\u0001 \n', paths: ['\u009b'] } },
      { tool: { toolCallId: 'other', command: 'npm test', paths: [] } },
      { sessionId: 'other-session' },
      { options: [] },
      { toolCallId: '' },
      { toolCallId: 'x'.repeat(257) },
    ];
    for (const overrides of invalid) {
      const attempt = h.open(overrides);
      expect(attempt.result.kind).toBe('cancelled');
      expect(getEventListeners(attempt.signal, 'abort')).toHaveLength(0);
    }
    const aborted = new AbortController();
    aborted.abort();
    const preAborted = h.open(undefined, { signal: aborted.signal });
    expect(preAborted.result.kind).toBe('cancelled');
    expect(getEventListeners(aborted.signal, 'abort')).toHaveLength(0);
    const badContext = h.open(undefined, { turnId: '' });
    expect(badContext.result.kind).toBe('cancelled');
    const mismatchedContext = h.open(undefined, { sessionId: 's2' });
    expect(mismatchedContext.result.kind).toBe('cancelled');
    expect(h.manager.size).toBe(0);
    expect(h.approvals()).toBe(base);
    expect(base).toEqual([]);
    expect(h.abortChanges).toEqual([]);
    expect(createRequestId).not.toHaveBeenCalled();
  });

  it('never auto-allows or settles without an explicit decision, abort or cancel', async () => {
    const h = makeHarness();
    const attempt = h.open({ toolCallId: 'tc-idle' });
    const opened = pending(attempt.result);
    const seen = watch(opened.outcome);
    await flush();
    expect(seen).toEqual([]);
    expect(opened.approvals.at(-1)).toMatchObject({ requestId: opened.entry.requestId, status: 'pending' });
    expect(h.manager.size).toBe(1);
    expect(getEventListeners(attempt.signal, 'abort')).toHaveLength(1);
    expect(h.abortChanges).toEqual([]);
    attempt.abort.abort();
    expect(await opened.outcome).toBe('cancelled');
    await flush();
    expect(seen).toEqual(['cancelled']);
  });

  it('resolves one decision exactly once after commit and ignores duplicate finishes and later aborts', async () => {
    const h = makeHarness();
    const attempt = h.open({ toolCallId: 'tc-once' });
    const opened = pending(attempt.result);
    h.setApprovals(opened.approvals);
    const seen = watch(opened.outcome);
    const before = h.approvals();

    const change = h.manager.finish(opened.entry, 'allow_once');
    expect(change).toBeDefined();
    const next = change!;
    expect(h.manager.size).toBe(0);
    expect(h.manager.get(opened.entry.requestId)).toBeUndefined();
    expect(getEventListeners(attempt.signal, 'abort')).toHaveLength(0);
    const card = next.approvals.find(c => c.requestId === opened.entry.requestId)!;
    expect(card).toMatchObject({ status: 'allow_once' });
    expect('reason' in card).toBe(false);
    expect(before.find(c => c.requestId === opened.entry.requestId)!.status).toBe('pending');
    await flush();
    expect(seen).toEqual([]);
    expect(h.manager.finish(opened.entry, 'reject_once')).toBeUndefined();
    expect(h.manager.finish(opened.entry, 'allow_once')).toBeUndefined();

    h.commit(next);
    expect(await opened.outcome).toBe('allow_once');
    await flush();
    expect(seen).toEqual(['allow_once']);
    next.afterCommit();
    next.afterCommit();
    await flush();
    expect(seen).toEqual(['allow_once']);
    attempt.abort.abort();
    expect(h.abortChanges).toEqual([]);
    expect(await opened.outcome).toBe('allow_once');
    expect(h.approvals().find(c => c.requestId === opened.entry.requestId)!.status).toBe('allow_once');
  });

  it('refuses an outcome the request did not offer and keeps that entry pending', async () => {
    const h = makeHarness();
    const rejectAttempt = h.open({ toolCallId: 'only-reject', options: ['reject_once'] });
    const rejectOnly = pending(rejectAttempt.result);
    h.setApprovals(rejectOnly.approvals);
    const seen = watch(rejectOnly.outcome);

    expect(h.manager.finish(rejectOnly.entry, 'allow_once')).toBeUndefined();
    await flush();
    expect(seen).toEqual([]);
    expect(h.manager.size).toBe(1);
    expect(h.manager.get(rejectOnly.entry.requestId)).toBe(rejectOnly.entry);
    expect(getEventListeners(rejectAttempt.signal, 'abort')).toHaveLength(1);
    expect(h.approvals().find(c => c.requestId === rejectOnly.entry.requestId)!.status).toBe('pending');
    h.commit(h.manager.finish(rejectOnly.entry, 'reject_once')!);
    expect(await rejectOnly.outcome).toBe('reject_once');

    const allowAttempt = h.open({ toolCallId: 'only-allow', options: ['allow_once'] });
    const allowOnly = pending(allowAttempt.result);
    h.setApprovals(allowOnly.approvals);
    expect(h.manager.finish(allowOnly.entry, 'reject_once')).toBeUndefined();
    expect(h.manager.get(allowOnly.entry.requestId)).toBe(allowOnly.entry);
    h.commit(h.manager.finish(allowOnly.entry, 'allow_once')!);
    expect(await allowOnly.outcome).toBe('allow_once');
  });

  it('updates only the matching pending card and carries a reason only when supplied', () => {
    const historical = oldCard('old-1', 'allow_once');
    const h = makeHarness({ initial: [historical] });
    const a = pending(h.open({ toolCallId: 'a' }).result);
    h.setApprovals(a.approvals);
    const b = pending(h.open({ toolCallId: 'b' }).result);
    h.setApprovals(b.approvals);
    const base = h.approvals();

    const changeA = h.manager.finish(a.entry, 'allow_once')!;
    const cardA = changeA.approvals.find(c => c.requestId === a.entry.requestId)!;
    expect(base.find(c => c.requestId === a.entry.requestId)!.status).toBe('pending');
    expect(cardA).toMatchObject({ status: 'allow_once' });
    expect('reason' in cardA).toBe(false);
    expect(changeA.approvals.find(c => c.requestId === b.entry.requestId))
      .toBe(base.find(c => c.requestId === b.entry.requestId));
    expect(changeA.approvals.find(c => c.requestId === historical.requestId)).toBe(historical);
    h.commit(changeA);

    const changeB = h.manager.finish(b.entry, 'cancelled', 'turn_settled')!;
    expect(changeB.approvals.find(c => c.requestId === b.entry.requestId))
      .toMatchObject({ status: 'cancelled', reason: 'turn_settled' });
    expect(changeB.approvals.find(c => c.requestId === a.entry.requestId)!.status).toBe('allow_once');
    expect(changeB.approvals.find(c => c.requestId === historical.requestId)).toBe(historical);
    h.commit(changeB);

    const c = pending(h.open({ toolCallId: 'c' }).result);
    h.setApprovals(c.approvals);
    const cancelled = h.manager.finish(c.entry, 'cancelled')!;
    const cardC = cancelled.approvals.find(card => card.requestId === c.entry.requestId)!;
    expect(cardC.status).toBe('cancelled');
    expect('reason' in cardC).toBe(false);
  });

  it('settles on AbortSignal with cancelled reason through the controller callback and releases the listener', async () => {
    const h = makeHarness();
    const attempt = h.open({ toolCallId: 'tc-abort' });
    const opened = pending(attempt.result);
    h.setApprovals(opened.approvals);
    const extra = oldCard('added-before-abort', 'allow_once');
    h.setApprovals([...opened.approvals, extra]);
    const seen = watch(opened.outcome);

    attempt.abort.abort();
    expect(h.abortChanges).toHaveLength(1);
    const change = h.abortChanges[0]!;
    expect(change.approvals.find(c => c.requestId === opened.entry.requestId))
      .toMatchObject({ status: 'cancelled', reason: 'cancelled' });
    expect(change.approvals.find(c => c.requestId === extra.requestId)).toBe(extra);
    expect(h.approvals()).toBe(change.approvals);
    expect(await opened.outcome).toBe('cancelled');
    await flush();
    expect(seen).toEqual(['cancelled']);
    expect(h.manager.size).toBe(0);
    expect(h.manager.get(opened.entry.requestId)).toBeUndefined();
    expect(getEventListeners(attempt.signal, 'abort')).toHaveLength(0);
    attempt.abort.abort();
    expect(h.abortChanges).toHaveLength(1);
    expect(h.manager.finish(opened.entry, 'allow_once')).toBeUndefined();
    expect(await opened.outcome).toBe('cancelled');
  });

  it('releases a decision when the signal aborts synchronously during listener registration', async () => {
    const h = makeHarness();
    let aborted = false;
    const fakeSignal = {
      get aborted() { return aborted; },
      addEventListener: (type: string, listener: () => void) => {
        if (type === 'abort') {
          aborted = true;
          listener();
        }
      },
      removeEventListener: () => {},
    } as unknown as AbortSignal;
    const result = h.manager.open({
      request: permReq({ toolCallId: 'tc-sync-abort' }),
      turnId: 'turn-1', sessionId: 's1', connectionId: 'conn-1', signal: fakeSignal,
    });
    expect(result.kind).toBe('settled');
    if (result.kind === 'settled') expect(await result.outcome).toBe('cancelled');
    expect(h.manager.size).toBe(0);
    expect(h.approvals()).toEqual([]);
    expect(h.abortChanges).toHaveLength(1);
    expect(h.abortChanges[0]!.approvals).toEqual([]);
  });

  it('cancelWhere releases matching entries immediately, returns next cards without committing and leaves non-matches pending', async () => {
    const h = makeHarness();
    const aAttempt = h.open({ toolCallId: 'a' }, { turnId: 'turn-1' });
    const a = pending(aAttempt.result);
    h.setApprovals(a.approvals);
    const bAttempt = h.open({ toolCallId: 'b' }, { turnId: 'turn-1' });
    const b = pending(bAttempt.result);
    h.setApprovals(b.approvals);
    const cAttempt = h.open({ toolCallId: 'c' }, { turnId: 'turn-2' });
    const c = pending(cAttempt.result);
    h.setApprovals(c.approvals);
    const base = h.approvals();

    const lookedAt: string[] = [];
    const unchanged = h.manager.cancelWhere(e => { lookedAt.push(e.requestId); return false; }, 'reset');
    expect(unchanged).toBe(base);
    expect(lookedAt).toEqual([a.entry.requestId, b.entry.requestId, c.entry.requestId]);
    expect(h.manager.size).toBe(3);
    expect(getEventListeners(aAttempt.signal, 'abort')).toHaveLength(1);

    const seenA = watch(a.outcome), seenB = watch(b.outcome), seenC = watch(c.outcome);
    const next = h.manager.cancelWhere(e => e.turnId === 'turn-1', 'cancelled');
    expect(next).not.toBe(base);
    expect(base.filter(card => card.turnId === 'turn-1').map(card => card.status)).toEqual(['pending', 'pending']);
    expect(next.filter(card => card.turnId === 'turn-1')
      .map(card => ({ status: card.status, reason: card.reason })))
      .toEqual([{ status: 'cancelled', reason: 'cancelled' }, { status: 'cancelled', reason: 'cancelled' }]);
    expect(next.find(card => card.requestId === c.entry.requestId)!.status).toBe('pending');
    expect(await Promise.all([a.outcome, b.outcome])).toEqual(['cancelled', 'cancelled']);
    expect(h.approvals()).toBe(base);
    expect(h.manager.size).toBe(1);
    expect(h.manager.get(a.entry.requestId)).toBeUndefined();
    expect(h.manager.get(b.entry.requestId)).toBeUndefined();
    expect(h.manager.get(c.entry.requestId)).toBe(c.entry);
    expect(getEventListeners(aAttempt.signal, 'abort')).toHaveLength(0);
    expect(getEventListeners(bAttempt.signal, 'abort')).toHaveLength(0);
    expect(getEventListeners(cAttempt.signal, 'abort')).toHaveLength(1);
    expect(h.abortChanges).toEqual([]);
    aAttempt.abort.abort();
    bAttempt.abort.abort();
    expect(h.abortChanges).toEqual([]);
    await flush();
    expect(seenA).toEqual(['cancelled']);
    expect(seenB).toEqual(['cancelled']);
    expect(seenC).toEqual([]);

    h.setApprovals(next);
    expect(h.approvals()).toBe(next);
    expect(next.filter(card => card.turnId === 'turn-1')
      .every(card => card.status === 'cancelled' && card.reason === 'cancelled')).toBe(true);
    expect(h.manager.finish(a.entry, 'allow_once')).toBeUndefined();
  });

  it('caps pending decisions at 64 and keeps the bounded approvals list rule', () => {
    let n = 0;
    const createRequestId = vi.fn(() => 'bulk-' + (++n));
    const h = makeHarness({ createRequestId });
    for (let i = 0; i < MAX_STATE_APPROVALS; i++) {
      const opened = pending(h.open({ toolCallId: 'bulk-tool-' + i }).result);
      h.setApprovals(opened.approvals);
    }
    expect(h.manager.size).toBe(MAX_STATE_APPROVALS);
    expect(h.approvals()).toHaveLength(MAX_STATE_APPROVALS);
    expect(h.approvals().every(card => card.status === 'pending')).toBe(true);
    expect(createRequestId).toHaveBeenCalledTimes(MAX_STATE_APPROVALS);
    const overflow = h.open({ toolCallId: 'bulk-overflow' });
    expect(overflow.result.kind).toBe('cancelled');
    expect(createRequestId).toHaveBeenCalledTimes(MAX_STATE_APPROVALS);
    expect(h.manager.size).toBe(MAX_STATE_APPROVALS);
    expect(h.approvals()).toHaveLength(MAX_STATE_APPROVALS);
    expect(getEventListeners(overflow.signal, 'abort')).toHaveLength(0);

    const nonPendingBase = Array.from({ length: MAX_STATE_APPROVALS }, (_, i) => oldCard('old-' + i, 'allow_once'));
    const h2 = makeHarness({ initial: nonPendingBase });
    const added = pending(h2.open({ toolCallId: 'new-tool' }).result);
    expect(added.approvals).toHaveLength(MAX_STATE_APPROVALS);
    expect(added.approvals[0]).toBe(nonPendingBase[1]);
    expect(added.approvals.at(-1)!.requestId).toBe(added.entry.requestId);
    expect(nonPendingBase).toHaveLength(MAX_STATE_APPROVALS);
    expect(nonPendingBase[0]!.requestId).toBe('old-0');

    const allPendingBase = Array.from({ length: MAX_STATE_APPROVALS }, (_, i) => oldCard('pending-' + i, 'pending'));
    const h3 = makeHarness({ initial: allPendingBase });
    const added2 = pending(h3.open({ toolCallId: 'new-tool-2' }).result);
    expect(added2.approvals).toHaveLength(MAX_STATE_APPROVALS);
    expect(added2.approvals[0]!.requestId).toBe('pending-1');
    expect(added2.approvals.at(-1)!.requestId).toBe(added2.entry.requestId);

    const mixedBase = [
      oldCard('mix-0', 'pending'),
      oldCard('mix-1', 'allow_once'),
      ...Array.from({ length: MAX_STATE_APPROVALS - 2 }, (_, i) => oldCard('mix-' + (i + 2), 'pending')),
    ];
    const h4 = makeHarness({ initial: mixedBase });
    const added3 = pending(h4.open({ toolCallId: 'new-tool-3' }).result);
    expect(added3.approvals).toHaveLength(MAX_STATE_APPROVALS);
    expect(added3.approvals.some(card => card.requestId === 'mix-1')).toBe(false);
    expect(added3.approvals[0]!.requestId).toBe('mix-0');
  });

  it('deduplicates live request ids and checks handle identity across reused host ids', async () => {
    const h = makeHarness({ createRequestId: () => 'same-host-id' });
    const firstAttempt = h.open({ toolCallId: 'first' });
    const first = pending(firstAttempt.result);
    h.setApprovals(first.approvals);
    expect(h.manager.get('same-host-id')).toBe(first.entry);

    const duplicate = h.open({ toolCallId: 'duplicate' });
    expect(duplicate.result.kind).toBe('cancelled');
    expect(getEventListeners(duplicate.signal, 'abort')).toHaveLength(0);
    expect(h.manager.size).toBe(1);
    expect(h.manager.get('same-host-id')).toBe(first.entry);
    expect(getEventListeners(firstAttempt.signal, 'abort')).toHaveLength(1);

    h.commit(h.manager.finish(first.entry, 'allow_once')!);
    expect(await first.outcome).toBe('allow_once');
    const secondAttempt = h.open({ toolCallId: 'second' });
    const second = pending(secondAttempt.result);
    h.setApprovals(second.approvals);
    expect(second.entry).not.toBe(first.entry);
    expect(second.entry.requestId).toBe('same-host-id');
    expect(h.manager.finish(first.entry, 'reject_once')).toBeUndefined();
    expect(h.manager.get('same-host-id')).toBe(second.entry);
    expect(h.manager.size).toBe(1);
    firstAttempt.abort.abort();
    expect(h.abortChanges).toEqual([]);
    h.commit(h.manager.finish(second.entry, 'reject_once')!);
    expect(await second.outcome).toBe('reject_once');
    expect(h.approvals().filter(card => card.requestId === 'same-host-id').map(card => card.status))
      .toEqual(['allow_once', 'reject_once']);
  });

  it('reads the current approvals list at settlement instead of caching one', () => {
    const h = makeHarness();
    const opened = pending(h.open({ toolCallId: 'dynamic' }).result);
    const extra = oldCard('added-later', 'allow_once');
    h.setApprovals([...opened.approvals, extra]);
    const change = h.manager.finish(opened.entry, 'allow_once')!;
    h.commit(change);
    expect(h.approvals()).toContain(extra);
    expect(h.approvals().find(card => card.requestId === extra.requestId)).toBe(extra);
    expect(h.approvals().find(card => card.requestId === opened.entry.requestId)!.status).toBe('allow_once');
    expect(h.approvals()).toHaveLength(2);
  });

  it('keeps pending state per manager instance', async () => {
    const h1 = makeHarness();
    const h2 = makeHarness();
    const a1 = h1.open({ toolCallId: 'same-tool' });
    const a2 = h2.open({ toolCallId: 'same-tool' });
    const o1 = pending(a1.result);
    const o2 = pending(a2.result);
    h1.setApprovals(o1.approvals);
    h2.setApprovals(o2.approvals);
    expect(o1.entry.requestId).toBe(o2.entry.requestId);
    a1.abort.abort();
    expect(await o1.outcome).toBe('cancelled');
    expect(h1.manager.size).toBe(0);
    expect(h2.manager.size).toBe(1);
    expect(h2.manager.get(o2.entry.requestId)).toBe(o2.entry);
    expect(getEventListeners(a2.signal, 'abort')).toHaveLength(1);
    expect(h1.abortChanges).toHaveLength(1);
    expect(h2.abortChanges).toHaveLength(0);
    h2.commit(h2.manager.finish(o2.entry, 'allow_once')!);
    expect(await o2.outcome).toBe('allow_once');
  });
});
