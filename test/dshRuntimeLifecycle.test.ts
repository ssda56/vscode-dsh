import { EventEmitter } from 'node:events';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DshRuntime, type RuntimeIo } from '../src/extension/runtime/dshRuntime.js';
import type { AgentClient, AgentInitializeResult } from '../src/protocol/agentClient.js';
import type { EnvStatus } from '../src/shared/messages.js';
import { SessionController } from '../src/extension/session/sessionController.js';
import { deferred, MockAgentClient } from './mockAgentClient.js';

const options = { root: 'D:/ws', configuredPath: '', timeout: 45000 };
const initResult: AgentInitializeResult = {
  agentName: 'fake-agent', capabilities: { list: true, resume: true, close: true, image: false },
};

function makeChild(autoCloseOnStdinEnd = true) {
  const killCalls: Array<string | undefined> = [];
  const emitter = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const stdin = new PassThrough();
  const child = Object.assign(emitter, {
    stdin, stdout: new PassThrough(), stderr: new PassThrough(),
    pid: 9876, exitCode: null as number | null, signalCode: null as string | null,
    kill: (signal?: string) => {
      killCalls.push(signal);
      queueMicrotask(() => emitExit('SIGKILL', signal ? 1 : 0));
      return true;
    },
  });
  const emitExit = (signal: string | null, code: number | null) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.signalCode = signal;
    child.exitCode = signal ? null : code;
    child.emit('exit', code, signal);
    child.emit('close', code, signal);
  };
  if (autoCloseOnStdinEnd) stdin.on('finish', () => emitExit(null, 0));
  const cast = child as unknown as ChildProcessWithoutNullStreams;
  return { child: cast, killCalls, emitExit, raw: child };
}

class ControlledClient implements AgentClient {
  readonly closed: Promise<void>;
  private readonly closedD = deferred<void>();
  readonly initD = deferred<AgentInitializeResult>();
  drainD: Promise<void> | undefined;
  closeCount = 0;
  drainCount = 0;
  constructor(private readonly autoInit = true) { this.closed = this.closedD.promise; }
  initialize(): Promise<AgentInitializeResult> { return this.autoInit ? Promise.resolve(initResult) : this.initD.promise; }
  async listSessions() { return { sessions: [] }; }
  async newSession() { return { sessionId: 's1', configOptions: [] }; }
  async resumeSession() { return { sessionId: 's1', configOptions: [] }; }
  async setConfigOption() { return []; }
  async prompt() { return { stopReason: 'end_turn' as const }; }
  async cancel() {}
  async closeSession() {}
  onUpdate() { return () => {}; }
  drain(): Promise<void> { this.drainCount += 1; return this.drainD ?? Promise.resolve(); }
  close(): void { this.closeCount += 1; this.closedD.resolve(); }
  endClosed(): void { this.closedD.resolve(); }
}

function runtimeSetup(ioOverrides: Partial<RuntimeIo> = {}, launchImpl?: () => ChildProcessWithoutNullStreams) {
  const states: EnvStatus[] = [];
  const clients: ControlledClient[] = [];
  const children: ReturnType<typeof makeChild>[] = [];
  const io: RuntimeIo = {
    locate: async () => ({ command: 'node.exe', args: ['bin.js'], displayPath: 'bin.js' }),
    launch: launchImpl ?? (() => { const c = makeChild(); children.push(c); return c.child; }),
    connect: () => { const c = new ControlledClient(true); clients.push(c); return c; },
    ...ioOverrides,
  };
  const runtime = new DshRuntime(s => states.push(s), () => {}, io);
  return { runtime, states, clients, children };
}

afterEach(() => { vi.useRealTimers(); });

describe('DshRuntime safe client access and teardown hardening', () => {
  it('exposes a safe client and connectionId only for a live ready generation', async () => {
    const s = runtimeSetup();
    expect(s.runtime.getClient()).toBeUndefined();
    expect(s.runtime.connectionId).toBeUndefined();
    const starting = s.runtime.ensureStarted(options);
    expect(s.runtime.getConnection()).toBeUndefined();
    await starting;
    const conn = s.runtime.getConnection();
    expect(conn).toBeDefined();
    expect(conn!.client).toBe(s.clients[0]);
    expect(conn!.root).toBe('D:/ws');
    expect(s.runtime.getClient()).toBe(conn!.client);
    expect(s.runtime.connectionId).toBe(conn!.connectionId);

    // Stop invalidates client access synchronously before drain finishes.
    const drainGate = deferred<void>();
    s.clients[0]!.drainD = drainGate.promise;
    const stopping = s.runtime.stop();
    expect(s.runtime.getClient()).toBeUndefined();
    expect(s.runtime.getConnection()).toBeUndefined();
    expect(s.runtime.connectionId).toBeUndefined();
    expect(s.children[0]!.child.stdin.writableEnded).toBe(false);
    drainGate.resolve();
    await stopping;
    expect(s.children[0]!.child.stdin.writableEnded).toBe(true);
    expect(s.clients[0]!.closeCount).toBe(1);
  });

  it('clears ready access immediately on checking and on client.closed', async () => {
    const slowFirst = new ControlledClient(false);
    const supplied = [slowFirst, new ControlledClient(true), new ControlledClient(true)];
    const states: EnvStatus[] = [];
    const custom = new DshRuntime(s => states.push(s), () => {}, {
      locate: async () => ({ command: 'node.exe', args: [], displayPath: 'bin.js' }),
      launch: () => makeChild().child,
      connect: () => supplied.shift()!,
    });
    const starting = custom.ensureStarted(options);
    await Promise.resolve(); await Promise.resolve();
    expect(custom.getConnection()).toBeUndefined();
    slowFirst.initD.resolve(initResult);
    await starting;
    expect(custom.getClient()).toBe(slowFirst);
    const firstId = custom.connectionId!;

    // Restart publishes checking and immediately hides old client (old generation aborted).
    const restarting = custom.ensureStarted(options, true);
    expect(states.at(-1)?.state).toBe('checking');
    expect(custom.getClient()).toBeUndefined();
    await restarting;
    expect(custom.connectionId).toBeDefined();
    expect(custom.connectionId).not.toBe(firstId);

    // Active transport closed promise triggers disconnect and hides client.
    const live = custom.getConnection()!.client as ControlledClient;
    live.endClosed();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(custom.getClient()).toBeUndefined();
    expect(states.at(-1)).toEqual({ state: 'process_error', reason: 'disconnect' });
    await custom.stop();
  });
  it('cleans up spawned child when connect() throws synchronously', async () => {
    const fake = makeChild();
    const states: EnvStatus[] = [];
    const runtime = new DshRuntime(s => states.push(s), () => {}, {
      locate: async () => ({ command: 'node.exe', args: [], displayPath: 'bin.js' }),
      launch: () => fake.child,
      connect: () => { throw new Error('stream wrap failed'); },
    });
    await runtime.ensureStarted(options);
    expect(fake.killCalls.length).toBeGreaterThan(0);
    expect(fake.child.stdin.writableEnded).toBe(true);
    expect(states.at(-1)).toEqual({ state: 'process_error', reason: 'launch' });
    expect(runtime.getConnection()).toBeUndefined();
    await runtime.stop();
  });

  it.each(['nonzero', 'reject'] as const)('falls back to child.kill when taskkill fails (%s)', async (mode) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'queueMicrotask'] });
    const fake = makeChild(false);
    const runTaskkill = vi.fn(async () => {
      if (mode === 'reject') throw new Error('EPERM spawning taskkill');
      return 1; // Non-zero exit code from taskkill.exe.
    });
    const { runtime } = runtimeSetup({
      platform: 'win32',
      systemRoot: 'C:\\Windows',
      runTaskkill,
    }, () => fake.child);
    await runtime.ensureStarted(options);
    expect(runtime.getClient()).toBeDefined();

    const stopping = runtime.stop();
    // Advance past the 3s graceful EOF budget.
    await vi.advanceTimersByTimeAsync(3000);
    // Flush taskkill promise + child.kill microtask chain without real sleeps.
    await vi.advanceTimersByTimeAsync(0);
    await stopping;
    expect(runTaskkill).toHaveBeenCalledOnce();
    expect(fake.killCalls).toContain('SIGKILL');
    expect(runtime.getClient()).toBeUndefined();
    vi.useRealTimers();
  });

  it('shutdown flow cancels active turn and settles before runtime.stop/drain', async () => {
    const order: string[] = [];
    const client = new MockAgentClient();
    const origCancel = client.cancel.bind(client);
    client.cancel = (sessionId: string) => { order.push('cancel'); return origCancel(sessionId); };
    const origDrain = client.drain.bind(client);
    client.drain = async () => { order.push('drain'); return origDrain(); };

    const fake = makeChild(true);
    const session = new SessionController('en', () => {}, { createId: () => 'turn-shutdown-1' });
    const runtime = new DshRuntime(status => {
      session.setEnvironment(status, status.state === 'ready' ? runtime.getConnection() : undefined);
    }, () => {}, {
      locate: async () => ({ command: 'node.exe', args: [], displayPath: 'bin.js' }),
      launch: () => fake.child,
      connect: () => client,
    });
    await runtime.ensureStarted(options);
    client.newRequests[0]!.d.resolve({ sessionId: 's1', configOptions: [] });
    await Promise.resolve(); await Promise.resolve();
    expect(session.snapshot().state.sessionState).toBe('ready');
    session.edit({ type: 'draft/update', draftEpoch: 0, clientId: 'view', sequence: 1, editId: 'e1', text: 'go' });
    const p = session.prompt({ operationId: 'op-shutdown', draftEpoch: 0 });
    const combined = (async () => { await session.shutdown(); await runtime.stop(); })();
    expect(order).toEqual(['cancel']);
    client.promptRequests[0]!.d.resolve({ stopReason: 'cancelled' });
    await Promise.all([p, combined]);
    expect(order).toEqual(['cancel', 'drain']);
  });});
