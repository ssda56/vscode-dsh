import { describe, expect, it, vi } from 'vitest';
import type { CheckpointTurnDriver } from '../src/extension/checkpoint/service.js';
import type { SessionHistoryPort } from '../src/extension/history/ports.js';
import type {
  HistoryClearResult, HistoryLoadResult, HistoryTurn,
} from '../src/extension/history/historyTypes.js';
import { SessionController } from '../src/extension/session/sessionController.js';
import { defaultCapabilities, deferred, MockAgentClient, type Deferred } from './mockAgentClient.js';
import { fakeChange, fakeReconcile, mockDriver } from './sessionCheckpointFixtures.js';

const ROOT = 'D:/workspace';
const tick = async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve(); };

class FakeHistory implements SessionHistoryPort {
  enabled = true;
  readonly calls: string[] = [];
  clearCalls = 0;
  clearResult: HistoryClearResult = { status: 'cleared', deletedSessions: 2, deletedTurns: 5 };
  clearDeferred?: Deferred<HistoryClearResult>;
  clearError?: unknown;
  async openSession(id: string) { this.calls.push(`open:${id}`); }
  async recordTurn(turn: HistoryTurn) { this.calls.push(`record:${turn.turnId}`); }
  async load(_id: string): Promise<HistoryLoadResult> { this.calls.push('load'); return { status: 'none' }; }
  async describe() { this.calls.push('describe'); return []; }
  async clearWorkspace(): Promise<HistoryClearResult> {
    this.clearCalls += 1;
    this.calls.push('clear');
    if (this.clearDeferred) return this.clearDeferred.promise;
    if (this.clearError !== undefined) throw this.clearError;
    return this.clearResult;
  }
  async prune() { this.calls.push('prune'); }
}

let idSeq = 0;
let editSeq = 0;
function readyEnv(client: MockAgentClient) {
  return { state: 'ready' as const, agentName: 'mock', dshPath: 'bin.js', capabilities: client.capabilities };
}

function setDraft(controller: SessionController, text: string): void {
  const state = controller.snapshot().state;
  controller.edit({
    type: 'draft/update', draftEpoch: state.draftEpoch, clientId: 'test-view',
    sequence: ++editSeq, editId: `edit-${editSeq}`, text,
  });
}

function harness(options: {
  port?: FakeHistory;
  driver?: CheckpointTurnDriver;
  confirm?: () => boolean | Promise<boolean>;
} = {}) {
  const port = options.port ?? new FakeHistory();
  const logs: string[] = [];
  const published: unknown[] = [];
  const client = new MockAgentClient(defaultCapabilities());
  const confirmHistoryClear = vi.fn(options.confirm ?? (() => true));
  const controller = new SessionController('en', message => published.push(message), {
    history: port, historyDebounceMs: 0,
    createId: () => `turn-${++idSeq}`,
    log: line => logs.push(line),
    confirmHistoryClear,
    ...(options.driver ? { checkpoint: options.driver } : {}),
  });
  controller.setEnvironment(readyEnv(client), {
    client, connectionId: 'conn-1', root: ROOT, capabilities: client.capabilities,
  });
  return { controller, client, port, logs, published, confirmHistoryClear };
}

async function readySession(options: Parameters<typeof harness>[0] = {}) {
  const h = harness(options);
  expect(h.client.newRequests).toHaveLength(1);
  h.client.newRequests[0]!.d.resolve({ sessionId: 's1', configOptions: [] });
  await tick();
  expect(h.controller.snapshot().state.sessionState).toBe('ready');
  return h;
}

async function seedIdleConversation(h: ReturnType<typeof harness>, text = 'seed question'): Promise<void> {
  setDraft(h.controller, text);
  const epoch = h.controller.snapshot().state.draftEpoch;
  const prompt = h.controller.prompt({ operationId: `seed-${++idSeq}`, draftEpoch: epoch });
  await tick();
  expect(h.client.promptRequests).toHaveLength(1);
  h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
  await prompt;
  await tick();
  expect(h.controller.snapshot().state.turnState).toBe('idle');
  expect(h.controller.snapshot().state.items.length).toBeGreaterThan(0);
}

describe('P4 local chat-history clear', () => {
  it('deletes only local history through its port, never calls the checkpoint driver or DSH, and clears an idle display', async () => {
    const mc = mockDriver();
    const port = new FakeHistory();
    const h = await readySession({ port, driver: mc.driver });
    await seedIdleConversation(h);
    setDraft(h.controller, 'unsent draft must survive');
    const beforeState = h.controller.snapshot().state;
    const beforeClient = {
      newRequests: h.client.newRequests.length,
      resumeRequests: h.client.resumeRequests.length,
      promptRequests: h.client.promptRequests.length,
      configRequests: h.client.configRequests.length,
      cancelCalls: [...h.client.cancelCalls],
      closeSessionCalls: [...h.client.closeSessionCalls],
    };
    const beforeHistoryCalls = port.calls.length;
    for (const spy of [
      mc.baseline, mc.reconcile, mc.restoreFile, mc.restoreTurn, mc.markAccepted, mc.deleteTurn, mc.loadTurn,
    ]) spy.mockClear();

    const result = await h.controller.clearHistory({ type: 'history/clear', operationId: 'clear-idle-1' });
    expect(result).toEqual({
      status: 'cleared', displayCleared: true, deletedSessions: 2, deletedTurns: 5,
    });
    expect(port.clearCalls).toBe(1);
    expect(port.calls.slice(beforeHistoryCalls)).toEqual(['clear']);
    expect(h.confirmHistoryClear).toHaveBeenCalledTimes(1);
    for (const spy of [
      mc.baseline, mc.reconcile, mc.restoreFile, mc.restoreTurn, mc.markAccepted, mc.deleteTurn, mc.loadTurn,
    ]) expect(spy).not.toHaveBeenCalled();
    expect({
      newRequests: h.client.newRequests.length,
      resumeRequests: h.client.resumeRequests.length,
      promptRequests: h.client.promptRequests.length,
      configRequests: h.client.configRequests.length,
      cancelCalls: h.client.cancelCalls,
      closeSessionCalls: h.client.closeSessionCalls,
    }).toEqual(beforeClient);

    const state = h.controller.snapshot().state;
    expect(state.items).toEqual([]);
    expect(state.history).toEqual({ coverage: 'none' });
    expect(state.historyUnavailable).toBe(true);
    expect(state.draft).toEqual(beforeState.draft);
    expect(state.sessionId).toBe('s1');
    expect(state.sessionState).toBe('ready');
    expect(state.canClearHistory).toBe(true);

    // Duplicate and extra-key intents are rejected without another modal or port call.
    const versionAfterClear = h.controller.snapshot().state.version;
    const duplicate = await h.controller.clearHistory({ type: 'history/clear', operationId: 'clear-idle-1' });
    expect(duplicate).toEqual({ status: 'rejected' });
    const extra = await h.controller.clearHistory({
      type: 'history/clear', operationId: 'clear-extra', force: true,
    });
    expect(extra).toEqual({ status: 'rejected' });
    expect(port.clearCalls).toBe(1);
    expect(h.confirmHistoryClear).toHaveBeenCalledTimes(1);
    expect(h.controller.snapshot().state.version).toBe(versionAfterClear);
  });

  it('deletes nothing when the host modal is cancelled', async () => {
    const port = new FakeHistory();
    const h = await readySession({ port, confirm: () => false });
    await seedIdleConversation(h);
    const before = h.controller.snapshot().state;
    const result = await h.controller.clearHistory({ type: 'history/clear', operationId: 'clear-cancel' });
    expect(result).toEqual({ status: 'cancelled' });
    expect(h.confirmHistoryClear).toHaveBeenCalledTimes(1);
    expect(port.clearCalls).toBe(0);
    expect(h.controller.snapshot().state).toBe(before);
  });

  it('refuses a clear submitted during an active turn without a modal, cancellation or data loss', async () => {
    const port = new FakeHistory();
    const h = await readySession({ port });
    setDraft(h.controller, 'active question');
    const epoch = h.controller.snapshot().state.draftEpoch;
    const prompt = h.controller.prompt({ operationId: 'active-prompt', draftEpoch: epoch });
    await tick();
    const before = h.controller.snapshot().state;
    expect(before.turnState).toBe('running');
    expect(before.canClearHistory).toBe(false);
    const result = await h.controller.clearHistory({ type: 'history/clear', operationId: 'clear-active' });
    expect(result).toEqual({ status: 'blocked', reason: 'turn-active' });
    expect(h.confirmHistoryClear).not.toHaveBeenCalled();
    expect(port.clearCalls).toBe(0);
    expect(h.client.cancelCalls).toEqual([]);
    expect(h.client.promptRequests).toHaveLength(1);
    expect(h.controller.snapshot().state).toBe(before);
    h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await prompt;
    await tick();
    expect(h.controller.snapshot().state.turnState).toBe('idle');
  });

  it('deletes the record but keeps the display when a turn starts while the host modal is open', async () => {
    const gate = deferred<boolean>();
    const port = new FakeHistory();
    const h = await readySession({ port, confirm: () => gate.promise });
    await seedIdleConversation(h, 'first question');
    setDraft(h.controller, 'second question');
    const clearing = h.controller.clearHistory({ type: 'history/clear', operationId: 'clear-race' });
    await tick();
    expect(h.confirmHistoryClear).toHaveBeenCalledTimes(1);
    expect(port.clearCalls).toBe(0);

    const epoch = h.controller.snapshot().state.draftEpoch;
    const prompt = h.controller.prompt({ operationId: 'race-prompt', draftEpoch: epoch });
    await tick();
    const during = h.controller.snapshot().state;
    expect(during.turnState).toBe('running');
    expect(during.items.length).toBeGreaterThan(1);
    gate.resolve(true);
    const result = await clearing;
    expect(result).toEqual({
      status: 'cleared', displayCleared: false, deletedSessions: 2, deletedTurns: 5,
    });
    expect(port.clearCalls).toBe(1);
    expect(h.controller.snapshot().state.turnState).toBe('running');
    expect(h.controller.snapshot().state.items).toEqual(during.items);
    expect(h.client.cancelCalls).toEqual([]);
    expect(h.client.promptRequests).toHaveLength(2);
    h.client.promptRequests[1]!.d.resolve({ stopReason: 'end_turn' });
    await prompt;
    await tick();
  });

  it('clears stored history but keeps the display and pending checkpoint review intact', async () => {
    const mc = mockDriver();
    mc.reconcile.mockImplementation(async (input: { turnId: string }) =>
      fakeReconcile(input.turnId, [fakeChange(input.turnId, 'src/a.ts')]));
    const port = new FakeHistory();
    const h = await readySession({ port, driver: mc.driver });
    setDraft(h.controller, 'make a pending review');
    const prompt = h.controller.prompt({
      operationId: 'review-busy-prompt', draftEpoch: h.controller.snapshot().state.draftEpoch,
    });
    await tick();
    expect(h.client.promptRequests).toHaveLength(1);
    h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await prompt;
    await tick();
    const before = h.controller.snapshot().state;
    expect(before.turnState).toBe('review');
    expect(before.checkpoint).toBeDefined();
    expect(before.canClearHistory).toBe(true);

    const result = await h.controller.clearHistory({ type: 'history/clear', operationId: 'clear-review-busy' });
    expect(result).toEqual({
      status: 'cleared', displayCleared: false, deletedSessions: 2, deletedTurns: 5,
    });
    expect(h.confirmHistoryClear).toHaveBeenCalledTimes(1);
    expect(port.clearCalls).toBe(1);
    const after = h.controller.snapshot().state;
    expect(after.items).toEqual(before.items);
    expect(after.checkpoint).toBe(before.checkpoint);
    expect(after.turnState).toBe('review');
  });

  it('fails closed while disabled and logs only a fixed code when storage fails', async () => {
    const disabledPort = new FakeHistory();
    disabledPort.enabled = false;
    const disabled = await readySession({ port: disabledPort });
    const disabledResult = await disabled.controller.clearHistory({
      type: 'history/clear', operationId: 'clear-disabled',
    });
    expect(disabledResult).toEqual({ status: 'blocked', reason: 'disabled' });
    expect(disabled.confirmHistoryClear).not.toHaveBeenCalled();
    expect(disabledPort.clearCalls).toBe(0);
    expect(disabled.controller.snapshot().state.canClearHistory).toBe(false);

    const failingPort = new FakeHistory();
    failingPort.clearError = new Error('SECRET_HISTORY_PAYLOAD');
    const failing = await readySession({ port: failingPort });
    await seedIdleConversation(failing);
    const before = failing.controller.snapshot().state;
    const result = await failing.controller.clearHistory({ type: 'history/clear', operationId: 'clear-fail' });
    expect(result).toEqual({ status: 'failed', code: 'HISTORY_IO' });
    expect(failing.logs.join('\n')).toContain('[history] HISTORY_IO');
    expect(failing.logs.join('\n')).not.toContain('SECRET_HISTORY_PAYLOAD');
    expect(failing.controller.snapshot().state.items).toEqual(before.items);
    expect(failing.controller.snapshot().state.history).toEqual(before.history);
  });

  it('invalidates a pending modal confirmation on reset so a late answer cannot delete anything', async () => {
    const gate = deferred<boolean>();
    const port = new FakeHistory();
    const h = await readySession({ port, confirm: () => gate.promise });
    const clearing = h.controller.clearHistory({ type: 'history/clear', operationId: 'clear-reset' });
    await tick();
    expect(h.confirmHistoryClear).toHaveBeenCalledTimes(1);
    h.controller.reset({ state: 'checking' });
    gate.resolve(true);
    expect(await clearing).toEqual({ status: 'stale' });
    expect(port.clearCalls).toBe(0);
    expect(h.controller.snapshot().state.sessionState).toBe('none');
  });
});
