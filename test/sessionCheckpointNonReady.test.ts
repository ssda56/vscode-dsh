import { describe, expect, it, vi } from 'vitest';
import { SessionController } from '../src/extension/session/sessionController.js';
import type { ReconciledManifest } from '../src/extension/checkpoint/types.js';
import type { RestoreResult } from '../src/extension/checkpoint/restore.js';
import type { ExtToWebviewMessage } from '../src/shared/messages.js';
import { defaultCapabilities, deferred, MockAgentClient } from './mockAgentClient.js';
import {
  ROOT, tick, readyEnv, fakeChange, fakeReconcile, fakeRestoreResult,
  mockDriver, harness, readyP3, recoveryCandidate,
} from './sessionCheckpointFixtures.js';

describe('P3 non-ready environments release busy and ignore stale review completions', () => {
  function reconnect(h: ReturnType<typeof harness>): MockAgentClient {
    const client = new MockAgentClient(defaultCapabilities());
    h.controller.setEnvironment(readyEnv(client), {
      client, connectionId: 'conn-reconnected', root: ROOT, capabilities: client.capabilities,
    });
    return client;
  }

  it('accept: process_error clears busy, late resolve/reject cannot overwrite the reconnected review, retry succeeds', async () => {
    for (const outcome of ['resolve', 'reject'] as const) {
      const mc = mockDriver();
      const manifest = fakeReconcile('turn-1', [fakeChange('turn-1', 'a.txt')]);
      mc.reconcile.mockResolvedValue(manifest);
      const gate = deferred<void>();
      mc.markAccepted.mockImplementationOnce(() => gate.promise).mockResolvedValue(undefined);
      const h = await readyP3({ driver: mc.driver });
      const prompt = h.controller.prompt({ operationId: 'op-accept-review-' + outcome, draftEpoch: 0 });
      await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(1));
      h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
      await prompt;
      let cp = h.controller.snapshot().state.checkpoint!;
      expect(cp.changes).toHaveLength(1);
      const accept = h.controller.acceptCheckpointTurn({
        turnId: cp.turnId, operationId: 'op-accept-' + outcome, revision: cp.revision,
      });
      await vi.waitFor(() => expect(mc.markAccepted).toHaveBeenCalledTimes(1));
      expect(h.controller.snapshot().state.checkpoint?.busy).toBe(true);
      h.controller.setEnvironment({ state: 'process_error', reason: 'disconnect' });
      let state = h.controller.snapshot().state;
      expect(state.turnState).toBe('review');
      expect(state.checkpoint?.turnId).toBe(cp.turnId);
      expect(state.checkpoint?.busy).toBe(false);
      reconnect(h);
      state = h.controller.snapshot().state;
      expect(state.checkpoint?.busy).toBe(false);
      const revision = state.checkpoint!.revision;
      if (outcome === 'resolve') gate.resolve();
      else gate.reject(new Error('stale accept failure'));
      await accept;
      await tick();
      state = h.controller.snapshot().state;
      expect(state.checkpoint?.turnId).toBe(cp.turnId);
      expect(state.checkpoint?.busy).toBe(false);
      expect(state.checkpoint?.revision).toBe(revision);
      expect(state.checkpoint?.error ?? null).toBeNull();
      cp = state.checkpoint!;
      await h.controller.acceptCheckpointTurn({
        turnId: cp.turnId, operationId: 'op-accept-retry-' + outcome, revision: cp.revision,
      });
      expect(h.controller.snapshot().state.turnState).toBe('idle');
      expect(h.controller.snapshot().state.checkpoint).toBeUndefined();
      expect(mc.markAccepted.mock.calls.map(call => call[0])).toEqual([cp.turnId, cp.turnId]);
    }
  });

  it('recover: process_error clears busy, late reconcile cannot overwrite pending, retry seals and shows generated review', async () => {
    for (const outcome of ['resolve', 'reject'] as const) {
      const mc = mockDriver();
      mc.driver.listRecoveryCandidates = vi.fn(async () => [
        recoveryCandidate('turn-r', '2026-01-01T00:00:01.000Z', null),
      ]);
      const manifest = {
        ...fakeReconcile('turn-r', [fakeChange('turn-r', 'a.txt')]), captureSource: 'restart_recovery' as const,
      };
      const gate = deferred<ReconciledManifest>();
      mc.reconcile.mockImplementationOnce(() => gate.promise).mockResolvedValue(manifest);
      const confirmations: string[] = [];
      const controller = new SessionController('en', () => {}, {
        checkpoint: mc.driver,
        confirmCheckpointRecovery: (action) => { confirmations.push(action); return true; },
        confirmCheckpointClear: () => true,
      });
      await expect(controller.discoverCheckpointReviews(ROOT)).resolves.toEqual({ applied: true, superseded: false });
      let cp = controller.snapshot().state.checkpoint!;
      expect(cp.recovery).toBe('pending');
      const recover = controller.recoverCheckpointTurn({
        type: 'checkpoint/recoverTurn', turnId: cp.turnId, operationId: 'op-recover-' + outcome, revision: cp.revision,
      });
      await vi.waitFor(() => expect(mc.reconcile).toHaveBeenCalledTimes(1));
      expect(controller.snapshot().state.checkpoint?.busy).toBe(true);
      controller.setEnvironment({ state: 'process_error', reason: 'disconnect' });
      let state = controller.snapshot().state;
      expect(state.turnState).toBe('review');
      expect(state.checkpoint?.recovery).toBe('pending');
      expect(state.checkpoint?.busy).toBe(false);
      const client = new MockAgentClient(defaultCapabilities());
      controller.setEnvironment(readyEnv(client), {
        client, connectionId: 'conn-reconnected', root: ROOT, capabilities: client.capabilities,
      });
      const revision = controller.snapshot().state.checkpoint!.revision;
      if (outcome === 'resolve') gate.resolve(manifest);
      else gate.reject(new Error('stale reconcile failure'));
      await recover;
      await tick();
      state = controller.snapshot().state;
      expect(state.checkpoint?.turnId).toBe('turn-r');
      expect(state.checkpoint?.recovery).toBe('pending');
      expect(state.checkpoint?.reconciled).toBe(false);
      expect(state.checkpoint?.busy).toBe(false);
      expect(state.checkpoint?.revision).toBe(revision);
      expect(state.checkpoint?.error ?? null).toBeNull();
      expect(confirmations).toEqual(['reconcile']);
      cp = state.checkpoint!;
      await controller.recoverCheckpointTurn({
        type: 'checkpoint/recoverTurn', turnId: cp.turnId, operationId: 'op-recover-retry-' + outcome, revision: cp.revision,
      });
      const after = controller.snapshot().state.checkpoint!;
      expect(after.turnId).toBe('turn-r');
      expect(after.recovery).toBe('generated');
      expect(after.reconciled).toBe(true);
      expect(after.changes).toHaveLength(1);
      expect(after.busy).toBe(false);
      expect(confirmations).toEqual(['reconcile', 'reconcile']);
    }
  });

  it('restore: process_error clears busy, late restore result cannot overwrite the reconnected review, retry records a result', async () => {
    for (const outcome of ['resolve', 'reject'] as const) {
      const mc = mockDriver();
      const manifest = fakeReconcile('turn-1', [fakeChange('turn-1', 'a.txt')]);
      mc.reconcile.mockResolvedValue(manifest);
      const gate = deferred<RestoreResult>();
      const restored = fakeRestoreResult('turn-1');
      mc.restoreTurn.mockImplementationOnce(() => gate.promise).mockResolvedValue(restored);
      const h = await readyP3({ driver: mc.driver });
      const prompt = h.controller.prompt({ operationId: 'op-restore-review-' + outcome, draftEpoch: 0 });
      await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(1));
      h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
      await prompt;
      let cp = h.controller.snapshot().state.checkpoint!;
      h.controller.reviewCheckpointFile({
        type: 'checkpoint/reviewFile', turnId: cp.turnId, fileId: cp.changes[0]!.fileId,
        operationId: 'op-review-' + outcome, revision: cp.revision,
      });
      cp = h.controller.snapshot().state.checkpoint!;
      const restore = h.controller.restoreCheckpointTurn({
        type: 'checkpoint/revertTurn', turnId: cp.turnId, operationId: 'op-restore-' + outcome, revision: cp.revision,
      });
      await vi.waitFor(() => expect(mc.restoreTurn).toHaveBeenCalledTimes(1));
      expect(h.controller.snapshot().state.checkpoint?.busy).toBe(true);
      h.controller.setEnvironment({ state: 'process_error', reason: 'disconnect' });
      let state = h.controller.snapshot().state;
      expect(state.turnState).toBe('review');
      expect(state.checkpoint?.turnId).toBe(cp.turnId);
      expect(state.checkpoint?.busy).toBe(false);
      reconnect(h);
      state = h.controller.snapshot().state;
      expect(state.checkpoint?.busy).toBe(false);
      const revision = state.checkpoint!.revision;
      if (outcome === 'resolve') gate.resolve(restored);
      else gate.reject(new Error('stale restore failure'));
      await restore;
      await tick();
      state = h.controller.snapshot().state;
      expect(state.checkpoint?.turnId).toBe(cp.turnId);
      expect(state.checkpoint?.busy).toBe(false);
      expect(state.checkpoint?.revision).toBe(revision);
      expect(state.checkpoint?.lastResult ?? null).toBeNull();
      expect(state.checkpoint?.error ?? null).toBeNull();
      cp = state.checkpoint!;
      await h.controller.restoreCheckpointTurn({
        type: 'checkpoint/revertTurn', turnId: cp.turnId, operationId: 'op-restore-retry-' + outcome, revision: cp.revision,
      });
      state = h.controller.snapshot().state;
      expect(state.checkpoint?.lastResult?.turnId).toBe('turn-1');
      expect(state.checkpoint?.lastResult?.operationId).toBe('op-restore-retry-' + outcome);
      expect(state.checkpoint?.revision).toBe(cp.revision + 1);
      expect(state.checkpoint?.busy).toBe(false);
      expect(mc.restoreTurn).toHaveBeenCalledTimes(2);
    }
  });

  it('clear: process_error clears busy, late delete result cannot overwrite the reconnected review, retry deletes and advances', async () => {
    for (const outcome of ['resolve', 'reject'] as const) {
      const mc = mockDriver();
      mc.reconcile.mockResolvedValue(fakeReconcile('turn-1', [fakeChange('turn-1', 'a.txt')]));
      const gate = deferred<void>();
      mc.deleteTurn.mockImplementationOnce(() => gate.promise).mockResolvedValue(undefined);
      const confirmClear = vi.fn(() => true);
      const h = await readyP3({ driver: mc.driver, confirmClear });
      const prompt = h.controller.prompt({ operationId: 'op-clear-review-' + outcome, draftEpoch: 0 });
      await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(1));
      h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
      await prompt;
      let cp = h.controller.snapshot().state.checkpoint!;
      const clear = h.controller.clearCheckpoint({
        type: 'checkpoint/clear', turnId: cp.turnId, operationId: 'op-clear-' + outcome, revision: cp.revision,
      });
      await vi.waitFor(() => expect(mc.deleteTurn).toHaveBeenCalledTimes(1));
      expect(h.controller.snapshot().state.checkpoint?.busy).toBe(true);
      h.controller.setEnvironment({ state: 'process_error', reason: 'disconnect' });
      let state = h.controller.snapshot().state;
      expect(state.turnState).toBe('review');
      expect(state.checkpoint?.turnId).toBe(cp.turnId);
      expect(state.checkpoint?.busy).toBe(false);
      reconnect(h);
      state = h.controller.snapshot().state;
      const revision = state.checkpoint!.revision;
      if (outcome === 'resolve') gate.resolve();
      else gate.reject(new Error('stale clear failure'));
      await clear;
      await tick();
      state = h.controller.snapshot().state;
      expect(state.checkpoint?.turnId).toBe(cp.turnId);
      expect(state.checkpoint?.busy).toBe(false);
      expect(state.checkpoint?.revision).toBe(revision);
      expect(state.checkpoint?.error ?? null).toBeNull();
      cp = state.checkpoint!;
      await h.controller.clearCheckpoint({
        type: 'checkpoint/clear', turnId: cp.turnId, operationId: 'op-clear-retry-' + outcome, revision: cp.revision,
      });
      state = h.controller.snapshot().state;
      expect(state.turnState).toBe('idle');
      expect(state.checkpoint).toBeUndefined();
      expect(mc.deleteTurn.mock.calls.map(call => call[0])).toEqual([cp.turnId, cp.turnId]);
      expect(confirmClear).toHaveBeenCalledTimes(2);
    }
  });

  it('a stale recovery confirmation resolution cannot clear the busy flag of a newer recovery operation', async () => {
    const mc = mockDriver();
    mc.driver.listRecoveryCandidates = vi.fn(async () => [
      recoveryCandidate('turn-r', '2026-01-01T00:00:01.000Z', null),
    ]);
    const manifest = {
      ...fakeReconcile('turn-r', [fakeChange('turn-r', 'a.txt')]), captureSource: 'restart_recovery' as const,
    };
    mc.reconcile.mockResolvedValue(manifest);
    const confirmGates: Array<ReturnType<typeof deferred<boolean>>> = [];
    const controller = new SessionController('en', () => {}, {
      checkpoint: mc.driver,
      confirmCheckpointRecovery: () => {
        const gate = deferred<boolean>();
        confirmGates.push(gate);
        return gate.promise;
      },
      confirmCheckpointClear: () => true,
    });
    await controller.discoverCheckpointReviews(ROOT);
    const cp = controller.snapshot().state.checkpoint!;
    const first = controller.recoverCheckpointTurn({
      type: 'checkpoint/recoverTurn', turnId: cp.turnId, operationId: 'stale-confirm-recover-1', revision: cp.revision,
    });
    await vi.waitFor(() => expect(confirmGates).toHaveLength(1));
    controller.setEnvironment({ state: 'process_error', reason: 'disconnect' });
    const client = new MockAgentClient(defaultCapabilities());
    controller.setEnvironment(readyEnv(client), {
      client, connectionId: 'conn-reconnected', root: ROOT, capabilities: client.capabilities,
    });
    const second = controller.recoverCheckpointTurn({
      type: 'checkpoint/recoverTurn', turnId: cp.turnId, operationId: 'stale-confirm-recover-2', revision: cp.revision,
    });
    await vi.waitFor(() => expect(confirmGates).toHaveLength(2));
    expect(controller.snapshot().state.checkpoint?.busy).toBe(true);
    // The old modal resolves after a newer operation took ownership. It must only receipt.
    confirmGates[0]!.resolve(false);
    await first;
    await tick();
    let state = controller.snapshot().state;
    expect(state.checkpoint?.turnId).toBe('turn-r');
    expect(state.checkpoint?.busy).toBe(true);
    expect(mc.reconcile).not.toHaveBeenCalled();
    // The newer confirmation still owns the operation and completes it exactly once.
    confirmGates[1]!.resolve(true);
    await second;
    state = controller.snapshot().state;
    expect(state.checkpoint?.recovery).toBe('generated');
    expect(state.checkpoint?.reconciled).toBe(true);
    expect(state.checkpoint?.busy).toBe(false);
    expect(mc.reconcile).toHaveBeenCalledTimes(1);
  });

  it('a stale clear confirmation resolution cannot clear the busy flag of a newer clear operation', async () => {
    const mc = mockDriver();
    mc.reconcile.mockResolvedValue(fakeReconcile('turn-1', [fakeChange('turn-1', 'a.txt')]));
    const confirmGates: Array<ReturnType<typeof deferred<boolean>>> = [];
    const confirmClear = vi.fn(() => {
      const gate = deferred<boolean>();
      confirmGates.push(gate);
      return gate.promise;
    });
    const h = await readyP3({ driver: mc.driver, confirmClear });
    const prompt = h.controller.prompt({ operationId: 'op-clear-confirm-review', draftEpoch: 0 });
    await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(1));
    h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await prompt;
    const cp = h.controller.snapshot().state.checkpoint!;
    const first = h.controller.clearCheckpoint({
      type: 'checkpoint/clear', turnId: cp.turnId, operationId: 'stale-confirm-clear-1', revision: cp.revision,
    });
    await vi.waitFor(() => expect(confirmGates).toHaveLength(1));
    expect(h.controller.snapshot().state.checkpoint?.busy).toBe(true);
    h.controller.setEnvironment({ state: 'process_error', reason: 'disconnect' });
    reconnect(h);
    const second = h.controller.clearCheckpoint({
      type: 'checkpoint/clear', turnId: cp.turnId, operationId: 'stale-confirm-clear-2', revision: cp.revision,
    });
    await vi.waitFor(() => expect(confirmGates).toHaveLength(2));
    expect(h.controller.snapshot().state.checkpoint?.busy).toBe(true);
    confirmGates[0]!.resolve(false);
    await first;
    await tick();
    let state = h.controller.snapshot().state;
    expect(state.turnState).toBe('review');
    expect(state.checkpoint?.turnId).toBe(cp.turnId);
    expect(state.checkpoint?.busy).toBe(true);
    expect(mc.deleteTurn).not.toHaveBeenCalled();
    confirmGates[1]!.resolve(true);
    await second;
    await tick();
    state = h.controller.snapshot().state;
    expect(state.turnState).toBe('idle');
    expect(state.checkpoint).toBeUndefined();
    expect(mc.deleteTurn).toHaveBeenCalledTimes(1);
    expect(confirmClear).toHaveBeenCalledTimes(2);
  });

  it('accept started offline under process_error is released by a ready connection with no old connection; late resolve/reject cannot win and retry succeeds', async () => {
    for (const outcome of ['resolve', 'reject'] as const) {
      const mc = mockDriver();
      const manifest = fakeReconcile('turn-1', [fakeChange('turn-1', 'a.txt')]);
      mc.reconcile.mockResolvedValue(manifest);
      const gate = deferred<void>();
      mc.markAccepted.mockImplementationOnce(() => gate.promise).mockResolvedValue(undefined);
      const h = await readyP3({ driver: mc.driver });
      const prompt = h.controller.prompt({ operationId: 'op-offline-accept-review-' + outcome, draftEpoch: 0 });
      await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(1));
      h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
      await prompt;
      h.controller.setEnvironment({ state: 'process_error', reason: 'disconnect' });
      let cp = h.controller.snapshot().state.checkpoint!;
      expect(h.controller.snapshot().state.turnState).toBe('review');
      expect(h.controller.snapshot().state.connectionId).toBeNull();
      // The operation starts while already offline: by the time ready arrives there is no old
      // connection left to detach, so the invalidation itself must release the busy projection.
      const accept = h.controller.acceptCheckpointTurn({
        turnId: cp.turnId, operationId: 'op-offline-accept-' + outcome, revision: cp.revision,
      });
      await vi.waitFor(() => expect(mc.markAccepted).toHaveBeenCalledTimes(1));
      expect(h.controller.snapshot().state.checkpoint?.busy).toBe(true);
      const before = h.published.length;
      reconnect(h);
      expect(h.published.length - before).toBe(1);
      let state = h.controller.snapshot().state;
      expect(state.env.state).toBe('ready');
      expect(state.connectionId).toBe('conn-reconnected');
      expect(state.turnState).toBe('review');
      expect(state.checkpoint?.turnId).toBe(cp.turnId);
      expect(state.checkpoint?.busy).toBe(false);
      const revision = state.checkpoint!.revision;
      if (outcome === 'resolve') gate.resolve();
      else gate.reject(new Error('stale offline accept failure'));
      await accept;
      await tick();
      state = h.controller.snapshot().state;
      expect(state.checkpoint?.turnId).toBe(cp.turnId);
      expect(state.checkpoint?.busy).toBe(false);
      expect(state.checkpoint?.revision).toBe(revision);
      expect(state.checkpoint?.error ?? null).toBeNull();
      cp = state.checkpoint!;
      await h.controller.acceptCheckpointTurn({
        turnId: cp.turnId, operationId: 'op-offline-accept-retry-' + outcome, revision: cp.revision,
      });
      expect(h.controller.snapshot().state.turnState).toBe('idle');
      expect(h.controller.snapshot().state.checkpoint).toBeUndefined();
      expect(mc.markAccepted.mock.calls.map(call => call[0])).toEqual([cp.turnId, cp.turnId]);
    }
  });

  it('recover started offline under process_error is released by a ready connection with no old connection; late reconcile cannot win and retry seals', async () => {
    for (const outcome of ['resolve', 'reject'] as const) {
      const mc = mockDriver();
      mc.driver.listRecoveryCandidates = vi.fn(async () => [
        recoveryCandidate('turn-r', '2026-01-01T00:00:01.000Z', null),
      ]);
      const manifest = {
        ...fakeReconcile('turn-r', [fakeChange('turn-r', 'a.txt')]), captureSource: 'restart_recovery' as const,
      };
      const gate = deferred<ReconciledManifest>();
      mc.reconcile.mockImplementationOnce(() => gate.promise).mockResolvedValue(manifest);
      const confirmations: string[] = [];
      const published: ExtToWebviewMessage[] = [];
      const controller = new SessionController('en', msg => published.push(msg), {
        checkpoint: mc.driver,
        confirmCheckpointRecovery: action => { confirmations.push(action); return true; },
        confirmCheckpointClear: () => true,
      });
      await expect(controller.discoverCheckpointReviews(ROOT)).resolves.toEqual({ applied: true, superseded: false });
      let cp = controller.snapshot().state.checkpoint!;
      controller.setEnvironment({ state: 'process_error', reason: 'disconnect' });
      expect(controller.snapshot().state.connectionId).toBeNull();
      const recover = controller.recoverCheckpointTurn({
        type: 'checkpoint/recoverTurn', turnId: cp.turnId, operationId: 'op-offline-recover-' + outcome, revision: cp.revision,
      });
      await vi.waitFor(() => expect(mc.reconcile).toHaveBeenCalledTimes(1));
      expect(controller.snapshot().state.checkpoint?.busy).toBe(true);
      const before = published.length;
      const client = new MockAgentClient(defaultCapabilities());
      controller.setEnvironment(readyEnv(client), {
        client, connectionId: 'conn-reconnected', root: ROOT, capabilities: client.capabilities,
      });
      expect(published.length - before).toBe(1);
      let state = controller.snapshot().state;
      expect(state.env.state).toBe('ready');
      expect(state.connectionId).toBe('conn-reconnected');
      expect(state.turnState).toBe('review');
      expect(state.checkpoint?.turnId).toBe('turn-r');
      expect(state.checkpoint?.busy).toBe(false);
      const revision = state.checkpoint!.revision;
      if (outcome === 'resolve') gate.resolve(manifest);
      else gate.reject(new Error('stale offline reconcile failure'));
      await recover;
      await tick();
      state = controller.snapshot().state;
      expect(state.checkpoint?.turnId).toBe('turn-r');
      expect(state.checkpoint?.recovery).toBe('pending');
      expect(state.checkpoint?.reconciled).toBe(false);
      expect(state.checkpoint?.busy).toBe(false);
      expect(state.checkpoint?.revision).toBe(revision);
      expect(state.checkpoint?.error ?? null).toBeNull();
      expect(confirmations).toEqual(['reconcile']);
      cp = state.checkpoint!;
      await controller.recoverCheckpointTurn({
        type: 'checkpoint/recoverTurn', turnId: cp.turnId, operationId: 'op-offline-recover-retry-' + outcome, revision: cp.revision,
      });
      const after = controller.snapshot().state.checkpoint!;
      expect(after.turnId).toBe('turn-r');
      expect(after.recovery).toBe('generated');
      expect(after.reconciled).toBe(true);
      expect(after.changes).toHaveLength(1);
      expect(after.busy).toBe(false);
      expect(confirmations).toEqual(['reconcile', 'reconcile']);
    }
  });

  it('restore started offline under process_error is released by a ready connection with no old connection; late restore result cannot win and retry records a result', async () => {
    for (const outcome of ['resolve', 'reject'] as const) {
      const mc = mockDriver();
      const manifest = fakeReconcile('turn-1', [fakeChange('turn-1', 'a.txt')]);
      mc.reconcile.mockResolvedValue(manifest);
      const gate = deferred<RestoreResult>();
      const restored = fakeRestoreResult('turn-1');
      mc.restoreTurn.mockImplementationOnce(() => gate.promise).mockResolvedValue(restored);
      const h = await readyP3({ driver: mc.driver });
      const prompt = h.controller.prompt({ operationId: 'op-offline-restore-review-' + outcome, draftEpoch: 0 });
      await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(1));
      h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
      await prompt;
      h.controller.setEnvironment({ state: 'process_error', reason: 'disconnect' });
      let cp = h.controller.snapshot().state.checkpoint!;
      expect(h.controller.snapshot().state.connectionId).toBeNull();
      h.controller.reviewCheckpointFile({
        type: 'checkpoint/reviewFile', turnId: cp.turnId, fileId: cp.changes[0]!.fileId,
        operationId: 'op-offline-review-' + outcome, revision: cp.revision,
      });
      cp = h.controller.snapshot().state.checkpoint!;
      const restore = h.controller.restoreCheckpointTurn({
        type: 'checkpoint/revertTurn', turnId: cp.turnId, operationId: 'op-offline-restore-' + outcome, revision: cp.revision,
      });
      await vi.waitFor(() => expect(mc.restoreTurn).toHaveBeenCalledTimes(1));
      expect(h.controller.snapshot().state.checkpoint?.busy).toBe(true);
      const before = h.published.length;
      reconnect(h);
      expect(h.published.length - before).toBe(1);
      let state = h.controller.snapshot().state;
      expect(state.env.state).toBe('ready');
      expect(state.connectionId).toBe('conn-reconnected');
      expect(state.turnState).toBe('review');
      expect(state.checkpoint?.turnId).toBe(cp.turnId);
      expect(state.checkpoint?.busy).toBe(false);
      const revision = state.checkpoint!.revision;
      if (outcome === 'resolve') gate.resolve(restored);
      else gate.reject(new Error('stale offline restore failure'));
      await restore;
      await tick();
      state = h.controller.snapshot().state;
      expect(state.checkpoint?.turnId).toBe(cp.turnId);
      expect(state.checkpoint?.busy).toBe(false);
      expect(state.checkpoint?.revision).toBe(revision);
      expect(state.checkpoint?.lastResult ?? null).toBeNull();
      expect(state.checkpoint?.error ?? null).toBeNull();
      cp = state.checkpoint!;
      await h.controller.restoreCheckpointTurn({
        type: 'checkpoint/revertTurn', turnId: cp.turnId, operationId: 'op-offline-restore-retry-' + outcome, revision: cp.revision,
      });
      state = h.controller.snapshot().state;
      expect(state.checkpoint?.lastResult?.turnId).toBe('turn-1');
      expect(state.checkpoint?.lastResult?.operationId).toBe('op-offline-restore-retry-' + outcome);
      expect(state.checkpoint?.revision).toBe(cp.revision + 1);
      expect(state.checkpoint?.busy).toBe(false);
      expect(mc.restoreTurn).toHaveBeenCalledTimes(2);
    }
  });

  it('clear started offline under process_error is released by a ready connection with no old connection; late delete result cannot win and retry deletes', async () => {
    for (const outcome of ['resolve', 'reject'] as const) {
      const mc = mockDriver();
      mc.reconcile.mockResolvedValue(fakeReconcile('turn-1', [fakeChange('turn-1', 'a.txt')]));
      const gate = deferred<void>();
      mc.deleteTurn.mockImplementationOnce(() => gate.promise).mockResolvedValue(undefined);
      const confirmClear = vi.fn(() => true);
      const h = await readyP3({ driver: mc.driver, confirmClear });
      const prompt = h.controller.prompt({ operationId: 'op-offline-clear-review-' + outcome, draftEpoch: 0 });
      await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(1));
      h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
      await prompt;
      h.controller.setEnvironment({ state: 'process_error', reason: 'disconnect' });
      let cp = h.controller.snapshot().state.checkpoint!;
      expect(h.controller.snapshot().state.connectionId).toBeNull();
      const clear = h.controller.clearCheckpoint({
        type: 'checkpoint/clear', turnId: cp.turnId, operationId: 'op-offline-clear-' + outcome, revision: cp.revision,
      });
      await vi.waitFor(() => expect(mc.deleteTurn).toHaveBeenCalledTimes(1));
      expect(h.controller.snapshot().state.checkpoint?.busy).toBe(true);
      const before = h.published.length;
      reconnect(h);
      expect(h.published.length - before).toBe(1);
      let state = h.controller.snapshot().state;
      expect(state.env.state).toBe('ready');
      expect(state.connectionId).toBe('conn-reconnected');
      expect(state.turnState).toBe('review');
      expect(state.checkpoint?.turnId).toBe(cp.turnId);
      expect(state.checkpoint?.busy).toBe(false);
      const revision = state.checkpoint!.revision;
      if (outcome === 'resolve') gate.resolve();
      else gate.reject(new Error('stale offline clear failure'));
      await clear;
      await tick();
      state = h.controller.snapshot().state;
      expect(state.checkpoint?.turnId).toBe(cp.turnId);
      expect(state.checkpoint?.busy).toBe(false);
      expect(state.checkpoint?.revision).toBe(revision);
      expect(state.checkpoint?.error ?? null).toBeNull();
      cp = state.checkpoint!;
      await h.controller.clearCheckpoint({
        type: 'checkpoint/clear', turnId: cp.turnId, operationId: 'op-offline-clear-retry-' + outcome, revision: cp.revision,
      });
      state = h.controller.snapshot().state;
      expect(state.turnState).toBe('idle');
      expect(state.checkpoint).toBeUndefined();
      expect(mc.deleteTurn.mock.calls.map(call => call[0])).toEqual([cp.turnId, cp.turnId]);
      expect(confirmClear).toHaveBeenCalledTimes(2);
    }
  });

  it('a new ready connection with no old connection clears the projection and every queued review busy flag in one commit using the same object', async () => {
    const mc = mockDriver();
    mc.driver.listRecoveryCandidates = vi.fn(async () => [
      recoveryCandidate('turn-q1', '2026-01-01T00:00:01.000Z', null),
      recoveryCandidate('turn-q2', '2026-01-01T00:00:02.000Z', null),
    ]);
    const manifest = {
      ...fakeReconcile('turn-q1', [fakeChange('turn-q1', 'a.txt')]), captureSource: 'restart_recovery' as const,
    };
    const gate = deferred<ReconciledManifest>();
    mc.reconcile.mockImplementationOnce(() => gate.promise);
    const published: ExtToWebviewMessage[] = [];
    const controller = new SessionController('en', msg => published.push(msg), {
      checkpoint: mc.driver,
      confirmCheckpointRecovery: () => true,
      confirmCheckpointClear: () => true,
    });
    await expect(controller.discoverCheckpointReviews(ROOT)).resolves.toEqual({ applied: true, superseded: false });
    controller.setEnvironment({ state: 'process_error', reason: 'disconnect' });
    const cp = controller.snapshot().state.checkpoint!;
    expect(cp.turnId).toBe('turn-q1');
    const recover = controller.recoverCheckpointTurn({
      type: 'checkpoint/recoverTurn', turnId: cp.turnId, operationId: 'op-queue-busy', revision: cp.revision,
    });
    await vi.waitFor(() => expect(mc.reconcile).toHaveBeenCalledTimes(1));
    expect(controller.snapshot().state.checkpoint?.busy).toBe(true);
    // A second queued review is never projected, so no public intent can mark it busy. Simulate
    // a stale queued busy flag to prove the shared release covers the whole queue, not only the head.
    const internals = controller as unknown as {
      reviewQueue: Array<{ turnId: string; view: { busy: boolean } }>;
    };
    expect(internals.reviewQueue.map(item => item.turnId)).toEqual(['turn-q1', 'turn-q2']);
    internals.reviewQueue[1]!.view = { ...internals.reviewQueue[1]!.view, busy: true };
    expect(internals.reviewQueue[1]!.view.busy).toBe(true);
    const before = published.length;
    const client = new MockAgentClient(defaultCapabilities());
    controller.setEnvironment(readyEnv(client), {
      client, connectionId: 'conn-reconnected', root: ROOT, capabilities: client.capabilities,
    });
    // Exactly one state broadcast for the reconnect: no intermediate snapshot with the old busy flag.
    expect(published.length - before).toBe(1);
    const state = controller.snapshot().state;
    expect(state.env.state).toBe('ready');
    expect(state.connectionId).toBe('conn-reconnected');
    expect(state.turnState).toBe('review');
    expect(state.checkpoint?.turnId).toBe('turn-q1');
    expect(state.checkpoint?.busy).toBe(false);
    expect(state.checkpoint?.revision).toBe(cp.revision);
    expect(internals.reviewQueue.every(item => item.view.busy === false)).toBe(true);
    // The projected checkpoint and the queue head are the same updated object.
    expect(internals.reviewQueue[0]!.view).toBe(state.checkpoint);
    gate.resolve(manifest);
    await recover;
    await tick();
    expect(controller.snapshot().state.checkpoint?.turnId).toBe('turn-q1');
    expect(controller.snapshot().state.checkpoint?.busy).toBe(false);
    expect(controller.snapshot().state.checkpoint?.recovery).toBe('pending');
  });
});
