import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { SessionController } from '../src/extension/session/sessionController.js';
import { CheckpointService } from '../src/extension/checkpoint/service.js';
import type { CheckpointRecoveryCandidate } from '../src/extension/checkpoint/service.js';
import { defaultCapabilities, deferred, MockAgentClient } from './mockAgentClient.js';
import {
  ROOT, tick, setDraft, readyEnv, mockDriver,
  makeRealController, makeCheckpointWorkspace, recoveryCandidate, cleanupHardeningTempDirs,
} from './sessionCheckpointFixtures.js';

afterEach(cleanupHardeningTempDirs);

describe('P3 restart recovery with real stores and auto-new gating', () => {
  it('keeps A active, discovers read-only in B, blocks pending forged actions, and refreshes when A settles during confirmation', async () => {
    const { workspace, storeDir } = await makeCheckpointWorkspace({ 'a.txt': 'a0\n', 'b.txt': 'b0\n' });
    const serviceA = new CheckpointService({ rootDir: storeDir, workspaceRoot: workspace, minFreeBytes: 0 });
    const a = makeRealController(workspace, serviceA, { idPrefix: 'A' });
    await tick();
    setDraft(a.controller, 'edit while running');
    const promptP = a.controller.prompt({ operationId: 'A-prompt', draftEpoch: 0 });
    await vi.waitFor(() => expect(a.client.promptRequests).toHaveLength(1));
    await fs.writeFile(path.join(workspace, 'a.txt'), 'a1\n');
    expect(a.controller.snapshot().state.turnState).toBe('running');

    let scanBCount = 0;
    const serviceB = new CheckpointService({
      rootDir: storeDir, workspaceRoot: workspace, minFreeBytes: 0,
      scanHooks: { beforeScanFinish: () => { scanBCount += 1; } },
    });
    const reconcileB = vi.spyOn(serviceB, 'reconcile');
    const acceptB = vi.spyOn(serviceB, 'markAccepted');
    const deleteB = vi.spyOn(serviceB, 'deleteTurn');
    const baselineB = vi.spyOn(serviceB, 'createBaseline');
    const restoreTurnB = vi.spyOn(serviceB, 'restoreTurn');
    const restoreFileB = vi.spyOn(serviceB, 'restoreFile');
    const pruneB = vi.spyOn(serviceB, 'pruneUnreferencedBlobs');
    const confirmations: Array<[string, string]> = [];
    let settledA = false;
    const b = makeRealController(workspace, serviceB, {
      idPrefix: 'B', ready: false,
      confirmRecovery: async (action, turnId) => {
        confirmations.push([action, turnId]);
        if (action === 'reconcile') {
          if (!settledA) {
            settledA = true;
            a.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
            await promptP;
          }
          return true;
        }
        return false;
      },
    });
    await b.controller.discoverCheckpointReviews(workspace);
    let bs = b.controller.snapshot().state;
    const pendingReview = bs.checkpoint!;
    expect(bs.turnState).toBe('review');
    expect(pendingReview.turnId).toBe('A-turn-1');
    expect(pendingReview.recovery).toBe('pending');
    expect(pendingReview.outcome).toBe('interrupted');
    expect(pendingReview.reconciled).toBe(false);
    // A is still an active turn: B only listed the store, never scanned, wrote, restored, deleted or pruned.
    expect(scanBCount).toBe(0);
    for (const spy of [reconcileB, acceptB, deleteB, baselineB, restoreTurnB, restoreFileB, pruneB]) {
      expect(spy).not.toHaveBeenCalled();
    }

    // Pending has no sealed reconcile: restore, diff and a wrong revision cannot reach the engine.
    await b.controller.restoreCheckpointTurn({ type: 'checkpoint/revertTurn', turnId: pendingReview.turnId, operationId: 'B-restore-pending', revision: pendingReview.revision });
    await b.controller.restoreCheckpointFile({ type: 'checkpoint/revertFile', turnId: pendingReview.turnId, fileId: 'file-bogus', operationId: 'B-restore-file-pending', revision: pendingReview.revision });
    await b.controller.acceptCheckpointTurn({ turnId: pendingReview.turnId, operationId: 'B-accept-stale', revision: pendingReview.revision + 1 });
    expect(confirmations).toEqual([]);
    expect(restoreTurnB).not.toHaveBeenCalled();
    expect(restoreFileB).not.toHaveBeenCalled();
    expect(acceptB).not.toHaveBeenCalled();
    expect(b.controller.resolveCheckpointDiffTarget({ type: 'diff/open', turnId: pendingReview.turnId, fileId: 'file-bogus', revision: pendingReview.revision })).toBeUndefined();
    expect(b.controller.isCheckpointDiffTargetCurrent(pendingReview.turnId, 'file-bogus')).toBe(false);

    // Pending accept and clear are rejected by the host before any confirmation, marker write,
    // deletion or prune; the review stays visible, not busy, and no confirm callback is consulted.
    await b.controller.acceptCheckpointTurn({ type: 'checkpoint/acceptTurn', turnId: pendingReview.turnId, operationId: 'B-accept-cancel', revision: pendingReview.revision });
    await b.controller.clearCheckpoint({ type: 'checkpoint/clear', turnId: pendingReview.turnId, operationId: 'B-clear-cancel', revision: pendingReview.revision });
    expect(confirmations).toEqual([]);
    expect(acceptB).not.toHaveBeenCalled();
    expect(deleteB).not.toHaveBeenCalled();
    expect(pruneB).not.toHaveBeenCalled();
    expect(b.controller.snapshot().state.turnState).toBe('review');
    expect(b.controller.snapshot().state.checkpoint?.recovery).toBe('pending');
    expect(b.controller.snapshot().state.checkpoint?.busy).toBe(false);

    // During B's explicit reconcile confirmation, A completes and seals a turn_end manifest.
    // B must show A's manifest as a normal generated-from-disk review ('none'), never rescan it.
    await b.controller.recoverCheckpointTurn({ type: 'checkpoint/recoverTurn', turnId: pendingReview.turnId, operationId: 'B-recover', revision: pendingReview.revision });
    expect(settledA).toBe(true);
    expect(confirmations.map(entry => entry[0])).toEqual(['reconcile']);
    bs = b.controller.snapshot().state;
    const refreshed = bs.checkpoint!;
    expect(refreshed.turnId).toBe('A-turn-1');
    expect(refreshed.recovery).toBe('none');
    expect(refreshed.reconciled).toBe(true);
    expect(refreshed.outcome).toBe('completed');
    expect(refreshed.changes.length).toBeGreaterThan(0);
    expect(refreshed.changes.every(change => change.reviewState === 'unreviewed')).toBe(true);
    expect(reconcileB).not.toHaveBeenCalled();
    expect(scanBCount).toBe(0);
    for (const spy of [acceptB, deleteB, baselineB, restoreTurnB, restoreFileB, pruneB]) {
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it('persists restart_recovery provenance on explicit recovery and shows it as generated after another restart', async () => {
    const { workspace, storeDir } = await makeCheckpointWorkspace({ 'x.txt': 'x0\n' });
    const writer = new CheckpointService({ rootDir: storeDir, workspaceRoot: workspace, minFreeBytes: 0 });
    await writer.createBaseline({ turnId: 't-restart', now: () => Date.parse('2026-01-01T00:00:01.000Z') });
    // This fixture represents a turn whose Prompt really was dispatched before the crash.
    writer.markPromptSent('t-restart');
    await fs.writeFile(path.join(workspace, 'x.txt'), 'x1\n');

    const serviceB = new CheckpointService({ rootDir: storeDir, workspaceRoot: workspace, minFreeBytes: 0 });
    const reconcileSpy = vi.spyOn(serviceB, 'reconcile');
    const b = makeRealController(workspace, serviceB, {
      idPrefix: 'B', ready: false, confirmRecovery: action => action === 'reconcile',
    });
    await b.controller.discoverCheckpointReviews(workspace);
    let cp = b.controller.snapshot().state.checkpoint!;
    expect(cp.recovery).toBe('pending');
    expect(cp.turnId).toBe('t-restart');
    await b.controller.recoverCheckpointTurn({ type: 'checkpoint/recoverTurn', turnId: cp.turnId, operationId: 'B-recover-explicit', revision: cp.revision });
    expect(reconcileSpy).toHaveBeenCalledTimes(1);
    expect(reconcileSpy.mock.calls[0]![0]).toMatchObject({
      turnId: 't-restart', outcome: 'interrupted', captureSource: 'restart_recovery',
    });
    cp = b.controller.snapshot().state.checkpoint!;
    expect(cp.recovery).toBe('generated');
    expect(cp.reconciled).toBe(true);
    expect(cp.outcome).toBe('interrupted');
    expect(cp.changes.length).toBeGreaterThan(0);
    const loaded = await serviceB.loadTurn('t-restart');
    expect(loaded.reconcile?.captureSource).toBe('restart_recovery');
    expect(await serviceB.isAccepted('t-restart')).toBe(false);

    const serviceC = new CheckpointService({ rootDir: storeDir, workspaceRoot: workspace, minFreeBytes: 0 });
    const c = makeRealController(workspace, serviceC, { idPrefix: 'C', ready: false });
    await c.controller.discoverCheckpointReviews(workspace);
    const afterRestart = c.controller.snapshot().state.checkpoint!;
    expect(afterRestart.turnId).toBe('t-restart');
    expect(afterRestart.recovery).toBe('generated');
    expect(afterRestart.reconciled).toBe(true);
    expect(afterRestart.outcome).toBe('interrupted');
    expect(afterRestart.changes.length).toBe(cp.changes.length);
  });

  it('synchronous running-commit cancel leaves an UNSENT baseline, zero Prompt/cancel and no ghost review after restart', async () => {
    const { workspace, storeDir } = await makeCheckpointWorkspace({ 'c.txt': 'c0\n' });
    const serviceA = new CheckpointService({ rootDir: storeDir, workspaceRoot: workspace, minFreeBytes: 0 });
    const markPromptSent = vi.spyOn(serviceA, 'markPromptSent');
    let cancelled = 0;
    const a = makeRealController(workspace, serviceA, {
      idPrefix: 'N',
      onBroadcast: (controller, msg) => {
        if (cancelled === 0 && msg.type === 'state/snapshot' && msg.state.turnState === 'running' &&
            msg.state.activeTurnId) {
          cancelled += 1;
          // Runs inside the running-commit broadcast, before the marker/RPC segment.
          controller.cancel(msg.state.activeTurnId, 'N-cancel-running-commit');
        }
      },
    });
    await tick();
    setDraft(a.controller, 'cancel before any Prompt');
    await a.controller.prompt({ operationId: 'N-prompt', draftEpoch: 0 });
    const state = a.controller.snapshot().state;
    expect(cancelled).toBe(1);
    expect(markPromptSent).not.toHaveBeenCalled();
    expect(a.client.promptRequests).toHaveLength(0);
    expect(a.client.cancelCalls).toEqual([]);
    expect(state.turnState).toBe('idle');
    expect(state.activeTurnId).toBeUndefined();
    expect(state.checkpoint).toBeUndefined();
    expect(state.draft.text).toBe('cancel before any Prompt');
    expect(state.items.filter(item => item.type === 'user')).toHaveLength(0);
    // The baseline is sealed and durable, but the dispatch marker was never advanced.
    const loaded = await serviceA.loadTurn('N-turn-1');
    expect(loaded.baseline).toBeTruthy();
    expect(loaded.reconcile).toBeNull();
    expect(serviceA.store.readPromptState('N-turn-1')).toBe('UNSENT');
    // A later external edit must not be attributed to the never-sent turn on the next boot.
    await fs.writeFile(path.join(workspace, 'c.txt'), 'edited while no Prompt was sent\n');
    const serviceB = new CheckpointService({ rootDir: storeDir, workspaceRoot: workspace, minFreeBytes: 0 });
    const b = makeRealController(workspace, serviceB, { idPrefix: 'NB', ready: false });
    await expect(b.controller.discoverCheckpointReviews(workspace)).resolves.toEqual({ applied: true, superseded: false });
    const bs = b.controller.snapshot().state;
    expect(bs.turnState).toBe('idle');
    expect(bs.checkpoint).toBeUndefined();
    expect(serviceB.store.readPromptState('N-turn-1')).toBe('UNSENT');
  });

  it('orders two candidates by createdAt, advances after persisted accept, and keeps the second across a mid-queue restart', async () => {
    const { workspace, storeDir } = await makeCheckpointWorkspace({ 'z.txt': 'z0\n' });
    const writer = new CheckpointService({ rootDir: storeDir, workspaceRoot: workspace, minFreeBytes: 0 });
    await writer.createBaseline({ turnId: 't-first', now: () => Date.parse('2026-01-01T00:00:01.000Z') });
    writer.markPromptSent('t-first');
    await fs.writeFile(path.join(workspace, 'z.txt'), 'z1\n');
    const first = await writer.reconcile({ turnId: 't-first', outcome: 'completed' });
    expect(first.changes.length).toBeGreaterThan(0);
    await writer.createBaseline({ turnId: 't-second', now: () => Date.parse('2026-01-01T00:00:02.000Z') });
    writer.markPromptSent('t-second');
    await fs.writeFile(path.join(workspace, 'z.txt'), 'z2\n');

    const serviceD = new CheckpointService({ rootDir: storeDir, workspaceRoot: workspace, minFreeBytes: 0 });
    const d = makeRealController(workspace, serviceD, { idPrefix: 'D', ready: false });
    await d.controller.discoverCheckpointReviews(workspace);
    let cp = d.controller.snapshot().state.checkpoint!;
    expect(cp.turnId).toBe('t-first');
    expect(cp.recovery).toBe('none');
    expect(cp.reconciled).toBe(true);
    await d.controller.acceptCheckpointTurn({ turnId: cp.turnId, operationId: 'D-accept-first', revision: cp.revision });
    expect(await serviceD.isAccepted('t-first')).toBe(true);
    cp = d.controller.snapshot().state.checkpoint!;
    expect(cp.turnId).toBe('t-second');
    expect(cp.recovery).toBe('pending');
    expect(cp.reconciled).toBe(false);

    // Simulate a process restart before the queued second review is settled.
    const serviceE = new CheckpointService({ rootDir: storeDir, workspaceRoot: workspace, minFreeBytes: 0 });
    const e = makeRealController(workspace, serviceE, { idPrefix: 'E', ready: false });
    await e.controller.discoverCheckpointReviews(workspace);
    const afterRestart = e.controller.snapshot().state.checkpoint!;
    expect(afterRestart.turnId).toBe('t-second');
    expect(afterRestart.recovery).toBe('pending');
    expect(afterRestart.outcome).toBe('interrupted');
    expect(afterRestart.reconciled).toBe(false);
  });

  it('preserves a restricted review in the internal queue, blocks switches/prompt, and auto-creates exactly once after the queue clears', async () => {
    const mc = mockDriver();
    const pending = recoveryCandidate('turn-1', '2026-01-01T00:00:01.000Z', null);
    const list = vi.fn(async () => [pending]);
    mc.driver.listRecoveryCandidates = list;
    const confirmations: string[] = [];
    const client = new MockAgentClient(defaultCapabilities());
    let seq = 0;
    const controller = new SessionController('en', () => {}, {
      createId: () => `auto-guard-${++seq}`,
      checkpoint: mc.driver,
      confirmCheckpointClear: () => true,
      confirmCheckpointRecovery: (action) => { confirmations.push(action); return true; },
    });
    await controller.discoverCheckpointReviews(ROOT);
    let state = controller.snapshot().state;
    expect(state.checkpoint?.recovery).toBe('pending');
    expect(state.turnState).toBe('review');

    controller.setEnvironment(readyEnv(client), {
      client, connectionId: 'conn-1', root: ROOT, capabilities: client.capabilities,
    });
    await tick();
    state = controller.snapshot().state;
    expect(state.turnState).toBe('review');
    expect(client.newRequests).toHaveLength(0);
    expect(client.promptRequests).toHaveLength(0);
    await controller.createSession('manual-new');
    await controller.resumeSession('manual-resume', 's-old');
    setDraft(controller, 'blocked during recovery review');
    await controller.prompt({ operationId: 'manual-prompt', draftEpoch: state.draftEpoch });
    expect(client.newRequests).toHaveLength(0);
    expect(client.promptRequests).toHaveLength(0);
    expect(state.sessionState).toBe('none');

    // Restricted hides the projection but keeps the review; ready with the same root restores it.
    controller.setEnvironment({ state: 'restricted', reason: 'trust' });
    state = controller.snapshot().state;
    expect(state.checkpoint).toBeUndefined();
    expect(state.turnState).toBe('idle');
    controller.setEnvironment(readyEnv(client), {
      client, connectionId: 'conn-2', root: ROOT, capabilities: client.capabilities,
    });
    await tick();
    state = controller.snapshot().state;
    expect(state.checkpoint?.turnId).toBe('turn-1');
    expect(state.checkpoint?.recovery).toBe('pending');
    expect(state.turnState).toBe('review');
    expect(client.newRequests).toHaveLength(0);
    expect(list).toHaveBeenCalledTimes(1);

    const cp = state.checkpoint!;
    await controller.acceptCheckpointTurn({ type: 'checkpoint/acceptTurn', turnId: cp.turnId, operationId: 'auto-accept', revision: cp.revision });
    // Pending cannot be accepted directly; no confirmation, terminal marker or queue advance.
    expect(confirmations).toEqual([]);
    expect(mc.markAccepted).not.toHaveBeenCalled();
    state = controller.snapshot().state;
    expect(state.turnState).toBe('review');
    expect(state.checkpoint?.turnId).toBe('turn-1');
    expect(state.checkpoint?.busy).toBe(false);
    // Only explicit recovery (sealing an empty manifest here) settles the pending review.
    await controller.recoverCheckpointTurn({ type: 'checkpoint/recoverTurn', turnId: cp.turnId, operationId: 'auto-recover', revision: cp.revision });
    expect(confirmations).toEqual(['reconcile']);
    expect(mc.markAccepted).toHaveBeenCalledWith('turn-1');
    expect(controller.snapshot().state.turnState).toBe('idle');
    expect(client.newRequests).toHaveLength(1);
    client.newRequests[0]!.d.resolve({ sessionId: 'auto-session', configOptions: [] });
    await tick();
    expect(controller.snapshot().state.sessionState).toBe('ready');

    // Duplicate ready and duplicate discovery are no-ops: no second session, no rescan.
    controller.setEnvironment(readyEnv(client), {
      client, connectionId: 'conn-2', root: ROOT, capabilities: client.capabilities,
    });
    await controller.discoverCheckpointReviews(ROOT);
    await tick();
    expect(client.newRequests).toHaveLength(1);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('returns to idle and throws when discovery fails so the host does not start a runtime', async () => {
    const mc = mockDriver();
    mc.driver.listRecoveryCandidates = vi.fn(async () => { throw new Error('corrupt recovery store'); });
    const controller = new SessionController('en', () => {}, { checkpoint: mc.driver });
    await expect(controller.discoverCheckpointReviews(ROOT)).rejects.toThrow('corrupt recovery store');
    const state = controller.snapshot().state;
    expect(state.turnState).toBe('idle');
    expect(state.checkpoint).toBeUndefined();
  });

  it('replaces the queued reviews when host discovery enters a different workspace root and rediscovers on return', async () => {
    const mc = mockDriver();
    const list = vi.fn(async (options?: string | { workspaceRoot?: string }) => {
      const root = typeof options === 'string' ? options : options?.workspaceRoot;
      return [recoveryCandidate(root === ROOT ? 't-a' : 't-b', '2026-01-01T00:00:01.000Z', null)];
    });
    mc.driver.listRecoveryCandidates = list;
    const controller = new SessionController('en', () => {}, { checkpoint: mc.driver });
    await controller.discoverCheckpointReviews(ROOT);
    expect(controller.snapshot().state.checkpoint?.turnId).toBe('t-a');
    await controller.discoverCheckpointReviews('D:/other-root');
    expect(controller.snapshot().state.checkpoint?.turnId).toBe('t-b');
    await controller.discoverCheckpointReviews(ROOT);
    expect(controller.snapshot().state.checkpoint?.turnId).toBe('t-a');
    expect(list).toHaveBeenCalledTimes(3);
  });

  it('returns superseded for same-root reset during discovery, lets the serial next boot re-read, and never clears the newer queue', async () => {
    const mc = mockDriver();
    const gates: Array<ReturnType<typeof deferred<CheckpointRecoveryCandidate[]>>> = [];
    const list = vi.fn((_options?: string | { workspaceRoot?: string }) => {
      const gate = deferred<CheckpointRecoveryCandidate[]>();
      gates.push(gate);
      return gate.promise;
    });
    mc.driver.listRecoveryCandidates = list;
    const controller = new SessionController('en', () => {}, { checkpoint: mc.driver });
    const first = controller.discoverCheckpointReviews(ROOT);
    expect(list).toHaveBeenCalledTimes(1);
    controller.reset({ state: 'checking' });
    const second = controller.discoverCheckpointReviews(ROOT);
    expect(list).toHaveBeenCalledTimes(2);
    // Resolve the invalidated scan first: it must not project, cache, or clear the new attempt.
    gates[0]!.resolve([recoveryCandidate('old', '2026-01-01T00:00:01.000Z', null)]);
    await expect(first).resolves.toEqual({ applied: false, superseded: true });
    let state = controller.snapshot().state;
    expect(state.checkpoint).toBeUndefined();
    expect(state.turnState).toBe('idle');
    gates[1]!.resolve([recoveryCandidate('new', '2026-01-01T00:00:02.000Z', null)]);
    await expect(second).resolves.toEqual({ applied: true, superseded: false });
    state = controller.snapshot().state;
    expect(state.checkpoint?.turnId).toBe('new');
    expect(state.turnState).toBe('review');
    // A cached same-root repeat is applied only while the internal queue still matches it.
    await expect(controller.discoverCheckpointReviews(ROOT)).resolves.toEqual({ applied: true, superseded: false });
    expect(list).toHaveBeenCalledTimes(2);
    // A reset is a boot boundary even for the same root: the next boot must re-read disk.
    controller.reset({ state: 'checking' });
    const third = controller.discoverCheckpointReviews(ROOT);
    expect(list).toHaveBeenCalledTimes(3);
    gates[2]!.resolve([recoveryCandidate('after-reset', '2026-01-01T00:00:03.000Z', null)]);
    await expect(third).resolves.toEqual({ applied: true, superseded: false });
    expect(controller.snapshot().state.checkpoint?.turnId).toBe('after-reset');
  });

  it('returns superseded when broadcast re-entry reset invalidates the final commit, without caching the root', async () => {
    const mc = mockDriver();
    const list = vi.fn(async () => [recoveryCandidate('ghost', '2026-01-01T00:00:01.000Z', null)]);
    mc.driver.listRecoveryCandidates = list;
    let controller!: SessionController;
    let resetDone = false;
    controller = new SessionController('en', msg => {
      if (!resetDone && msg.type === 'state/snapshot' && msg.state.checkpoint?.turnId === 'ghost') {
        resetDone = true;
        controller.reset({ state: 'checking' });
      }
    }, { checkpoint: mc.driver });
    await expect(controller.discoverCheckpointReviews(ROOT)).resolves.toEqual({ applied: false, superseded: true });
    expect(resetDone).toBe(true);
    let state = controller.snapshot().state;
    expect(state.checkpoint).toBeUndefined();
    expect(state.turnState).toBe('idle');
    // The invalidated result left no cache hit behind: the next serial boot discovers again.
    await expect(controller.discoverCheckpointReviews(ROOT)).resolves.toEqual({ applied: true, superseded: false });
    expect(list).toHaveBeenCalledTimes(2);
    state = controller.snapshot().state;
    expect(state.checkpoint?.turnId).toBe('ghost');
  });

  it('returns superseded when process_error, root replacement or dispose invalidates an awaiting discovery', async () => {
    for (const mode of ['process_error', 'root', 'dispose'] as const) {
      const mc = mockDriver();
      const gate = deferred<CheckpointRecoveryCandidate[]>();
      mc.driver.listRecoveryCandidates = vi.fn(() => gate.promise);
      const controller = new SessionController('en', () => {}, { checkpoint: mc.driver });
      const pending = controller.discoverCheckpointReviews(ROOT);
      if (mode === 'process_error') controller.setEnvironment({ state: 'process_error', reason: 'launch' });
      else if (mode === 'root') {
        const client = new MockAgentClient(defaultCapabilities());
        controller.setEnvironment(readyEnv(client), {
          client, connectionId: 'conn-other', root: 'D:/other-root', capabilities: client.capabilities,
        });
      } else controller.dispose();
      gate.resolve([recoveryCandidate('ghost', '2026-01-01T00:00:01.000Z', null)]);
      await expect(pending).resolves.toEqual({ applied: false, superseded: true });
      const state = controller.snapshot().state;
      expect(state.checkpoint).toBeUndefined();
      if (mode !== 'root') expect(state.turnState).toBe('idle');
      controller.dispose();
    }
  });
});
