import type * as vscode from 'vscode';
import { describe, expect, it } from 'vitest';
import {
  TerminalContextCollector,
  redactTerminalText,
  type TerminalContextLimits,
} from '../src/extension/context/terminalContext.js';
import { MAX_CHIP_COMMAND_CHARS, MAX_TERMINAL_CONTENT_CHARS } from '../src/extension/session/contextChips.js';

type Listener<T> = (event: T) => unknown;

function eventSource<T>() {
  const listeners = new Set<Listener<T>>();
  const event: vscode.Event<T> = listener => {
    listeners.add(listener);
    return { dispose: () => { listeners.delete(listener); } };
  };
  return {
    event,
    fire(value: T): void {
      for (const listener of [...listeners]) listener(value);
    },
    listenerCount(): number { return listeners.size; },
  };
}

type StreamItem =
  | { readonly type: 'chunk'; readonly value: string }
  | { readonly type: 'end' }
  | { readonly type: 'error'; readonly error: unknown };

interface PendingNext {
  resolve: (result: IteratorResult<string>) => void;
  reject: (reason: unknown) => void;
}

function controlledStream() {
  const queue: StreamItem[] = [];
  let pendingNext: PendingNext | undefined;
  let closed = false;
  const state = { readCalls: 0, nextCalls: 0, returnCalls: 0 };

  const iterator: AsyncIterator<string> = {
    next() {
      state.nextCalls += 1;
      const item = queue.shift();
      if (item) {
        if (item.type === 'chunk') return Promise.resolve({ value: item.value, done: false });
        if (item.type === 'end') return Promise.resolve({ value: undefined, done: true });
        return Promise.reject(item.error);
      }
      if (closed) return Promise.resolve({ value: undefined, done: true });
      return new Promise<IteratorResult<string>>((resolve, reject) => {
        pendingNext = { resolve, reject };
      });
    },
    return() {
      state.returnCalls += 1;
      closed = true;
      return Promise.resolve({ value: undefined, done: true });
    },
  };
  const iterable: AsyncIterable<string> = {
    [Symbol.asyncIterator]: () => iterator,
  };
  const deliver = (item: StreamItem): void => {
    if (pendingNext) {
      const next = pendingNext;
      pendingNext = undefined;
      if (item.type === 'chunk') next.resolve({ value: item.value, done: false });
      else if (item.type === 'end') next.resolve({ value: undefined, done: true });
      else next.reject(item.error);
      return;
    }
    if (closed) return;
    queue.push(item);
  };
  return {
    iterable,
    state,
    push(value: string): void { deliver({ type: 'chunk', value }); },
    end(): void { deliver({ type: 'end' }); },
    fail(error: unknown): void { deliver({ type: 'error', error }); },
  };
}

function fakeTerminal(name: string): vscode.Terminal {
  return { name } as unknown as vscode.Terminal;
}

function fakeExecution(
  command: string,
  stream: ReturnType<typeof controlledStream>,
): vscode.TerminalShellExecution {
  return {
    commandLine: { value: command, confidence: 2, isTrusted: true },
    cwd: undefined,
    read: () => {
      stream.state.readCalls += 1;
      return stream.iterable;
    },
  } as unknown as vscode.TerminalShellExecution;
}

function setCommandLine(execution: vscode.TerminalShellExecution, command: string): void {
  (execution as unknown as {
    commandLine: { value: string; confidence: number; isTrusted: boolean };
  }).commandLine = { value: command, confidence: 2, isTrusted: true };
}

function startEvent(
  terminal: vscode.Terminal, execution: vscode.TerminalShellExecution,
): vscode.TerminalShellExecutionStartEvent {
  return { terminal, execution, shellIntegration: {} } as unknown as vscode.TerminalShellExecutionStartEvent;
}

function endEvent(
  terminal: vscode.Terminal, execution: vscode.TerminalShellExecution, exitCode: number | undefined,
): vscode.TerminalShellExecutionEndEvent {
  return {
    terminal, execution, exitCode, shellIntegration: {},
  } as unknown as vscode.TerminalShellExecutionEndEvent;
}

function makeHarness(options: {
  enabled?: boolean;
  limits?: Partial<TerminalContextLimits>;
} = {}) {
  const start = eventSource<vscode.TerminalShellExecutionStartEvent>();
  const end = eventSource<vscode.TerminalShellExecutionEndEvent>();
  const close = eventSource<vscode.Terminal>();
  let id = 0;
  const collector = new TerminalContextCollector({
    events: {
      onDidStartTerminalShellExecution: start.event,
      onDidEndTerminalShellExecution: end.event,
      onDidCloseTerminal: close.event,
    },
    enabled: options.enabled ?? true,
    ...(options.limits ? { limits: options.limits } : {}),
    createId: () => 'id-' + (++id),
  });
  return { collector, start, end, close };
}

function begin(h: ReturnType<typeof makeHarness>, terminal: vscode.Terminal, command: string) {
  const stream = controlledStream();
  const execution = fakeExecution(command, stream);
  h.start.fire(startEvent(terminal, execution));
  return { stream, execution };
}

async function fail(
  h: ReturnType<typeof makeHarness>,
  terminal: vscode.Terminal,
  command: string,
  output: string,
  ...exitCodeArgument: [(number | undefined)?]
): Promise<void> {
  const actualExit = exitCodeArgument.length === 0 ? 1 : exitCodeArgument[0];
  const run = begin(h, terminal, command);
  if (output) run.stream.push(output);
  run.stream.end();
  h.end.fire(endEvent(terminal, run.execution, actualExit));
  await tick();
}

const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

describe('TerminalContextCollector enablement and immediate reading', () => {
  it('does not subscribe or read before the user enables capture', () => {
    const h = makeHarness({ enabled: false });
    const terminal = fakeTerminal('one');
    const stream = controlledStream();
    const execution = fakeExecution('echo blocked', stream);

    h.start.fire(startEvent(terminal, execution));
    expect(h.collector.enabled).toBe(false);
    expect(h.collector.pendingCount).toBe(0);
    expect(h.collector.failureCount).toBe(0);
    expect(h.start.listenerCount()).toBe(0);
    expect(h.end.listenerCount()).toBe(0);
    expect(h.close.listenerCount()).toBe(0);
    expect(stream.state.readCalls).toBe(0);
    expect(stream.state.nextCalls).toBe(0);

    h.collector.setEnabled(true);
    h.collector.setEnabled(true);
    expect(h.collector.enabled).toBe(true);
    expect(h.start.listenerCount()).toBe(1);
    expect(h.end.listenerCount()).toBe(1);
    expect(h.close.listenerCount()).toBe(1);
    h.start.fire(startEvent(terminal, execution));
    expect(stream.state.readCalls).toBe(1);
    expect(stream.state.nextCalls).toBe(1);
    h.collector.dispose();
  });

  it('calls execution.read() and starts pulling synchronously in the start callback', () => {
    const h = makeHarness();
    const terminal = fakeTerminal('sync');
    const stream = controlledStream();
    const execution = fakeExecution('npm test', stream);

    h.start.fire(startEvent(terminal, execution));
    expect(stream.state.readCalls).toBe(1);
    expect(stream.state.nextCalls).toBe(1);
    expect(h.collector.pendingCount).toBe(1);
    expect(h.collector.latestFailure()).toBeNull();
    h.collector.dispose();
  });

  it('disabling unsubscribes, interrupts active readers and clears failures; enabling again works', async () => {
    const h = makeHarness();
    const t1 = fakeTerminal('t1');
    const t2 = fakeTerminal('t2');
    await fail(h, t1, 'first', 'first failure');
    expect(h.collector.latestFailure()).not.toBeNull();

    const second = begin(h, t1, 'sleep 1');
    const third = begin(h, t2, 'sleep 2');
    expect(h.collector.pendingCount).toBe(2);
    h.collector.setEnabled(false);

    expect(h.collector.enabled).toBe(false);
    expect(h.collector.pendingCount).toBe(0);
    expect(h.collector.failureCount).toBe(0);
    expect(h.collector.latestFailure()).toBeNull();
    expect(second.stream.state.returnCalls).toBe(1);
    expect(third.stream.state.returnCalls).toBe(1);
    expect(h.start.listenerCount()).toBe(0);
    expect(h.end.listenerCount()).toBe(0);
    expect(h.close.listenerCount()).toBe(0);

    second.stream.push('late output');
    second.stream.end();
    h.end.fire(endEvent(t1, second.execution, 1));
    h.close.fire(t2);
    await tick();
    expect(h.collector.latestFailure()).toBeNull();

    h.collector.setEnabled(true);
    expect(h.start.listenerCount()).toBe(1);
    const fresh = begin(h, t1, 'fresh');
    fresh.stream.push('new failure');
    fresh.stream.end();
    h.end.fire(endEvent(t1, fresh.execution, 2));
    await tick();
    const chip = h.collector.latestFailure();
    expect(chip).toMatchObject({ command: 'fresh', exitCode: 2 });
    expect(chip?.content).toContain('new failure');
    h.collector.dispose();
  });

  it('reset clears and interrupts while remaining enabled; dispose is final and unsubscribes', async () => {
    const h = makeHarness();
    const terminal = fakeTerminal('reset');
    await fail(h, terminal, 'first', 'first failure');
    const pending = begin(h, terminal, 'pending');
    expect(h.collector.failureCount).toBe(1);
    expect(h.collector.pendingCount).toBe(1);

    h.collector.reset();
    expect(h.collector.enabled).toBe(true);
    expect(h.collector.pendingCount).toBe(0);
    expect(h.collector.failureCount).toBe(0);
    expect(h.collector.latestFailure()).toBeNull();
    expect(pending.stream.state.returnCalls).toBe(1);
    expect(h.start.listenerCount()).toBe(1);

    pending.stream.push('after reset');
    pending.stream.end();
    h.end.fire(endEvent(terminal, pending.execution, 1));
    await tick();
    expect(h.collector.latestFailure()).toBeNull();

    const fresh = begin(h, terminal, 'after reset');
    fresh.stream.push('fresh failure');
    fresh.stream.end();
    h.end.fire(endEvent(terminal, fresh.execution, 3));
    await tick();
    expect(h.collector.latestFailure()?.content).toContain('fresh failure');

    const active = begin(h, terminal, 'still running');
    h.collector.dispose();
    expect(h.collector.disposed).toBe(true);
    expect(h.collector.enabled).toBe(false);
    expect(h.collector.pendingCount).toBe(0);
    expect(h.collector.failureCount).toBe(0);
    expect(active.stream.state.returnCalls).toBe(1);
    expect(h.start.listenerCount()).toBe(0);
    expect(h.end.listenerCount()).toBe(0);
    expect(h.close.listenerCount()).toBe(0);

    h.collector.setEnabled(true);
    expect(h.collector.enabled).toBe(false);
    expect(h.start.listenerCount()).toBe(0);
    const afterDispose = begin(h, terminal, 'ignored');
    expect(afterDispose.stream.state.readCalls).toBe(0);
  });
});

describe('TerminalContextCollector failure settlement', () => {
  it('waits for the end event after the stream drains, then retains a short non-zero summary', async () => {
    const h = makeHarness();
    const terminal = fakeTerminal('short');
    const run = begin(h, terminal, 'npm test');
    run.stream.push('FAIL src/a.test.ts');
    run.stream.end();
    await tick();
    expect(h.collector.latestFailure()).toBeNull();
    expect(h.collector.pendingCount).toBe(1);

    h.end.fire(endEvent(terminal, run.execution, 1));
    await tick();
    const chip = h.collector.latestFailure();
    expect(chip).not.toBeNull();
    expect(chip).toMatchObject({
      kind: 'terminal', command: 'npm test', exitCode: 1, truncated: false,
    });
    expect(chip?.content).toContain('FAIL src/a.test.ts');
    expect(chip!.id.length).toBeLessThanOrEqual(64);
    expect(h.collector.pendingCount).toBe(0);
    expect(h.collector.failureCount).toBe(1);

    chip!.content = 'tampered';
    expect(h.collector.latestFailure()?.content).toContain('FAIL src/a.test.ts');
    h.collector.dispose();
  });

  it('records exitCode on the end event but holds settlement until the stream drains', async () => {
    const h = makeHarness();
    const terminal = fakeTerminal('end-first');
    const run = begin(h, terminal, 'long-running');
    h.end.fire(endEvent(terminal, run.execution, 2));
    await tick();
    expect(h.collector.latestFailure()).toBeNull();
    expect(h.collector.pendingCount).toBe(1);

    run.stream.push('partial output');
    await tick();
    expect(h.collector.latestFailure()).toBeNull();
    expect(h.collector.pendingCount).toBe(1);

    run.stream.end();
    await tick();
    const chip = h.collector.latestFailure();
    expect(chip).toMatchObject({ command: 'long-running', exitCode: 2, truncated: false });
    expect(chip?.content).toBe('partial output');
    expect(h.collector.pendingCount).toBe(0);
    h.collector.dispose();
  });

  it('does not keep empty or whitespace-only output and clears a stale failure for that terminal', async () => {
    const h = makeHarness();
    const terminal = fakeTerminal('silent');
    await fail(h, terminal, 'first', 'first failure');
    expect(h.collector.latestFailure()).not.toBeNull();

    await fail(h, terminal, 'no-output', '');
    expect(h.collector.latestFailure()).toBeNull();
    expect(h.collector.failureCount).toBe(0);
    expect(h.collector.pendingCount).toBe(0);

    await fail(h, terminal, 'only-whitespace', '\x1b[31m   \n\t  \x1b[0m');
    expect(h.collector.latestFailure()).toBeNull();
    expect(h.collector.failureCount).toBe(0);
    h.collector.dispose();
  });

  it('never treats zero, unknown or non-integer exit codes as failures', async () => {
    for (const code of [0, undefined, NaN, 1.5, Number.POSITIVE_INFINITY]) {
      const h = makeHarness();
      const terminal = fakeTerminal('code-' + String(code));
      await fail(h, terminal, 'something', 'some output', code);
      expect(h.collector.latestFailure()).toBeNull();
      expect(h.collector.failureCount).toBe(0);
      expect(h.collector.pendingCount).toBe(0);
      h.collector.dispose();
    }
  });

  it('bounds large output to the tail of the content limit and marks truncation', async () => {
    const h = makeHarness();
    const terminal = fakeTerminal('large');
    const run = begin(h, terminal, 'generate');
    run.stream.push('HEAD-MARKER\n');
    for (let index = 0; index < 120; index += 1) run.stream.push('a'.repeat(2000));
    run.stream.push('\nTAIL-MARKER');
    run.stream.end();
    h.end.fire(endEvent(terminal, run.execution, 7));
    await tick();

    const chip = h.collector.latestFailure();
    expect(chip).not.toBeNull();
    expect(chip!.truncated).toBe(true);
    expect(chip!.content.length).toBeLessThanOrEqual(MAX_TERMINAL_CONTENT_CHARS);
    expect(chip!.content).not.toContain('HEAD-MARKER');
    expect(chip!.content).toContain('TAIL-MARKER');
    expect(chip!.exitCode).toBe(7);
    h.collector.dispose();
  });

  it('redacts a huge credential value before trimming overflowing output', async () => {
    const h = makeHarness();
    const terminal = fakeTerminal('huge-secret');
    const run = begin(h, terminal, 'cat secret');
    run.stream.push('token=');
    for (let index = 0; index < 120; index += 1) run.stream.push('S'.repeat(2000));
    run.stream.push('\nEND');
    run.stream.end();
    h.end.fire(endEvent(terminal, run.execution, 1));
    await tick();

    const chip = h.collector.latestFailure();
    expect(chip).not.toBeNull();
    expect(chip!.truncated).toBe(true);
    expect(chip!.content).toContain('[redacted]');
    expect(chip!.content).toContain('END');
    expect(chip!.content).not.toMatch(/S{16}/);
    h.collector.dispose();
  });

  it('strips ANSI/CR bytes and redacts common credentials in output and command', async () => {
    const h = makeHarness({ limits: { maxContentChars: 4096 } });
    const terminal = fakeTerminal('redact');
    const command = 'curl -H "Authorization: Bearer commandBearer123" --token command-token-456 https://alice:urlSecret@example.test';
    const output = [
      '\x1b[31mFAIL\x1b[0m',
      'password=valuePwd1',
      'api_key: valueKey2',
      '"clientSecret": "valueSecret3"',
      'Authorization: Basic dmFsdWVBdXRoNA==',
      'Bearer valueBearer5',
      'https://alice:valueUrl6@example.test/repo.git',
      'standalone sk-liveValue7abcdef',
      'ghp_' + 'A'.repeat(24),
      'curl -u alice:valueCurl8 https://example.test',
      '--token valueFlag9',
      'token=valueToken10',
      'AWS_SECRET_ACCESS_KEY=valueAws11',
    ].join('\r\n');
    const run = begin(h, terminal, command);
    run.stream.push(output);
    run.stream.end();
    h.end.fire(endEvent(terminal, run.execution, 1));
    await tick();

    const chip = h.collector.latestFailure();
    expect(chip).not.toBeNull();
    expect(chip!.content).not.toMatch(/\x1b/);
    expect(chip!.content).not.toContain('\r');
    expect(chip!.content).toContain('FAIL');
    expect(chip!.content).toContain('[redacted]');
    const secrets = [
      'commandBearer123', 'command-token-456', 'urlSecret',
      'valuePwd1', 'valueKey2', 'valueSecret3', 'dmFsdWVBdXRoNA==', 'valueBearer5',
      'valueUrl6', 'liveValue7abcdef', 'A'.repeat(24), 'valueCurl8', 'valueFlag9',
      'valueToken10', 'valueAws11',
    ];
    for (const secret of secrets) {
      expect(chip!.content).not.toContain(secret);
      if (chip!.command) expect(chip!.command).not.toContain(secret);
    }
    expect(chip!.command).toContain('curl');
    h.collector.dispose();
  });

  it('bounds retained command text to the shared 2K chip limit', async () => {
    const h = makeHarness();
    const terminal = fakeTerminal('long-command');
    await fail(h, terminal, 'echo ' + 'z'.repeat(MAX_CHIP_COMMAND_CHARS + 500), 'failed');
    const chip = h.collector.latestFailure();
    expect(chip).not.toBeNull();
    expect(chip!.command).toHaveLength(MAX_CHIP_COMMAND_CHARS);
    expect(chip!.command!.endsWith('…')).toBe(true);
    h.collector.dispose();
  });

  it('uses a more accurate non-empty command reported at end and falls back to the start value', async () => {
    const h = makeHarness();
    const terminal = fakeTerminal('command-confidence');

    const improved = begin(h, terminal, 'node script.js --partial');
    setCommandLine(improved.execution, 'node script.js --completed --flag');
    improved.stream.push('failed');
    improved.stream.end();
    h.end.fire(endEvent(terminal, improved.execution, 1));
    await tick();
    expect(h.collector.latestFailure()?.command).toBe('node script.js --completed --flag');

    const fallback = begin(h, terminal, 'kept from start');
    setCommandLine(fallback.execution, '   ');
    fallback.stream.push('failed again');
    fallback.stream.end();
    h.end.fire(endEvent(terminal, fallback.execution, 2));
    await tick();
    const chip = h.collector.latestFailure();
    expect(chip?.command).toBe('kept from start');
    expect(chip?.exitCode).toBe(2);
    h.collector.dispose();
  });

  it('discards a read that throws instead of retaining an incomplete failure', async () => {
    const h = makeHarness();
    const terminal = fakeTerminal('broken-stream');
    const run = begin(h, terminal, 'broken');
    run.stream.push('partial');
    run.stream.fail(new Error('stream failed'));
    await tick();
    expect(h.collector.pendingCount).toBe(0);
    expect(h.collector.latestFailure()).toBeNull();

    h.end.fire(endEvent(terminal, run.execution, 1));
    await tick();
    expect(h.collector.latestFailure()).toBeNull();
    h.collector.dispose();
  });
});

describe('TerminalContextCollector streaming redaction', () => {
  it('redacts bearer tokens delivered in one chunk or split across chunks and keeps trailing output', async () => {
    const h = makeHarness();
    const terminal = fakeTerminal('bearer-small');

    const single = begin(h, terminal, 'print-token');
    single.stream.push('Bearer oneChunkSecret tail-after-single\n');
    single.stream.end();
    h.end.fire(endEvent(terminal, single.execution, 1));
    await tick();
    const first = h.collector.latestFailure();
    expect(first).not.toBeNull();
    expect(first!.truncated).toBe(false);
    expect(first!.content).not.toContain('oneChunkSecret');
    expect(first!.content).toContain('Bearer [redacted]');
    expect(first!.content).toContain('tail-after-single');

    const split = begin(h, terminal, 'print-split-token');
    split.stream.push('Bearer ');
    split.stream.push('sec');
    split.stream.push('retPart');
    split.stream.push('XYZ');
    split.stream.push('\ntail-after-split\n');
    split.stream.end();
    h.end.fire(endEvent(terminal, split.execution, 2));
    await tick();
    const second = h.collector.latestFailure();
    expect(second).not.toBeNull();
    expect(second!.content).not.toContain('retPart');
    expect(second!.content).not.toContain('XYZ');
    expect(second!.content).not.toContain('secretPartXYZ');
    expect(second!.content).toContain('[redacted]');
    expect(second!.content).toContain('tail-after-split');
    h.collector.dispose();
  });

  it('does not leak an overlong bearer token suffix when truncation happens between chunks', async () => {
    const h = makeHarness();
    const terminal = fakeTerminal('bearer-overlong');
    const run = begin(h, terminal, 'print-huge-token');
    run.stream.push('Bearer ' + 'A'.repeat(70_000));
    run.stream.push('A'.repeat(90_000));
    run.stream.push('\nTAIL-MARKER');
    run.stream.end();
    h.end.fire(endEvent(terminal, run.execution, 1));
    await tick();

    const chip = h.collector.latestFailure();
    expect(chip).not.toBeNull();
    expect(chip!.truncated).toBe(true);
    expect(chip!.content).toContain('[redacted]');
    expect(chip!.content).not.toMatch(/A{8}/);
    expect(chip!.content).toContain('TAIL-MARKER');

    const exact = begin(h, terminal, 'print-exact-huge-token');
    exact.stream.push('Bearer ' + 'A'.repeat(160_000));
    exact.stream.push('\nEXACT-TAIL');
    exact.stream.end();
    h.end.fire(endEvent(terminal, exact.execution, 2));
    await tick();
    const exactChip = h.collector.latestFailure();
    expect(exactChip).not.toBeNull();
    expect(exactChip!.truncated).toBe(true);
    expect(exactChip!.content).toContain('[redacted]');
    expect(exactChip!.content).not.toMatch(/A{8}/);
    expect(exactChip!.content).toContain('EXACT-TAIL');
    h.collector.dispose();
  });

  it('keeps hiding a long JWT suffix after its prefix was redacted in an earlier chunk', async () => {
    const h = makeHarness({ limits: { maxContentChars: 64 } });
    const terminal = fakeTerminal('jwt-overlong');
    const run = begin(h, terminal, 'print-jwt');
    run.stream.push('id=eyJ' + 'A'.repeat(2000) + '.' + 'B'.repeat(2000) + '.' + 'C'.repeat(1000));
    run.stream.push('C'.repeat(5000));
    run.stream.push('\nJWT-TAIL\n');
    run.stream.end();
    h.end.fire(endEvent(terminal, run.execution, 1));
    await tick();

    const chip = h.collector.latestFailure();
    expect(chip).not.toBeNull();
    expect(chip!.truncated).toBe(true);
    expect(chip!.content).toContain('JWT-TAIL');
    expect(chip!.content).toContain('[redacted]');
    expect(chip!.content).not.toMatch(/A{16}/);
    expect(chip!.content).not.toMatch(/B{16}/);
    expect(chip!.content).not.toMatch(/C{16}/);
    h.collector.dispose();
  });

  it('hides an unclosed PEM private key block across chunks until END arrives', async () => {
    const h = makeHarness({ limits: { maxContentChars: 256 } });
    const terminal = fakeTerminal('pem-cross-block');
    const run = begin(h, terminal, 'cat key');
    run.stream.push('before\n-----BEGIN PRIVATE KEY-----\n');
    run.stream.push('PEMSECRET'.repeat(800));
    run.stream.push('MORE-PEM-SECRET\n');
    run.stream.push('-----END PRIVATE KEY-----\nafter-marker\n');
    run.stream.end();
    h.end.fire(endEvent(terminal, run.execution, 1));
    await tick();

    const chip = h.collector.latestFailure();
    expect(chip).not.toBeNull();
    expect(chip!.truncated).toBe(true);
    expect(chip!.content).toContain('before');
    expect(chip!.content).toContain('[redacted private key]');
    expect(chip!.content).toContain('after-marker');
    expect(chip!.content).not.toContain('PEMSECRET');
    expect(chip!.content).not.toContain('MORE-PEM-SECRET');
    expect(chip!.content).not.toContain('BEGIN PRIVATE KEY');
    expect(chip!.content).not.toContain('END PRIVATE KEY');
    h.collector.dispose();
  });

  it('hides an unclosed quoted secret across chunks and resumes at the closing quote', async () => {
    const h = makeHarness({ limits: { maxContentChars: 256 } });
    const terminal = fakeTerminal('quoted-secret');
    const run = begin(h, terminal, 'print-config');
    run.stream.push('password="');
    run.stream.push('QuotedSecret'.repeat(500));
    run.stream.push('endOfSecret"\nafter-quoted\n');
    run.stream.end();
    h.end.fire(endEvent(terminal, run.execution, 1));
    await tick();

    const chip = h.collector.latestFailure();
    expect(chip).not.toBeNull();
    expect(chip!.truncated).toBe(true);
    expect(chip!.content).toContain('[redacted]');
    expect(chip!.content).toContain('after-quoted');
    expect(chip!.content).not.toContain('QuotedSecret');
    expect(chip!.content).not.toContain('endOfSecret');
    h.collector.dispose();
  });

  it('hides multiline unclosed single/double quoted secrets in one shot and keeps text after closing quotes', () => {
    const doubleUnclosed = redactTerminalText('before password="abc\nSECRETPART2');
    expect(doubleUnclosed).not.toContain('abc');
    expect(doubleUnclosed).not.toContain('SECRETPART2');
    expect(doubleUnclosed).toContain('before');
    expect(doubleUnclosed).toContain('[redacted]');

    const singleUnclosed = redactTerminalText("password='abc\nSECRETPART2");
    expect(singleUnclosed).not.toContain('abc');
    expect(singleUnclosed).not.toContain('SECRETPART2');
    expect(singleUnclosed).toContain('[redacted]');

    const closedMultiline = redactTerminalText('password="abc\nCLOSEDSECRET" rest-after');
    expect(closedMultiline).not.toContain('abc');
    expect(closedMultiline).not.toContain('CLOSEDSECRET');
    expect(closedMultiline).toContain('rest-after');
  });

  it('keeps multiline unclosed quote state across chunks and newlines without leaking or losing post-close rest', async () => {
    const h = makeHarness({ limits: { maxContentChars: 128 } });
    const terminal = fakeTerminal('multiline-quote-chunks');

    // Never closed: newlines inside the value must not reset quote state or leak body text.
    const openRun = begin(h, terminal, 'print-config');
    openRun.stream.push('password="abc\n');
    openRun.stream.push('SECRETPART2\n');
    openRun.stream.push('STILL-SECRET-LINE\n');
    openRun.stream.end();
    h.end.fire(endEvent(terminal, openRun.execution, 1));
    await tick();
    const openChip = h.collector.latestFailure();
    expect(openChip).not.toBeNull();
    expect(openChip!.content).toContain('[redacted]');
    for (const leak of ['abc', 'SECRETPART2', 'STILL-SECRET-LINE']) {
      expect(openChip!.content).not.toContain(leak);
    }

    // Closed on a later line: everything inside quotes stays hidden, rest survives.
    const closedRun = begin(h, terminal, 'print-config');
    closedRun.stream.push("token='part-one\n");
    closedRun.stream.push("PART-TWO\n");
    closedRun.stream.push("part-three'");
    closedRun.stream.push('\nREST-AFTER-CLOSE\n');
    closedRun.stream.end();
    h.end.fire(endEvent(terminal, closedRun.execution, 1));
    await tick();
    const closedChip = h.collector.latestFailure();
    expect(closedChip).not.toBeNull();
    expect(closedChip!.content).toContain('REST-AFTER-CLOSE');
    for (const leak of ['part-one', 'PART-TWO', 'part-three']) {
      expect(closedChip!.content).not.toContain(leak);
    }
    h.collector.dispose();
  });

  it('does not leak multiline quoted secrets under capacity truncation', async () => {
    const h = makeHarness({ limits: { maxContentChars: 64 } });
    const terminal = fakeTerminal('multiline-quote-capacity');

    const openRun = begin(h, terminal, 'print-config');
    openRun.stream.push('password="abc\n');
    openRun.stream.push('TRUNCSECRET'.repeat(600) + '\n');
    openRun.stream.push('TRUNC-MORE'.repeat(600));
    openRun.stream.end();
    h.end.fire(endEvent(terminal, openRun.execution, 1));
    await tick();
    const openChip = h.collector.latestFailure();
    expect(openChip).not.toBeNull();
    expect(openChip!.truncated).toBe(true);
    expect(openChip!.content).toContain('[redacted]');
    expect(openChip!.content).not.toContain('TRUNCSECRET');
    expect(openChip!.content).not.toContain('TRUNC-MORE');

    const closedRun = begin(h, terminal, 'print-config');
    closedRun.stream.push('password="abc\n');
    closedRun.stream.push('CLOSEDTRUNC'.repeat(700));
    closedRun.stream.push('endsecret"\nCAPACITY-TAIL\n');
    closedRun.stream.end();
    h.end.fire(endEvent(terminal, closedRun.execution, 1));
    await tick();
    const closedChip = h.collector.latestFailure();
    expect(closedChip).not.toBeNull();
    expect(closedChip!.truncated).toBe(true);
    expect(closedChip!.content).toContain('CAPACITY-TAIL');
    expect(closedChip!.content).not.toContain('CLOSEDTRUNC');
    expect(closedChip!.content).not.toContain('endsecret');
    h.collector.dispose();
  });

  it('redacts multiline unclosed and closed curl -u quoted values without leaking second lines or losing rest', () => {
    const doubleOpen = redactTerminalText('curl -u "alice:s3cr3t\nSECOND_LINE_SECRET');
    expect(doubleOpen).toContain('curl -u "[redacted]"');
    expect(doubleOpen).not.toContain('s3cr3t');
    expect(doubleOpen).not.toContain('SECOND_LINE_SECRET');

    const singleOpen = redactTerminalText("curl -u 'alice:s3cr3t\nSECOND LINE SECRET");
    expect(singleOpen).toContain("curl -u '[redacted]'");
    expect(singleOpen).not.toContain('s3cr3t');
    expect(singleOpen).not.toContain('SECOND LINE SECRET');

    const doubleClosed = redactTerminalText('curl -u "alice:s3cr3t\nSECOND_LINE_SECRET" https://example.test');
    expect(doubleClosed).not.toContain('s3cr3t');
    expect(doubleClosed).not.toContain('SECOND_LINE_SECRET');
    expect(doubleClosed).toContain('https://example.test');

    const singleClosed = redactTerminalText("curl -u 'alice:s3cr3t\nSECOND_LINE_SECRET' after-close");
    expect(singleClosed).not.toContain('s3cr3t');
    expect(singleClosed).not.toContain('SECOND_LINE_SECRET');
    expect(singleClosed).toContain('after-close');
  });

  it('keeps curl -u quote continuation across chunks with or without spaces on later lines until closing quote', async () => {
    const h = makeHarness({ limits: { maxContentChars: 256 } });
    const terminal = fakeTerminal('curl-u-multiline-chunks');

    // Never closed, double quotes: neither unspaced nor spaced later lines may leak.
    const openDouble = begin(h, terminal, 'curl');
    openDouble.stream.push('curl -u "alice:s3cr3t\n');
    openDouble.stream.push('SECOND_LINE_SECRET\n');
    openDouble.stream.push('SECOND LINE WITH SPACES');
    openDouble.stream.end();
    h.end.fire(endEvent(terminal, openDouble.execution, 1));
    await tick();
    const openDoubleChip = h.collector.latestFailure();
    expect(openDoubleChip).not.toBeNull();
    expect(openDoubleChip!.content).toContain('[redacted]');
    for (const leak of ['s3cr3t', 'SECOND_LINE_SECRET', 'SECOND LINE WITH SPACES']) {
      expect(openDoubleChip!.content).not.toContain(leak);
    }

    // Single quote split across chunks, closed on a later line: rest survives.
    const closedSingle = begin(h, terminal, 'curl');
    closedSingle.stream.push("curl -u 'alice:s3cr3t\n");
    closedSingle.stream.push('SECOND LINE WITH SPACES');
    closedSingle.stream.push("\nthird-line'");
    closedSingle.stream.push(' REST_AFTER_CLOSE\n');
    closedSingle.stream.end();
    h.end.fire(endEvent(terminal, closedSingle.execution, 1));
    await tick();
    const closedSingleChip = h.collector.latestFailure();
    expect(closedSingleChip).not.toBeNull();
    expect(closedSingleChip!.content).toContain('REST_AFTER_CLOSE');
    for (const leak of ['s3cr3t', 'SECOND LINE WITH SPACES', 'third-line']) {
      expect(closedSingleChip!.content).not.toContain(leak);
    }

    // Closing quote and safe suffix in the same chunk after an unspaced second line.
    const closedSameChunk = begin(h, terminal, 'curl');
    closedSameChunk.stream.push('curl -u "alice:s3cr3t');
    closedSameChunk.stream.push('NO_SPACE_CONTINUATION"');
    closedSameChunk.stream.push(' POST_QUOTE_OK\n');
    closedSameChunk.stream.end();
    h.end.fire(endEvent(terminal, closedSameChunk.execution, 1));
    await tick();
    const closedSameChip = h.collector.latestFailure();
    expect(closedSameChip).not.toBeNull();
    expect(closedSameChip!.content).toContain('POST_QUOTE_OK');
    expect(closedSameChip!.content).not.toContain('s3cr3t');
    expect(closedSameChip!.content).not.toContain('NO_SPACE_CONTINUATION');
    h.collector.dispose();
  });

  it('does not leak curl -u multiline quoted secrets under small capacity truncation', async () => {
    const h = makeHarness({ limits: { maxContentChars: 64 } });
    const terminal = fakeTerminal('curl-u-truncation');

    const openRun = begin(h, terminal, 'curl');
    openRun.stream.push('curl -u "alice:s3cr3t\n');
    openRun.stream.push('CURLU_SECRET_' + 'X'.repeat(6000) + '\n');
    openRun.stream.push('CURLU_SECOND_LINE_' + 'Y'.repeat(6000));
    openRun.stream.end();
    h.end.fire(endEvent(terminal, openRun.execution, 1));
    await tick();
    const openChip = h.collector.latestFailure();
    expect(openChip).not.toBeNull();
    expect(openChip!.truncated).toBe(true);
    expect(openChip!.content).not.toContain('s3cr3t');
    expect(openChip!.content).not.toContain('CURLU_SECRET');
    expect(openChip!.content).not.toContain('CURLU_SECOND_LINE');

    const closedRun = begin(h, terminal, 'curl');
    closedRun.stream.push("curl -u 'alice:s3cr3t\n");
    closedRun.stream.push('CURLU_CLOSED_' + 'Z'.repeat(6000));
    closedRun.stream.push("'\nCURLU_TAIL_OK\n");
    closedRun.stream.end();
    h.end.fire(endEvent(terminal, closedRun.execution, 1));
    await tick();
    const closedChip = h.collector.latestFailure();
    expect(closedChip).not.toBeNull();
    expect(closedChip!.truncated).toBe(true);
    expect(closedChip!.content).toContain('CURLU_TAIL_OK');
    expect(closedChip!.content).not.toContain('s3cr3t');
    expect(closedChip!.content).not.toContain('CURLU_CLOSED');
    h.collector.dispose();
  });
});

describe('TerminalContextCollector cache replacement and bounds', () => {
  it('replaces the latest failure per terminal, keeps prior failures across success/unknown exits, and picks the newest globally', async () => {
    const h = makeHarness();
    const t1 = fakeTerminal('t1');
    const t2 = fakeTerminal('t2');

    await fail(h, t1, 'first', 'first failure');
    const first = h.collector.latestFailure();
    expect(first).not.toBeNull();
    expect(h.collector.failureCount).toBe(1);

    await fail(h, t1, 'ok', 'all good', 0);
    expect(h.collector.latestFailure()?.id).toBe(first!.id);
    await fail(h, t1, 'unknown-exit', 'unknown output', undefined);
    expect(h.collector.latestFailure()?.id).toBe(first!.id);

    await fail(h, t1, 'second', 'second failure');
    const second = h.collector.latestFailure();
    expect(second).not.toBeNull();
    expect(second!.id).not.toBe(first!.id);
    expect(second!.content).toContain('second failure');
    expect(second!.command).toBe('second');
    expect(h.collector.failureCount).toBe(1);

    await fail(h, t2, 'other', 'other failure');
    const third = h.collector.latestFailure();
    expect(third?.content).toContain('other failure');
    expect(h.collector.failureCount).toBe(2);

    h.close.fire(t2);
    expect(h.collector.latestFailure()?.id).toBe(second!.id);
    expect(h.collector.failureCount).toBe(1);
    h.close.fire(t1);
    expect(h.collector.latestFailure()).toBeNull();
    expect(h.collector.failureCount).toBe(0);
    h.collector.dispose();
  });

  it('closing a terminal interrupts its pending reader and drops its cached failure', async () => {
    const h = makeHarness();
    const terminal = fakeTerminal('closing');
    await fail(h, terminal, 'first', 'first failure');
    expect(h.collector.failureCount).toBe(1);

    const run = begin(h, terminal, 'sleep');
    expect(h.collector.pendingCount).toBe(1);
    h.close.fire(terminal);
    expect(h.collector.pendingCount).toBe(0);
    expect(h.collector.failureCount).toBe(0);
    expect(h.collector.latestFailure()).toBeNull();
    expect(run.stream.state.returnCalls).toBe(1);

    run.stream.push('late output');
    run.stream.end();
    h.end.fire(endEvent(terminal, run.execution, 9));
    await tick();
    expect(h.collector.latestFailure()).toBeNull();
    expect(run.stream.state.nextCalls).toBe(1);
    h.collector.dispose();
  });

  it('bounds pending readers per terminal and globally by cancelling the oldest', async () => {
    const h = makeHarness({ limits: { maxPendingExecutions: 2, maxPendingPerTerminal: 1 } });
    const t1 = fakeTerminal('t1');
    const t2 = fakeTerminal('t2');
    const t3 = fakeTerminal('t3');

    const a = begin(h, t1, 'a');
    const b = begin(h, t1, 'b');
    expect(a.stream.state.returnCalls).toBe(1);
    expect(h.collector.pendingCount).toBe(1);

    const c = begin(h, t2, 'c');
    expect(h.collector.pendingCount).toBe(2);
    const d = begin(h, t3, 'd');
    expect(h.collector.pendingCount).toBe(2);
    expect(b.stream.state.returnCalls).toBe(1);
    expect(c.stream.state.returnCalls).toBe(0);
    expect(d.stream.state.returnCalls).toBe(0);

    c.stream.push('c failed');
    c.stream.end();
    h.end.fire(endEvent(t2, c.execution, 1));
    await tick();
    expect(h.collector.latestFailure()?.content).toContain('c failed');

    d.stream.push('d failed');
    d.stream.end();
    h.end.fire(endEvent(t3, d.execution, 2));
    await tick();
    expect(h.collector.latestFailure()?.content).toContain('d failed');

    h.end.fire(endEvent(t1, a.execution, 3));
    await tick();
    expect(h.collector.latestFailure()?.content).toContain('d failed');
    expect(h.collector.failureCount).toBe(2);
    h.collector.dispose();
  });

  it('bounds cached failure terminals and evicts the oldest terminal first', async () => {
    const h = makeHarness({ limits: { maxCachedTerminals: 2 } });
    const t1 = fakeTerminal('c1');
    const t2 = fakeTerminal('c2');
    const t3 = fakeTerminal('c3');
    await fail(h, t1, 'one', 'one failure');
    await fail(h, t2, 'two', 'two failure');
    await fail(h, t3, 'three', 'three failure');

    expect(h.collector.failureCount).toBe(2);
    expect(h.collector.latestFailure()?.content).toContain('three failure');
    h.close.fire(t3);
    expect(h.collector.latestFailure()?.content).toContain('two failure');
    h.close.fire(t2);
    expect(h.collector.latestFailure()).toBeNull();
    expect(h.collector.failureCount).toBe(0);
    h.collector.dispose();
  });
});

describe('terminal credential redaction', () => {
  it('redacts common credential shapes while keeping ordinary failure text', () => {
    const text = [
      'Error: request failed',
      'password=one',
      'DB_PASSWORD=two',
      '"apiKey": "three"',
      'Authorization: Basic Zm91cg==',
      'Bearer four',
      'https://u:five@example.test',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signatureAbcdef',
      'sk-proj-abcdefghijk',
      'AKIAABCDEFGHIJKLMNOP',
      '-----BEGIN PRIVATE KEY-----',
      'pem-secret-material',
      '-----END PRIVATE KEY-----',
      'Cookie: session=six; other=seven',
      '--password eight',
      'curl -u user:nine https://example.test',
    ].join('\n');
    const redacted = redactTerminalText(text);
    expect(redacted).toContain('Error: request failed');
    for (const secret of [
      'one', 'two', 'three', 'Zm91cg==', 'four', 'five', 'eyJhbGciOiJIUzI1NiJ9',
      'sk-proj-abcdefghijk', 'AKIAABCDEFGHIJKLMNOP', 'pem-secret-material', 'session=six',
      'other=seven', 'eight', 'user:nine',
    ]) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain('[redacted]');
  });
});
