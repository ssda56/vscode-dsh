import { describe, expect, it, vi } from 'vitest';
import { SessionController } from '../src/extension/session/sessionController.js';
import type { BaselineManifest } from '../src/extension/checkpoint/types.js';
import { deferred } from './mockAgentClient.js';
import {
  tick, setDraft, fakeBaseline, mockDriver, harness, readyP3,
} from './sessionCheckpointFixtures.js';

describe('P3 prompt gate: preparing, generation lock and zero-send failures', () => {
  it('enters preparing synchronously and blocks re-entrant prompts and session switches until sealed baseline', async () => {
    let controllerRef: SessionController | undefined;
    const gate = deferred<BaselineManifest>();
    const mc = mockDriver({});
    mc.baseline.mockImplementation(() => gate.promise);
    let reentered = false;
    let reentrantPrompt: Promise<void> | undefined;
    const h = harness({
      driver: mc.driver,
      onBroadcast: (controller, msg) => {
        controllerRef = controller;
        if (msg.type === 'state/snapshot' && msg.state.turnState === 'preparing' && !reentered) {
          reentered = true;
          reentrantPrompt = controller.prompt({ operationId: 'reentrant-other', draftEpoch: msg.state.draftEpoch });
          void controller.prompt({ operationId: 'p-first', draftEpoch: msg.state.draftEpoch });
          void controller.createSession('switch-during-preparing');
        }
      },
    });
    await h.ready;
    setDraft(h.controller, 'hello');
    const p = h.controller.prompt({ operationId: 'p-first', draftEpoch: 0 });
    expect(controllerRef).toBe(h.controller);
    let s = h.controller.snapshot().state;
    expect(s.turnState).toBe('preparing');
    expect(s.activeTurnId).toBe('turn-1');
    expect(h.client.promptRequests).toHaveLength(0);
    expect(mc.baseline).toHaveBeenCalledTimes(1);
    expect(mc.reconcile).not.toHaveBeenCalled();
    expect(h.client.newRequests).toHaveLength(1); // only the initial auto session/new, no switch
    await reentrantPrompt;
    expect(h.controller.snapshot().state.turnState).toBe('preparing');

    gate.resolve(fakeBaseline(3));
    await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(1));
    s = h.controller.snapshot().state;
    expect(s.turnState).toBe('running');
    h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await p;
    expect(h.controller.snapshot().state.turnState).toBe('idle');
  });

  it('baseline failure returns to idle with zero prompt, zero session/cancel and retryable draft/error', async () => {
    const mc = mockDriver();
    mc.baseline.mockRejectedValueOnce(new Error('disk full token=supersecrettoken123')).mockResolvedValue(fakeBaseline());
    const h = await readyP3({ driver: mc.driver, locale: 'zh-CN' });
    const first = await h.controller.prompt({ operationId: 'op-baseline-fail', draftEpoch: 0 });
    await first;
    let s = h.controller.snapshot().state;
    expect(s.turnState).toBe('idle');
    expect(s.activeTurnId).toBeUndefined();
    expect(h.client.promptRequests).toHaveLength(0);
    expect(h.client.cancelCalls).toEqual([]);
    expect(s.draft.text).toBe('make changes');
    expect(s.items.filter(i => i.type === 'user')).toHaveLength(0);
    expect(s.error?.message).toContain('尚未发送');
    expect(s.error?.message).not.toContain('supersecrettoken123');

    setDraft(h.controller, 'retry prompt');
    const second = h.controller.prompt({ operationId: 'op-baseline-retry', draftEpoch: s.draftEpoch });
    await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(1));
    h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await second;
    expect(h.controller.snapshot().state.turnState).toBe('idle');
  });

  it('fails closed before Prompt when the durable send marker cannot be written, then allows a clean retry', async () => {
    const mc = mockDriver();
    const markPromptSent = vi.fn()
      .mockImplementationOnce(() => { throw new Error('marker disk full'); })
      .mockImplementation(() => {});
    mc.driver.markPromptSent = markPromptSent;
    const h = await readyP3({ driver: mc.driver });
    const first = await h.controller.prompt({ operationId: 'op-marker-fail', draftEpoch: 0 });
    let s = h.controller.snapshot().state;
    expect(markPromptSent).toHaveBeenCalledTimes(1);
    expect(markPromptSent).toHaveBeenCalledWith('turn-1');
    expect(s.turnState).toBe('idle');
    expect(s.activeTurnId).toBeUndefined();
    expect(s.checkpoint).toBeUndefined();
    expect(h.client.promptRequests).toHaveLength(0);
    expect(h.client.cancelCalls).toEqual([]);
    expect(mc.reconcile).not.toHaveBeenCalled();
    expect(s.items.filter(item => item.type === 'user')).toHaveLength(0);
    expect(s.draft.text).toBe('make changes');
    expect(s.error?.message).toContain('Not sent');
    expect(s.error?.message).toContain('marker');
    // The rejected prompt operationId is not consumed; a new id retries normally.
    await first;
    setDraft(h.controller, 'retry after marker failure');
    const retry = h.controller.prompt({ operationId: 'op-marker-retry', draftEpoch: s.draftEpoch });
    await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(1));
    expect(markPromptSent).toHaveBeenCalledTimes(2);
    expect(markPromptSent).toHaveBeenLastCalledWith('turn-2');
    expect(h.controller.snapshot().state.turnState).toBe('running');
    h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await retry;
    expect(h.controller.snapshot().state.turnState).toBe('idle');
  });

  it('preparing cancel synchronously aborts baseline, returns idle with zero prompt and ignores late baseline commit', async () => {
    const gate = deferred<BaselineManifest>();
    let seenSignal: AbortSignal | undefined;
    const mc = mockDriver();
    mc.baseline.mockImplementation((input: { signal?: AbortSignal }) => {
      seenSignal = input.signal;
      return gate.promise;
    });
    const h = await readyP3({ driver: mc.driver });
    const p = h.controller.prompt({ operationId: 'op-cancel-prep', draftEpoch: 0 });
    const turnId = h.controller.snapshot().state.activeTurnId!;
    h.controller.cancel(turnId, 'cancel-op-1');
    expect(h.controller.snapshot().state.turnState).toBe('idle');
    expect(h.controller.snapshot().state.activeTurnId).toBeUndefined();
    expect(seenSignal?.aborted).toBe(true);
    expect(h.client.cancelCalls).toEqual([]);
    expect(h.client.promptRequests).toHaveLength(0);
    gate.resolve(fakeBaseline());
    await p;
    await tick();
    expect(h.controller.snapshot().state.turnState).toBe('idle');
    expect(h.client.promptRequests).toHaveLength(0);
    expect(h.controller.snapshot().state.draft.text).toBe('make changes');
  });

  it('reset and disconnect during preparing both return idle with zero prompt even if scan finishes later', async () => {
    for (const mode of ['reset', 'disconnect'] as const) {
      const gate = deferred<BaselineManifest>();
      const mc = mockDriver();
      mc.baseline.mockImplementation(() => gate.promise);
      const h = await readyP3({ driver: mc.driver });
      const p = h.controller.prompt({ operationId: 'op-' + mode, draftEpoch: 0 });
      if (mode === 'reset') h.controller.reset({ state: 'checking' });
      else h.controller.setEnvironment({ state: 'process_error', reason: 'disconnect' });
      expect(h.controller.snapshot().state.turnState).toBe('idle');
      gate.resolve(fakeBaseline());
      await p;
      await tick();
      expect(h.controller.snapshot().state.turnState).toBe('idle');
      expect(h.client.promptRequests).toHaveLength(0);
      expect(h.client.cancelCalls).toEqual([]);
    }
  });

  it('disconnect after prompt dispatch is interrupted and never reconciles, rolls back or resends', async () => {
    const mc = mockDriver();
    const h = await readyP3({ driver: mc.driver });
    const p = h.controller.prompt({ operationId: 'op-disc-run', draftEpoch: 0 });
    await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(1));
    h.client.endTransport();
    await tick();
    expect(h.controller.snapshot().state.turnState).toBe('interrupted');
    expect(h.controller.snapshot().state.items.find(i => i.type === 'user')).toMatchObject({ status: 'interrupted' });
    h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await p;
    await tick();
    expect(h.controller.snapshot().state.turnState).toBe('interrupted');
    expect(mc.reconcile).not.toHaveBeenCalled();
    expect(mc.restoreTurn).not.toHaveBeenCalled();
    expect(mc.restoreFile).not.toHaveBeenCalled();
    expect(h.client.promptRequests).toHaveLength(1);
  });
});
