import { describe, expect, it, vi } from 'vitest';
import { SessionController } from '../src/extension/session/sessionController.js';
import type { CheckpointRecoveryCandidate } from '../src/extension/checkpoint/service.js';
import type { ExtToWebviewMessage } from '../src/shared/messages.js';
import { defaultCapabilities, deferred, MockAgentClient } from './mockAgentClient.js';
import {
  ROOT, tick, readyEnv, fakeBaseline, fakeChange, fakeReconcile, mockDriver, recoveryCandidate,
} from './sessionCheckpointFixtures.js';

describe('P3.5.4 characterization: review coordination and read-only discovery', () => {
  it('pending recovery requires affirmative confirmation before any re-read and stays untouched when declined', async () => {
    const mc = mockDriver();
    const pending = recoveryCandidate('p-declined', '2026-01-01T00:00:01.000Z', null);
    mc.driver.listRecoveryCandidates = vi.fn(async () => [pending]);
    const confirmations: Array<[string, string]> = [];
    let confirmed = false;
    const controller = new SessionController('en', () => {}, {
      checkpoint: mc.driver,
      confirmCheckpointRecovery: (action, turnId) => {
        confirmations.push([action, turnId]);
        return confirmed;
      },
    });
    await controller.discoverCheckpointReviews(ROOT);
    let state = controller.snapshot().state;
    const review = state.checkpoint!;
    expect(state.turnState).toBe('review');
    expect(review.turnId).toBe('p-declined');
    expect(review.recovery).toBe('pending');
    expect(review.reconciled).toBe(false);

    await controller.recoverCheckpointTurn({
      type: 'checkpoint/recoverTurn', turnId: review.turnId, operationId: 'decline-pending', revision: review.revision,
    });
    expect(confirmations).toEqual([['reconcile', 'p-declined']]);
    expect(mc.loadTurn).not.toHaveBeenCalled();
    expect(mc.reconcile).not.toHaveBeenCalled();
    expect(mc.markAccepted).not.toHaveBeenCalled();
    state = controller.snapshot().state;
    expect(state.turnState).toBe('review');
    expect(state.checkpoint?.turnId).toBe('p-declined');
    expect(state.checkpoint?.recovery).toBe('pending');
    expect(state.checkpoint?.busy).toBe(false);
    expect(state.checkpoint?.revision).toBe(review.revision);

    // Only a fresh explicit confirmation re-reads; another window's sealed manifest is shown as-is.
    mc.loadTurn.mockResolvedValueOnce({
      baseline: fakeBaseline(),
      reconcile: fakeReconcile('p-declined', [fakeChange('p-declined', 'a.txt')]),
    });
    confirmed = true;
    await controller.recoverCheckpointTurn({
      type: 'checkpoint/recoverTurn', turnId: review.turnId, operationId: 'confirm-pending', revision: review.revision,
    });
    expect(confirmations).toEqual([['reconcile', 'p-declined'], ['reconcile', 'p-declined']]);
    expect(mc.loadTurn).toHaveBeenCalledTimes(1);
    expect(mc.loadTurn).toHaveBeenCalledWith('p-declined');
    expect(mc.reconcile).not.toHaveBeenCalled();
    expect(mc.markAccepted).not.toHaveBeenCalled();
    state = controller.snapshot().state;
    expect(state.turnState).toBe('review');
    expect(state.checkpoint?.turnId).toBe('p-declined');
    expect(state.checkpoint?.recovery).toBe('none');
    expect(state.checkpoint?.reconciled).toBe(true);
    expect(state.checkpoint?.changes).toHaveLength(1);
    expect(state.checkpoint?.busy).toBe(false);
  });

  it('replaces an in-flight pending recovery on root change and ignores the late confirmation', async () => {
    const mc = mockDriver();
    const list = vi.fn(async (options?: string | { workspaceRoot?: string }) => {
      const root = typeof options === 'string' ? options : options?.workspaceRoot;
      return [recoveryCandidate(root === ROOT ? 'root-a' : 'root-b', '2026-01-01T00:00:01.000Z', null)];
    });
    mc.driver.listRecoveryCandidates = list;
    const confirmation = deferred<boolean>();
    const confirmations: Array<[string, string]> = [];
    const controller = new SessionController('en', () => {}, {
      checkpoint: mc.driver,
      confirmCheckpointRecovery: (action, turnId) => {
        confirmations.push([action, turnId]);
        return confirmation.promise;
      },
    });
    await controller.discoverCheckpointReviews(ROOT);
    const first = controller.snapshot().state.checkpoint!;
    const recovering = controller.recoverCheckpointTurn({
      type: 'checkpoint/recoverTurn', turnId: first.turnId, operationId: 'root-a-recover', revision: first.revision,
    });
    expect(confirmations).toEqual([['reconcile', 'root-a']]);
    expect(controller.snapshot().state.checkpoint?.busy).toBe(true);

    const client = new MockAgentClient(defaultCapabilities());
    controller.setEnvironment(readyEnv(client), {
      client, connectionId: 'conn-other-root', root: 'D:/other-root', capabilities: client.capabilities,
    });
    await controller.discoverCheckpointReviews('D:/other-root');
    let state = controller.snapshot().state;
    expect(list).toHaveBeenCalledTimes(2);
    expect(state.turnState).toBe('review');
    expect(state.checkpoint?.turnId).toBe('root-b');
    expect(state.checkpoint?.recovery).toBe('pending');
    expect(state.checkpoint?.busy).toBe(false);
    expect(client.newRequests).toHaveLength(0);

    const version = state.version;
    confirmation.resolve(true);
    await recovering;
    state = controller.snapshot().state;
    expect(state.version).toBe(version);
    expect(state.turnState).toBe('review');
    expect(state.checkpoint?.turnId).toBe('root-b');
    expect(state.checkpoint?.recovery).toBe('pending');
    expect(state.checkpoint?.busy).toBe(false);
    expect(confirmations).toHaveLength(1);
    expect(mc.loadTurn).not.toHaveBeenCalled();
    expect(mc.reconcile).not.toHaveBeenCalled();
    expect(mc.markAccepted).not.toHaveBeenCalled();
    expect(client.newRequests).toHaveLength(0);
  });

  it('same-root reset invalidates an awaiting pending confirmation and forces the next boot to re-read', async () => {
    const mc = mockDriver();
    const list = vi.fn(async () => [recoveryCandidate('reset-pending', '2026-01-01T00:00:01.000Z', null)]);
    mc.driver.listRecoveryCandidates = list;
    const confirmation = deferred<boolean>();
    const confirmations: Array<[string, string]> = [];
    const controller = new SessionController('en', () => {}, {
      checkpoint: mc.driver,
      confirmCheckpointRecovery: (action, turnId) => {
        confirmations.push([action, turnId]);
        return confirmation.promise;
      },
    });
    await controller.discoverCheckpointReviews(ROOT);
    const review = controller.snapshot().state.checkpoint!;
    const recovering = controller.recoverCheckpointTurn({
      type: 'checkpoint/recoverTurn', turnId: review.turnId, operationId: 'reset-recover', revision: review.revision,
    });
    expect(controller.snapshot().state.checkpoint?.busy).toBe(true);

    controller.reset({ state: 'checking' });
    let state = controller.snapshot().state;
    expect(state.turnState).toBe('idle');
    expect(state.checkpoint).toBeUndefined();
    const version = state.version;
    confirmation.resolve(true);
    await recovering;
    state = controller.snapshot().state;
    expect(state.version).toBe(version);
    expect(state.turnState).toBe('idle');
    expect(state.checkpoint).toBeUndefined();
    expect(confirmations).toHaveLength(1);
    expect(mc.loadTurn).not.toHaveBeenCalled();
    expect(mc.reconcile).not.toHaveBeenCalled();
    expect(mc.markAccepted).not.toHaveBeenCalled();
    expect(mc.deleteTurn).not.toHaveBeenCalled();

    await expect(controller.discoverCheckpointReviews(ROOT)).resolves.toEqual({ applied: true, superseded: false });
    expect(list).toHaveBeenCalledTimes(2);
    state = controller.snapshot().state;
    expect(state.turnState).toBe('review');
    expect(state.checkpoint?.turnId).toBe('reset-pending');
    expect(state.checkpoint?.recovery).toBe('pending');
    expect(state.checkpoint?.busy).toBe(false);
  });

  it('disconnect while a pending confirmation is awaited rejects the late confirmation and allows an explicit retry', async () => {
    const mc = mockDriver();
    mc.driver.listRecoveryCandidates = vi.fn(async () => [
      recoveryCandidate('disconnect-pending', '2026-01-01T00:00:01.000Z', null),
    ]);
    const confirmation = deferred<boolean>();
    const confirmations: Array<[string, string]> = [];
    const controller = new SessionController('en', () => {}, {
      checkpoint: mc.driver,
      confirmCheckpointRecovery: (action, turnId) => {
        confirmations.push([action, turnId]);
        return confirmations.length === 1 ? confirmation.promise : true;
      },
    });
    await controller.discoverCheckpointReviews(ROOT);
    const client = new MockAgentClient(defaultCapabilities());
    controller.setEnvironment(readyEnv(client), {
      client, connectionId: 'conn-pending', root: ROOT, capabilities: client.capabilities,
    });
    const review = controller.snapshot().state.checkpoint!;
    expect(client.newRequests).toHaveLength(0);
    const recovering = controller.recoverCheckpointTurn({
      type: 'checkpoint/recoverTurn', turnId: review.turnId, operationId: 'disconnect-recover', revision: review.revision,
    });
    expect(controller.snapshot().state.checkpoint?.busy).toBe(true);
    expect(confirmations).toHaveLength(1);

    controller.setEnvironment({ state: 'process_error', reason: 'disconnect' });
    let state = controller.snapshot().state;
    expect(state.turnState).toBe('review');
    expect(state.checkpoint?.turnId).toBe('disconnect-pending');
    expect(state.checkpoint?.recovery).toBe('pending');
    expect(state.checkpoint?.busy).toBe(false);
    expect(mc.loadTurn).not.toHaveBeenCalled();
    expect(mc.reconcile).not.toHaveBeenCalled();
    expect(mc.markAccepted).not.toHaveBeenCalled();

    const reconnected = new MockAgentClient(defaultCapabilities());
    controller.setEnvironment(readyEnv(reconnected), {
      client: reconnected, connectionId: 'conn-pending-reconnected', root: ROOT,
      capabilities: reconnected.capabilities,
    });
    state = controller.snapshot().state;
    expect(state.checkpoint?.busy).toBe(false);
    const version = state.version;
    confirmation.resolve(true);
    await recovering;
    state = controller.snapshot().state;
    expect(state.version).toBe(version);
    expect(state.checkpoint?.turnId).toBe('disconnect-pending');
    expect(state.checkpoint?.recovery).toBe('pending');
    expect(state.checkpoint?.busy).toBe(false);
    expect(confirmations).toHaveLength(1);
    expect(mc.loadTurn).not.toHaveBeenCalled();
    expect(mc.reconcile).not.toHaveBeenCalled();
    expect(mc.markAccepted).not.toHaveBeenCalled();

    await controller.recoverCheckpointTurn({
      type: 'checkpoint/recoverTurn', turnId: review.turnId, operationId: 'disconnect-recover-retry',
      revision: review.revision,
    });
    expect(confirmations).toHaveLength(2);
    expect(mc.reconcile).toHaveBeenCalledTimes(1);
    expect(mc.reconcile).toHaveBeenCalledWith(expect.objectContaining({
      turnId: 'disconnect-pending', workspaceRoot: ROOT, outcome: 'interrupted', captureSource: 'restart_recovery',
    }));
    expect(mc.markAccepted).toHaveBeenCalledWith('disconnect-pending');
    state = controller.snapshot().state;
    expect(state.turnState).toBe('idle');
    expect(state.checkpoint).toBeUndefined();
  });

  it('a superseded discovery mutates nothing, reports no failure, starts nothing and leaves no cache hit', async () => {
    const mc = mockDriver();
    const gate = deferred<CheckpointRecoveryCandidate[]>();
    const list = vi.fn(() => gate.promise);
    mc.driver.listRecoveryCandidates = list;
    const published: ExtToWebviewMessage[] = [];
    const controller = new SessionController('en', msg => { published.push(msg); }, { checkpoint: mc.driver });
    const stale = controller.discoverCheckpointReviews(ROOT);
    expect(list).toHaveBeenCalledTimes(1);

    const client = new MockAgentClient(defaultCapabilities());
    controller.setEnvironment(readyEnv(client), {
      client, connectionId: 'conn-new-root', root: 'D:/other-root', capabilities: client.capabilities,
    });
    await tick();
    expect(client.newRequests).toHaveLength(1);
    client.newRequests[0]!.d.resolve({ sessionId: 's-other-root', configOptions: [] });
    await tick();
    let state = controller.snapshot().state;
    expect(state.sessionState).toBe('ready');
    expect(state.turnState).toBe('idle');
    const version = state.version;
    const publishedCount = published.length;

    gate.resolve([recoveryCandidate('superseded-ghost', '2026-01-01T00:00:01.000Z', null)]);
    await expect(stale).resolves.toEqual({ applied: false, superseded: true });
    state = controller.snapshot().state;
    expect(state.version).toBe(version);
    expect(published).toHaveLength(publishedCount);
    expect(state.turnState).toBe('idle');
    expect(state.checkpoint).toBeUndefined();
    expect(state.error ?? null).toBeNull();
    expect(client.newRequests).toHaveLength(1);
    expect(client.promptRequests).toHaveLength(0);
    expect(mc.loadTurn).not.toHaveBeenCalled();
    expect(mc.reconcile).not.toHaveBeenCalled();
    expect(mc.markAccepted).not.toHaveBeenCalled();
    expect(mc.deleteTurn).not.toHaveBeenCalled();

    list.mockResolvedValueOnce([]);
    await expect(controller.discoverCheckpointReviews(ROOT)).resolves.toEqual({ applied: true, superseded: false });
    expect(list).toHaveBeenCalledTimes(2);
    state = controller.snapshot().state;
    expect(state.turnState).toBe('idle');
    expect(state.checkpoint).toBeUndefined();
  });

  it('reset re-entry during the pending recovery busy broadcast prevents confirmation, re-read and writes', async () => {
    const mc = mockDriver();
    mc.driver.listRecoveryCandidates = vi.fn(async () => [
      recoveryCandidate('reentrant-pending', '2026-01-01T00:00:01.000Z', null),
    ]);
    const confirmations: Array<[string, string]> = [];
    let controller!: SessionController;
    let resetDone = false;
    controller = new SessionController('en', msg => {
      if (!resetDone && msg.type === 'state/snapshot' && msg.state.checkpoint?.busy) {
        resetDone = true;
        controller.reset({ state: 'checking' });
      }
    }, {
      checkpoint: mc.driver,
      confirmCheckpointRecovery: (action, turnId) => {
        confirmations.push([action, turnId]);
        return true;
      },
    });
    await controller.discoverCheckpointReviews(ROOT);
    const review = controller.snapshot().state.checkpoint!;
    await controller.recoverCheckpointTurn({
      type: 'checkpoint/recoverTurn', turnId: review.turnId, operationId: 'reentrant-recover', revision: review.revision,
    });
    expect(resetDone).toBe(true);
    expect(confirmations).toEqual([]);
    expect(mc.loadTurn).not.toHaveBeenCalled();
    expect(mc.reconcile).not.toHaveBeenCalled();
    expect(mc.markAccepted).not.toHaveBeenCalled();
    let state = controller.snapshot().state;
    expect(state.turnState).toBe('idle');
    expect(state.checkpoint).toBeUndefined();

    await expect(controller.discoverCheckpointReviews(ROOT)).resolves.toEqual({ applied: true, superseded: false });
    expect(mc.driver.listRecoveryCandidates).toHaveBeenCalledTimes(2);
    state = controller.snapshot().state;
    expect(state.turnState).toBe('review');
    expect(state.checkpoint?.turnId).toBe('reentrant-pending');
    expect(state.checkpoint?.busy).toBe(false);
  });
});
