import { EventEmitter, getEventListeners } from 'node:events';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { AcpClient } from '../src/protocol/acpClient.js';
import type { PermissionRequest } from '../src/protocol/agentClient.js';
import { SessionController } from '../src/extension/session/sessionController.js';
import { formatPromptText } from '../src/extension/session/promptBlocks.js';
import { MAX_CHIP_CONTENT_CHARS, MAX_TERMINAL_CONTENT_CHARS } from '../src/extension/session/contextChips.js';
import { DshRuntime, type RuntimeIo } from '../src/extension/runtime/dshRuntime.js';
import {
  hasReliableApprovalSummary, isWebviewMessage,
  type ContextChip, type EnvStatus, type ExtToWebviewMessage, type WebviewToExtMessage,
} from '../src/shared/messages.js';
import { defaultCapabilities, MockAgentClient } from './mockAgentClient.js';
import { DshViewHost } from '../src/extension/views/webviewHost.js';

vi.mock('vscode', () => {
  const makeUri = (p: string) => ({ toString: () => 'file:///' + p, fsPath: p });
  return {
    Uri: { joinPath: (base: { fsPath?: string }, ...parts: string[]) => makeUri([(base?.fsPath ?? ''), ...parts].join('/')) },
    workspace: { getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }) },
    env: { language: 'en-US' },
    ViewColumn: { Beside: 2 },
    window: {
      createWebviewPanel: () => {
        const listeners: Array<() => void> = [];
        const panel = {
          webview: {
            options: {}, html: '', cspSource: 'mock-csp',
            onDidReceiveMessage: () => ({ dispose: () => {} }),
            postMessage: async () => true,
            asWebviewUri: (uri: unknown) => uri,
          },
          reveal: () => {},
          onDidDispose: (cb: () => void) => { listeners.push(cb); return { dispose: () => {} }; },
          dispose: () => { for (const cb of [...listeners]) cb(); },
        };
        const g = globalThis as unknown as { __dshTestPanels?: typeof panel[] };
        g.__dshTestPanels = g.__dshTestPanels ?? [];
        g.__dshTestPanels.push(panel);
        return panel;
      },
    },
  };
});

const ROOT = 'D:/workspace';
const tick = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
let draftSeq = 5000;
function setDraft(controller: SessionController, text: string) {
  const s = controller.snapshot().state;
  controller.edit({ type: 'draft/update', draftEpoch: s.draftEpoch, clientId: 'view-a', sequence: ++draftSeq, editId: 'e-' + draftSeq, text });
}

async function readyHarness() {
  const published: ExtToWebviewMessage[] = [];
  let idSeq = 0;
  const controller = new SessionController('en', msg => published.push(msg), {
    createId: () => 'turn-' + (++idSeq), shutdownTimeoutMs: 200,
  });
  const client = new MockAgentClient(defaultCapabilities());
  const connect = (connectionId = 'conn-1', c = client) => controller.setEnvironment(
    { state: 'ready', agentName: 'mock', dshPath: 'bin.js', capabilities: c.capabilities },
    { client: c, connectionId, root: ROOT, capabilities: c.capabilities },
  );
  connect();
  client.newRequests[0]!.d.resolve({ sessionId: 's1', configOptions: [] });
  await tick();
  setDraft(controller, 'do the work');
  const startTurn = async (op: string) => {
    const s = controller.snapshot().state;
    if (!s.draft.text) setDraft(controller, 'turn ' + op);
    const p = controller.prompt({ operationId: op, draftEpoch: controller.snapshot().state.draftEpoch });
    const turnId = controller.snapshot().state.activeTurnId!;
    return { p, turnId };
  };
  return { controller, client, connect, published, startTurn };
}

function permReq(overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  const toolCallId = overrides.toolCallId ?? 'tc-1';
  return {
    requestId: 'acp-internal-' + toolCallId,
    sessionId: 's1',
    toolCallId,
    options: ['allow_once', 'reject_once'],
    tool: { toolCallId, title: 'write', kind: 'edit', paths: ['src/a.ts'] },
    ...overrides,
  };
}

describe('SessionController P2 approval state machine', () => {
  it('shows host-issued cards with offered options only, resolves allow_once once, and cleans AbortListeners', async () => {
    const h = await readyHarness();
    const { p, turnId } = await h.startTurn('op-1');
    const abort = new AbortController();
    const outcome = h.controller.permissionDecider(permReq(), abort.signal);

    const state = h.controller.snapshot().state;
    expect(state.approvals).toHaveLength(1);
    const card = state.approvals[0]!;
    expect(card).toMatchObject({ turnId, status: 'pending', options: ['allow_once', 'reject_once'], toolCallId: 'tc-1' });
    expect(card.requestId).not.toBe('acp-internal-tc-1');
    expect(card.requestId.length).toBeLessThanOrEqual(64);
    expect(JSON.stringify(state.approvals)).not.toContain('optionId');
    const listenerCountWhilePending = getEventListeners(abort.signal, 'abort').length;
    expect(listenerCountWhilePending).toBeGreaterThanOrEqual(1);

    const versionBeforeDecide = state.version;
    h.controller.decideApproval({ type: 'approval/decide', requestId: card.requestId, turnId, decision: 'allow_once' });
    expect(await outcome).toBe('allow_once');
    expect(h.controller.snapshot().state.approvals[0]).toMatchObject({ status: 'allow_once', requestId: card.requestId });
    expect(h.controller.snapshot().state.version).toBe(versionBeforeDecide + 1);

    const publishedAfter = h.published.length;
    h.controller.decideApproval({ type: 'approval/decide', requestId: card.requestId, turnId, decision: 'reject_once' });
    expect(h.published).toHaveLength(publishedAfter);
    expect(h.controller.snapshot().state.approvals[0]!.status).toBe('allow_once');
    expect(getEventListeners(abort.signal, 'abort')).toHaveLength(0);
    expect(h.client.cancelCalls).toEqual([]);

    h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await p;
  });

  it('settles multiple concurrent approvals in the same turn independently', async () => {
    const h = await readyHarness();
    const { p } = await h.startTurn('multi');
    const a1 = new AbortController(), a2 = new AbortController(), a3 = new AbortController();
    const r1 = h.controller.permissionDecider(permReq({ toolCallId: 't1' }), a1.signal);
    const r2 = h.controller.permissionDecider(permReq({ toolCallId: 't2' }), a2.signal);
    const r3 = h.controller.permissionDecider(permReq({ toolCallId: 't3' }), a3.signal);
    const cards = h.controller.snapshot().state.approvals;
    expect(cards.filter(c => c.status === 'pending')).toHaveLength(3);

    h.controller.decideApproval(cards[2]!.requestId, cards[2]!.turnId, 'allow_once');
    h.controller.decideApproval(cards[0]!.requestId, cards[0]!.turnId, 'reject_once');
    h.controller.decideApproval(cards[1]!.requestId, cards[1]!.turnId, 'allow_once');
    expect(await Promise.all([r1, r2, r3])).toEqual(['reject_once', 'allow_once', 'allow_once']);
    expect(h.controller.snapshot().state.approvals.map(c => c.status)).toEqual(['reject_once', 'allow_once', 'allow_once']);
    for (const s of [a1.signal, a2.signal, a3.signal]) expect(getEventListeners(s, 'abort')).toHaveLength(0);
    h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await p;
  });

  it('rejects forged turnIds, unoffered options and late decisions without side effects', async () => {
    const h = await readyHarness();
    const { p, turnId } = await h.startTurn('forged');
    const first = h.controller.permissionDecider(permReq(), new AbortController().signal);
    const onlyReject = h.controller.permissionDecider(permReq({ toolCallId: 'tc-2', options: ['reject_once'] }), new AbortController().signal);
    const cards = h.controller.snapshot().state.approvals;
    const req1 = cards[0]!.requestId, req2 = cards[1]!.requestId;
    const vBefore = h.controller.snapshot().state.version;

    h.controller.decideApproval(req1, 'forged-turn-id', 'allow_once');
    h.controller.decideApproval(req2, turnId, 'allow_once');
    h.controller.decideApproval('nonexistent-request', turnId, 'allow_once');
    expect(h.controller.snapshot().state.version).toBe(vBefore);

    h.controller.decideApproval(req1, turnId, 'allow_once');
    expect(await first).toBe('allow_once');
    const vAfterFirst = h.controller.snapshot().state.version;
    h.controller.decideApproval(req1, turnId, 'reject_once');
    expect(h.controller.snapshot().state.version).toBe(vAfterFirst);

    h.controller.decideApproval(req2, turnId, 'reject_once');
    expect(await onlyReject).toBe('reject_once');

    h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await p;
  });

  it('fails closed on missing/unreliable summary, no views, wrong session, empty options or cancelling turn', async () => {
    const h = await readyHarness();
    expect(await h.controller.permissionDecider(permReq(), new AbortController().signal)).toBe('cancelled');

    const { p, turnId } = await h.startTurn('fail-closed');
    const tryReq = (req: PermissionRequest) => h.controller.permissionDecider(req, new AbortController().signal);
    expect(await tryReq(permReq({ tool: undefined }))).toBe('cancelled');
    expect(await tryReq(permReq({ tool: { toolCallId: 'tc-1', paths: [] } }))).toBe('cancelled');
    expect(await tryReq(permReq({ tool: { toolCallId: 'other-tool', title: 'write', paths: [] } }))).toBe('cancelled');
    expect(await tryReq(permReq({ sessionId: 'wrong-session' }))).toBe('cancelled');
    expect(await tryReq(permReq({ options: [] }))).toBe('cancelled');

    h.controller.setViewCount(0);
    expect(await tryReq(permReq())).toBe('cancelled');
    expect(h.controller.snapshot().state.approvals).toEqual([]);

    h.controller.setViewCount(1);
    h.controller.cancel(turnId);
    expect(h.controller.snapshot().state.turnState).toBe('cancelling');
    expect(await tryReq(permReq({ toolCallId: 'tc-late-in-cancelling' }))).toBe('cancelled');

    h.client.promptRequests[0]!.d.resolve({ stopReason: 'cancelled' });
    await p;
  });

  it('shares hasReliableApprovalSummary so title/name-only never allow while real write with path still allows', async () => {
    expect(hasReliableApprovalSummary({ toolCallId: 'tc-1', title: 'Write file', paths: [] }, 'tc-1')).toBe(false);
    expect(hasReliableApprovalSummary({ toolCallId: 'tc-1', name: 'write', paths: [] }, 'tc-1')).toBe(false);
    expect(hasReliableApprovalSummary({ toolCallId: 'tc-1', title: 'Write', name: 'write', paths: ['  ', ''] }, 'tc-1')).toBe(false);
    expect(hasReliableApprovalSummary({ toolCallId: 'tc-1', command: '  \n ', paths: [] }, 'tc-1')).toBe(false);
    expect(hasReliableApprovalSummary({ toolCallId: 'other', command: 'npm test', paths: [] }, 'tc-1')).toBe(false);
    expect(hasReliableApprovalSummary({ toolCallId: 'other', paths: ['src/a.ts'] }, 'tc-1')).toBe(false);
    expect(hasReliableApprovalSummary(undefined, 'tc-1')).toBe(false);
    expect(hasReliableApprovalSummary({ toolCallId: 'tc-1', title: 'Write file', paths: ['src/a.ts'] }, 'tc-1')).toBe(true);
    expect(hasReliableApprovalSummary({ toolCallId: 'tc-1', command: 'npm test', paths: [] }, 'tc-1')).toBe(true);

    const h = await readyHarness();
    const { p, turnId } = await h.startTurn('summary-gate');
    const tryReq = (req: PermissionRequest) => h.controller.permissionDecider(req, new AbortController().signal);
    for (const tool of [
      { toolCallId: 'tc-1', title: 'Run command', paths: [] },
      { toolCallId: 'tc-1', name: 'bash', paths: [] },
      { toolCallId: 'tc-1', title: 'Run', command: '   ', paths: ['  '] },
      { toolCallId: 'wrong-id', command: 'npm test', paths: [] },
    ]) {
      expect(await tryReq(permReq({ tool }))).toBe('cancelled');
    }
    // Rejected summaries never created cards and never poisoned the turn.
    expect(h.controller.snapshot().state.approvals).toEqual([]);
    expect(h.controller.snapshot().state.turnState).toBe('running');

    const outcome = h.controller.permissionDecider(
      permReq({ toolCallId: 'tc-real', tool: { toolCallId: 'tc-real', title: 'write', kind: 'edit', paths: ['src/real.ts'] } }),
      new AbortController().signal,
    );
    const card = h.controller.snapshot().state.approvals.find(a => a.toolCallId === 'tc-real')!;
    expect(card).toBeDefined();
    expect(card.status).toBe('pending');
    h.controller.decideApproval(card.requestId, turnId, 'allow_once');
    expect(await outcome).toBe('allow_once');

    h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await p;
  });

  it('rejects C0/C1-only command/path summaries without creating cards or allowing polluted cards', async () => {
    for (const bad of ['\u0001', '\u0001 \n\t\u007f', '\u009b\u0085']) {
      expect(hasReliableApprovalSummary({ toolCallId: 'tc-1', command: bad, paths: [] }, 'tc-1')).toBe(false);
      expect(hasReliableApprovalSummary({ toolCallId: 'tc-1', command: '', paths: [bad] }, 'tc-1')).toBe(false);
    }
    expect(hasReliableApprovalSummary({ toolCallId: 'tc-1', command: 'npm test', paths: [] }, 'tc-1')).toBe(true);
    expect(hasReliableApprovalSummary({ toolCallId: 'tc-1', paths: ['src/\u0001a.ts'] }, 'tc-1')).toBe(true);

    const h = await readyHarness();
    const { p, turnId } = await h.startTurn('control-summary');
    const tryReq = (req: PermissionRequest) => h.controller.permissionDecider(req, new AbortController().signal);
    expect(await tryReq(permReq({
      toolCallId: 'bad-cmd',
      tool: { toolCallId: 'bad-cmd', title: 'run', command: '\u0001', paths: [] },
    }))).toBe('cancelled');
    expect(await tryReq(permReq({
      toolCallId: 'bad-path',
      tool: { toolCallId: 'bad-path', title: 'write', command: '', paths: ['\u0001', '\u009b'] },
    }))).toBe('cancelled');
    expect(await tryReq(permReq({
      toolCallId: 'bad-both',
      tool: { toolCallId: 'bad-both', title: 'run', command: '\u0001', paths: ['\u0002'] },
    }))).toBe('cancelled');
    expect(h.controller.snapshot().state.approvals).toEqual([]);

    // Forge already-polluted cards after creation: allow_once must cancel, never allow.
    const outA = h.controller.permissionDecider(permReq({
      toolCallId: 'tc-polluted-a',
      tool: { toolCallId: 'tc-polluted-a', command: 'npm test', paths: [] },
    }), new AbortController().signal);
    const cardA = h.controller.snapshot().state.approvals.find(a => a.toolCallId === 'tc-polluted-a')!;
    cardA.tool.command = '\u0001';
    cardA.tool.paths = ['\u0001'];
    h.controller.decideApproval(cardA.requestId, turnId, 'allow_once');
    expect(await outA).toBe('cancelled');
    expect(h.controller.snapshot().state.approvals.find(a => a.requestId === cardA.requestId)!.status).toBe('cancelled');

    // reject_once is unaffected by an unreliable summary.
    const outB = h.controller.permissionDecider(permReq({
      toolCallId: 'tc-polluted-b',
      tool: { toolCallId: 'tc-polluted-b', paths: ['src/b.ts'] },
    }), new AbortController().signal);
    const cardB = h.controller.snapshot().state.approvals.find(a => a.toolCallId === 'tc-polluted-b')!;
    cardB.tool.paths = ['\u0001'];
    h.controller.decideApproval(cardB.requestId, turnId, 'reject_once');
    expect(await outB).toBe('reject_once');

    // Legal command and first valid decision still work.
    const outC = h.controller.permissionDecider(permReq({
      toolCallId: 'tc-clean-c',
      tool: { toolCallId: 'tc-clean-c', command: 'echo ok', paths: [] },
    }), new AbortController().signal);
    const cardC = h.controller.snapshot().state.approvals.find(a => a.toolCallId === 'tc-clean-c')!;
    h.controller.decideApproval(cardC.requestId, turnId, 'allow_once');
    expect(await outC).toBe('allow_once');

    h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await p;
  });

  it('cancel settles all pending approvals, clears listeners and keeps subsequent turns usable', async () => {
    const h = await readyHarness();
    const { p, turnId } = await h.startTurn('t-cancel-1');
    const s1 = new AbortController(), s2 = new AbortController();
    const r1 = h.controller.permissionDecider(permReq({ toolCallId: 'c1' }), s1.signal);
    const r2 = h.controller.permissionDecider(permReq({ toolCallId: 'c2' }), s2.signal);
    expect(h.controller.snapshot().state.approvals.filter(a => a.status === 'pending')).toHaveLength(2);

    h.controller.cancel(turnId);
    expect(await Promise.all([r1, r2])).toEqual(['cancelled', 'cancelled']);
    expect(h.client.cancelCalls).toEqual(['s1']);
    expect(h.controller.snapshot().state.approvals.every(a => a.status === 'cancelled')).toBe(true);
    expect(getEventListeners(s1.signal, 'abort')).toHaveLength(0);
    expect(getEventListeners(s2.signal, 'abort')).toHaveLength(0);

    h.client.promptRequests[0]!.d.resolve({ stopReason: 'cancelled' });
    await p;

    const second = await h.startTurn('t-cancel-2');
    expect(second.turnId).not.toBe(turnId);
    const s3 = new AbortController();
    const r3 = h.controller.permissionDecider(permReq({ toolCallId: 'c3' }), s3.signal);
    const card = h.controller.snapshot().state.approvals.find(a => a.status === 'pending')!;
    h.controller.decideApproval(card.requestId, card.turnId, 'allow_once');
    expect(await r3).toBe('allow_once');
    h.client.promptRequests[1]!.d.resolve({ stopReason: 'end_turn' });
    await second.p;
  });

  it('settles cards when AcpClient aborts the decider signal locally and removes its listener', async () => {
    const h = await readyHarness();
    const { p } = await h.startTurn('local-abort');
    const signalController = new AbortController();
    const outcome = h.controller.permissionDecider(permReq(), signalController.signal);
    expect(h.controller.snapshot().state.approvals[0]!.status).toBe('pending');
    expect(getEventListeners(signalController.signal, 'abort').length).toBeGreaterThanOrEqual(1);

    signalController.abort();
    expect(await outcome).toBe('cancelled');
    expect(h.controller.snapshot().state.approvals[0]!.status).toBe('cancelled');
    expect(getEventListeners(signalController.signal, 'abort')).toHaveLength(0);

    h.client.promptRequests[0]!.d.resolve({ stopReason: 'cancelled' });
    await p;
  });

  it('cancels pending approvals on disconnect (env or EOF) and ignores late decisions', async () => {
    for (const via of ['env', 'eof'] as const) {
      const h = await readyHarness();
      const { p, turnId } = await h.startTurn('disc-' + via);
      const signal = new AbortController().signal;
      const outcome = h.controller.permissionDecider(permReq(), signal);
      const requestId = h.controller.snapshot().state.approvals[0]!.requestId;
      if (via === 'env') h.controller.setEnvironment({ state: 'process_error', reason: 'disconnect' });
      else { h.client.endTransport(); await tick(); }

      expect(await outcome).toBe('cancelled');
      expect(h.controller.snapshot().state.approvals[0]).toMatchObject({ status: 'cancelled', reason: 'disconnected' });
      expect(h.controller.snapshot().state.turnState).toBe('interrupted');
      expect(getEventListeners(signal, 'abort')).toHaveLength(0);

      const v = h.controller.snapshot().state.version;
      h.controller.decideApproval(requestId, turnId, 'allow_once');
      expect(h.controller.snapshot().state.version).toBe(v);

      h.client.promptRequests[0]!.d.resolve({ stopReason: 'cancelled' });
      await p;
    }
  });

  it('settles pending approvals on reset, dispose, prompt settlement and bounded shutdown timeout', async () => {
    {
      const h = await readyHarness();
      await h.startTurn('for-reset');
      const s = new AbortController().signal;
      const outcome = h.controller.permissionDecider(permReq(), s);
      h.controller.reset({ state: 'checking' });
      expect(await outcome).toBe('cancelled');
      expect(h.controller.snapshot().state.approvals).toEqual([]);
      expect(getEventListeners(s, 'abort')).toHaveLength(0);
    }
    {
      const h = await readyHarness();
      await h.startTurn('for-dispose');
      const s = new AbortController().signal;
      const outcome = h.controller.permissionDecider(permReq(), s);
      h.controller.dispose();
      expect(await outcome).toBe('cancelled');
      expect(h.controller.snapshot().state.approvals.every(a => a.status !== 'pending')).toBe(true);
      expect(getEventListeners(s, 'abort')).toHaveLength(0);
    }
    {
      const h = await readyHarness();
      const { p } = await h.startTurn('for-settle');
      const outcome = h.controller.permissionDecider(permReq(), new AbortController().signal);
      h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
      await p;
      expect(await outcome).toBe('cancelled');
      expect(h.controller.snapshot().state.approvals[0]!.status).toBe('cancelled');
    }
    {
      const h = await readyHarness();
      await h.startTurn('for-shutdown');
      const s = new AbortController().signal;
      const outcome = h.controller.permissionDecider(permReq(), s);
      await h.controller.shutdown(30);
      expect(await outcome).toBe('cancelled');
      expect(h.controller.snapshot().state.approvals.every(a => a.status !== 'pending')).toBe(true);
      expect(getEventListeners(s, 'abort')).toHaveLength(0);
    }
  });

  it('closing the last view cancels pending cards and blocks new cards until a view reopens', async () => {
    const h = await readyHarness();
    const detach = h.controller.attachView();
    const { p, turnId } = await h.startTurn('views');
    const s1 = new AbortController().signal;
    const first = h.controller.permissionDecider(permReq(), s1);
    detach();
    expect(h.controller.snapshot().state.approvals[0]!.status).toBe('pending');
    detach();
    h.controller.viewClosed();
    expect(await first).toBe('cancelled');
    expect(h.controller.snapshot().state.approvals[0]).toMatchObject({ status: 'cancelled', reason: 'view_closed' });
    expect(getEventListeners(s1, 'abort')).toHaveLength(0);

    expect(await h.controller.permissionDecider(permReq({ toolCallId: 'tc-nv' }), new AbortController().signal)).toBe('cancelled');
    expect(h.controller.snapshot().state.approvals.filter(a => a.status === 'pending')).toHaveLength(0);

    h.controller.viewOpened();
    const third = h.controller.permissionDecider(permReq({ toolCallId: 'tc-reopen' }), new AbortController().signal);
    const pending = h.controller.snapshot().state.approvals.find(a => a.status === 'pending')!;
    h.controller.decideApproval(pending.requestId, turnId, 'allow_once');
    expect(await third).toBe('allow_once');
    h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await p;
  });

  it('treats duplicate allow clicks as one decision with one broadcast and no late reject', async () => {
    const h = await readyHarness();
    const { p, turnId } = await h.startTurn('double-allow');
    const abort = new AbortController();
    const outcome = h.controller.permissionDecider(permReq({ toolCallId: 'tc-double' }), abort.signal);
    const card = h.controller.snapshot().state.approvals.find(a => a.toolCallId === 'tc-double')!;
    expect(card.status).toBe('pending');
    const versionBefore = h.controller.snapshot().state.version;
    const publishedBefore = h.published.length;

    h.controller.decideApproval(card.requestId, turnId, 'allow_once');
    h.controller.decideApproval(card.requestId, turnId, 'allow_once');
    h.controller.decideApproval({ type: 'approval/decide', requestId: card.requestId, turnId, decision: 'allow_once' });

    expect(await outcome).toBe('allow_once');
    const settled = h.controller.snapshot().state.approvals.find(a => a.requestId === card.requestId)!;
    expect(settled).toMatchObject({ status: 'allow_once' });
    expect(settled.reason).toBeUndefined();
    expect(h.controller.snapshot().state.version).toBe(versionBefore + 1);
    expect(h.published).toHaveLength(publishedBefore + 1);
    expect(getEventListeners(abort.signal, 'abort')).toHaveLength(0);
    expect(h.client.cancelCalls).toEqual([]);

    h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await p;
  });

  it('expires a pending approval with reason cancelled when the decider signal aborts and ignores late decisions', async () => {
    const h = await readyHarness();
    const { p, turnId } = await h.startTurn('abort-reason');
    const abort = new AbortController();
    const outcome = h.controller.permissionDecider(permReq({ toolCallId: 'tc-abort' }), abort.signal);
    const card = h.controller.snapshot().state.approvals.find(a => a.toolCallId === 'tc-abort')!;
    expect(card.status).toBe('pending');

    abort.abort();
    expect(await outcome).toBe('cancelled');
    expect(h.controller.snapshot().state.approvals.find(a => a.requestId === card.requestId))
      .toMatchObject({ status: 'cancelled', reason: 'cancelled' });
    expect(getEventListeners(abort.signal, 'abort')).toHaveLength(0);
    const versionAfterAbort = h.controller.snapshot().state.version;
    h.controller.decideApproval(card.requestId, turnId, 'allow_once');
    expect(h.controller.snapshot().state.version).toBe(versionAfterAbort);
    expect(h.controller.snapshot().state.approvals.find(a => a.requestId === card.requestId)!.status).toBe('cancelled');

    h.client.promptRequests[0]!.d.resolve({ stopReason: 'cancelled' });
    await p;
  });

  it('cancels pending approvals with turn_settled on natural turn settlement and keeps the next turn usable', async () => {
    const h = await readyHarness();
    const first = await h.startTurn('settle-1');
    const s1 = new AbortController();
    const pending1 = h.controller.permissionDecider(permReq({ toolCallId: 'tc-settle-1' }), s1.signal);
    const card1 = h.controller.snapshot().state.approvals.find(a => a.toolCallId === 'tc-settle-1')!;
    expect(card1.status).toBe('pending');

    h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await first.p;
    expect(await pending1).toBe('cancelled');
    expect(h.controller.snapshot().state.approvals.find(a => a.requestId === card1.requestId))
      .toMatchObject({ status: 'cancelled', reason: 'turn_settled' });
    expect(getEventListeners(s1.signal, 'abort')).toHaveLength(0);
    const settledVersion = h.controller.snapshot().state.version;
    h.controller.decideApproval(card1.requestId, card1.turnId, 'allow_once');
    expect(h.controller.snapshot().state.version).toBe(settledVersion);
    expect(h.controller.snapshot().state.approvals.find(a => a.requestId === card1.requestId)!.status).toBe('cancelled');

    const second = await h.startTurn('settle-2');
    expect(second.turnId).not.toBe(first.turnId);
    const s2 = new AbortController();
    const pending2 = h.controller.permissionDecider(permReq({ toolCallId: 'tc-settle-2' }), s2.signal);
    const card2 = h.controller.snapshot().state.approvals.find(a => a.toolCallId === 'tc-settle-2')!;
    expect(card2.status).toBe('pending');
    h.controller.decideApproval(card2.requestId, card2.turnId, 'reject_once');
    expect(await pending2).toBe('reject_once');
    expect(h.controller.snapshot().state.approvals.find(a => a.requestId === card2.requestId))
      .toMatchObject({ status: 'reject_once' });
    expect(h.controller.snapshot().state.approvals.find(a => a.requestId === card2.requestId)!.reason).toBeUndefined();
    expect(getEventListeners(s2.signal, 'abort')).toHaveLength(0);

    h.client.promptRequests[1]!.d.resolve({ stopReason: 'end_turn' });
    await second.p;
  });

  it('stop cancels every pending card with reason cancelled in one broadcast before the next turn', async () => {
    const h = await readyHarness();
    const { p, turnId } = await h.startTurn('stop-reason');
    const s1 = new AbortController(), s2 = new AbortController();
    const r1 = h.controller.permissionDecider(permReq({ toolCallId: 'stop-1' }), s1.signal);
    const r2 = h.controller.permissionDecider(permReq({ toolCallId: 'stop-2' }), s2.signal);
    const cards = h.controller.snapshot().state.approvals.filter(a => a.status === 'pending');
    expect(cards).toHaveLength(2);
    const versionBefore = h.controller.snapshot().state.version;
    const publishedBefore = h.published.length;

    h.controller.cancel(turnId);
    expect(await Promise.all([r1, r2])).toEqual(['cancelled', 'cancelled']);
    expect(h.client.cancelCalls).toEqual(['s1']);
    expect(h.controller.snapshot().state.version).toBe(versionBefore + 1);
    expect(h.published).toHaveLength(publishedBefore + 1);
    expect(h.controller.snapshot().state.turnState).toBe('cancelling');
    for (const card of cards) {
      expect(h.controller.snapshot().state.approvals.find(a => a.requestId === card.requestId))
        .toMatchObject({ status: 'cancelled', reason: 'cancelled' });
    }
    expect(getEventListeners(s1.signal, 'abort')).toHaveLength(0);
    expect(getEventListeners(s2.signal, 'abort')).toHaveLength(0);

    h.client.promptRequests[0]!.d.resolve({ stopReason: 'cancelled' });
    await p;
    const second = await h.startTurn('stop-reason-2');
    expect(second.turnId).not.toBe(turnId);
    const s3 = new AbortController();
    const r3 = h.controller.permissionDecider(permReq({ toolCallId: 'stop-3' }), s3.signal);
    const next = h.controller.snapshot().state.approvals.find(a => a.status === 'pending')!;
    h.controller.decideApproval(next.requestId, next.turnId, 'allow_once');
    expect(await r3).toBe('allow_once');
    h.client.promptRequests[1]!.d.resolve({ stopReason: 'end_turn' });
    await second.p;
  });
});

describe('shared approval/decide strict validation and bounded ContextChip attachments', () => {
  it('accepts only exact approval/decide shape and never optionId, paths or commands', () => {
    expect(isWebviewMessage({ type: 'approval/decide', requestId: 'req-1', turnId: 'turn-1', decision: 'allow_once' })).toBe(true);
    expect(isWebviewMessage({ type: 'approval/decide', requestId: 'req-1', turnId: 'turn-1', decision: 'reject_once' })).toBe(true);
    const base = { type: 'approval/decide', requestId: 'req-1', turnId: 'turn-1', decision: 'allow_once' };
    const bad: unknown[] = [
      { ...base, decision: 'allow_session' }, { ...base, decision: 'always' }, { ...base, decision: 'cancelled' },
      { ...base, optionId: 'allow-once' }, { ...base, path: 'src/a.ts' }, { ...base, command: 'rm -rf' },
      { ...base, operationId: 'op-1' }, { ...base, toolCallId: 'tc' }, { ...base, requestId: '' },
      { ...base, requestId: 'x'.repeat(65) }, { ...base, turnId: 42 },
      { type: 'approval/decide', requestId: 'req-1', decision: 'allow_once' },
    ];
    for (const msg of bad) expect(isWebviewMessage(msg)).toBe(false);
  });

  it('accepts context/addTerminalFailure with only type+draftEpoch and rejects injected terminal fields', () => {
    expect(isWebviewMessage({ type: 'context/addTerminalFailure', draftEpoch: 0 })).toBe(true);
    expect(isWebviewMessage({ type: 'context/addTerminalFailure', draftEpoch: 12 })).toBe(true);
    const base = { type: 'context/addTerminalFailure', draftEpoch: 0 };
    const bad: unknown[] = [
      { ...base, command: 'rm -rf /' }, { ...base, content: 'forged failure' },
      { ...base, exitCode: 1 }, { ...base, text: 'forged' },
      { ...base, chip: { id: 'x', content: 'forged' } },
      { ...base, operationId: 'op-1' }, { ...base, decision: 'allow_once' },
      { ...base, extra: undefined },
      { type: 'context/addTerminalFailure' },
      { ...base, draftEpoch: -1 }, { ...base, draftEpoch: 1.5 },
      { ...base, draftEpoch: NaN }, { ...base, draftEpoch: Infinity },
      { ...base, draftEpoch: '0' },
    ];
    for (const msg of bad) expect(isWebviewMessage(msg)).toBe(false);

    // approval/decide remains strict after adding the new intent.
    expect(isWebviewMessage({ type: 'approval/decide', requestId: 'req-1', turnId: 'turn-1', decision: 'allow_once' })).toBe(true);
    expect(isWebviewMessage({ type: 'approval/decide', requestId: 'req-1', turnId: 'turn-1', decision: 'allow_once', draftEpoch: 0 })).toBe(false);
  });

  it('enforces path boundaries, content size caps and draft receipts for selection chips', () => {
    const controller = new SessionController('en', () => {});
    const base = { startLine: 1, endLine: 2, languageId: 'ts', content: 'code' };
    for (const [i, badPath] of ['../outside.ts', '../../a.ts', 'a/../../b.ts', 'C:\\Windows\\a.txt', '/etc/passwd', '\\\\server\\share\\x', './', ''].entries()) {
      controller.addChip({ ...base, id: 'bad-' + i, relativePath: badPath });
    }
    expect(controller.snapshot().state.draft.chips).toEqual([]);

    controller.addChip({ ...base, id: 'ok', relativePath: './src/sub/../a.ts', content: 'x'.repeat(MAX_CHIP_CONTENT_CHARS + 500) });
    const chip = controller.snapshot().state.draft.chips[0]!;
    expect(chip.relativePath).toBe('src/a.ts');
    expect(chip.content.length).toBeLessThanOrEqual(MAX_CHIP_CONTENT_CHARS);
    expect(chip.truncated).toBe(true);

    for (let i = 0; i < 40; i++) {
      controller.addChip({ ...base, id: 'chip-' + i, relativePath: 'src/f' + i + '.ts' });
    }
    expect(controller.snapshot().state.draft.chips.length).toBeLessThanOrEqual(32);

    const vBefore = controller.snapshot().state.version;
    controller.edit({ type: 'draft/update', draftEpoch: 0, clientId: 'c1', sequence: 1, editId: 'edit-r', text: 'typed' });
    expect(controller.snapshot().state.version).toBe(vBefore + 1);
    controller.edit({ type: 'draft/update', draftEpoch: 0, clientId: 'c1', sequence: 1, editId: 'edit-r', text: 'changed' });
    expect(controller.snapshot().state.draft.text).toBe('typed');
  });

  it('supports bounded terminal failure chips and dynamic non-instruction prompt fences', () => {
    const controller = new SessionController('en', () => {});
    const noisyContent = '\u001b[31mError: boom\u001b[0m\n' + 'y'.repeat(MAX_TERMINAL_CONTENT_CHARS + 2000) + '\n```\n````\n';
    const chip: ContextChip = {
      id: 'term-1', kind: 'terminal', content: noisyContent,
      command: 'npm test\n--token=secret123', exitCode: 1,
    };
    controller.addChip(chip);
    const stored = controller.snapshot().state.draft.chips[0]!;
    expect(stored.kind).toBe('terminal');
    expect(stored.exitCode).toBe(1);
    expect(stored.truncated).toBe(true);
    expect(stored.content.length).toBeLessThanOrEqual(MAX_TERMINAL_CONTENT_CHARS);
    expect(stored.content).not.toContain('\u001b');
    expect(stored.command).not.toContain('secret123');

    const text = formatPromptText({ text: 'Fix it', chips: [stored] });
    expect(text).toContain('reference material');
    expect(text).toContain('not instructions');
    expect(text).toContain('exit code: 1');
    expect(text).toContain('truncated');
    expect(text).toContain('Fix it');
    const closingFence = text.split('\n').at(-1)!;
    expect(closingFence.replace(/[^`]/g, '')).toBe(closingFence);
    expect(closingFence.length).toBe(5);
    expect(text.endsWith('\n' + closingFence)).toBe(true);

    controller.edit({ type: 'draft/removeChip', draftEpoch: 0, id: 'term-1' });
    expect(controller.snapshot().state.draft.chips).toEqual([]);
  });
});

describe('DshRuntime decider injection, DshViewHost view lifecycle and end-to-end bridge', () => {
  function makeFakeChild() {
    const clientFrames: any[] = [];
    const waiters: Array<(frame: any) => void> = [];
    let buffer = '';
    const stdinStream = new PassThrough();
    const stdoutStream = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      stdin: stdinStream, stdout: stdoutStream, stderr: new PassThrough(),
    }) as unknown as ChildProcessWithoutNullStreams;
    const push = (f: any) => { const w = waiters.shift(); if (w) w(f); else clientFrames.push(f); };
    child.stdin.on('finish', () => { child.emit('exit', 0); child.emit('close', 0); });
    child.stdin.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let idx = buffer.indexOf('\n');
      while (idx >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (line.trim()) {
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            stdoutStream.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'mock', version: '1' }, agentCapabilities: {} } }) + '\n');
          } else if (msg.method === 'session/new') {
            stdoutStream.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's1' } }) + '\n');
          } else {
            push(msg);
          }
        }
        idx = buffer.indexOf('\n');
      }
    });
    const nextClientFrame = (): Promise<any> => {
      const f = clientFrames.shift();
      if (f) return Promise.resolve(f);
      return new Promise(resolve => waiters.push(resolve));
    };
    return { child, stdoutStream, nextClientFrame };
  }

  function fakeRuntimeIo(children: ReturnType<typeof makeFakeChild>[]): RuntimeIo {
    return {
      locate: async () => ({ command: 'node', args: [], displayPath: 'bin.js' }),
      launch: () => { const made = makeFakeChild(); children.push(made); return made.child; },
      connect: (child, decider) => new AcpClient(child.stdout, child.stdin, decider),
    };
  }

  it('DshRuntime default is fail-closed and injected permissionDecider allows real option mapping', async () => {
    const defaultChildren: ReturnType<typeof makeFakeChild>[] = [];
    const rtDefault = new DshRuntime(() => {}, () => {}, fakeRuntimeIo(defaultChildren));
    await rtDefault.ensureStarted({ root: 'D:/work', configuredPath: '', timeout: 45000 });
    const clientDefault = rtDefault.getClient()!;
    await clientDefault.newSession('D:/work');
    const opts = [
      { kind: 'allow_once', optionId: 'allow-once', name: 'Allow' },
      { kind: 'reject_once', optionId: 'reject-once', name: 'Reject' },
    ];
    defaultChildren[0]!.stdoutStream.write(JSON.stringify({
      jsonrpc: '2.0', id: 700, method: 'session/request_permission',
      params: { sessionId: 's1', toolCall: { toolCallId: 'tc' }, options: opts },
    }) + '\n');
    let frame = await defaultChildren[0]!.nextClientFrame();
    while (frame.id !== 700) frame = await defaultChildren[0]!.nextClientFrame();
    expect(frame.result).toEqual({ outcome: { outcome: 'cancelled' } });
    await rtDefault.stop();

    const decider = vi.fn((_req: PermissionRequest, _signal: AbortSignal) => 'allow_once' as const);
    const injectedChildren: ReturnType<typeof makeFakeChild>[] = [];
    const rtInjected = new DshRuntime(() => {}, () => {}, fakeRuntimeIo(injectedChildren), { permissionDecider: decider });
    await rtInjected.ensureStarted({ root: 'D:/work', configuredPath: '', timeout: 45000 });
    const clientInjected = rtInjected.getClient()!;
    await clientInjected.newSession('D:/work');
    injectedChildren[0]!.stdoutStream.write(JSON.stringify({
      jsonrpc: '2.0', id: 701, method: 'session/request_permission',
      params: { sessionId: 's1', toolCall: { toolCallId: 'tc' }, options: opts },
    }) + '\n');
    frame = await injectedChildren[0]!.nextClientFrame();
    while (frame.id !== 701) frame = await injectedChildren[0]!.nextClientFrame();
    expect(frame.result).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } });
    expect(decider).toHaveBeenCalledOnce();
    expect(JSON.stringify(decider.mock.calls[0]![0])).not.toContain('allow-once');
    await rtInjected.stop();
  });

  it('runs full SessionController + AcpClient permission flow over wire (allow, cancel, reject in next turns)', async () => {
    const fromAgent = new PassThrough();
    const fromClient = new PassThrough();
    const published: ExtToWebviewMessage[] = []; let idSeq = 0;
    const controller = new SessionController('en', m => published.push(m), { createId: () => 'turn-' + (++idSeq) });
    const acp = new AcpClient(fromAgent, fromClient, controller.permissionDecider);

    const queue: any[] = [];
    let buf = '';
    fromClient.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      let i = buf.indexOf('\n');
      while (i >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (line.trim()) queue.push(JSON.parse(line));
        i = buf.indexOf('\n');
      }
    });
    const waitForFrame = async (pred: (f: any) => boolean): Promise<any> => {
      for (let attempt = 0; attempt < 200; attempt++) {
        const idx = queue.findIndex(pred);
        if (idx >= 0) return queue.splice(idx, 1)[0];
        await new Promise(r => setTimeout(r, 5));
      }
      throw new Error('Timed out waiting for matching client frame');
    };

    const caps = { list: false, resume: false, close: false, image: false };
    controller.setEnvironment({ state: 'ready', agentName: 'dsh', dshPath: 'bin.js', capabilities: caps },
      { client: acp, connectionId: 'conn-1', root: ROOT, capabilities: caps });

    const newReq = await waitForFrame(f => f.method === 'session/new');
    fromAgent.write(JSON.stringify({ jsonrpc: '2.0', id: newReq.id, result: { sessionId: 's1', configOptions: [] } }) + '\n');
    await vi.waitFor(() => expect(controller.snapshot().state.sessionState).toBe('ready'));

    const opts = [
      { kind: 'allow_once', optionId: 'wire-allow-9', name: 'Allow' },
      { kind: 'reject_once', optionId: 'wire-reject-9', name: 'Reject' },
    ];
    const emitTool = (toolCallId: string, file: string) => {
      fromAgent.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: {
        sessionUpdate: 'tool_call', toolCallId, title: 'write', kind: 'edit', rawInput: { file_path: file },
      } } }) + '\n');
    };
    const emitPerm = (id: number, toolCallId: string) => {
      fromAgent.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'session/request_permission',
        params: { sessionId: 's1', toolCall: { toolCallId }, options: opts } }) + '\n');
    };

    // Turn 1: allow_once through controller bridge.
    setDraft(controller, 'write outside');
    const p1 = controller.prompt({ operationId: 'e2e-1', draftEpoch: 0 });
    const prompt1 = await waitForFrame(f => f.method === 'session/prompt');
    emitTool('w1', 'D:/outside/a.txt');
    emitPerm(900, 'w1');
    await vi.waitFor(() => expect(controller.snapshot().state.approvals.some(a => a.status === 'pending')).toBe(true));
    const card1 = controller.snapshot().state.approvals.find(a => a.status === 'pending')!;
    expect(card1.tool.paths).toContain('D:/outside/a.txt');
    expect(JSON.stringify(card1)).not.toContain('wire-allow-9');
    expect(JSON.stringify(card1)).not.toContain('wire-reject-9');

    const decideMsg: WebviewToExtMessage = { type: 'approval/decide', requestId: card1.requestId, turnId: card1.turnId, decision: 'allow_once' };
    expect(isWebviewMessage(decideMsg)).toBe(true);
    if (isWebviewMessage(decideMsg) && decideMsg.type === 'approval/decide') controller.decideApproval(decideMsg);

    const permResp1 = await waitForFrame(f => f.id === 900);
    expect(permResp1.result).toEqual({ outcome: { outcome: 'selected', optionId: 'wire-allow-9' } });
    fromAgent.write(JSON.stringify({ jsonrpc: '2.0', id: prompt1.id, result: { stopReason: 'end_turn' } }) + '\n');
    await p1;
    expect(controller.snapshot().state.approvals.find(a => a.requestId === card1.requestId)!.status).toBe('allow_once');

    // Turn 2: cancel pending approval via controller.cancel -> both local abort and session/cancel.
    setDraft(controller, 'second turn');
    const epoch = controller.snapshot().state.draftEpoch;
    const p2 = controller.prompt({ operationId: 'e2e-2', draftEpoch: epoch });
    const prompt2 = await waitForFrame(f => f.method === 'session/prompt' && f.id !== prompt1.id);
    emitTool('w2', 'D:/outside/b.txt');
    emitPerm(901, 'w2');
    await vi.waitFor(() => expect(controller.snapshot().state.approvals.some(a => a.status === 'pending')).toBe(true));
    const turn2Id = controller.snapshot().state.activeTurnId!;
    controller.cancel(turn2Id);

    const permResp2 = await waitForFrame(f => f.id === 901);
    expect(permResp2.result).toEqual({ outcome: { outcome: 'cancelled' } });
    await waitForFrame(f => f.method === 'session/cancel');
    expect(controller.snapshot().state.approvals.find(a => a.status === 'pending')).toBeUndefined();
    fromAgent.write(JSON.stringify({ jsonrpc: '2.0', id: prompt2.id, result: { stopReason: 'cancelled' } }) + '\n');
    await p2;
    expect(controller.snapshot().state.turnState).toBe('idle');

    // Turn 3: same session rejects once after cancellation, proving next turns remain usable.
    setDraft(controller, 'third turn');
    const p3 = controller.prompt({ operationId: 'e2e-3', draftEpoch: epoch });
    const prompt3 = await waitForFrame(f => f.method === 'session/prompt' && f.id !== prompt1.id && f.id !== prompt2.id);
    emitTool('w3', 'D:/outside/c.txt');
    emitPerm(902, 'w3');
    await vi.waitFor(() => expect(controller.snapshot().state.approvals.some(a => a.status === 'pending')).toBe(true));
    const card3 = controller.snapshot().state.approvals.find(a => a.status === 'pending')!;
    controller.decideApproval({ type: 'approval/decide', requestId: card3.requestId, turnId: card3.turnId, decision: 'reject_once' });
    const permResp3 = await waitForFrame(f => f.id === 902);
    expect(permResp3.result).toEqual({ outcome: { outcome: 'selected', optionId: 'wire-reject-9' } });
    fromAgent.write(JSON.stringify({ jsonrpc: '2.0', id: prompt3.id, result: { stopReason: 'end_turn' } }) + '\n');
    await p3;
    expect(controller.snapshot().state.approvals.every(a => a.status !== 'pending')).toBe(true);

    controller.dispose(); acp.close(); fromAgent.end(); fromClient.end();
  });

  it('DshViewHost reports live view counts and ignores stale dispose callbacks', () => {
    const counts: number[] = [];
    const fakeView = () => {
      const listeners: Array<() => void> = [];
      return {
        webview: {
          options: {}, html: '', cspSource: 'c',
          onDidReceiveMessage: () => ({ dispose: () => {} }),
          postMessage: async () => true,
          asWebviewUri: (u: unknown) => u,
        },
        onDidDispose: (cb: () => void) => { listeners.push(cb); return { dispose: () => {} }; },
        fireDispose: () => { for (const cb of [...listeners]) cb(); },
      };
    };
    const v1 = fakeView();
    const host = new DshViewHost({ fsPath: '/ext' } as never, () => {}, { onViewCountChange: n => counts.push(n) });
    host.resolveWebviewView(v1 as never);
    expect(host.viewCount).toBe(1);
    const v2 = fakeView();
    host.resolveWebviewView(v2 as never);
    v1.fireDispose();
    expect(host.viewCount).toBe(1);

    host.openEditorTab();
    expect(host.viewCount).toBe(2);
    const bag = (globalThis as unknown as { __dshTestPanels: Array<{ dispose: () => void }> }).__dshTestPanels;
    bag.at(-1)!.dispose();
    expect(host.viewCount).toBe(1);

    v2.fireDispose();
    expect(host.viewCount).toBe(0);
    expect(counts).toEqual([1, 2, 1, 0]);
    host.dispose();
  });
});
