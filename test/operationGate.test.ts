import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SEEN_OPERATION_LIMIT, OperationGate, type OperationToken,
} from '../src/extension/session/operationGate.js';

function tokenWith(token: OperationToken, patch: Partial<OperationToken>): OperationToken {
  return { ...token, ...patch };
}

describe('OperationGate', () => {
  it('starts idle and mints a frozen token that owns the in-flight slot', () => {
    const gate = new OperationGate();
    expect(gate.generation).toBe(0);
    expect(gate.opToken).toBe(0);
    expect(gate.inFlight).toBe(false);
    expect(gate.busyOperationId).toBeUndefined();
    expect(gate.seenCount).toBe(0);
    expect(DEFAULT_SEEN_OPERATION_LIMIT).toBe(1024);

    const token = gate.begin('op-a');
    expect(token).toStrictEqual({ operationId: 'op-a', generation: 0, opToken: 1 });
    expect(Object.isFrozen(token)).toBe(true);
    expect(gate.generation).toBe(0);
    expect(gate.opToken).toBe(1);
    expect(gate.inFlight).toBe(true);
    expect(gate.busyOperationId).toBe('op-a');
    expect(gate.isActive('op-a')).toBe(true);
    expect(gate.hasSeen('op-a')).toBe(true);
    expect(gate.seenCount).toBe(1);
  });

  it('guards seen operation ids and does not refresh insertion order on replay', () => {
    const gate = new OperationGate({ seenLimit: 2 });
    expect(gate.hasSeen('a')).toBe(false);
    gate.register('a');
    gate.register('b');
    gate.register('a');
    expect(gate.hasSeen('a')).toBe(true);
    expect(gate.hasSeen('b')).toBe(true);
    expect(gate.seenCount).toBe(2);

    gate.register('c');
    expect(gate.hasSeen('a')).toBe(false);
    expect(gate.hasSeen('b')).toBe(true);
    expect(gate.hasSeen('c')).toBe(true);
    expect(gate.seenCount).toBe(2);
  });

  it('releases the owned token once, idempotently, without unregistering its operation id', () => {
    const gate = new OperationGate();
    const token = gate.begin('op-a');

    expect(gate.release(token)).toBe(true);
    expect(gate.inFlight).toBe(false);
    expect(gate.busyOperationId).toBeUndefined();
    expect(gate.hasSeen('op-a')).toBe(true);
    expect(gate.seenCount).toBe(1);
    expect(gate.isTokenCurrent(token)).toBe(true);

    expect(gate.release(token)).toBe(false);
    expect(gate.inFlight).toBe(false);
    expect(gate.busyOperationId).toBeUndefined();
    expect(gate.hasSeen('op-a')).toBe(true);
  });

  it('does not let a non-owner token release the in-flight operation', () => {
    const gate = new OperationGate();
    const owner = gate.begin('owner');

    expect(gate.release(tokenWith(owner, { operationId: 'other' }))).toBe(false);
    expect(gate.release(tokenWith(owner, { opToken: owner.opToken + 1 }))).toBe(false);
    expect(gate.inFlight).toBe(true);
    expect(gate.busyOperationId).toBe('owner');
    expect(gate.release(owner)).toBe(true);
  });

  it('never lets an older release clear a newer token', () => {
    const gate = new OperationGate();
    const older = gate.begin('older');
    const newer = gate.begin('newer');

    expect(gate.inFlight).toBe(true);
    expect(gate.busyOperationId).toBe('newer');
    expect(gate.release(older)).toBe(false);
    expect(gate.inFlight).toBe(true);
    expect(gate.busyOperationId).toBe('newer');
    expect(gate.isCurrent(newer)).toBe(true);
    expect(gate.release(newer)).toBe(true);
    expect(gate.release(older)).toBe(false);
  });

  it('advances generation and operation token together on invalidation and rejects stale release', () => {
    const gate = new OperationGate();
    const token = gate.begin('op-a');
    const generationBefore = gate.generation;
    const opTokenBefore = gate.opToken;

    gate.invalidate();
    expect(gate.generation).toBe(generationBefore + 1);
    expect(gate.opToken).toBe(opTokenBefore + 1);
    expect(gate.inFlight).toBe(false);
    expect(gate.busyOperationId).toBeUndefined();
    expect(gate.release(token)).toBe(false);
    expect(gate.isTokenCurrent(token)).toBe(false);
    expect(gate.hasSeen('op-a')).toBe(true);

    const next = gate.begin('op-b');
    expect(next).toStrictEqual({ operationId: 'op-b', generation: generationBefore + 1, opToken: opTokenBefore + 2 });
    expect(gate.release(token)).toBe(false);
    expect(gate.inFlight).toBe(true);
    expect(gate.busyOperationId).toBe('op-b');
    expect(gate.isCurrent(next)).toBe(true);
  });

  it('evicts the oldest inactive id while keeping an active id and the configured bound', () => {
    const gate = new OperationGate({ seenLimit: 2 });
    const active = gate.begin('active');
    gate.register('first-inactive');
    gate.register('newest');

    expect(gate.seenCount).toBe(2);
    expect(gate.hasSeen('active')).toBe(true);
    expect(gate.hasSeen('first-inactive')).toBe(false);
    expect(gate.hasSeen('newest')).toBe(true);
    expect(gate.isActive('active')).toBe(true);

    expect(gate.release(active)).toBe(true);
    gate.register('after-release');
    expect(gate.seenCount).toBe(2);
    expect(gate.hasSeen('active')).toBe(false);
    expect(gate.hasSeen('newest')).toBe(true);
    expect(gate.hasSeen('after-release')).toBe(true);
  });

  it('keeps a newly minted active id inside a one-entry bound', () => {
    const gate = new OperationGate({ seenLimit: 1 });
    gate.begin('old');
    gate.begin('new');

    expect(gate.seenCount).toBe(1);
    expect(gate.hasSeen('new')).toBe(true);
    expect(gate.hasSeen('old')).toBe(false);
    expect(gate.busyOperationId).toBe('new');
    expect(gate.isActive('new')).toBe(true);
  });

  it('keeps an externally active id that is the oldest entry through register and begin', () => {
    let externallyActive: string | undefined = 'external-active';
    const gate = new OperationGate({
      seenLimit: 2,
      isExternallyActive: operationId => operationId === externallyActive,
    });
    gate.register('external-active');
    gate.register('second');
    expect(gate.seenCount).toBe(2);

    gate.register('after-register');
    expect(gate.seenCount).toBe(2);
    expect(gate.hasSeen('external-active')).toBe(true);
    expect(gate.hasSeen('second')).toBe(false);
    expect(gate.hasSeen('after-register')).toBe(true);

    const token = gate.begin('owned');
    expect(gate.seenCount).toBe(2);
    expect(gate.hasSeen('external-active')).toBe(true);
    expect(gate.hasSeen('after-register')).toBe(false);
    expect(gate.hasSeen('owned')).toBe(true);
    expect(gate.isActive('owned')).toBe(true);
    expect(gate.release(token)).toBe(true);

    // Protection ends when the caller withdraws it; the id is then evictable like any other.
    externallyActive = undefined;
    gate.register('after-withdraw');
    expect(gate.seenCount).toBe(2);
    expect(gate.hasSeen('external-active')).toBe(false);
    expect(gate.hasSeen('owned')).toBe(true);
    expect(gate.hasSeen('after-withdraw')).toBe(true);
  });

  it('checks token currency with and without the in-flight requirement', () => {
    const gate = new OperationGate();
    const token = gate.begin('op-a');

    expect(gate.isTokenCurrent(token)).toBe(true);
    expect(gate.isCurrent(token)).toBe(true);
    expect(gate.isCurrent(token, { requireInFlight: true })).toBe(true);
    expect(gate.isCurrent(token, { requireInFlight: false })).toBe(true);

    expect(gate.release(token)).toBe(true);
    expect(gate.isTokenCurrent(token)).toBe(true);
    expect(gate.isCurrent(token)).toBe(false);
    expect(gate.isCurrent(token, { requireInFlight: true })).toBe(false);
    expect(gate.isCurrent(token, { requireInFlight: false })).toBe(true);

    gate.invalidate();
    expect(gate.isTokenCurrent(token)).toBe(false);
    expect(gate.isCurrent(token, { requireInFlight: false })).toBe(false);
  });

  it('applies turn-state and revision requirements only when supplied', () => {
    const gate = new OperationGate();
    const token = gate.begin('op-a');

    expect(gate.isCurrent(token, { turnState: 'review' }, { turnState: 'review' })).toBe(true);
    expect(gate.isCurrent(token, { turnState: 'review' }, { turnState: 'settling' })).toBe(false);
    expect(gate.isCurrent(token, { turnState: 'review' }, {})).toBe(false);
    expect(gate.isCurrent(token, { revision: 4 }, { revision: 4 })).toBe(true);
    expect(gate.isCurrent(token, { revision: 4 }, { revision: 5 })).toBe(false);
    expect(gate.isCurrent(token, { revision: 4 }, {})).toBe(false);
    expect(gate.isCurrent(token, { turnState: 'review', revision: 4 }, { turnState: 'review', revision: 4 })).toBe(true);
    expect(gate.isCurrent(token, { turnState: 'review', revision: 4 }, { turnState: 'review', revision: 5 })).toBe(false);
    expect(gate.isCurrent(token, { turnState: 'review', revision: 4 }, { turnState: 'settling', revision: 4 })).toBe(false);
    expect(gate.isCurrent(token, {}, { turnState: 'settling', revision: 9 })).toBe(true);

    expect(gate.release(token)).toBe(true);
    expect(gate.isCurrent(token, { turnState: 'review', revision: 4 }, { turnState: 'review', revision: 4 })).toBe(false);
    expect(gate.isCurrent(token, {
      requireInFlight: false, turnState: 'review', revision: 4,
    }, { turnState: 'review', revision: 4 })).toBe(true);
  });

  it('rejects invalid seen-registry bounds', () => {
    expect(() => new OperationGate({ seenLimit: 0 })).toThrow(RangeError);
    expect(() => new OperationGate({ seenLimit: 1.5 })).toThrow(RangeError);
  });
});
