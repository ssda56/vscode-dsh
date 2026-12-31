import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AcpClient } from '../src/protocol/acpClient.js';
import { SessionController } from '../src/extension/session/sessionController.js';
import { DshRuntime, type LaunchOptions, type RuntimeIo } from '../src/extension/runtime/dshRuntime.js';
import { locateDsh } from '../src/extension/runtime/dshLocator.js';

const enabled = process.env.DSH_LIVE_TEST === '1';
const liveIt = enabled ? it : it.skip;
const cliBin = process.env.DSH_CLI_BIN ?? path.join(process.env.APPDATA ?? '', 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
const credentialsHome = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
const credentialsPath = path.join(credentialsHome, '.credentials.yaml');

/** Opt-in, side-effect-bounded real CLI acceptance. Never reads credential contents. */
describe('P1 real CLI acceptance (DSH_LIVE_TEST=1)', () => {
  let temp = '';
  let home = '';
  let patch = '';
  let workspace = '';
  let session: SessionController;
  let runtime: DshRuntime;
  let options: LaunchOptions;
  const children: ChildProcessWithoutNullStreams[] = [];

  beforeAll(() => {
    if (!enabled) return;
    if (!fs.existsSync(cliBin)) throw new Error(`DSH CLI bin.js not found: ${cliBin}`);
    if (!fs.existsSync(credentialsPath)) throw new Error('No existing DSH credential store; configure the CLI before the live test.');
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-dsh-p1-'));
    home = path.join(temp, 'isolated home');
    workspace = path.join(temp, '测试 workspace');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    patch = path.join(temp, 'credentials-reference.yml');
    fs.writeFileSync(patch, [
      '- id: credentials',
      "  name: '@deepseek-ai/dsh-credentials-local'",
      '  config:',
      `    path: ${JSON.stringify(credentialsPath)}`,
      '  # The isolated home never receives a copy of the credential file.',
    ].join('\n'));
  }, 30_000);

  afterAll(async () => {
    if (!enabled) return;
    try { if (session) await session.shutdown(); } finally {
      try { if (runtime) await runtime.stop(); } finally {
        session?.dispose();
        fs.rmSync(temp, { recursive: true, force: true });
      }
    }
  }, 60_000);

  async function start() {
    session = new SessionController('en', () => {}, { shutdownTimeoutMs: 3000 });
    const io: RuntimeIo = {
      locate: async (root, configuredPath) => {
        const target = await locateDsh(root, configuredPath);
        return target ? { ...target, args: [...target.args, '--patch', patch] } : null;
      },
      launch: (target, cwd) => {
        const child = spawn(target.command, target.args, {
          cwd, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, DSH_HOME: home },
        });
        children.push(child);
        return child;
      },
      connect: child => new AcpClient(child.stdout, child.stdin),
    };
    runtime = new DshRuntime(status => {
      session.setEnvironment(status, status.state === 'ready' ? runtime.getConnection() : undefined);
    }, () => {}, io);
    options = { root: workspace, configuredPath: cliBin, timeout: 90_000 };
    await runtime.ensureStarted(options);
    await vi.waitFor(() => {
      if (session.snapshot().state.sessionState !== 'ready') throw new Error('Session is not ready');
    }, { timeout: 90_000, interval: 100 });
  }

  function draft(text: string, sequence: number): number {
    const state = session.snapshot().state;
    controllerEdit(text, sequence, state.draftEpoch);
    return state.draftEpoch;
  }

  function controllerEdit(text: string, sequence: number, draftEpoch: number) {
    session.edit({ type: 'draft/update', draftEpoch, clientId: 'live-view', sequence, editId: `draft-${sequence}`, text });
  }

  liveIt('handles a real reply, cancellation, crash, restart and explicit resume', async () => {
    await start();
    const token = `DSH-P1-${Date.now().toString(36)}`;
    let epoch = draft(`Reply with exactly this token and nothing else: ${token}`, 1);
    await session.prompt({ operationId: 'live-token', draftEpoch: epoch });
    let state = session.snapshot().state;
    expect(state.items.some(item => item.type === 'assistant' && item.text.includes(token))).toBe(true);
    expect(state.auth).toBe('verified');
    expect(state.turnState).toBe('idle');

    const effort = state.config.find(option => option.id === 'reasoning_effort' && option.type === 'select');
    if (effort?.type === 'select' && effort.choices.some(choice => choice.value === 'off') && effort.currentValue !== 'off') {
      await session.setConfig('live-reasoning-off', effort.id, 'off');
      state = session.snapshot().state;
      expect(state.error).toBeNull();
      expect(state.config.find(option => option.id === effort.id)).toMatchObject({ currentValue: 'off' });
    }

    epoch = draft('Write 400 numbered lines, one number per line, without abbreviating.', 2);
    const cancelling = session.prompt({ operationId: 'live-cancel', draftEpoch: epoch });
    await new Promise(resolve => setTimeout(resolve, 100));
    state = session.snapshot().state;
    expect(state.activeTurnId).toBeDefined();
    session.cancel(state.activeTurnId, 'live-cancel-operation');
    expect(session.snapshot().state.turnState).toBe('cancelling');
    await cancelling;
    expect(session.snapshot().state.turnState).toBe('idle');
    expect(session.snapshot().state.error).toBeNull();

    epoch = draft('Write another 400 numbered lines, one number per line, without abbreviating.', 3);
    const interrupted = session.prompt({ operationId: 'live-crash', draftEpoch: epoch });
    await new Promise(resolve => setTimeout(resolve, 150));
    const child = children.at(-1)!;
    expect(child.exitCode).toBeNull();
    child.kill();
    await interrupted;
    await vi.waitFor(() => {
      const current = session.snapshot().state;
      expect(current.env.state).toBe('process_error');
      expect(current.turnState).toBe('interrupted');
    }, { timeout: 20_000, interval: 50 });
    const retainedId = session.snapshot().state.sessionId;
    expect(retainedId).toBeDefined();

    await runtime.ensureStarted(options);
    await vi.waitFor(() => {
      if (!session.snapshot().state.canResume) throw new Error('Explicit resume is not available');
    }, { timeout: 90_000, interval: 100 });
    await session.resumeSession('live-resume', retainedId);
    state = session.snapshot().state;
    expect(state.sessionState).toBe('ready');
    expect(state.historyUnavailable).toBe(true);
    expect(state.items).toEqual([]);

    epoch = draft(`What token did I ask you to repeat earlier? Reply with only that token.`, 4);
    await session.prompt({ operationId: 'live-after-resume', draftEpoch: epoch });
    state = session.snapshot().state;
    expect(state.items.some(item => item.type === 'assistant' && item.text.includes(token))).toBe(true);
    expect(state.turnState).toBe('idle');
  }, 300_000);
});
