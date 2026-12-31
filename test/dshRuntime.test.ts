import { EventEmitter } from 'node:events';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { DshRuntime } from '../src/extension/runtime/dshRuntime.js';
import { AcpClient } from '../src/protocol/acpClient.js';
import type { EnvStatus } from '../src/shared/messages.js';

const options = { root: 'D:/work', configuredPath: '', timeout: 45000 };
function setup(auto = true) {
  const states: EnvStatus[] = [];
  const log = vi.fn();
  const children: ChildProcessWithoutNullStreams[] = [];
  const frames: string[] = [];
  function launch() {
    const stdout = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(),
      stdout, stderr: new PassThrough() }) as unknown as ChildProcessWithoutNullStreams;
    child.stdin.on('finish', () => { stdout.end(); child.emit('exit', 0); child.emit('close', 0); });
    child.stdin.on('data', data => {
      const msg = JSON.parse(String(data));
      frames.push(msg.method);
      if (auto) stdout.write(Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: msg.id,
        result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {} } } } }) + '\n'));
    });
    children.push(child);
    return child;
  }
  const runtime = new DshRuntime(state => states.push(state), log, {
    locate: async () => ({ command: 'node.exe', args: [], displayPath: 'bin.js' }),
    launch, connect: child => new AcpClient(child.stdout, child.stdin),
  });
  return { states, log, children, runtime, frames };
}

describe('workspace runtime', () => {
  it('shares one startup, reports disconnect, ignores stale events and can restart', async () => {
    const { states, children, runtime, frames, log } = setup();
    const starting = runtime.ensureStarted(options);
    expect(runtime.ensureStarted(options)).toBe(starting);
    await starting;
    expect(children).toHaveLength(1);
    expect(frames).toEqual(['initialize']);
    expect(states.at(-1)).toMatchObject({ state: 'ready', capabilities: { list: true, resume: false } });
    children[0]!.stderr.emit('data', Buffer.from('private-content'));
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-content');
    children[0]!.emit('exit', 1);
    expect(states.at(-1)).toEqual({ state: 'process_error', reason: 'disconnect' });
    await runtime.ensureStarted(options);
    expect(children).toHaveLength(2);
    expect(children[0]!.stdin.writableEnded).toBe(true);
    children[0]!.emit('error', new Error('late'));
    expect(states.at(-1)?.state).toBe('ready');
    await runtime.stop();
    expect(children[1]!.stdin.writableEnded).toBe(true);
  });

  it('aborts a stalled handshake on spawn error without waiting for timeout', async () => {
    const { states, children, runtime, frames } = setup(false);
    const starting = runtime.ensureStarted(options);
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    children[0]!.emit('error', new Error('ENOENT'));
    await starting; await runtime.stop();
    expect(states.at(-1)).toEqual({ state: 'process_error', reason: 'launch' });
  });

  it('times out cleanly and permits an explicit retry', async () => {
    const { states, children, runtime, frames } = setup(false);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const starting = runtime.ensureStarted({ ...options, timeout: 1 });
      await vi.advanceTimersByTimeAsync(44999);
      expect(states.at(-1)?.state).toBe('checking');
      await vi.advanceTimersByTimeAsync(1);
      await starting;
      expect(states.at(-1)).toEqual({ state: 'process_error', reason: 'timeout' });
    } finally { vi.useRealTimers(); }
    const retry = runtime.ensureStarted(options, true);
    await vi.waitFor(() => expect(frames).toHaveLength(2));
    expect(children[0]!.stdin.writableEnded).toBe(true);
    children[1]!.stdout.push(JSON.stringify({ jsonrpc: '2.0', id: 0, result: { protocolVersion: 1 } }) + '\n');
    await retry;
    expect(states.at(-1)?.state).toBe('ready');
    await runtime.stop();
  });

  it('stops an unfinished startup on disposal', async () => {
    const { states, children, runtime, frames } = setup(false);
    const starting = runtime.ensureStarted(options);
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    await Promise.all([starting, runtime.stop()]);
    expect(children[0]!.stdin.writableEnded).toBe(true);
    expect(states.map(s => s.state)).toEqual(['checking']);
  });
});
