import { describe, expect, it, vi } from 'vitest';
import { CheckpointService, type CheckpointTurnDriver } from '../src/extension/checkpoint/service.js';
import type { SessionHistoryPort } from '../src/extension/history/ports.js';
import type { HistoryLoadResult, HistoryTurn } from '../src/extension/history/historyTypes.js';
import { hostLabels } from '../src/extension/locale.js';
import { SessionController } from '../src/extension/session/sessionController.js';
import { defaultCapabilities, deferred, MockAgentClient, type Deferred } from './mockAgentClient.js';
import {
  ROOT, fakeChange, fakeReconcile, mockDriver, readyEnv, setDraft, tick,
} from './sessionCheckpointFixtures.js';

class SpyHistory implements SessionHistoryPort {
  enabled = true;
  readonly calls: string[] = [];
  clearWorkspaceCalls = 0;
  async openSession(_id: string) { this.calls.push('open'); }
  async recordTurn(_turn: HistoryTurn) { this.calls.push('record'); }
  async load(_id: string): Promise<HistoryLoadResult> { this.calls.push('load'); return { status: 'none' }; }
  async describe() { this.calls.push('describe'); return []; }
  async clearWorkspace() {
    this.clearWorkspaceCalls += 1;
    this.calls.push('clearWorkspace');
    return { status: 'cleared' as const, deletedSessions: 0, deletedTurns: 0 };
  }
  async prune() { this.calls.push('prune'); }
}

let idSeq = 0;
function harness(options: {
  port?: SpyHistory;
  confirmAccepted?: () => boolean | Promise<boolean>;
  /** null omits the checkpoint driver; an explicit driver replaces the mock. */
  checkpoint?: CheckpointTurnDriver | null;
} = {}) {
  const port = options.port ?? new SpyHistory();
  const logs: string[] = [];
  const published: unknown[] = [];
  const mc = mockDriver();
  const clearAccepted = vi.fn(async () => ({ deletedTurnIds: ['accepted-a', 'accepted-b'] }));
  const prune = vi.fn(async () => ({ removedBlobs: 0, removedTempFiles: 0, keptBlobs: 0 }));
  const driver: CheckpointTurnDriver = {
    ...mc.driver, clearAcceptedTurns: clearAccepted, pruneUnreferencedBlobs: prune,
  };
  const confirmClearAccepted = vi.fn(options.confirmAccepted ?? (() => true));
  const client = new MockAgentClient(defaultCapabilities());
  const controller = new SessionController('en', message => published.push(message), {
    history: port,
    ...(options.checkpoint === null ? {} : { checkpoint: options.checkpoint ?? driver }),
    historyDebounceMs: 0,
    createId: () => `turn-${++idSeq}`,
    log: line => logs.push(line),
    confirmClearAccepted,
  });
  controller.setEnvironment(readyEnv(client), {
    client, connectionId: 'conn-1', root: ROOT, capabilities: client.capabilities,
  });
  return {
    controller, client, port, logs, published, mc, driver, clearAccepted, prune, confirmClearAccepted,
  };
}

async function readySession(options: Parameters<typeof harness>[0] = {}) {
  const h = harness(options);
  expect(h.client.newRequests).toHaveLength(1);
  h.client.newRequests[0]!.d.resolve({ sessionId: 's1', configOptions: [] });
  await tick();
  expect(h.controller.snapshot().state.sessionState).toBe('ready');
  return h;
}

describe('P4 accepted checkpoint-snapshot clear', () => {
  it('advertises the clear entry only with a capable driver and persistent storage', async () => {
    const noDriver = await readySession({ checkpoint: null });
    expect(noDriver.controller.snapshot().state.canClearAcceptedSnapshots).toBe(false);

    const noStorageDriver = new CheckpointService({});
    expect(noStorageDriver.isStorageAvailable).toBe(false);
    const noStorage = await readySession({ checkpoint: noStorageDriver });
    expect(noStorage.controller.snapshot().state.canClearAcceptedSnapshots).toBe(false);
    noStorage.confirmClearAccepted.mockClear();
    const blocked = await noStorage.controller.clearAcceptedSnapshots({
      type: 'checkpoint/clearAccepted', operationId: 'accepted-no-storage',
    });
    expect(blocked).toEqual({ status: 'blocked', reason: 'unavailable' });
    expect(noStorage.confirmClearAccepted).not.toHaveBeenCalled();

    const withoutClearMethod = await readySession({ checkpoint: noDriver.mc.driver });
    expect(withoutClearMethod.controller.snapshot().state.canClearAcceptedSnapshots).toBe(false);

    const ready = await readySession();
    expect(ready.controller.snapshot().state.canClearAcceptedSnapshots).toBe(true);
  });

  it('runs only the existing non-force global accepted cleanup, never history, and acknowledges once', async () => {
    const port = new SpyHistory();
    const h = await readySession({ port });
    const beforeHistoryCalls = port.calls.length;
    const result = await h.controller.clearAcceptedSnapshots({
      type: 'checkpoint/clearAccepted', operationId: 'accepted-1',
    });
    expect(result).toEqual({ status: 'cleared', deletedTurns: 2 });
    expect(h.confirmClearAccepted).toHaveBeenCalledTimes(1);
    expect(h.clearAccepted).toHaveBeenCalledTimes(1);
    expect(h.mc.deleteTurn).not.toHaveBeenCalled();
    expect(h.mc.markAccepted).not.toHaveBeenCalled();
    expect(h.mc.restoreTurn).not.toHaveBeenCalled();
    expect(h.mc.restoreFile).not.toHaveBeenCalled();
    expect(h.prune).not.toHaveBeenCalled();
    expect(port.calls).toHaveLength(beforeHistoryCalls);
    expect(port.clearWorkspaceCalls).toBe(0);
    expect(h.controller.snapshot().state.turnState).toBe('idle');

    const version = h.controller.snapshot().state.version;
    const duplicate = await h.controller.clearAcceptedSnapshots({
      type: 'checkpoint/clearAccepted', operationId: 'accepted-1',
    });
    expect(duplicate).toEqual({ status: 'rejected' });
    const extra = await h.controller.clearAcceptedSnapshots({
      type: 'checkpoint/clearAccepted', operationId: 'accepted-extra', force: true, revision: 0,
    });
    expect(extra).toEqual({ status: 'rejected' });
    expect(h.clearAccepted).toHaveBeenCalledTimes(1);
    expect(h.confirmClearAccepted).toHaveBeenCalledTimes(1);
    expect(port.calls).toHaveLength(beforeHistoryCalls);
    expect(port.clearWorkspaceCalls).toBe(0);
    expect(h.controller.snapshot().state.version).toBe(version);
  });

  it('deletes nothing when the accepted-snapshot modal is cancelled', async () => {
    const port = new SpyHistory();
    const h = await readySession({ port, confirmAccepted: () => false });
    const beforeCalls = port.calls.length;
    const beforeVersion = h.controller.snapshot().state.version;
    const result = await h.controller.clearAcceptedSnapshots({
      type: 'checkpoint/clearAccepted', operationId: 'accepted-cancel',
    });
    expect(result).toEqual({ status: 'cancelled' });
    expect(h.confirmClearAccepted).toHaveBeenCalledTimes(1);
    expect(h.clearAccepted).not.toHaveBeenCalled();
    expect(port.calls).toHaveLength(beforeCalls);
    expect(port.clearWorkspaceCalls).toBe(0);
    expect(h.controller.snapshot().state.version).toBe(beforeVersion);
  });

  it('is blocked before any modal by a pending checkpoint review and leaves history and the review untouched', async () => {
    const port = new SpyHistory();
    const h = harness({ port });
    h.mc.reconcile.mockImplementation(async (input: { turnId: string }) =>
      fakeReconcile(input.turnId, [fakeChange(input.turnId, 'src/a.ts')]));
    h.client.newRequests[0]!.d.resolve({ sessionId: 's1', configOptions: [] });
    await tick();
    expect(h.controller.snapshot().state.sessionState).toBe('ready');
    setDraft(h.controller, 'make a pending review');
    const prompt = h.controller.prompt({
      operationId: 'review-prompt', draftEpoch: h.controller.snapshot().state.draftEpoch,
    });
    await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(1));
    h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await prompt;
    await tick();
    const reviewState = h.controller.snapshot().state;
    expect(reviewState.turnState).toBe('review');
    expect(reviewState.canClearAcceptedSnapshots).toBe(true);
    const checkpointBefore = reviewState.checkpoint;
    expect(checkpointBefore).toBeDefined();
    const beforeHistoryCalls = port.calls.length;
    h.confirmClearAccepted.mockClear();
    h.clearAccepted.mockClear();

    const result = await h.controller.clearAcceptedSnapshots({
      type: 'checkpoint/clearAccepted', operationId: 'accepted-blocked',
    });
    expect(result).toEqual({ status: 'blocked', reason: 'pending-review' });
    expect(h.confirmClearAccepted).not.toHaveBeenCalled();
    expect(h.clearAccepted).not.toHaveBeenCalled();
    expect(port.calls).toHaveLength(beforeHistoryCalls);
    expect(port.clearWorkspaceCalls).toBe(0);
    const after = h.controller.snapshot().state;
    expect(after.turnState).toBe('review');
    expect(after.canClearAcceptedSnapshots).toBe(true);
    expect(after.checkpoint).toBe(checkpointBefore);
  });

  it('reports a failed accepted cleanup without touching history', async () => {
    const port = new SpyHistory();
    const h = await readySession({ port });
    h.clearAccepted.mockRejectedValueOnce(new Error('accepted cleanup failure'));
    const beforeCalls = port.calls.length;
    const result = await h.controller.clearAcceptedSnapshots({
      type: 'checkpoint/clearAccepted', operationId: 'accepted-fail',
    });
    expect(result).toEqual({ status: 'failed' });
    expect(h.clearAccepted).toHaveBeenCalledTimes(1);
    expect(port.calls).toHaveLength(beforeCalls);
    expect(port.clearWorkspaceCalls).toBe(0);
    expect(h.controller.snapshot().state.sessionState).toBe('ready');
  });

  it('invalidates a pending accepted-clear confirmation on reset (token-guarded late result)', async () => {
    const gate = deferred<boolean>();
    const port = new SpyHistory();
    const h = await readySession({ port, confirmAccepted: () => gate.promise });
    const beforeCalls = port.calls.length;
    const operation = h.controller.clearAcceptedSnapshots({
      type: 'checkpoint/clearAccepted', operationId: 'accepted-reset',
    });
    await tick();
    expect(h.confirmClearAccepted).toHaveBeenCalledTimes(1);
    h.controller.reset({ state: 'checking' });
    gate.resolve(true);
    expect(await operation).toEqual({ status: 'stale' });
    expect(h.clearAccepted).not.toHaveBeenCalled();
    expect(port.calls).toHaveLength(beforeCalls);
    expect(port.clearWorkspaceCalls).toBe(0);
  });

  it('keeps bilingual host labels symmetric and the two cleanup confirmations distinct', () => {
    const en = hostLabels.en as unknown as Record<string, string>;
    const zh = hostLabels['zh-CN'] as unknown as Record<string, string>;
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
    const keys = [
      'historyClearConfirm', 'historyClearDetail', 'historyClearAction',
      'checkpointClearAcceptedConfirm', 'checkpointClearAcceptedDetail', 'checkpointClearAcceptedAction',
      'historyClearBlockedTurn', 'historyClearDoneDisplayKept',
      'checkpointClearAcceptedBlocked', 'checkpointClearAcceptedDone',
    ];
    for (const key of keys) {
      expect(en[key]).toBeTruthy();
      expect(zh[key]).toBeTruthy();
    }
    for (const key of ['Confirm', 'Detail', 'Action']) {
      expect(en[`historyClear${key}`]).not.toBe(en[`checkpointClearAccepted${key}`]);
      expect(zh[`historyClear${key}`]).not.toBe(zh[`checkpointClearAccepted${key}`]);
    }
    for (const text of [en.historyClearDetail!, zh.historyClearDetail!]) {
      expect(text).toContain('$DSH_HOME');
    }
    expect(en.historyClearDetail).toContain('checkpoint snapshots');
    expect(en.historyClearDetail).toContain('DSH sessions');
    expect(en.checkpointClearAcceptedDetail).toContain('Local chat history');
    expect(zh.checkpointClearAcceptedDetail).toContain('本地聊天历史');
  });
});
