import { describe, expect, it, vi } from 'vitest';
import { SessionController } from '../src/extension/session/sessionController.js';
import type { BaselineManifest, ReconciledManifest } from '../src/extension/checkpoint/types.js';
import type { RestoreResult } from '../src/extension/checkpoint/restore.js';
import { defaultCapabilities, deferred, MockAgentClient } from './mockAgentClient.js';
import {
  ROOT, tick, setDraft, readyEnv, fakeBaseline, fakeChange, fakeReconcile, fakeRestoreResult,
  mockDriver, harness, readyP3, recoveryCandidate,
} from './sessionCheckpointFixtures.js';

describe('P3 invalidated local checkpoint I/O keeps a fail-closed settling barrier', () => {
  function reconnect(h: ReturnType<typeof harness>): MockAgentClient {
    const client = new MockAgentClient(defaultCapabilities());
    h.controller.setEnvironment(readyEnv(client), {
      client, connectionId: 'conn-reconnected', root: ROOT, capabilities: client.capabilities,
    });
    return client;
  }

  it('restore: blocks keep/review/accept/clear/restore/prompt/new/resume until the old I/O settles, then the current revision retries successfully', async () => {
    for (const outcome of ['resolve', 'reject'] as const) {
      const mc = mockDriver();
      const manifest = fakeReconcile('turn-1', [
        fakeChange('turn-1', 'a.txt'), fakeChange('turn-1', 'b.txt'),
      ]);
      mc.reconcile.mockResolvedValue(manifest);
      const gate = deferred<RestoreResult>();
      const staleResult = fakeRestoreResult('turn-1');
      mc.restoreTurn.mockImplementationOnce(() => gate.promise).mockResolvedValue(fakeRestoreResult('turn-1'));
      const confirmClear = vi.fn(() => true);
      const h = await readyP3({ driver: mc.driver, confirmClear });
      const promptDone = h.controller.prompt({ operationId: 'barrier-restore-turn-' + outcome, draftEpoch: 0 });
      await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(1));
      h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
      await promptDone;
      let cp = h.controller.snapshot().state.checkpoint!;
      expect(cp.changes).toHaveLength(2);
      for (const change of cp.changes) {
        h.controller.reviewCheckpointFile({
          type: 'checkpoint/reviewFile', turnId: cp.turnId, fileId: change.fileId,
          operationId: ('rev-' + outcome + '-' + change.pathKey).slice(0, 64), revision: cp.revision,
        });
        cp = h.controller.snapshot().state.checkpoint!;
      }
      expect(cp.changes.every(change => change.reviewState === 'acknowledged')).toBe(true);
      const revision = cp.revision;
      const oldRestore = h.controller.restoreCheckpointTurn({
        type: 'checkpoint/revertTurn', turnId: cp.turnId, operationId: 'old-restore-' + outcome, revision,
      });
      await vi.waitFor(() => expect(mc.restoreTurn).toHaveBeenCalledTimes(1));
      expect(h.controller.snapshot().state.checkpoint?.busy).toBe(true);
      h.controller.setEnvironment({ state: 'process_error', reason: 'disconnect' });
      let state = h.controller.snapshot().state;
      expect(state.turnState).toBe('review');
      expect(state.checkpoint?.busy).toBe(false);
      expect(state.checkpoint?.settling).toBe(true);
      const client = reconnect(h);
      state = h.controller.snapshot().state;
      expect(state.connectionId).toBe('conn-reconnected');
      expect(state.checkpoint?.busy).toBe(false);
      expect(state.checkpoint?.settling).toBe(true);
      expect(state.checkpoint?.revision).toBe(revision);

      // Draft editing stays allowed. Every review mutation, restore, prompt or session start is refused.
      setDraft(h.controller, 'blocked next turn');
      const version = h.controller.snapshot().state.version;
      const changeA = cp.changes[0]!;
      const changeB = cp.changes[1]!;
      h.controller.keepCheckpointFile({
        type: 'checkpoint/keepFile', turnId: cp.turnId, fileId: changeA.fileId,
        operationId: 'blocked-keep-' + outcome, revision,
      });
      h.controller.reviewCheckpointFile({
        type: 'checkpoint/reviewFile', turnId: cp.turnId, fileId: changeB.fileId,
        operationId: 'blocked-review-' + outcome, revision,
      });
      await h.controller.acceptCheckpointTurn({
        type: 'checkpoint/acceptTurn', turnId: cp.turnId, operationId: 'blocked-accept-' + outcome, revision,
      });
      await h.controller.clearCheckpoint({
        type: 'checkpoint/clear', turnId: cp.turnId, operationId: 'blocked-clear-' + outcome, revision,
      });
      await h.controller.restoreCheckpointTurn({
        type: 'checkpoint/revertTurn', turnId: cp.turnId, operationId: 'blocked-restore-' + outcome, revision,
      });
      await h.controller.prompt({
        operationId: 'blocked-prompt-' + outcome, draftEpoch: h.controller.snapshot().state.draftEpoch,
      });
      await h.controller.createSession('blocked-create-' + outcome);
      await h.controller.resumeSession('blocked-resume-' + outcome);
      state = h.controller.snapshot().state;
      expect(state.version).toBe(version);
      expect(state.turnState).toBe('review');
      expect(state.checkpoint?.revision).toBe(revision);
      expect(state.checkpoint?.busy).toBe(false);
      expect(state.checkpoint?.settling).toBe(true);
      expect(state.checkpoint?.changes.map(change => change.reviewState)).toEqual(['acknowledged', 'acknowledged']);
      expect(state.checkpoint?.lastResult ?? null).toBeNull();
      expect(state.checkpoint?.error ?? null).toBeNull();
      expect(mc.markAccepted).not.toHaveBeenCalled();
      expect(mc.deleteTurn).not.toHaveBeenCalled();
      expect(confirmClear).not.toHaveBeenCalled();
      expect(mc.restoreTurn).toHaveBeenCalledTimes(1);
      expect(client.newRequests).toHaveLength(0);
      expect(client.resumeRequests).toHaveLength(0);
      expect(client.promptRequests).toHaveLength(0);
      expect(state.draft.text).toBe('blocked next turn');

      if (outcome === 'resolve') gate.resolve(staleResult);
      else gate.reject(new Error('old restore failure'));
      await oldRestore;
      await tick();
      state = h.controller.snapshot().state;
      expect(state.checkpoint?.settling ?? false).toBe(false);
      expect(state.checkpoint?.busy).toBe(false);
      expect(state.checkpoint?.revision).toBe(revision);
      expect(state.checkpoint?.lastResult ?? null).toBeNull();
      expect(state.checkpoint?.error ?? null).toBeNull();

      // The unchanged revision is usable again: keep, re-review, whole-turn retry and accept all succeed.
      h.controller.keepCheckpointFile({
        type: 'checkpoint/keepFile', turnId: cp.turnId, fileId: changeA.fileId,
        operationId: 'after-keep-' + outcome, revision,
      });
      state = h.controller.snapshot().state;
      expect(state.checkpoint?.changes[0]?.reviewState).toBe('kept');
      expect(state.checkpoint?.revision).toBe(revision + 1);
      expect(state.checkpoint?.settling ?? false).toBe(false);
      h.controller.reviewCheckpointFile({
        type: 'checkpoint/reviewFile', turnId: cp.turnId, fileId: changeA.fileId,
        operationId: 'after-review-' + outcome, revision: state.checkpoint!.revision,
      });
      state = h.controller.snapshot().state;
      const retryRevision = state.checkpoint!.revision;
      await h.controller.restoreCheckpointTurn({
        type: 'checkpoint/revertTurn', turnId: cp.turnId, operationId: 'after-restore-' + outcome, revision: retryRevision,
      });
      state = h.controller.snapshot().state;
      expect(state.checkpoint?.lastResult?.operationId).toBe('after-restore-' + outcome);
      expect(state.checkpoint?.lastResult?.turnId).toBe('turn-1');
      expect(state.checkpoint?.busy).toBe(false);
      expect(state.checkpoint?.settling ?? false).toBe(false);
      expect(mc.restoreTurn).toHaveBeenCalledTimes(2);
      await h.controller.acceptCheckpointTurn({
        type: 'checkpoint/acceptTurn', turnId: cp.turnId,
        operationId: 'after-accept-' + outcome, revision: state.checkpoint!.revision,
      });
      state = h.controller.snapshot().state;
      expect(state.turnState).toBe('idle');
      expect(state.checkpoint).toBeUndefined();
      expect(mc.markAccepted).toHaveBeenCalledTimes(1);
      expect(mc.markAccepted).toHaveBeenCalledWith(cp.turnId);
    }
  });

  it('accept: an invalidated marker write blocks review changes and a retry until it settles, then keep and retry accept succeed', async () => {
    for (const outcome of ['resolve', 'reject'] as const) {
      const mc = mockDriver();
      mc.reconcile.mockResolvedValue(fakeReconcile('turn-1', [fakeChange('turn-1', 'a.txt')]));
      const gate = deferred<void>();
      mc.markAccepted.mockImplementationOnce(() => gate.promise).mockResolvedValue(undefined);
      const confirmClear = vi.fn(() => true);
      const h = await readyP3({ driver: mc.driver, confirmClear });
      const promptDone = h.controller.prompt({ operationId: 'barrier-accept-turn-' + outcome, draftEpoch: 0 });
      await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(1));
      h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
      await promptDone;
      const cp = h.controller.snapshot().state.checkpoint!;
      const revision = cp.revision;
      const fileId = cp.changes[0]!.fileId;
      const oldAccept = h.controller.acceptCheckpointTurn({
        type: 'checkpoint/acceptTurn', turnId: cp.turnId, operationId: 'old-accept-' + outcome, revision,
      });
      await vi.waitFor(() => expect(mc.markAccepted).toHaveBeenCalledTimes(1));
      expect(h.controller.snapshot().state.checkpoint?.busy).toBe(true);
      h.controller.setEnvironment({ state: 'process_error', reason: 'disconnect' });
      reconnect(h);
      let state = h.controller.snapshot().state;
      expect(state.checkpoint?.busy).toBe(false);
      expect(state.checkpoint?.settling).toBe(true);
      expect(state.checkpoint?.revision).toBe(revision);
      const version = state.version;
      h.controller.keepCheckpointFile({
        type: 'checkpoint/keepFile', turnId: cp.turnId, fileId, operationId: 'blocked-keep-a-' + outcome, revision,
      });
      h.controller.reviewCheckpointFile({
        type: 'checkpoint/reviewFile', turnId: cp.turnId, fileId, operationId: 'blocked-review-a-' + outcome, revision,
      });
      await h.controller.acceptCheckpointTurn({
        type: 'checkpoint/acceptTurn', turnId: cp.turnId, operationId: 'blocked-accept-a-' + outcome, revision,
      });
      await h.controller.clearCheckpoint({
        type: 'checkpoint/clear', turnId: cp.turnId, operationId: 'blocked-clear-a-' + outcome, revision,
      });
      await h.controller.restoreCheckpointFile({
        type: 'checkpoint/revertFile', turnId: cp.turnId, fileId,
        operationId: 'blocked-restore-file-' + outcome, revision,
      });
      state = h.controller.snapshot().state;
      expect(state.version).toBe(version);
      expect(state.checkpoint?.changes[0]?.reviewState).toBe('unreviewed');
      expect(state.checkpoint?.revision).toBe(revision);
      expect(state.checkpoint?.busy).toBe(false);
      expect(state.checkpoint?.settling).toBe(true);
      expect(mc.markAccepted).toHaveBeenCalledTimes(1);
      expect(mc.deleteTurn).not.toHaveBeenCalled();
      expect(mc.restoreFile).not.toHaveBeenCalled();
      expect(confirmClear).not.toHaveBeenCalled();

      if (outcome === 'resolve') gate.resolve();
      else gate.reject(new Error('old accept marker failed'));
      await oldAccept;
      await tick();
      state = h.controller.snapshot().state;
      expect(state.checkpoint?.turnId).toBe(cp.turnId);
      expect(state.checkpoint?.settling ?? false).toBe(false);
      expect(state.checkpoint?.busy).toBe(false);
      expect(state.checkpoint?.revision).toBe(revision);
      expect(state.checkpoint?.error ?? null).toBeNull();
      expect(mc.markAccepted).toHaveBeenCalledTimes(1);

      h.controller.keepCheckpointFile({
        type: 'checkpoint/keepFile', turnId: cp.turnId, fileId, operationId: 'after-keep-a-' + outcome, revision,
      });
      state = h.controller.snapshot().state;
      expect(state.checkpoint?.changes[0]?.reviewState).toBe('kept');
      expect(state.checkpoint?.revision).toBe(revision + 1);
      await h.controller.acceptCheckpointTurn({
        type: 'checkpoint/acceptTurn', turnId: cp.turnId,
        operationId: 'after-accept-a-' + outcome, revision: state.checkpoint!.revision,
      });
      state = h.controller.snapshot().state;
      expect(state.turnState).toBe('idle');
      expect(state.checkpoint).toBeUndefined();
      expect(mc.markAccepted).toHaveBeenCalledTimes(2);
    }
  });

  it('clear: one barrier ticket spans delete and prune after invalidation, blocking review actions until both local cleanup calls settle', async () => {
    const mc = mockDriver();
    mc.reconcile.mockResolvedValue(fakeReconcile('turn-1', [fakeChange('turn-1', 'a.txt')]));
    const deleteGate = deferred<void>();
    mc.deleteTurn.mockImplementationOnce(() => deleteGate.promise).mockResolvedValue(undefined);
    const pruneGate = deferred<{ removedBlobs: number; removedTempFiles: number; keptBlobs: number }>();
    const prune = vi.fn().mockImplementationOnce(() => pruneGate.promise)
      .mockResolvedValue({ removedBlobs: 0, removedTempFiles: 0, keptBlobs: 0 });
    mc.driver.pruneUnreferencedBlobs = prune;
    const confirmClear = vi.fn(() => true);
    const h = await readyP3({ driver: mc.driver, confirmClear });
    const promptDone = h.controller.prompt({ operationId: 'barrier-clear-turn', draftEpoch: 0 });
    await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(1));
    h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await promptDone;
    const cp = h.controller.snapshot().state.checkpoint!;
    const revision = cp.revision;
    const fileId = cp.changes[0]!.fileId;
    const oldClear = h.controller.clearCheckpoint({
      type: 'checkpoint/clear', turnId: cp.turnId, operationId: 'old-clear', revision,
    });
    await vi.waitFor(() => expect(mc.deleteTurn).toHaveBeenCalledTimes(1));
    h.controller.setEnvironment({ state: 'process_error', reason: 'disconnect' });
    const client = reconnect(h);
    let state = h.controller.snapshot().state;
    expect(state.checkpoint?.busy).toBe(false);
    expect(state.checkpoint?.settling).toBe(true);
    expect(state.checkpoint?.revision).toBe(revision);
    const version = state.version;
    h.controller.keepCheckpointFile({
      type: 'checkpoint/keepFile', turnId: cp.turnId, fileId, operationId: 'clear-blocked-keep', revision,
    });
    await h.controller.acceptCheckpointTurn({
      type: 'checkpoint/acceptTurn', turnId: cp.turnId, operationId: 'clear-blocked-accept', revision,
    });
    await h.controller.clearCheckpoint({
      type: 'checkpoint/clear', turnId: cp.turnId, operationId: 'clear-blocked-clear', revision,
    });
    state = h.controller.snapshot().state;
    expect(state.version).toBe(version);
    expect(state.checkpoint?.changes[0]?.reviewState).toBe('unreviewed');
    expect(state.checkpoint?.revision).toBe(revision);
    expect(state.checkpoint?.settling).toBe(true);
    expect(confirmClear).toHaveBeenCalledTimes(1);
    expect(prune).not.toHaveBeenCalled();
    expect(mc.markAccepted).not.toHaveBeenCalled();

    // The invalidated clear still finishes its own prune after delete settles. The same ticket
    // keeps the barrier closed across that gap; no newer entry may slip in.
    deleteGate.resolve();
    await vi.waitFor(() => expect(prune).toHaveBeenCalledTimes(1));
    state = h.controller.snapshot().state;
    expect(state.checkpoint?.settling).toBe(true);
    expect(state.checkpoint?.busy).toBe(false);
    expect(state.version).toBe(version);
    pruneGate.resolve({ removedBlobs: 0, removedTempFiles: 0, keptBlobs: 0 });
    await oldClear;
    await tick();
    state = h.controller.snapshot().state;
    expect(state.checkpoint?.settling ?? false).toBe(false);
    expect(state.checkpoint?.busy).toBe(false);
    expect(state.checkpoint?.revision).toBe(revision);
    expect(state.checkpoint?.changes[0]?.reviewState).toBe('unreviewed');
    expect(state.checkpoint?.error ?? null).toBeNull();
    expect(client.newRequests).toHaveLength(0);

    await h.controller.clearCheckpoint({
      type: 'checkpoint/clear', turnId: cp.turnId, operationId: 'after-clear', revision,
    });
    state = h.controller.snapshot().state;
    expect(state.turnState).toBe('idle');
    expect(state.checkpoint).toBeUndefined();
    expect(mc.deleteTurn).toHaveBeenCalledTimes(2);
    expect(prune).toHaveBeenCalledTimes(2);
    expect(confirmClear).toHaveBeenCalledTimes(2);
    expect(mc.markAccepted).not.toHaveBeenCalled();
  });

  it('recover: an invalidated reconcile blocks a second recovery until it settles, then the current revision seals a generated review', async () => {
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
      const cp = controller.snapshot().state.checkpoint!;
      expect(cp.recovery).toBe('pending');
      const oldRecover = controller.recoverCheckpointTurn({
        type: 'checkpoint/recoverTurn', turnId: cp.turnId, operationId: 'old-recover-' + outcome, revision: cp.revision,
      });
      await vi.waitFor(() => expect(mc.reconcile).toHaveBeenCalledTimes(1));
      controller.setEnvironment({ state: 'process_error', reason: 'disconnect' });
      const client = new MockAgentClient(defaultCapabilities());
      controller.setEnvironment(readyEnv(client), {
        client, connectionId: 'conn-reconnected', root: ROOT, capabilities: client.capabilities,
      });
      let state = controller.snapshot().state;
      expect(state.checkpoint?.busy).toBe(false);
      expect(state.checkpoint?.settling).toBe(true);
      expect(state.checkpoint?.recovery).toBe('pending');
      const version = state.version;
      await controller.recoverCheckpointTurn({
        type: 'checkpoint/recoverTurn', turnId: cp.turnId, operationId: 'blocked-recover-' + outcome, revision: cp.revision,
      });
      await controller.acceptCheckpointTurn({
        type: 'checkpoint/acceptTurn', turnId: cp.turnId, operationId: 'blocked-accept-' + outcome, revision: cp.revision,
      });
      await controller.clearCheckpoint({
        type: 'checkpoint/clear', turnId: cp.turnId, operationId: 'blocked-clear-' + outcome, revision: cp.revision,
      });
      state = controller.snapshot().state;
      expect(state.version).toBe(version);
      expect(state.checkpoint?.recovery).toBe('pending');
      expect(state.checkpoint?.revision).toBe(cp.revision);
      expect(state.checkpoint?.settling).toBe(true);
      expect(confirmations).toEqual(['reconcile']);
      expect(mc.reconcile).toHaveBeenCalledTimes(1);
      expect(mc.markAccepted).not.toHaveBeenCalled();
      expect(mc.deleteTurn).not.toHaveBeenCalled();

      if (outcome === 'resolve') gate.resolve(manifest);
      else gate.reject(new Error('old recovery reconcile failed'));
      await oldRecover;
      await tick();
      state = controller.snapshot().state;
      expect(state.checkpoint?.recovery).toBe('pending');
      expect(state.checkpoint?.settling ?? false).toBe(false);
      expect(state.checkpoint?.busy).toBe(false);
      expect(state.checkpoint?.revision).toBe(cp.revision);
      expect(state.checkpoint?.error ?? null).toBeNull();
      await controller.recoverCheckpointTurn({
        type: 'checkpoint/recoverTurn', turnId: cp.turnId, operationId: 'after-recover-' + outcome, revision: cp.revision,
      });
      state = controller.snapshot().state;
      expect(state.checkpoint?.recovery).toBe('generated');
      expect(state.checkpoint?.reconciled).toBe(true);
      expect(state.checkpoint?.changes).toHaveLength(1);
      expect(state.checkpoint?.busy).toBe(false);
      expect(state.checkpoint?.settling ?? false).toBe(false);
      expect(confirmations).toEqual(['reconcile', 'reconcile']);
    }
  });

  it('settlement: an invalidated turn-end reconcile blocks session start and defers discovery until it settles, and a stale result never projects a review', async () => {
    for (const outcome of ['resolve', 'reject'] as const) {
      const mc = mockDriver();
      const manifest = fakeReconcile('turn-1', [fakeChange('turn-1', 'a.txt')]);
      const gate = deferred<ReconciledManifest>();
      mc.reconcile.mockImplementationOnce(() => gate.promise);
      const list = vi.fn(async () => []);
      mc.driver.listRecoveryCandidates = list;
      const h = await readyP3({ driver: mc.driver });
      const promptDone = h.controller.prompt({ operationId: 'barrier-settle-turn-' + outcome, draftEpoch: 0 });
      await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(1));
      h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
      await vi.waitFor(() => expect(mc.reconcile).toHaveBeenCalledTimes(1));
      expect(h.controller.snapshot().state.turnState).toBe('settling');
      h.controller.setEnvironment({ state: 'process_error', reason: 'disconnect' });
      let state = h.controller.snapshot().state;
      expect(state.turnState).toBe('interrupted');
      expect(state.checkpoint).toBeUndefined();
      const client = reconnect(h);
      state = h.controller.snapshot().state;
      expect(state.connectionId).toBe('conn-reconnected');
      expect(state.turnState).toBe('interrupted');
      const version = state.version;
      await h.controller.createSession('blocked-create-settle-' + outcome);
      await h.controller.resumeSession('blocked-resume-settle-' + outcome);
      let discoverySettled = false;
      const discovery = h.controller.discoverCheckpointReviews(ROOT).then(result => {
        discoverySettled = true;
        return result;
      });
      await tick();
      expect(discoverySettled).toBe(false);
      expect(list).not.toHaveBeenCalled();
      state = h.controller.snapshot().state;
      expect(state.version).toBe(version);
      expect(client.newRequests).toHaveLength(0);
      expect(client.resumeRequests).toHaveLength(0);
      expect(state.checkpoint).toBeUndefined();
      expect(state.turnState).toBe('interrupted');

      if (outcome === 'resolve') gate.resolve(manifest);
      else gate.reject(new Error('old turn-end reconcile failed'));
      await promptDone;
      await tick();
      state = h.controller.snapshot().state;
      expect(state.checkpoint).toBeUndefined();
      await expect(discovery).resolves.toEqual({ applied: true, superseded: false });
      expect(list).toHaveBeenCalledTimes(1);
      state = h.controller.snapshot().state;
      expect(state.checkpoint).toBeUndefined();
      expect(state.turnState).toBe('idle');

      const created = h.controller.createSession('after-create-settle-' + outcome);
      expect(client.newRequests).toHaveLength(1);
      client.newRequests[0]!.d.resolve({ sessionId: 's2', configOptions: [] });
      await created;
      state = h.controller.snapshot().state;
      expect(state.sessionState).toBe('ready');
      expect(state.sessionId).toBe('s2');
    }
  });

  it('zero-change marker: a pending stale terminal marker keeps settling fail-closed, then returns only its own empty turn to idle for discovery/resume/new/prompt', async () => {
    for (const outcome of ['resolve', 'reject'] as const) {
      const mc = mockDriver();
      mc.reconcile.mockResolvedValue(fakeReconcile('turn-1', []));
      const marker = deferred<void>();
      mc.markAccepted.mockImplementationOnce(() => marker.promise).mockResolvedValue(undefined);
      const list = vi.fn(async () => []);
      mc.driver.listRecoveryCandidates = list;
      const h = await readyP3({ driver: mc.driver });
      const oldPrompt = h.controller.prompt({ operationId: 'zero-marker-prompt-' + outcome, draftEpoch: 0 });
      await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(1));
      h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
      await vi.waitFor(() => expect(mc.markAccepted).toHaveBeenCalledTimes(1));
      let state = h.controller.snapshot().state;
      expect(state.turnState).toBe('settling');
      expect(state.activeTurnId).toBeUndefined();
      expect(state.checkpoint).toBeUndefined();

      h.controller.setEnvironment({ state: 'process_error', reason: 'disconnect' });
      state = h.controller.snapshot().state;
      expect(state.turnState).toBe('settling');
      const client = reconnect(h);
      state = h.controller.snapshot().state;
      expect(state.connectionId).toBe('conn-reconnected');
      expect(state.turnState).toBe('settling');
      expect(state.activeTurnId).toBeUndefined();
      expect(state.checkpoint).toBeUndefined();
      expect(state.sessionState).toBe('resume_available');

      // While the old marker is pending, every entry that could race it remains fail-closed.
      setDraft(h.controller, 'blocked marker follow-up');
      const version = h.controller.snapshot().state.version;
      await h.controller.prompt({
        operationId: 'blocked-zero-prompt-' + outcome, draftEpoch: h.controller.snapshot().state.draftEpoch,
      });
      await h.controller.createSession('blocked-zero-create-' + outcome);
      await h.controller.resumeSession('blocked-zero-resume-' + outcome);
      await expect(h.controller.discoverCheckpointReviews(ROOT)).rejects.toThrow('checkpoint discovery cannot run');
      state = h.controller.snapshot().state;
      expect(client.newRequests).toHaveLength(0);
      expect(client.resumeRequests).toHaveLength(0);
      expect(client.promptRequests).toHaveLength(0);
      expect(list).not.toHaveBeenCalled();
      expect(state.version).toBe(version);
      expect(state.turnState).toBe('settling');
      expect(state.connectionId).toBe('conn-reconnected');
      expect(state.env.state).toBe('ready');
      expect(state.sessionState).toBe('resume_available');
      expect(state.checkpoint).toBeUndefined();
      expect(state.draft.text).toBe('blocked marker follow-up');
      expect(mc.markAccepted).toHaveBeenCalledTimes(1);
      expect(mc.deleteTurn).not.toHaveBeenCalled();

      if (outcome === 'resolve') marker.resolve(undefined);
      else marker.reject(new Error('old marker failure'));
      await oldPrompt;
      await tick();
      state = h.controller.snapshot().state;
      expect(state.turnState).toBe('idle');
      expect(state.activeTurnId).toBeUndefined();
      expect(state.checkpoint).toBeUndefined();
      expect(state.connectionId).toBe('conn-reconnected');
      expect(state.env.state).toBe('ready');
      expect(state.sessionState).toBe('resume_available');
      expect(state.sessionId).toBe('s1');
      expect(state.items).toHaveLength(1);
      expect(state.error ?? null).toBeNull();
      expect(state.draft.text).toBe('blocked marker follow-up');
      expect(mc.markAccepted).toHaveBeenCalledTimes(1);

      // No leftover queue: discovery applies a clean result and leaves the recovered turn idle.
      await expect(h.controller.discoverCheckpointReviews(ROOT)).resolves.toEqual({ applied: true, superseded: false });
      expect(list).toHaveBeenCalledTimes(1);
      state = h.controller.snapshot().state;
      expect(state.turnState).toBe('idle');
      expect(state.checkpoint).toBeUndefined();

      // Resume, Prompt and new-session are no longer refused by the stale settlement.
      const resumed = h.controller.resumeSession('after-zero-resume-' + outcome);
      expect(client.resumeRequests).toHaveLength(1);
      client.resumeRequests[0]!.d.resolve({ sessionId: 's1', configOptions: [] });
      await resumed;
      state = h.controller.snapshot().state;
      expect(state.sessionState).toBe('ready');
      setDraft(h.controller, 'after marker');
      const nextPrompt = h.controller.prompt({
        operationId: 'after-zero-prompt-' + outcome, draftEpoch: state.draftEpoch,
      });
      await vi.waitFor(() => expect(client.promptRequests).toHaveLength(1));
      client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
      await nextPrompt;
      state = h.controller.snapshot().state;
      expect(state.turnState).toBe('idle');
      expect(mc.markAccepted).toHaveBeenCalledTimes(2);

      const created = h.controller.createSession('after-zero-create-' + outcome);
      expect(client.newRequests).toHaveLength(1);
      client.newRequests[0]!.d.resolve({ sessionId: 's2', configOptions: [] });
      await created;
      state = h.controller.snapshot().state;
      expect(state.sessionState).toBe('ready');
      expect(state.sessionId).toBe('s2');
    }
  });

  it('zero-change marker: a stale marker settling after reset only releases its prompt and never commits over newer state', async () => {
    for (const outcome of ['resolve', 'reject'] as const) {
      const mc = mockDriver();
      mc.reconcile.mockResolvedValue(fakeReconcile('turn-1', []));
      const marker = deferred<void>();
      mc.markAccepted.mockImplementationOnce(() => marker.promise).mockResolvedValue(undefined);
      const h = await readyP3({ driver: mc.driver });
      const oldPrompt = h.controller.prompt({ operationId: 'reset-marker-prompt-' + outcome, draftEpoch: 0 });
      await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(1));
      h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
      await vi.waitFor(() => expect(mc.markAccepted).toHaveBeenCalledTimes(1));
      expect(h.controller.snapshot().state.turnState).toBe('settling');

      h.controller.setEnvironment({ state: 'process_error', reason: 'disconnect' });
      h.controller.reset({ state: 'checking' });
      let state = h.controller.snapshot().state;
      expect(state.env.state).toBe('checking');
      expect(state.connectionId).toBeNull();
      expect(state.turnState).toBe('idle');
      expect(state.sessionState).toBe('none');
      expect(state.sessionId).toBeUndefined();
      const version = state.version;

      if (outcome === 'resolve') marker.resolve(undefined);
      else marker.reject(new Error('old marker failure after reset'));
      await oldPrompt;
      await tick();
      state = h.controller.snapshot().state;
      expect(state.version).toBe(version);
      expect(state.turnState).toBe('idle');
      expect(state.activeTurnId).toBeUndefined();
      expect(state.checkpoint).toBeUndefined();
      expect(state.env.state).toBe('checking');
      expect(state.connectionId).toBeNull();
      expect(state.sessionState).toBe('none');
      expect(state.sessionId).toBeUndefined();
      expect(state.items).toEqual([]);
      expect(state.error ?? null).toBeNull();
      expect(mc.markAccepted).toHaveBeenCalledTimes(1);
    }
  });

  it('zero-change marker: auto-new stays deferred by a pending old marker and runs once it settles on the new connection', async () => {
    for (const outcome of ['resolve', 'reject'] as const) {
      const mc = mockDriver();
      mc.reconcile.mockResolvedValue(fakeReconcile('turn-1', []));
      const marker = deferred<void>();
      mc.markAccepted.mockImplementationOnce(() => marker.promise).mockResolvedValue(undefined);
      const h = await readyP3({ driver: mc.driver });
      const oldPrompt = h.controller.prompt({ operationId: 'autonew-marker-prompt-' + outcome, draftEpoch: 0 });
      await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(1));
      h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
      await vi.waitFor(() => expect(mc.markAccepted).toHaveBeenCalledTimes(1));
      expect(h.controller.snapshot().state.turnState).toBe('settling');

      // Clear the old session while the marker is pending; auto-new must wait behind the marker I/O.
      h.controller.setEnvironment({ state: 'process_error', reason: 'disconnect' });
      h.controller.setEnvironment({ state: 'restricted', reason: 'trust' });
      let state = h.controller.snapshot().state;
      expect(state.turnState).toBe('idle');
      expect(state.sessionId).toBeUndefined();
      expect(state.sessionState).toBe('none');
      const client = reconnect(h);
      state = h.controller.snapshot().state;
      expect(state.connectionId).toBe('conn-reconnected');
      expect(state.env.state).toBe('ready');
      expect(state.sessionState).toBe('none');
      expect(state.sessionId).toBeUndefined();
      expect(state.turnState).toBe('idle');
      await tick();
      expect(client.newRequests).toHaveLength(0);
      expect(mc.markAccepted).toHaveBeenCalledTimes(1);

      if (outcome === 'resolve') marker.resolve(undefined);
      else marker.reject(new Error('old marker failure before auto-new'));
      await oldPrompt;
      await vi.waitFor(() => expect(client.newRequests).toHaveLength(1));
      client.newRequests[0]!.d.resolve({ sessionId: 'auto-s1', configOptions: [] });
      await vi.waitFor(() => expect(h.controller.snapshot().state.sessionState).toBe('ready'));
      state = h.controller.snapshot().state;
      expect(state.sessionId).toBe('auto-s1');
      expect(state.turnState).toBe('idle');
      expect(state.checkpoint).toBeUndefined();
      expect(mc.markAccepted).toHaveBeenCalledTimes(1);

      setDraft(h.controller, 'auto-new followed by prompt');
      const nextPrompt = h.controller.prompt({
        operationId: 'auto-new-zero-prompt-' + outcome, draftEpoch: state.draftEpoch,
      });
      await vi.waitFor(() => expect(client.promptRequests).toHaveLength(1));
      client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
      await nextPrompt;
      state = h.controller.snapshot().state;
      expect(state.turnState).toBe('idle');
      expect(mc.markAccepted).toHaveBeenCalledTimes(2);
    }
  });

  it('cancel: state is idle immediately, the prompt promise settles only after the aborted baseline I/O drains, and a retry is rejected until then', async () => {
    const mc = mockDriver();
    const gate = deferred<BaselineManifest>();
    mc.baseline.mockImplementationOnce(() => gate.promise);
    const h = await readyP3({ driver: mc.driver });
    setDraft(h.controller, 'cancelled baseline');
    let oldSettled = false;
    const oldPrompt = h.controller.prompt({ operationId: 'cancel-baseline', draftEpoch: 0 })
      .then(() => { oldSettled = true; });
    const turnId = h.controller.snapshot().state.activeTurnId!;
    expect(turnId).toBeTruthy();
    h.controller.cancel(turnId, 'cancel-baseline-op');
    let state = h.controller.snapshot().state;
    expect(state.turnState).toBe('idle');
    expect(state.activeTurnId).toBeUndefined();
    expect(state.draft.text).toBe('cancelled baseline');
    await tick();
    expect(oldSettled).toBe(false);
    await h.controller.prompt({ operationId: 'retry-during-drain', draftEpoch: state.draftEpoch });
    expect(mc.baseline).toHaveBeenCalledTimes(1);
    expect(h.client.promptRequests).toHaveLength(0);

    gate.resolve(fakeBaseline());
    await oldPrompt;
    await tick();
    expect(oldSettled).toBe(true);
    const retry = h.controller.prompt({
      operationId: 'retry-after-drain', draftEpoch: h.controller.snapshot().state.draftEpoch,
    });
    await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(1));
    expect(mc.baseline).toHaveBeenCalledTimes(2);
    h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await retry;
    state = h.controller.snapshot().state;
    expect(state.turnState).toBe('idle');
    expect(state.checkpoint).toBeUndefined();
  });

  it('baseline: an invalidated baseline blocks resume/new-session and never sends its prompt after resolve/reject; the barrier then clears and the next turn can run', async () => {
    for (const outcome of ['resolve', 'reject'] as const) {
      const mc = mockDriver();
      const baselineGate = deferred<BaselineManifest>();
      mc.baseline.mockImplementationOnce(() => baselineGate.promise);
      const h = await readyP3({ driver: mc.driver });
      setDraft(h.controller, 'old turn');
      const oldPrompt = h.controller.prompt({ operationId: 'barrier-baseline-turn-' + outcome, draftEpoch: 0 });
      await vi.waitFor(() => expect(mc.baseline).toHaveBeenCalledTimes(1));
      expect(h.controller.snapshot().state.turnState).toBe('preparing');
      h.controller.setEnvironment({ state: 'process_error', reason: 'disconnect' });
      let state = h.controller.snapshot().state;
      expect(state.turnState).toBe('idle');
      expect(state.sessionState).toBe('resume_available');
      const client = reconnect(h);
      state = h.controller.snapshot().state;
      expect(state.connectionId).toBe('conn-reconnected');
      expect(state.turnState).toBe('idle');
      expect(state.sessionState).toBe('resume_available');
      await h.controller.resumeSession('blocked-resume-baseline-' + outcome);
      await h.controller.createSession('blocked-create-baseline-' + outcome);
      await h.controller.prompt({
        operationId: 'blocked-prompt-baseline-' + outcome, draftEpoch: state.draftEpoch,
      });
      state = h.controller.snapshot().state;
      expect(state.turnState).toBe('idle');
      expect(state.sessionState).toBe('resume_available');
      expect(client.resumeRequests).toHaveLength(0);
      expect(client.newRequests).toHaveLength(0);
      expect(client.promptRequests).toHaveLength(0);
      expect(mc.baseline).toHaveBeenCalledTimes(1);

      if (outcome === 'resolve') baselineGate.resolve(fakeBaseline());
      else baselineGate.reject(new Error('old baseline failed'));
      await oldPrompt;
      await tick();
      state = h.controller.snapshot().state;
      expect(state.turnState).toBe('idle');
      expect(state.error ?? null).toBeNull();
      expect(client.promptRequests).toHaveLength(0);

      const resume = h.controller.resumeSession('after-resume-baseline-' + outcome);
      expect(client.resumeRequests).toHaveLength(1);
      client.resumeRequests[0]!.d.resolve({ sessionId: 's1', configOptions: [] });
      await resume;
      state = h.controller.snapshot().state;
      expect(state.sessionState).toBe('ready');
      const nextPrompt = h.controller.prompt({
        operationId: 'after-prompt-baseline-' + outcome, draftEpoch: state.draftEpoch,
      });
      await vi.waitFor(() => expect(client.promptRequests).toHaveLength(1));
      client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
      await nextPrompt;
      state = h.controller.snapshot().state;
      expect(state.turnState).toBe('idle');
      expect(state.error ?? null).toBeNull();
      expect(mc.baseline).toHaveBeenCalledTimes(2);
    }
  });
});
