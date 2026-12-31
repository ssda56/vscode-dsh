import { describe, expect, it, vi } from 'vitest';
import {
  tick, setDraft, mockDriver, harness, readyP3,
} from './sessionCheckpointFixtures.js';

describe('P3 running-commit broadcast synchronous cancel', () => {
  it('never starts baseline I/O when cancel, reset or dispose runs synchronously during the preparing commit broadcast', async () => {
    for (const mode of ['cancel', 'reset', 'dispose'] as const) {
      const mc = mockDriver();
      let intercepted = 0;
      const h = harness({
        driver: mc.driver,
        onBroadcast: (controller, msg) => {
          if (msg.type !== 'state/snapshot' || msg.state.turnState !== 'preparing' ||
              !msg.state.activeTurnId || intercepted > 0) return;
          intercepted += 1;
          if (mode === 'cancel') controller.cancel(msg.state.activeTurnId, 'cancel-preparing-commit');
          else if (mode === 'reset') controller.reset({ state: 'checking' });
          else controller.dispose();
        },
      });
      await h.ready;
      expect(h.controller.snapshot().state.sessionState).toBe('ready');
      setDraft(h.controller, 'preparing commit draft');
      const prompt = h.controller.prompt({ operationId: `op-preparing-${mode}`, draftEpoch: 0 });
      await tick(20);
      expect(intercepted).toBe(1);
      expect(mc.baseline).not.toHaveBeenCalled();
      expect(mc.reconcile).not.toHaveBeenCalled();
      expect(h.client.promptRequests).toHaveLength(0);
      expect(h.client.cancelCalls).toEqual([]);
      const state = h.controller.snapshot().state;
      if (mode !== 'dispose') expect(state.turnState).toBe('idle');
      if (mode === 'cancel') expect(state.draft.text).toBe('preparing commit draft');
      if (mode === 'reset') expect(state.draft.text).toBe('');
      await prompt;
      if (mode === 'dispose') h.controller.dispose();
    }
  });

  it('cancels a protected turn during its running-commit broadcast with zero Prompt, zero remote cancel and preserved draft', async () => {
    const mc = mockDriver();
    const markPromptSent = vi.fn();
    mc.driver.markPromptSent = markPromptSent;
    let cancelledFromBroadcast = 0;
    const h = await readyP3({
      driver: mc.driver,
      onBroadcast: (controller, msg) => {
        if (msg.type !== 'state/snapshot' || msg.state.turnState !== 'running' ||
            !msg.state.activeTurnId || cancelledFromBroadcast > 0) return;
        cancelledFromBroadcast += 1;
        // Running is committed while promptSent is still false; subscribers cancel synchronously.
        controller.cancel(msg.state.activeTurnId, 'cancel-during-running-commit');
      },
    });
    const prompt = h.controller.prompt({ operationId: 'op-running-commit-cancel', draftEpoch: 0 });
    await tick(20);
    const s = h.controller.snapshot().state;
    expect(cancelledFromBroadcast).toBe(1);
    expect(mc.baseline).toHaveBeenCalledTimes(1);
    expect(mc.reconcile).not.toHaveBeenCalled();
    // Cancel runs inside the running commit broadcast, before the marker segment: nothing SENT.
    expect(markPromptSent).not.toHaveBeenCalled();
    expect(h.client.promptRequests).toHaveLength(0);
    expect(h.client.cancelCalls).toEqual([]);
    expect(s.turnState).toBe('idle');
    expect(s.activeTurnId).toBeUndefined();
    expect(s.checkpoint).toBeUndefined();
    expect(s.items.filter(item => item.type === 'user')).toHaveLength(0);
    expect(s.draft.text).toBe('make changes');
    await prompt;

    // A normal next send still seals its baseline and reaches Prompt exactly once.
    setDraft(h.controller, 'normal follow-up');
    const sent = h.controller.prompt({ operationId: 'op-after-running-cancel', draftEpoch: s.draftEpoch });
    await vi.waitFor(() => expect(h.client.promptRequests).toHaveLength(1));
    expect(markPromptSent).toHaveBeenCalledTimes(1);
    expect(h.controller.snapshot().state.turnState).toBe('running');
    h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await sent;
    expect(h.controller.snapshot().state.turnState).toBe('idle');
    expect(h.client.cancelCalls).toEqual([]);
  });

  it('also zero-sends for a P1/P2 turn cancelled synchronously in its running-commit broadcast', async () => {
    let cancelledFromBroadcast = 0;
    const h = harness({
      onBroadcast: (controller, msg) => {
        if (msg.type !== 'state/snapshot' || msg.state.turnState !== 'running' ||
            !msg.state.activeTurnId || cancelledFromBroadcast > 0) return;
        cancelledFromBroadcast += 1;
        controller.cancel(msg.state.activeTurnId, 'cancel-plain-running-commit');
      },
    });
    await h.ready;
    setDraft(h.controller, 'plain turn');
    const before = h.controller.snapshot().state;
    const prompt = h.controller.prompt({ operationId: 'op-plain-running-cancel', draftEpoch: before.draftEpoch });
    await tick(20);
    const s = h.controller.snapshot().state;
    expect(cancelledFromBroadcast).toBe(1);
    expect(h.client.promptRequests).toHaveLength(0);
    expect(h.client.cancelCalls).toEqual([]);
    expect(s.turnState).toBe('idle');
    expect(s.activeTurnId).toBeUndefined();
    expect(s.items.filter(item => item.type === 'user')).toHaveLength(0);
    expect(s.draft.text).toBe('plain turn');
    await prompt;

    setDraft(h.controller, 'plain follow-up');
    const sent = h.controller.prompt({ operationId: 'op-plain-normal', draftEpoch: s.draftEpoch });
    expect(h.client.promptRequests).toHaveLength(1);
    h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await sent;
    expect(h.controller.snapshot().state.turnState).toBe('idle');
    expect(h.client.cancelCalls).toEqual([]);
  });
});
