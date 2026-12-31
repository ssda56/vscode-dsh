import { describe, expect, it } from 'vitest';
import type { CheckpointTurnDriver } from '../src/extension/checkpoint/service.js';
import type { SessionHistoryPort } from '../src/extension/history/ports.js';
import type {
  HistoryItem, HistoryLoadResult, HistoryTurn, HistoryTurnOutcome,
} from '../src/extension/history/historyTypes.js';
import { SessionController } from '../src/extension/session/sessionController.js';
import type { ContextChip, EnvStatus } from '../src/shared/messages.js';
import { deferred, MockAgentClient, type Deferred } from './mockAgentClient.js';

const ROOT = 'D:/workspace';
const ISO = '2025-01-01T00:00:00.000Z';
const tick = async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve(); };
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

class RecordingHistory implements SessionHistoryPort {
  enabled = true;
  readonly opens: string[] = [];
  readonly records: HistoryTurn[] = [];
  readonly loadCalls: string[] = [];
  readonly loadResults = new Map<string, HistoryLoadResult>();
  loadDeferred?: Deferred<HistoryLoadResult>;
  pruneCalls = 0;
  describeCalls = 0;
  async openSession(id: string) { this.opens.push(id); }
  async recordTurn(turn: HistoryTurn) { this.records.push(JSON.parse(JSON.stringify(turn)) as HistoryTurn); }
  load(id: string): Promise<HistoryLoadResult> {
    this.loadCalls.push(id);
    if (this.loadDeferred) return this.loadDeferred.promise;
    return Promise.resolve(this.loadResults.get(id) ?? { status: 'none' });
  }
  async describe() { this.describeCalls += 1; return []; }
  async clearWorkspace() { return { status: 'cleared' as const, deletedSessions: 0, deletedTurns: 0 }; }
  async prune() { this.pruneCalls += 1; }
}

function readyEnv(client: MockAgentClient): EnvStatus {
  return { state: 'ready', agentName: 'mock', dshPath: 'bin.js', capabilities: client.capabilities };
}

let idSeq = 0;
let editSeq = 0;
let clock = 1_700_000_000_000;
function harness(port: RecordingHistory, options: { checkpoint?: CheckpointTurnDriver } = {}) {
  const logs: string[] = [];
  const client = new MockAgentClient();
  const controller = new SessionController('en', () => {}, {
    history: port, now: () => clock, historyDebounceMs: 10,
    createId: () => `turn-${++idSeq}`, log: line => logs.push(line),
    ...(options.checkpoint ? { checkpoint: options.checkpoint } : {}),
  });
  controller.setEnvironment(readyEnv(client), {
    client, connectionId: 'conn-1', root: ROOT, capabilities: client.capabilities,
  });
  return { controller, client, logs };
}

async function readySession(port: RecordingHistory, options: { checkpoint?: CheckpointTurnDriver } = {}) {
  const h = harness(port, options);
  expect(h.client.newRequests).toHaveLength(1);
  h.client.newRequests[0]!.d.resolve({ sessionId: 's1', configOptions: [] });
  await tick();
  expect(h.controller.snapshot().state.sessionState).toBe('ready');
  return h;
}

function setDraft(controller: SessionController, text: string, chips: ContextChip[] = []): void {
  for (const chip of chips) controller.addChip(chip);
  const state = controller.snapshot().state;
  controller.edit({
    type: 'draft/update', draftEpoch: state.draftEpoch, clientId: 'view', sequence: ++editSeq,
    editId: `edit-${editSeq}`, text,
  });
}

function madeTurn(turnId: string, outcome: HistoryTurnOutcome, items: HistoryItem[]): HistoryTurn {
  return { schemaVersion: 1, turnId, startedAt: ISO, updatedAt: ISO, outcome, thoughtOmitted: true, items };
}

async function reconnect(port: RecordingHistory, history: HistoryLoadResult) {
  port.loadResults.set('s1', history);
  const h = await readySession(port);
  h.client.endTransport();
  await tick();
  expect(h.controller.snapshot().state.sessionState).toBe('resume_available');
  const second = new MockAgentClient();
  h.controller.setEnvironment(readyEnv(second), {
    client: second, connectionId: 'conn-2', root: ROOT, capabilities: second.capabilities,
  });
  expect(second.newRequests).toHaveLength(0);
  return { controller: h.controller, client: second, logs: h.logs, port };
}

describe('P4 local history recording', () => {
  it('records only authenticated projection points: dispatch, adopted updates, forced tool flushes and final settlement', async () => {
    clock = 1_700_000_000_000;
    const port = new RecordingHistory();
    const h = await readySession(port);
    await tick();
    expect(port.opens).toEqual(['s1']);
    expect(port.records).toEqual([]);
    expect(port.pruneCalls).toBe(1);

    setDraft(h.controller, 'hello history', [{
      id: 'chip-1', relativePath: 'src/a.ts', startLine: 3, endLine: 9, languageId: 'typescript',
      content: 'SECRET_CHIP_CONTENT', cwd: 'C:/SECRET_CWD',
    }]);
    h.controller.setLocale('zh-CN');
    h.controller.setLocale('en');
    h.controller.attachView();
    await wait(30);
    expect(port.records).toEqual([]);
    expect(port.opens).toEqual(['s1']);

    const epoch = h.controller.snapshot().state.draftEpoch;
    const prompt = h.controller.prompt({ operationId: 'prompt-1', draftEpoch: epoch });
    expect(h.client.promptRequests).toHaveLength(1);
    expect(h.client.promptRequests[0]!.sessionId).toBe('s1');
    await tick();
    expect(port.records).toHaveLength(1);
    const dispatch = port.records[0]!;
    expect(dispatch.schemaVersion).toBe(1);
    expect(dispatch.thoughtOmitted).toBe(true);
    expect(dispatch.outcome).toBe('open');
    expect(dispatch.startedAt).toBe(new Date(clock).toISOString());
    expect(dispatch.updatedAt).toBe(new Date(clock).toISOString());
    expect(dispatch.items).toHaveLength(1);
    expect(dispatch.items[0]).toMatchObject({
      type: 'user', turnId: dispatch.turnId, text: 'hello history', delivery: 'unknown', at: new Date(clock).toISOString(),
    });
    const dispatched = dispatch.items[0]!;
    if (dispatched.type === 'user') {
      expect(dispatched.chips).toEqual([{ kind: 'selection', path: 'src/a.ts', line: 3, language: 'typescript' }]);
    }
    expect(JSON.stringify(dispatch)).not.toContain('SECRET_CHIP_CONTENT');
    expect(JSON.stringify(dispatch)).not.toContain('SECRET_CWD');

    // Adopted assistant output is debounced: nothing is written before the timer fires.
    clock += 1000;
    h.client.emit({ sessionId: 's1', kind: 'message', payload: { role: 'agent', messageId: 'm1', content: { type: 'text', text: 'reply one' } } });
    await tick();
    expect(port.records).toHaveLength(1);
    await wait(30);
    expect(port.records).toHaveLength(2);
    const streamed = port.records[1]!;
    expect(streamed.outcome).toBe('open');
    expect(streamed.items.find(item => item.type === 'user')).toMatchObject({ delivery: 'sent' });
    expect(streamed.items.find(item => item.type === 'assistant')).toMatchObject({
      type: 'assistant', text: 'reply one', at: new Date(clock).toISOString(),
    });

    // Thought updates are never persisted and do not schedule a write.
    clock += 1000;
    h.client.emit({ sessionId: 's1', kind: 'thought', payload: { messageId: 'th1', content: { type: 'text', text: 'SECRET_THOUGHT' } } });
    await tick();
    await wait(30);
    expect(port.records).toHaveLength(2);

    // A tool status change forces an immediate flush; content/raw fields never land.
    clock += 1000;
    h.client.emit({ sessionId: 's1', kind: 'tool_call', payload: {
      toolCallId: 'call-1', title: 'Read file', name: 'read_file', kind: 'read', status: 'in_progress',
      locations: [{ path: 'src/a.ts', line: 3 }],
      content: [{ type: 'content', content: { type: 'text', text: 'SECRET_TOOL_CONTENT' } }],
      rawInput: { secret: 'SECRET_RAW_INPUT' }, rawOutput: { secret: 'SECRET_RAW_OUTPUT' },
    } });
    await tick();
    expect(port.records).toHaveLength(3);
    const withTool = port.records[2]!;
    expect(withTool.items.find(item => item.type === 'tool')).toMatchObject({
      type: 'tool', toolCallId: 'call-1',
      summary: { title: 'Read file', name: 'read_file', kind: 'read', status: 'in_progress', locations: [{ path: 'src/a.ts', line: 3 }] },
    });
    expect(JSON.stringify(withTool)).not.toMatch(/SECRET_TOOL_CONTENT|SECRET_RAW_INPUT|SECRET_RAW_OUTPUT|SECRET_THOUGHT/);

    clock += 1000;
    h.client.emit({ sessionId: 's1', kind: 'tool_call_update', payload: { toolCallId: 'call-1', status: 'completed' } });
    await tick();
    expect(port.records).toHaveLength(4);
    expect(port.records[3]!.items.find(item => item.type === 'tool')).toMatchObject({ summary: { status: 'completed' } });

    // An unsent draft is a UI-only commit and never persists.
    setDraft(h.controller, 'UNSENT_SECRET_DRAFT');
    await wait(30);
    expect(port.records).toHaveLength(4);
    expect(JSON.stringify(port.records)).not.toContain('UNSENT_SECRET_DRAFT');

    clock += 1000;
    h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await prompt;
    await tick();
    const final = port.records.at(-1)!;
    expect(final.outcome).toBe('completed');
    expect(final.updatedAt).toBe(new Date(clock).toISOString());
    expect(final.items.find(item => item.type === 'user')).toMatchObject({ delivery: 'sent' });
    expect(final.items.find(item => item.type === 'tool')).toMatchObject({ summary: { status: 'completed' } });
    expect(port.pruneCalls).toBe(2);
    const countAfterSettle = port.records.length;
    setDraft(h.controller, 'after settle');
    await wait(30);
    expect(port.records).toHaveLength(countAfterSettle);
  });

  it('records failed and cancelled settlements with the actual delivery', async () => {
    const failedPort = new RecordingHistory();
    const failed = await readySession(failedPort);
    setDraft(failed.controller, 'will fail');
    const epoch = failed.controller.snapshot().state.draftEpoch;
    const p = failed.controller.prompt({ operationId: 'fail-prompt', draftEpoch: epoch });
    await tick();
    failed.client.promptRequests[0]!.d.reject(new Error('prompt failed'));
    await p;
    await tick();
    expect(failedPort.records.at(-1)!.outcome).toBe('failed');
    expect(failedPort.records.at(-1)!.items.find(item => item.type === 'user')).toMatchObject({ delivery: 'failed' });

    const cancelPort = new RecordingHistory();
    const cancelled = await readySession(cancelPort);
    setDraft(cancelled.controller, 'will cancel');
    const cancelEpoch = cancelled.controller.snapshot().state.draftEpoch;
    const cp = cancelled.controller.prompt({ operationId: 'cancel-prompt', draftEpoch: cancelEpoch });
    await tick();
    const activeTurnId = cancelled.controller.snapshot().state.activeTurnId!;
    cancelled.controller.cancel(activeTurnId);
    expect(cancelled.client.cancelCalls).toEqual(['s1']);
    cancelled.client.promptRequests[0]!.d.resolve({ stopReason: 'cancelled' });
    await cp;
    await tick();
    expect(cancelPort.records.at(-1)!.outcome).toBe('cancelled');
    expect(cancelPort.records.at(-1)!.items.find(item => item.type === 'user')).toMatchObject({ delivery: 'sent' });
  });

  it('flushes an in-flight turn as interrupted on disconnect and writes nothing more after late callbacks', async () => {
    const port = new RecordingHistory();
    const h = await readySession(port);
    setDraft(h.controller, 'in flight');
    const epoch = h.controller.snapshot().state.draftEpoch;
    const p = h.controller.prompt({ operationId: 'disconnect-prompt', draftEpoch: epoch });
    await tick();
    expect(port.records).toHaveLength(1);
    expect(port.records[0]!.outcome).toBe('open');
    h.client.endTransport();
    await tick();
    const state = h.controller.snapshot().state;
    expect(state.turnState).toBe('interrupted');
    expect(state.sessionState).toBe('resume_available');
    expect(port.records).toHaveLength(2);
    const interrupted = port.records[1]!;
    expect(interrupted.outcome).toBe('interrupted');
    expect(interrupted.items.find(item => item.type === 'user')).toMatchObject({ delivery: 'interrupted' });
    expect(port.pruneCalls).toBe(2);
    h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await p;
    await tick();
    expect(port.records).toHaveLength(2);
  });

  it('flushes an in-flight turn as interrupted on dispose', async () => {
    const port = new RecordingHistory();
    const h = await readySession(port);
    setDraft(h.controller, 'dispose me');
    const epoch = h.controller.snapshot().state.draftEpoch;
    h.controller.prompt({ operationId: 'dispose-prompt', draftEpoch: epoch });
    await tick();
    expect(port.records).toHaveLength(1);
    h.controller.dispose();
    await tick();
    expect(port.records).toHaveLength(2);
    expect(port.records[1]!.outcome).toBe('interrupted');
    expect(port.records[1]!.items.find(item => item.type === 'user')).toMatchObject({ delivery: 'interrupted' });
    expect(port.pruneCalls).toBe(2);
  });

  it('never records a turn that failed before the prompt was dispatched', async () => {
    const port = new RecordingHistory();
    const driver: CheckpointTurnDriver = {
      createBaseline: async () => { throw new Error('baseline failed'); },
      reconcile: async () => { throw new Error('not used'); },
    };
    const h = await readySession(port, { checkpoint: driver });
    setDraft(h.controller, 'never sent');
    const epoch = h.controller.snapshot().state.draftEpoch;
    const p = h.controller.prompt({ operationId: 'baseline-fail', draftEpoch: epoch });
    await p;
    await tick();
    expect(h.client.promptRequests).toHaveLength(0);
    expect(port.records).toEqual([]);
    expect(port.opens).toEqual(['s1']);
  });
});

describe('P4 local history display after resume', () => {
  it('shows local history, marks an open recorded turn unfinished, and never restores a live turn or replays DSH output', async () => {
    const port = new RecordingHistory();
    const history: HistoryLoadResult = {
      status: 'local', coverage: 'locally-contiguous',
      turns: [
        madeTurn('hist-1', 'completed', [
          { id: 'u1', type: 'user', turnId: 'hist-1', at: ISO, text: 'earlier question', delivery: 'sent', chips: [] },
          { id: 'a1', type: 'assistant', turnId: 'hist-1', at: ISO, text: 'earlier answer' },
          { id: 't1', type: 'tool', turnId: 'hist-1', at: ISO, toolCallId: 'call-1', summary: {
            title: 'Read file', name: 'read_file', kind: 'read', status: 'completed', locations: [{ path: 'src/a.ts', line: 3 }],
          } },
        ]),
        madeTurn('hist-2', 'open', [
          { id: 'u2', type: 'user', turnId: 'hist-2', at: ISO, text: 'unfinished question', delivery: 'unknown', chips: [] },
          { id: 'a2', type: 'assistant', turnId: 'hist-2', at: ISO, text: 'partial answer' },
        ]),
      ],
    };
    const { controller, client } = await reconnect(port, history);
    const p = controller.resumeSession('resume-local', 's1');
    expect(client.resumeRequests).toHaveLength(1);
    // Output emitted by DSH during resume must never be treated as replayed history.
    client.emit({ sessionId: 's1', kind: 'message', payload: { role: 'agent', messageId: 'old', content: { type: 'text', text: 'replayed by dsh' } } });
    client.resumeRequests[0]!.d.resolve({ sessionId: 's1', configOptions: [] });
    await p;
    await tick();
    const state = controller.snapshot().state;
    expect(state.sessionState).toBe('ready');
    expect(state.sessionId).toBe('s1');
    expect(state.history).toEqual({ coverage: 'local' });
    expect(state.historyUnavailable).toBe(false);
    expect(state.items.map(item => item.type === 'user' || item.type === 'assistant'
      ? item.text : item.type === 'tool' ? item.tool.title : '')).toEqual([
      'earlier question', 'earlier answer', 'Read file', 'unfinished question', 'partial answer',
    ]);
    expect(state.items.find(item => item.id === 'u1')).toMatchObject({ type: 'user', status: 'sent' });
    expect(state.items.find(item => item.id === 'u2')).toMatchObject({ type: 'user', status: 'interrupted' });
    expect(state.items.find(item => item.id === 't1')).toMatchObject({
      type: 'tool', toolCallId: 'call-1',
      tool: { title: 'Read file', name: 'read_file', kind: 'read', status: 'completed', locations: [{ path: 'src/a.ts', line: 3 }] },
    });
    // The open recorded turn is display-only: no active turn, spinner, approval or review.
    expect(state.turnState).toBe('idle');
    expect(state.activeTurnId).toBeUndefined();
    expect(state.approvals).toEqual([]);
    expect(state.checkpoint).toBeUndefined();
    expect(state.error).toBeNull();
    expect(JSON.stringify(state.items)).not.toContain('replayed by dsh');
    expect(port.loadCalls).toEqual(['s1']);
    expect(port.opens.filter(id => id === 's1')).toHaveLength(2);

    // The target is genuinely usable: a new prompt is accepted immediately.
    setDraft(controller, 'next question');
    const nextEpoch = controller.snapshot().state.draftEpoch;
    const next = controller.prompt({ operationId: 'after-resume', draftEpoch: nextEpoch });
    expect(client.promptRequests).toHaveLength(1);
    client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await next;
  });

  it('shows explicit none and neither fabricates nor replays when no local record exists', async () => {
    const port = new RecordingHistory();
    const { controller, client } = await reconnect(port, { status: 'none' });
    const p = controller.resumeSession('resume-none', 's1');
    client.resumeRequests[0]!.d.resolve({ sessionId: 's1', configOptions: [] });
    await p;
    await tick();
    const state = controller.snapshot().state;
    expect(state.history).toEqual({ coverage: 'none' });
    expect(state.historyUnavailable).toBe(true);
    expect(state.items).toEqual([]);
    expect(state.turnState).toBe('idle');
    expect(port.loadCalls).toEqual(['s1']);
  });

  it('keeps a prefix-unavailable record visible with the missing-earlier notice', async () => {
    const port = new RecordingHistory();
    const turn = madeTurn('hist-1', 'completed', [
      { id: 'u1', type: 'user', turnId: 'hist-1', at: ISO, text: 'available question', delivery: 'sent', chips: [] },
    ]);
    const { controller, client } = await reconnect(port, { status: 'local', coverage: 'prefix-unavailable', turns: [turn] });
    const p = controller.resumeSession('resume-prefix', 's1');
    client.resumeRequests[0]!.d.resolve({ sessionId: 's1', configOptions: [] });
    await p;
    await tick();
    const state = controller.snapshot().state;
    expect(state.history).toEqual({ coverage: 'prefix-unavailable' });
    expect(state.historyUnavailable).toBe(true);
    expect(state.items).toHaveLength(1);
    expect(state.items[0]).toMatchObject({ type: 'user', text: 'available question', status: 'sent' });
  });

  it('reports unreadable local history without rewriting it and without blocking the resumed session', async () => {
    const port = new RecordingHistory();
    const { controller, client, logs } = await reconnect(port, { status: 'unreadable', code: 'HISTORY_CORRUPT' });
    const p = controller.resumeSession('resume-bad', 's1');
    client.resumeRequests[0]!.d.resolve({ sessionId: 's1', configOptions: [] });
    await p;
    await tick();
    const state = controller.snapshot().state;
    expect(state.sessionState).toBe('ready');
    expect(state.history).toEqual({ coverage: 'unreadable' });
    expect(state.historyUnavailable).toBe(true);
    expect(state.items).toEqual([]);
    expect(logs).toContain('[history] HISTORY_CORRUPT');
    expect(port.records).toEqual([]);
  });

  it('degrades a throwing history load to unreadable with a fixed code only', async () => {
    const port = new RecordingHistory();
    port.load = async () => { throw new Error('raw load path C:/secret/history'); };
    const { controller, client, logs } = await reconnect(port, { status: 'none' });
    const p = controller.resumeSession('resume-throw', 's1');
    client.resumeRequests[0]!.d.resolve({ sessionId: 's1', configOptions: [] });
    await p;
    await tick();
    const state = controller.snapshot().state;
    expect(state.sessionState).toBe('ready');
    expect(state.history).toEqual({ coverage: 'unreadable' });
    expect(state.historyUnavailable).toBe(true);
    expect(state.items).toEqual([]);
    expect(logs).toContain('[history] HISTORY_IO');
    expect(logs.some(line => line.includes('secret'))).toBe(false);
  });

  it('does not load local history before the DSH resume succeeds and loads nothing on resume failure', async () => {
    const port = new RecordingHistory();
    const first = await reconnect(port, { status: 'none' });
    const p = first.controller.resumeSession('resume-slow', 's1');
    expect(port.loadCalls).toEqual([]);
    await tick();
    expect(port.loadCalls).toEqual([]);
    first.client.resumeRequests[0]!.d.resolve({ sessionId: 's1', configOptions: [] });
    await p;
    expect(port.loadCalls).toEqual(['s1']);

    const port2 = new RecordingHistory();
    const second = await reconnect(port2, { status: 'local', coverage: 'locally-contiguous', turns: [] });
    const failed = second.controller.resumeSession('resume-fails', 's1');
    await tick();
    expect(port2.loadCalls).toEqual([]);
    second.client.resumeRequests[0]!.d.reject(new Error('resume failed'));
    await failed;
    const state = second.controller.snapshot().state;
    expect(state.sessionState).toBe('resume_available');
    expect(state.sessionId).toBe('s1');
    expect(state.history).toEqual({ coverage: 'none' });
    expect(port2.loadCalls).toEqual([]);
    expect(port2.records).toEqual([]);
  });
});
