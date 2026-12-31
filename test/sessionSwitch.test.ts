import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { AgentEvent, AgentSession, AgentSessionPage, PermissionRequest } from '../src/protocol/agentClient.js';
import { AcpClient } from '../src/protocol/acpClient.js';
import type { SessionHistoryPort } from '../src/extension/history/ports.js';
import type { HistoryLoadResult, HistoryTurn } from '../src/extension/history/historyTypes.js';
import { SessionController } from '../src/extension/session/sessionController.js';
import type { ConfigOption, EnvStatus } from '../src/shared/messages.js';
import { defaultCapabilities, deferred, MockAgentClient, type Deferred } from './mockAgentClient.js';

const ROOT = 'D:/workspace';
const ISO = '2025-01-01T00:00:00.000Z';
const tick = async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve(); };

const localTurn: HistoryTurn = {
  schemaVersion: 1, turnId: 'hist-turn', startedAt: ISO, updatedAt: ISO, outcome: 'completed',
  thoughtOmitted: true,
  items: [
    { id: 'hist-user', type: 'user', turnId: 'hist-turn', at: ISO, text: 'restored question', delivery: 'sent', chips: [] },
    { id: 'hist-assistant', type: 'assistant', turnId: 'hist-turn', at: ISO, text: 'restored answer' },
  ],
};

function fullConfig(model = 'm1'): ConfigOption[] {
  return [{
    id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model,
    choices: [{ value: 'm1', name: 'M1' }, { value: 'm2', name: 'M2' }],
  }];
}

class SwitchHistory implements SessionHistoryPort {
  enabled = true;
  readonly calls: string[] = [];
  readonly records: HistoryTurn[] = [];
  readonly loadCalls: string[] = [];
  loadResult: HistoryLoadResult = { status: 'none' };
  loadDeferred?: Deferred<HistoryLoadResult>;
  async openSession(id: string) { this.calls.push(`open:${id}`); }
  async recordTurn(turn: HistoryTurn) { this.records.push(turn); }
  load(id: string): Promise<HistoryLoadResult> {
    this.loadCalls.push(id);
    if (this.loadDeferred) return this.loadDeferred.promise;
    return Promise.resolve(this.loadResult);
  }
  async describe() { return []; }
  async clearWorkspace() { return { status: 'cleared' as const, deletedSessions: 0, deletedTurns: 0 }; }
  async prune() { this.calls.push('prune'); }
}

class SwitchClient extends MockAgentClient {
  readonly resumeDeferreds: Array<{ sessionId: string; cwd: string; d: Deferred<AgentSession> }> = [];
  readonly closeDeferreds: Array<{ sessionId: string; d: Deferred<void> }> = [];
  readonly callOrder: string[] = [];
  listPage: AgentSessionPage = { sessions: [] };
  listCalls = 0;
  constructor(caps = defaultCapabilities()) { super(caps); }
  resumeSession(sessionId: string, cwd: string): Promise<AgentSession> {
    const d = deferred<AgentSession>();
    this.resumeDeferreds.push({ sessionId, cwd, d });
    this.callOrder.push(`resume:${sessionId}`);
    return d.promise;
  }
  closeSession(sessionId: string): Promise<void> {
    const d = deferred<void>();
    this.closeDeferreds.push({ sessionId, d });
    this.callOrder.push(`close:${sessionId}`);
    return d.promise;
  }
  listSessions(): Promise<AgentSessionPage> {
    this.listCalls += 1;
    return Promise.resolve(this.listPage);
  }
}

function readyEnv(client: MockAgentClient): EnvStatus {
  return { state: 'ready', agentName: 'mock', dshPath: 'bin.js', capabilities: client.capabilities };
}

let idSeq = 0;
function harness(port: SwitchHistory, caps = defaultCapabilities()) {
  const logs: string[] = [];
  const client = new SwitchClient(caps);
  const controller = new SessionController('en', () => {}, {
    history: port, createId: () => `turn-${++idSeq}`, log: line => logs.push(line),
    now: () => 1_700_000_000_000,
  });
  controller.setEnvironment(readyEnv(client), {
    client, connectionId: 'conn-1', root: ROOT, capabilities: client.capabilities,
  });
  return { controller, client, logs };
}

async function readySession(port: SwitchHistory, caps = defaultCapabilities(), config = fullConfig('m1')) {
  const h = harness(port, caps);
  expect(h.client.newRequests).toHaveLength(1);
  h.client.newRequests[0]!.d.resolve({ sessionId: 's1', configOptions: config });
  await tick();
  expect(h.controller.snapshot().state.sessionState).toBe('ready');
  return h;
}

async function populateS1(h: ReturnType<typeof harness>): Promise<void> {
  const epoch = h.controller.snapshot().state.draftEpoch;
  h.controller.edit({ type: 'draft/update', draftEpoch: epoch, clientId: 'view', sequence: 1, editId: 'edit-1', text: 'hello from s1' });
  const p = h.controller.prompt({ operationId: 'seed-prompt', draftEpoch: epoch });
  h.client.emit({ sessionId: 's1', kind: 'message', payload: { role: 'agent', messageId: 'seed-m', content: { type: 'text', text: 'reply from s1' } } });
  const request: PermissionRequest = {
    requestId: 'ignored', sessionId: 's1', toolCallId: 'seed-tool', options: ['allow_once', 'reject_once'],
    tool: { toolCallId: 'seed-tool', title: 'Run', command: 'echo ok', paths: [] },
  };
  const decided = h.controller.handlePermissionRequest(request, new AbortController().signal);
  const card = h.controller.snapshot().state.approvals.find(item => item.status === 'pending');
  expect(card).toBeDefined();
  h.controller.decideApproval(card!.requestId, card!.turnId, 'allow_once');
  expect(await decided).toBe('allow_once');
  h.client.emit({ sessionId: 's1', kind: 'plan', payload: { entries: [{ content: 'step', priority: 'high', status: 'pending' }] } });
  h.client.emit({ sessionId: 's1', kind: 'usage', payload: { used: 3, size: 10 } });
  h.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
  await p;
  await tick();
}

describe('P4 session switch', () => {
  it('resumes the target first, then closes the old session, replaces only the session projection and loads local history', async () => {
    const port = new SwitchHistory();
    port.loadResult = { status: 'local', coverage: 'locally-contiguous', turns: [localTurn] };
    const h = await readySession(port);
    await populateS1(h);
    h.client.listPage = { sessions: [{ sessionId: 's2', cwd: ROOT }, { sessionId: 's3', cwd: ROOT }] };
    await h.controller.listSessions('list-before-switch');
    h.controller.setLocale('zh-CN');
    const epoch = h.controller.snapshot().state.draftEpoch;
    h.controller.edit({ type: 'draft/update', draftEpoch: epoch, clientId: 'view', sequence: 2, editId: 'edit-2', text: 'unsent draft' });
    const before = h.controller.snapshot().state;
    const listBefore = before.sessionList;
    const draftBefore = before.draft;
    expect(before.approvals.some(item => item.status === 'allow_once')).toBe(true);
    expect(before.plan).toBeDefined();
    expect(before.usage).toBeDefined();
    expect(port.calls.filter(call => call === 'open:s1')).toHaveLength(1);

    const switching = h.controller.switchSession('switch-1', 's2');
    expect(h.client.resumeDeferreds).toHaveLength(1);
    expect(h.client.resumeDeferreds[0]).toMatchObject({ sessionId: 's2', cwd: ROOT });
    expect(h.client.closeDeferreds).toHaveLength(0);
    let state = h.controller.snapshot().state;
    expect(state.sessionState).toBe('resuming');
    expect(state.sessionId).toBe('s1');
    expect(state.items).toEqual(before.items);
    expect(state.config).toEqual(before.config);
    expect(state.approvals).toEqual(before.approvals);
    expect(state.canSwitch).toBe(false);
    expect(port.loadCalls).toEqual([]);
    await tick();
    expect(port.loadCalls).toEqual([]);

    h.client.resumeDeferreds[0]!.d.resolve({ sessionId: 's2', configOptions: fullConfig('m2') });
    await tick();
    expect(h.client.closeDeferreds).toHaveLength(1);
    expect(h.client.closeDeferreds[0]!.sessionId).toBe('s1');
    expect(h.client.callOrder).toEqual(['resume:s2', 'close:s1']);
    state = h.controller.snapshot().state;
    expect(state.sessionState).toBe('resuming');
    expect(state.sessionId).toBe('s1');
    expect(state.items).toEqual(before.items);
    expect(port.loadCalls).toEqual([]);

    h.client.closeDeferreds[0]!.d.resolve();
    await switching;
    state = h.controller.snapshot().state;
    expect(state.sessionState).toBe('ready');
    expect(state.sessionId).toBe('s2');
    expect(state.config).toEqual(fullConfig('m2'));
    expect(state.items.map(item => item.type === 'user' || item.type === 'assistant' ? item.text : '')).toEqual([
      'restored question', 'restored answer',
    ]);
    expect(state.items[0]).toMatchObject({ type: 'user', status: 'sent' });
    expect(state.approvals).toEqual([]);
    expect(state.plan).toBeUndefined();
    expect(state.usage).toBeUndefined();
    expect(state.checkpoint).toBeUndefined();
    expect(state.activeTurnId).toBeUndefined();
    expect(state.turnState).toBe('idle');
    expect(state.error).toBeNull();
    expect(state.history).toEqual({ coverage: 'local' });
    expect(state.historyUnavailable).toBe(false);
    expect(state.canSwitch).toBe(true);
    expect(state.locale).toBe('zh-CN');
    expect(state.draft).toEqual(draftBefore);
    expect(state.connectionId).toBe('conn-1');
    expect(state.sessionList).toEqual(listBefore);
    expect(port.loadCalls).toEqual(['s2']);
    expect(port.calls.filter(call => call === 'open:s2')).toHaveLength(1);
    expect(port.calls.filter(call => call === 'open:s1')).toHaveLength(1);

    // Workspace-level operation memory survives the switch: replaying an old op id is a receipt.
    const listCalls = h.client.listCalls;
    await h.controller.listSessions('list-before-switch');
    expect(h.client.listCalls).toBe(listCalls);
    const resumes = h.client.resumeDeferreds.length;
    await h.controller.switchSession('switch-1', 's3');
    expect(h.client.resumeDeferreds).toHaveLength(resumes);
  });

  it('is blocked by resume/close capability gates, configPending, active turns, equal or invalid targets and busy switches', async () => {
    const noResume = await readySession(new SwitchHistory(), defaultCapabilities({ resume: false }));
    let version = noResume.controller.snapshot().state.version;
    await noResume.controller.switchSession('sw-no-resume', 's2');
    expect(noResume.client.resumeDeferreds).toHaveLength(0);
    expect(noResume.controller.snapshot().state.version).toBe(version);

    const noClose = await readySession(new SwitchHistory(), defaultCapabilities({ close: false }));
    version = noClose.controller.snapshot().state.version;
    await noClose.controller.switchSession('sw-no-close', 's2');
    expect(noClose.client.resumeDeferreds).toHaveLength(0);
    expect(noClose.controller.snapshot().state.version).toBe(version);

    const same = await readySession(new SwitchHistory());
    version = same.controller.snapshot().state.version;
    await same.controller.switchSession('sw-same', 's1');
    await same.controller.switchSession('sw-empty', '');
    await same.controller.switchSession('sw-long', 'x'.repeat(129));
    expect(same.client.resumeDeferreds).toHaveLength(0);
    expect(same.controller.snapshot().state.version).toBe(version);

    const cfg = await readySession(new SwitchHistory());
    const pendingConfig = cfg.controller.setConfig('cfg-1', 'model', 'm2');
    expect(cfg.controller.snapshot().state.configPending).toBe(true);
    expect(cfg.controller.snapshot().state.canSwitch).toBe(false);
    version = cfg.controller.snapshot().state.version;
    await cfg.controller.switchSession('sw-config', 's2');
    expect(cfg.client.resumeDeferreds).toHaveLength(0);
    expect(cfg.controller.snapshot().state.version).toBe(version);
    cfg.client.configRequests[0]!.d.resolve(fullConfig('m2'));
    await pendingConfig;
    expect(cfg.controller.snapshot().state.config).toEqual(fullConfig('m2'));
    expect(cfg.controller.snapshot().state.sessionId).toBe('s1');

    const active = await readySession(new SwitchHistory());
    const epoch = active.controller.snapshot().state.draftEpoch;
    active.controller.edit({ type: 'draft/update', draftEpoch: epoch, clientId: 'view', sequence: 1, editId: 'e1', text: 'busy' });
    const turn = active.controller.prompt({ operationId: 'seed', draftEpoch: epoch });
    expect(active.controller.snapshot().state.turnState).toBe('running');
    version = active.controller.snapshot().state.version;
    await active.controller.switchSession('sw-active', 's2');
    expect(active.client.resumeDeferreds).toHaveLength(0);
    expect(active.controller.snapshot().state.version).toBe(version);
    active.client.promptRequests[0]!.d.resolve({ stopReason: 'end_turn' });
    await turn;

    const busy = await readySession(new SwitchHistory());
    const first = busy.controller.switchSession('sw-first', 's2');
    expect(busy.client.resumeDeferreds).toHaveLength(1);
    await busy.controller.switchSession('sw-second', 's3');
    expect(busy.client.resumeDeferreds).toHaveLength(1);
    busy.client.resumeDeferreds[0]!.d.resolve({ sessionId: 's2', configOptions: [] });
    await tick();
    busy.client.closeDeferreds[0]!.d.resolve();
    await first;
    expect(busy.controller.snapshot().state.sessionId).toBe('s2');
  });

  it('keeps the whole old session projection when the target resume fails', async () => {
    const port = new SwitchHistory();
    const h = await readySession(port);
    await populateS1(h);
    const epoch = h.controller.snapshot().state.draftEpoch;
    h.controller.edit({ type: 'draft/update', draftEpoch: epoch, clientId: 'view', sequence: 2, editId: 'edit-2', text: 'keep me' });
    const before = h.controller.snapshot().state;
    const switching = h.controller.switchSession('switch-fail', 's2');
    h.client.resumeDeferreds[0]!.d.reject(new Error('resume refused: sk-secret1234567890'));
    await switching;
    const state = h.controller.snapshot().state;
    expect(state.sessionState).toBe('ready');
    expect(state.sessionId).toBe('s1');
    expect(state.config).toEqual(before.config);
    expect(state.items).toEqual(before.items);
    expect(state.approvals).toEqual(before.approvals);
    expect(state.plan).toEqual(before.plan);
    expect(state.usage).toEqual(before.usage);
    expect(state.turnState).toBe(before.turnState);
    expect(state.draft).toEqual(before.draft);
    expect(state.history).toEqual(before.history);
    expect(state.historyUnavailable).toBe(before.historyUnavailable);
    expect(state.canSwitch).toBe(true);
    expect(state.error).toMatchObject({ kind: 'generic', operationId: 'switch-fail' });
    expect(state.error?.message).not.toContain('sk-secret');
    expect(h.client.closeDeferreds).toHaveLength(0);
    expect(port.loadCalls).toEqual([]);
    expect(port.calls.filter(call => call === 'open:s2')).toHaveLength(0);
    expect(h.logs.some(line => line.includes('[session] session/switch failed'))).toBe(true);
    expect(h.logs.some(line => line.includes('sk-secret'))).toBe(false);
    // The old session is still usable after the refused switch.
    const turn = h.controller.prompt({ operationId: 'after-failed-switch', draftEpoch: state.draftEpoch });
    expect(h.client.promptRequests).toHaveLength(2);
    h.client.promptRequests[1]!.d.resolve({ stopReason: 'end_turn' });
    await turn;
  });

  it('cancels old-session approvals at the switch boundary with the session_changed reason', async () => {
    const port = new SwitchHistory();
    const h = await readySession(port);
    const internals = h.controller as unknown as {
      approvalManager: { cancelWhere: (predicate: (entry: unknown) => boolean, reason: string) => unknown };
    };
    const manager = internals.approvalManager;
    const original = manager.cancelWhere.bind(manager);
    const reasons: string[] = [];
    manager.cancelWhere = (predicate, reason) => {
      reasons.push(reason);
      return original(predicate, reason);
    };
    const switching = h.controller.switchSession('switch-approvals', 's2');
    h.client.resumeDeferreds[0]!.d.resolve({ sessionId: 's2', configOptions: [] });
    await tick();
    h.client.closeDeferreds[0]!.d.resolve();
    await switching;
    expect(reasons).toContain('session_changed');
    expect(h.controller.snapshot().state.approvals).toEqual([]);
  });

  it('surfaces a failed old-session close on the successfully switched target', async () => {
    const port = new SwitchHistory();
    const h = await readySession(port);
    const switching = h.controller.switchSession('switch-close-fail', 's2');
    h.client.resumeDeferreds[0]!.d.resolve({ sessionId: 's2', configOptions: fullConfig('m2') });
    await tick();
    expect(h.client.closeDeferreds).toHaveLength(1);
    h.client.closeDeferreds[0]!.d.reject(new Error('close failed: sk-secret1234567890'));
    await switching;
    const state = h.controller.snapshot().state;
    expect(state.sessionState).toBe('ready');
    expect(state.sessionId).toBe('s2');
    expect(state.config).toEqual(fullConfig('m2'));
    expect(state.items).toEqual([]);
    expect(state.history).toEqual({ coverage: 'none' });
    expect(state.historyUnavailable).toBe(true);
    expect(state.error).toMatchObject({ kind: 'generic', operationId: 'switch-close-fail' });
    expect(state.error?.message).toContain('close failed');
    expect(state.error?.message).not.toContain('sk-secret');
    expect(h.logs.some(line => line.includes('[session] session/close failed'))).toBe(true);
    expect(h.logs.some(line => line.includes('sk-secret'))).toBe(false);
    expect(h.client.callOrder).toEqual(['resume:s2', 'close:s1']);
    expect(port.loadCalls).toEqual(['s2']);
  });

  it('rejects late switch callbacks after reset or a replaced connection and never closes a session then', async () => {
    const resetPort = new SwitchHistory();
    const resetCase = await readySession(resetPort);
    const resetSwitch = resetCase.controller.switchSession('switch-reset', 's2');
    resetCase.controller.reset({ state: 'checking' });
    resetCase.client.resumeDeferreds[0]!.d.resolve({ sessionId: 's2', configOptions: [] });
    await resetSwitch;
    let state = resetCase.controller.snapshot().state;
    expect(state.sessionState).toBe('none');
    expect(state.sessionId).toBeUndefined();
    expect(state.connectionId).toBeNull();
    expect(resetCase.client.closeDeferreds).toHaveLength(0);
    expect(resetPort.loadCalls).toEqual([]);
    expect(state.sessionList).toEqual({ status: 'idle', items: [] });

    const replacePort = new SwitchHistory();
    const replaceCase = await readySession(replacePort);
    const replaceSwitch = replaceCase.controller.switchSession('switch-replace', 's2');
    replaceCase.client.resumeDeferreds[0]!.d.resolve({ sessionId: 's2', configOptions: [] });
    await tick();
    expect(replaceCase.client.closeDeferreds).toHaveLength(1);
    const replacement = new SwitchClient(defaultCapabilities());
    replaceCase.controller.setEnvironment(readyEnv(replacement), {
      client: replacement, connectionId: 'conn-2', root: ROOT, capabilities: replacement.capabilities,
    });
    replaceCase.client.closeDeferreds[0]!.d.reject(new Error('close stale failure'));
    await replaceSwitch;
    state = replaceCase.controller.snapshot().state;
    expect(state.connectionId).toBe('conn-2');
    expect(state.sessionState).toBe('resume_available');
    expect(state.sessionId).toBe('s1');
    expect(state.error).toBeNull();
    expect(replacePort.loadCalls).toEqual([]);
  });

  it('does not let a late history load from the previous session overwrite a newer switch', async () => {
    const port = new SwitchHistory();
    const h = await readySession(port);
    const pendingLoad = deferred<HistoryLoadResult>();
    port.loadDeferred = pendingLoad;
    h.client.endTransport();
    await tick();
    const second = new SwitchClient(defaultCapabilities());
    h.controller.setEnvironment(readyEnv(second), {
      client: second, connectionId: 'conn-2', root: ROOT, capabilities: second.capabilities,
    });
    expect(h.controller.snapshot().state.sessionState).toBe('resume_available');
    const resuming = h.controller.resumeSession('resume-pending', 's1');
    second.resumeDeferreds[0]!.d.resolve({ sessionId: 's1', configOptions: [] });
    await tick();
    let state = h.controller.snapshot().state;
    expect(state.sessionState).toBe('ready');
    expect(port.loadCalls).toEqual(['s1']);
    expect(state.items).toEqual([]);

    const switching = h.controller.switchSession('switch-during-load', 's2');
    expect(second.resumeDeferreds).toHaveLength(2);
    expect(second.resumeDeferreds[1]!.sessionId).toBe('s2');
    pendingLoad.resolve({ status: 'local', coverage: 'locally-contiguous', turns: [localTurn] });
    await tick();
    state = h.controller.snapshot().state;
    expect(state.sessionId).toBe('s1');
    expect(state.sessionState).toBe('resuming');
    expect(state.items).toEqual([]);
    expect(state.history).toEqual({ coverage: 'none' });

    port.loadDeferred = undefined;
    port.loadResult = { status: 'none' };
    second.resumeDeferreds[1]!.d.resolve({ sessionId: 's2', configOptions: [] });
    await tick();
    second.closeDeferreds[0]!.d.resolve();
    await switching;
    await resuming;
    state = h.controller.snapshot().state;
    expect(state.sessionId).toBe('s2');
    expect(state.items).toEqual([]);
    expect(state.history).toEqual({ coverage: 'none' });
  });
});

describe('P4 session config gate', () => {
  it('refuses create, resume and switch while a config operation is pending, then allows all three after it settles', async () => {
    const port = new SwitchHistory();
    const h = await readySession(port);
    const pendingConfig = h.controller.setConfig('cfg-pending', 'model', 'm2');
    expect(h.controller.snapshot().state.configPending).toBe(true);
    expect(h.client.configRequests).toHaveLength(1);
    const before = h.controller.snapshot().state;
    expect(before.canSwitch).toBe(false);

    // All three lifecycle operations are receipt-only while the config RPC is still in flight.
    await h.controller.createSession('create-while-config-pending');
    await h.controller.resumeSession('resume-while-config-pending', 's2');
    await h.controller.switchSession('switch-while-config-pending', 's2');
    expect(h.client.newRequests).toHaveLength(1);
    expect(h.client.resumeDeferreds).toHaveLength(0);
    expect(h.client.closeDeferreds).toHaveLength(0);
    expect(h.client.callOrder).toEqual([]);
    const blocked = h.controller.snapshot().state;
    expect(blocked.version).toBe(before.version);
    expect(blocked.sessionState).toBe('ready');
    expect(blocked.sessionId).toBe('s1');
    expect(blocked.configPending).toBe(true);
    expect(blocked.items).toEqual(before.items);

    // The in-flight config response must still apply: the refused calls never bumped the session token.
    h.client.configRequests[0]!.d.resolve(fullConfig('m2'));
    await pendingConfig;
    let state = h.controller.snapshot().state;
    expect(state.configPending).toBe(false);
    expect(state.config).toEqual(fullConfig('m2'));
    expect(state.error).toBeNull();
    expect(state.sessionId).toBe('s1');
    expect(h.client.configRequests).toHaveLength(1);

    // switch works again
    const switching = h.controller.switchSession('switch-after-config', 's2');
    expect(h.client.resumeDeferreds).toHaveLength(1);
    expect(h.client.resumeDeferreds[0]!.sessionId).toBe('s2');
    h.client.resumeDeferreds[0]!.d.resolve({ sessionId: 's2', configOptions: fullConfig('m2') });
    await tick();
    expect(h.client.closeDeferreds).toHaveLength(1);
    h.client.closeDeferreds[0]!.d.resolve();
    await switching;
    state = h.controller.snapshot().state;
    expect(state.sessionState).toBe('ready');
    expect(state.sessionId).toBe('s2');
    expect(state.configPending).toBe(false);
    expect(state.error).toBeNull();

    // resume works again
    const resuming = h.controller.resumeSession('resume-after-config', 's3');
    expect(h.client.resumeDeferreds).toHaveLength(2);
    expect(h.client.resumeDeferreds[1]!.sessionId).toBe('s3');
    h.client.resumeDeferreds[1]!.d.resolve({ sessionId: 's3', configOptions: fullConfig('m2') });
    await resuming;
    state = h.controller.snapshot().state;
    expect(state.sessionState).toBe('ready');
    expect(state.sessionId).toBe('s3');
    expect(state.configPending).toBe(false);
    expect(state.error).toBeNull();

    // create works again
    const creating = h.controller.createSession('create-after-config');
    expect(h.client.newRequests).toHaveLength(2);
    h.client.newRequests[1]!.d.resolve({ sessionId: 's4', configOptions: fullConfig('m2') });
    await creating;
    state = h.controller.snapshot().state;
    expect(state.sessionState).toBe('ready');
    expect(state.sessionId).toBe('s4');
    expect(state.configPending).toBe(false);
    expect(state.error).toBeNull();
    expect(state.canSwitch).toBe(true);
  });
});

describe('AcpClient close tracking', () => {
  it('keeps session tracking when session/close fails and drops it only after success', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const decide = vi.fn(() => 'allow_once' as const);
    const client = new AcpClient(input, output, decide);
    const queued: any[] = [];
    const waiters: Array<(message: any) => void> = [];
    let buffer = '';
    output.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.trim()) {
          const message = JSON.parse(line);
          const waiter = waiters.shift();
          if (waiter) waiter(message); else queued.push(message);
        }
        index = buffer.indexOf('\n');
      }
    });
    const next = (): Promise<any> => {
      const message = queued.shift();
      if (message) return Promise.resolve(message);
      return new Promise(resolve => waiters.push(resolve));
    };
    const send = (data: object) => { input.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n'); };

    const created = client.newSession('D:/demo');
    const createdFrame = await next();
    send({ id: createdFrame.id, result: { sessionId: 's1' } });
    await created;

    const closing = client.closeSession('s1');
    const closeFrame = await next();
    expect(closeFrame).toMatchObject({ method: 'session/close', params: { sessionId: 's1' } });
    send({ id: closeFrame.id, error: { code: -32603, message: 'close failed' } });
    await expect(closing).rejects.toThrow();

    // The failed close must not look closed: the session still routes permissions to the decider.
    send({ id: 100, method: 'session/request_permission', params: {
      sessionId: 's1', toolCall: { toolCallId: 'tool-1' },
      options: [{ kind: 'allow_once', optionId: 'A', name: 'Allow' }],
    } });
    const permission = await next();
    expect(permission).toMatchObject({ id: 100, result: { outcome: { outcome: 'selected', optionId: 'A' } } });
    expect(decide).toHaveBeenCalledTimes(1);

    const closingAgain = client.closeSession('s1');
    const retryFrame = await next();
    expect(retryFrame).toMatchObject({ method: 'session/close', params: { sessionId: 's1' } });
    send({ id: retryFrame.id, result: {} });
    await closingAgain;

    send({ id: 101, method: 'session/request_permission', params: {
      sessionId: 's1', toolCall: { toolCallId: 'tool-2' },
      options: [{ kind: 'allow_once', optionId: 'A', name: 'Allow' }],
    } });
    const denied = await next();
    expect(denied).toMatchObject({ id: 101, result: { outcome: { outcome: 'cancelled' } } });
    expect(decide).toHaveBeenCalledTimes(1);
    client.close();
  });
});
