import { describe, expect, it } from 'vitest';
import type { AgentSessionPage } from '../src/protocol/agentClient.js';
import type { SessionHistoryPort } from '../src/extension/history/ports.js';
import type { HistoryLoadResult, HistorySummary, HistoryTurn } from '../src/extension/history/historyTypes.js';
import { SessionController } from '../src/extension/session/sessionController.js';
import { defaultCapabilities, deferred, MockAgentClient, type Deferred } from './mockAgentClient.js';

const ROOT = 'D:/workspace';
const tick = async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve(); };

class FakeHistory implements SessionHistoryPort {
  enabled = true;
  readonly opens: string[] = [];
  readonly records: HistoryTurn[] = [];
  readonly describeCalls: string[][] = [];
  readonly summaries = new Map<string, HistorySummary>();
  readonly metadata: Array<{ sessionId: string; patch: unknown }> = [];
  describeError?: unknown;
  async openSession(id: string) { this.opens.push(id); }
  async recordTurn(turn: HistoryTurn) { this.records.push(turn); }
  async load(_id: string): Promise<HistoryLoadResult> { return { status: 'none' }; }
  async describe(ids: readonly string[]): Promise<HistorySummary[]> {
    this.describeCalls.push([...ids]);
    if (this.describeError !== undefined) throw this.describeError;
    return ids.map(id => this.summaries.get(id)).filter((summary): summary is HistorySummary => summary !== undefined);
  }
  async clearWorkspace() { return { status: 'cleared' as const, deletedSessions: 0, deletedTurns: 0 }; }
  async prune() {}
  async setMetadata(sessionId: string, patch: { pinned?: boolean; title?: string | null }): Promise<boolean> {
    this.metadata.push({ sessionId, patch });
    const previous = this.summaries.get(sessionId) ?? { sessionId, coverage: 'locally-contiguous' as const };
    const next: HistorySummary = { ...previous };
    if (patch.pinned !== undefined) { if (patch.pinned) next.pinned = true; else delete next.pinned; }
    if (patch.title !== undefined) {
      if (patch.title === null || patch.title.trim().length === 0) delete next.title;
      else next.title = patch.title.trim();
    }
    this.summaries.set(sessionId, next);
    return true;
  }
}

class ListClient extends MockAgentClient {
  readonly listRequests: Array<{ cwd: string; cursor: string | undefined; d: Deferred<AgentSessionPage> }> = [];
  constructor(caps = defaultCapabilities()) { super(caps); }
  listSessions(...args: unknown[]): Promise<AgentSessionPage> {
    const cwd = args[0] as string;
    const cursor = args[1] as string | undefined;
    const d = deferred<AgentSessionPage>();
    this.listRequests.push({ cwd, cursor, d });
    return d.promise;
  }
}

let idSeq = 0;
function harness(port: FakeHistory, caps = defaultCapabilities()) {
  const logs: string[] = [];
  const published: unknown[] = [];
  const client = new ListClient(caps);
  const controller = new SessionController('en', message => published.push(message), {
    history: port, createId: () => `id-${++idSeq}`, log: line => logs.push(line),
  });
  controller.setEnvironment(
    { state: 'ready', agentName: 'mock', dshPath: 'bin.js', capabilities: client.capabilities },
    { client, connectionId: 'conn-1', root: ROOT, capabilities: client.capabilities },
  );
  return { controller, client, logs, published };
}
async function readySession(port: FakeHistory, caps = defaultCapabilities()) {
  const h = harness(port, caps);
  expect(h.client.newRequests).toHaveLength(1);
  h.client.newRequests[0]!.d.resolve({ sessionId: 's1', configOptions: [] });
  await tick();
  expect(h.controller.snapshot().state.sessionState).toBe('ready');
  return h;
}

describe('P4 session list', () => {
  it('persists local pin/rename only for listed or current sessions and rejects stale targets', async () => {
    const port = new FakeHistory();
    const h = await readySession(port);
    const listing = h.controller.listSessions('list-meta');
    h.client.listRequests[0]!.d.resolve({ sessions: [
      { sessionId: 's1', cwd: ROOT }, { sessionId: 's2', cwd: ROOT },
    ] });
    await listing;
    await h.controller.updateSessionMetadata({ type: 'session/rename', operationId: 'rename-1', sessionId: 's1', title: '  Focus task  ' });
    let state = h.controller.snapshot().state;
    expect(state.sessionTitle).toBe('Focus task');
    expect(state.sessionList.items.find(item => item.sessionId === 's1')?.title).toBe('Focus task');
    expect(port.metadata.at(-1)).toEqual({ sessionId: 's1', patch: { title: 'Focus task' } });
    await h.controller.updateSessionMetadata({ type: 'session/pin', operationId: 'pin-1', sessionId: 's2', pinned: true });
    state = h.controller.snapshot().state;
    expect(state.sessionList.items.find(item => item.sessionId === 's2')?.pinned).toBe(true);
    const calls = port.metadata.length;
    await h.controller.updateSessionMetadata({ type: 'session/pin', operationId: 'meta-bad', sessionId: 'missing', pinned: true });
    expect(port.metadata).toHaveLength(calls);
    await h.controller.updateSessionMetadata({ type: 'session/pin', operationId: 'pin-1', sessionId: 's2', pinned: false });
    expect(port.metadata).toHaveLength(calls);
  });

  it('validates a page, enriches only the first 50 entries from local history, and leaves the session untouched', async () => {
    const port = new FakeHistory();
    const h = await readySession(port);
    const entries = Array.from({ length: 60 }, (_, index) => ({ sessionId: `sess-${index + 1}`, cwd: ROOT }));
    port.summaries.set('sess-1', {
      sessionId: 'sess-1', coverage: 'locally-contiguous', title: 'Local title', updatedAt: '2025-02-01T10:00:00.000Z',
    });
    port.summaries.set('sess-50', { sessionId: 'sess-50', coverage: 'prefix-unavailable', title: 'Prefix title' });
    const before = h.controller.snapshot().state;
    const listing = h.controller.listSessions('list-1');
    expect(h.client.listRequests).toHaveLength(1);
    expect(h.client.listRequests[0]).toMatchObject({ cwd: ROOT, cursor: undefined });
    expect(port.describeCalls.filter(call => call.length === 50)).toHaveLength(0);
    h.client.listRequests[0]!.d.resolve({ sessions: entries, nextCursor: 'cursor-2' });
    await listing;
    const state = h.controller.snapshot().state;
    expect(state.sessionList.status).toBe('ready');
    expect(state.sessionList.nextCursor).toBe('cursor-2');
    expect(state.sessionList.items).toHaveLength(60);
    expect(state.sessionList.items[0]).toEqual({
      sessionId: 'sess-1', cwd: ROOT, title: 'Local title', updatedAt: '2025-02-01T10:00:00.000Z', coverage: 'local',
    });
    expect(state.sessionList.items[49]).toMatchObject({ sessionId: 'sess-50', title: 'Prefix title', coverage: 'prefix-unavailable' });
    expect(state.sessionList.items[50]).toEqual({ sessionId: 'sess-51', cwd: ROOT });
    const enrichment = port.describeCalls.filter(call => call.length === 50);
    expect(enrichment).toHaveLength(1);
    expect(enrichment[0]![0]).toBe('sess-1');
    expect(enrichment[0]![49]).toBe('sess-50');
    // Only sessionList/version changed; the current session projection is untouched.
    expect(state.sessionId).toBe(before.sessionId);
    expect(state.sessionState).toBe('ready');
    expect(state.items).toEqual(before.items);
    expect(state.history).toEqual(before.history);
    expect(state.canSwitch).toBe(true);
  });

  it('loads more with the opaque cursor and appends without duplicating entries', async () => {
    const port = new FakeHistory();
    port.enabled = false;
    const h = await readySession(port);
    const first = h.controller.listSessions('list-page-1');
    h.client.listRequests[0]!.d.resolve({
      sessions: [{ sessionId: 'a', cwd: ROOT }, { sessionId: 'b', cwd: ROOT }], nextCursor: 'c1',
    });
    await first;
    const second = h.controller.listSessions('list-page-2', 'c1');
    expect(h.client.listRequests).toHaveLength(2);
    expect(h.client.listRequests[1]).toMatchObject({ cwd: ROOT, cursor: 'c1' });
    h.client.listRequests[1]!.d.resolve({
      sessions: [{ sessionId: 'b', cwd: ROOT }, { sessionId: 'c', cwd: ROOT }],
    });
    await second;
    const listed = h.controller.snapshot().state.sessionList;
    expect(listed.status).toBe('ready');
    expect(listed.items.map(item => item.sessionId)).toEqual(['a', 'b', 'c']);
    expect(listed.nextCursor).toBeUndefined();
    expect(port.describeCalls).toHaveLength(0);
  });

  it('requires the list capability and a ready connection, and validates the cursor before any RPC', async () => {
    const port = new FakeHistory();
    const h = await readySession(port, defaultCapabilities({ list: false }));
    const before = h.controller.snapshot().state;
    await h.controller.listSessions('list-denied');
    expect(h.client.listRequests).toHaveLength(0);
    expect(h.controller.snapshot().state.version).toBe(before.version);
    expect(h.controller.snapshot().state.sessionList).toEqual({ status: 'idle', items: [] });

    const offline = await readySession(new FakeHistory());
    offline.controller.reset({ state: 'checking' });
    const offlineVersion = offline.controller.snapshot().state.version;
    await offline.controller.listSessions('list-offline');
    expect(offline.client.listRequests).toHaveLength(0);
    expect(offline.controller.snapshot().state.version).toBe(offlineVersion);

    const badCursor = await readySession(new FakeHistory());
    await badCursor.controller.listSessions('list-bad-cursor', 'x'.repeat(513));
    expect(badCursor.client.listRequests).toHaveLength(0);
    expect(badCursor.controller.snapshot().state.sessionList).toEqual({ status: 'idle', items: [] });
  });

  it('turns malformed pages and RPC failures into a generic error state without touching the session', async () => {
    const port = new FakeHistory();
    const h = await readySession(port);
    const good = h.controller.listSessions('list-good');
    h.client.listRequests[0]!.d.resolve({
      sessions: [{ sessionId: 'listed-1', cwd: ROOT }], nextCursor: 'keep-cursor',
    });
    await good;
    const before = h.controller.snapshot().state;
    let n = 0;
    const cases: unknown[] = [
      { sessions: Array.from({ length: 201 }, (_, i) => ({ sessionId: `too-many-${i}`, cwd: ROOT })) },
      { sessions: [{ sessionId: 'x'.repeat(129), cwd: ROOT }] },
      { sessions: [{ sessionId: 'ok', cwd: '' }] },
      { sessions: [{ sessionId: 'ok', cwd: ROOT, title: 7 }] },
      { sessions: [{ sessionId: 'ok', cwd: ROOT, updatedAt: 'not-a-date' }] },
      { sessions: [{ sessionId: 'ok', cwd: ROOT }], nextCursor: 'c'.repeat(513) },
      { sessions: 'not-an-array' },
      null,
    ];
    for (const page of cases) {
      const request = h.controller.listSessions(`list-bad-${++n}`);
      h.client.listRequests.at(-1)!.d.resolve(page as unknown as AgentSessionPage);
      await request;
      const state = h.controller.snapshot().state;
      expect(state.sessionList).toEqual({
        status: 'error', items: before.sessionList.items, nextCursor: 'keep-cursor',
        message: 'The session list could not be loaded.',
      });
      expect(state.sessionId).toBe(before.sessionId);
      expect(state.items).toEqual(before.items);
      expect(state.sessionState).toBe('ready');
      expect(state.history).toEqual(before.history);
    }
    const reject = h.controller.listSessions('list-reject');
    h.client.listRequests.at(-1)!.d.reject(new Error('list rpc failed sk-secret1234567890'));
    await reject;
    const failed = h.controller.snapshot().state;
    expect(failed.sessionList).toMatchObject({ status: 'error', message: 'The session list could not be loaded.' });
    expect(failed.sessionList.items).toEqual(before.sessionList.items);
    expect(JSON.stringify(failed)).not.toContain('sk-secret');
    expect(h.logs.some(line => line.includes('session/list failed'))).toBe(true);
    expect(h.logs.some(line => line.includes('sk-secret'))).toBe(false);
  });

  it('rejects a late page after a newer list token and after reset', async () => {
    const port = new FakeHistory();
    const h = await readySession(port);
    const first = h.controller.listSessions('list-old');
    const second = h.controller.listSessions('list-new');
    expect(h.client.listRequests).toHaveLength(2);
    h.client.listRequests[1]!.d.resolve({ sessions: [{ sessionId: 'newer', cwd: ROOT }] });
    await second;
    h.client.listRequests[0]!.d.resolve({ sessions: [{ sessionId: 'older', cwd: ROOT }] });
    await first;
    let state = h.controller.snapshot().state;
    expect(state.sessionList).toMatchObject({ status: 'ready', items: [{ sessionId: 'newer', cwd: ROOT }] });

    const third = h.controller.listSessions('list-reset');
    h.controller.reset({ state: 'checking' });
    h.client.listRequests[2]!.d.resolve({ sessions: [{ sessionId: 'after-reset', cwd: ROOT }] });
    await third;
    state = h.controller.snapshot().state;
    expect(state.sessionList).toEqual({ status: 'idle', items: [] });
    expect(state.sessionState).toBe('none');
  });

  it('replays an already seen list operation id with only a receipt', async () => {
    const port = new FakeHistory();
    const h = await readySession(port);
    const first = h.controller.listSessions('list-dup');
    h.client.listRequests[0]!.d.resolve({ sessions: [] });
    await first;
    const version = h.controller.snapshot().state.version;
    await h.controller.listSessions('list-dup');
    expect(h.client.listRequests).toHaveLength(1);
    expect(h.controller.snapshot().state.version).toBe(version);
  });

  it('keeps the DSH list ready when local enrichment fails', async () => {
    const port = new FakeHistory();
    port.describeError = new Error('history io');
    const h = await readySession(port);
    const listing = h.controller.listSessions('list-history-fail');
    h.client.listRequests[0]!.d.resolve({ sessions: [{ sessionId: 's2', cwd: ROOT }] });
    await listing;
    expect(h.controller.snapshot().state.sessionList).toMatchObject({
      status: 'ready', items: [{ sessionId: 's2', cwd: ROOT }],
    });
    expect(h.logs).toContain('[history] HISTORY_IO');
  });
});
