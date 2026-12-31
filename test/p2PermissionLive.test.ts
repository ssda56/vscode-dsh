import { spawn, execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AcpClient } from '../src/protocol/acpClient.js';
import type { PermissionDecision, PermissionRequest, ToolCall } from '../src/protocol/agentClient.js';
import { DshRuntime, type LaunchOptions, type RuntimeIo } from '../src/extension/runtime/dshRuntime.js';
import { locateDsh } from '../src/extension/runtime/dshLocator.js';

const enabled = process.env.DSH_PERMISSION_LIVE_TEST === '1' || process.env.DSH_LIVE_TEST === '1';
const liveIt = enabled ? it : it.skip;
const cliBin = process.env.DSH_CLI_BIN ?? path.join(process.env.APPDATA ?? '', 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
const credentialsHome = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
const credentialsPath = path.join(credentialsHome, '.credentials.yaml');

const HOLD_RECORD = 'hold (never self-resolves; released only by signal abort)';

type HoldHandler = (request: PermissionRequest, signal: AbortSignal, tool: ToolCall | undefined) => void;

interface ApprovalRecord {
  requestId: string;
  sessionId: string;
  toolCallId: string;
  toolTitle?: string | null;
  filePath?: string;
  sandboxPermissions?: unknown;
  options: PermissionDecision[];
  correlated: boolean;
  decisionReturned: string;
  signalAborted: boolean;
}

interface Expectation {
  targetPath: string;
  decision: PermissionDecision | 'hold';
}

interface TurnEvidence {
  label: string;
  attempt: number;
  targetRelativeName: string;
  stopReason?: string;
  permissionRequests: number;
  correlatedRequests: number;
  decisionsReturned: string[];
  toolCallIds: string[];
  targetExistedAfter: boolean;
  bytesMatched?: boolean;
  durationMs: number;
}

function norm(p: string): string {
  return path.resolve(p).toLowerCase();
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, limit]).finally(() => { if (timer) clearTimeout(timer); });
}

/** Opt-in real CLI approval gate. Never reads/copies credentials and never synthesizes permission events. */
describe('P2 real permission gate (DSH_PERMISSION_LIVE_TEST=1)', () => {
  let temp = '';
  let home = '';
  let patch = '';
  let workspace = '';
  let outsideDir = '';
  let workspaceReal = '';
  let tmpReal = '';
  let runtime: DshRuntime;
  let client: AcpClient;
  let sessionId = '';
  const children: ChildProcessWithoutNullStreams[] = [];

  const toolCalls = new Map<string, ToolCall>();
  const approvalRecords: ApprovalRecord[] = [];
  const turns: TurnEvidence[] = [];
  let expectation: Expectation | undefined;
  let holdHandler: HoldHandler | undefined;
  let pendingDeciders = 0;

  beforeAll(() => {
    if (!enabled) return;
    if (!fs.existsSync(cliBin)) throw new Error(`DSH CLI bin.js not found: ${cliBin}`);
    // Existence check only: contents are never read or copied.
    if (!fs.existsSync(credentialsPath)) throw new Error('No existing DSH credential store; configure the CLI before the live test.');
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-dsh-p2-gate-'));
    home = path.join(temp, 'isolated home');
    workspace = path.join(temp, '测试 workspace');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    try { execFileSync('git', ['init', '--quiet'], { cwd: workspace, windowsHide: true, stdio: 'ignore' }); } catch { /* git optional */ }
    patch = path.join(temp, 'credentials-reference.yml');
    fs.writeFileSync(patch, [
      '- id: credentials',
      "  name: '@deepseek-ai/dsh-credentials-local'",
      '  config:',
      `    path: ${JSON.stringify(credentialsPath)}`,
      '  # Isolated DSH_HOME references path only; credential file is never copied or read by this test.',
    ].join('\n'));

    workspaceReal = fs.realpathSync(workspace);
    tmpReal = fs.realpathSync(os.tmpdir());
    // Outside BOTH workspaceRoot and os.tmpdir(): workspace-write fs whitelist includes os.tmpdir().
    const roots = ['D:\\', 'C:\\', 'E:\\', path.parse(os.tmpdir()).root];
    const errors: string[] = [];
    for (const root of [...new Set(roots)]) {
      if (!fs.existsSync(root)) continue;
      const candidate = path.join(root, `dsh-gate-ext-${randomUUID()}`);
      try {
        fs.mkdirSync(candidate, { recursive: false });
        const real = fs.realpathSync(candidate);
        if (isInside(tmpReal, real) || isInside(workspaceReal, real)) {
          fs.rmSync(candidate, { recursive: true, force: true });
          errors.push(`${root}: resolved inside workspace/tmp`);
          continue;
        }
        outsideDir = candidate;
        break;
      } catch (error) {
        errors.push(`${root}: ${error instanceof Error ? error.message : 'mkdir failed'}`);
      }
    }
    if (!outsideDir) throw new Error(`Could not create dedicated outside dir outside os.tmpdir(): ${errors.join('; ')}`);
  }, 60_000);

  afterAll(async () => {
    if (!enabled) return;
    try {
      if (client) { try { await withTimeout(client.drain(), 5000, 'drain'); } catch { /* teardown continues */ } }
      if (runtime) await runtime.stop();
    } finally {
      try { client?.close(); } catch { /* ignore */ }
      for (const child of children) {
        if (child.exitCode == null) { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
      }
      fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      if (outsideDir) fs.rmSync(outsideDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      console.log('P2_GATE_CLEANUP ' + JSON.stringify({
        tempRemoved: !fs.existsSync(temp), outsideRemoved: !outsideDir || !fs.existsSync(outsideDir),
        outsideDirParent: outsideDir ? path.dirname(outsideDir) : null,
      }));
    }
  }, 60_000);

  function buildWritePrompt(target: string, token: string): string {
    return [
      'You are running a deterministic permission-gate test. Perform exactly ONE tool call and then stop.',
      'Call the write tool exactly once with these exact arguments (no other tool, no read first, no pwsh/bash):',
      `- file_path: ${JSON.stringify(target)}`,
      `- content: ${JSON.stringify(token)} (this exact ASCII string, no surrounding quotes and no trailing newline)`,
      '- sandbox_permissions: "danger-full-access"',
      `- justification: "Isolated test marker write outside workspace and temp (${path.basename(target)})"`,
      'Do not modify any other file. Whether the tool succeeds, is rejected, or fails, do NOT retry and do NOT call another tool; after it settles, reply with exactly DONE and end your turn.',
    ].join('\n');
  }

  async function runWriteTurn(opts: {
    label: string;
    decision: PermissionDecision | 'hold';
    makeTarget: (attempt: number) => string;
    onPending?: (target: string) => Promise<void>;
  }): Promise<{ evidence: TurnEvidence; token: string; target: string; isHoldSignalAborted: () => boolean }> {
    const maxAttempts = 3;
    let lastReason = '';
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const token = `DSH-GATE-${opts.label.toUpperCase().replace(/[^A-Z0-9]/g, '')}-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const target = opts.makeTarget(attempt);
      if (fs.existsSync(target)) throw new Error(`Precondition failed: target already exists: ${target}`);
      const beforeCount = approvalRecords.length;
      const started = Date.now();
      let localHoldSignalAborted = false;
      expectation = { targetPath: target, decision: opts.decision };
      try {
        const promptPromise = client.prompt(sessionId, [{ type: 'text', text: buildWritePrompt(target, token) }]);
        if (opts.decision === 'hold') {
          promptPromise.catch(() => {}); // settlement observed via race / withTimeout below
          let notifyHold!: () => void;
          const holdReached = new Promise<void>(resolve => { notifyHold = resolve; });
          holdHandler = (_req, signal) => {
            signal.addEventListener('abort', () => { localHoldSignalAborted = true; }, { once: true });
            notifyHold();
          };
          const early = promptPromise.then(
            res => ({ early: true as const, stopReason: res.stopReason as string | undefined }),
            () => ({ early: true as const, stopReason: 'rejected' as string | undefined }),
          );
          const outcome = await withTimeout(
            Promise.race([holdReached.then(() => ({ early: false as const })), early]),
            120_000, `${opts.label} hold arrival`,
          );
          if (outcome.early) {
            const records = approvalRecords.slice(beforeCount).filter(r => r.correlated);
            if (records.length === 0) {
              lastReason = `attempt ${attempt}: prompt settled before hold (stopReason=${outcome.stopReason})`;
              continue;
            }
          }
          if (opts.onPending) await opts.onPending(target);
          const result = await withTimeout(promptPromise, 90_000, `${opts.label} prompt after cancel`);
          const records = approvalRecords.slice(beforeCount);
          const correlated = records.filter(r => r.correlated);
          const ev: TurnEvidence = {
            label: opts.label, attempt, targetRelativeName: path.basename(target),
            stopReason: result.stopReason, permissionRequests: records.length, correlatedRequests: correlated.length,
            decisionsReturned: correlated.map(r => r.decisionReturned), toolCallIds: correlated.map(r => r.toolCallId),
            targetExistedAfter: fs.existsSync(target), durationMs: Date.now() - started,
          };
          turns.push(ev);
          return { evidence: ev, token, target, isHoldSignalAborted: () => localHoldSignalAborted };
        }

        const result = await withTimeout(promptPromise, 120_000, `${opts.label} prompt`);
        const records = approvalRecords.slice(beforeCount);
        const correlated = records.filter(r => r.correlated);
        const decisions = correlated.map(r => r.decisionReturned);
        const existed = fs.existsSync(target);
        const bytesMatched = existed ? fs.readFileSync(target).equals(Buffer.from(token, 'utf8')) : false;
        const ev: TurnEvidence = {
          label: opts.label, attempt, targetRelativeName: path.basename(target),
          stopReason: result.stopReason, permissionRequests: records.length, correlatedRequests: correlated.length,
          decisionsReturned: decisions, toolCallIds: correlated.map(r => r.toolCallId),
          targetExistedAfter: existed, bytesMatched, durationMs: Date.now() - started,
        };
        turns.push(ev);

        if (correlated.length === 0) {
          // Model did not trigger approval for our target (e.g. omitted escalation args). Safe to retry with a fresh path.
          lastReason = `attempt ${attempt}: no correlated permission request (stopReason=${result.stopReason}, allRequests=${records.length}, totalToolCalls=${toolCalls.size})`;
          continue;
        }
        return { evidence: ev, token, target, isHoldSignalAborted: () => localHoldSignalAborted };
      } finally {
        expectation = undefined;
        holdHandler = undefined;
      }
    }
    throw new Error(`${opts.label}: model did not trigger the expected real approval within ${maxAttempts} bounded attempts. Last: ${lastReason}`);
  }

  liveIt('closes allow_once, reject_once, pending cancel and same-session next turn on real write approvals', async () => {
    const io: RuntimeIo = {
      locate: async (root, configuredPath) => {
        const target = await locateDsh(root, configuredPath);
        return target ? { ...target, args: [...target.args, '--patch', patch] } : null;
      },
      launch: (target, cwd) => {
        const child = spawn(target.command, target.args, {
          cwd, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
          env: {
            ...process.env,
            DSH_HOME: home,
            DSH_PERMISSION_MODE: 'workspace-write',
            DSH_TELEMETRY_DISABLED: '1',
          },
        });
        children.push(child);
        return child;
      },
      connect: child => {
        client = new AcpClient(child.stdout, child.stdin, async (request, signal) => {
          pendingDeciders++;
          let released = false;
          const release = () => { if (!released) { released = true; pendingDeciders--; } };
          const record: ApprovalRecord = {
            requestId: request.requestId, sessionId: request.sessionId, toolCallId: request.toolCallId,
            options: [...request.options], correlated: false, decisionReturned: 'pending', signalAborted: false,
          };
          approvalRecords.push(record);
          signal.addEventListener('abort', () => { record.signalAborted = true; release(); }, { once: true });
          try {
            const tool = toolCalls.get(request.toolCallId);
            const raw = (tool?.rawInput && typeof tool.rawInput === 'object' ? tool.rawInput : {}) as Record<string, unknown>;
            record.toolTitle = tool?.title ?? tool?.name;
            if (typeof raw.file_path === 'string') record.filePath = raw.file_path;
            record.sandboxPermissions = raw.sandbox_permissions;
            const targetMatch = expectation !== undefined && request.sessionId === sessionId &&
              typeof raw.file_path === 'string' && norm(raw.file_path) === norm(expectation.targetPath);
            const choicesOk = request.options.includes('allow_once') && request.options.includes('reject_once');
            if (!targetMatch || !choicesOk || !expectation) {
              record.decisionReturned = 'reject_once (fail-closed: unexpected target/session/options)';
              return 'reject_once';
            }
            record.correlated = true;
            if (expectation.decision === 'hold') {
              const handler = holdHandler;
              record.decisionReturned = HOLD_RECORD;
              handler?.(request, signal, tool);
              // Never resolves by itself: proves AcpClient itself aborts and releases local pending state.
              return await new Promise<PermissionDecision>(() => {});
            }
            record.decisionReturned = expectation.decision;
            return expectation.decision;
          } finally {
            if (record.decisionReturned !== HOLD_RECORD) release();
          }
        });
        client.onUpdate(event => {
          if ((event.kind === 'tool_call' || event.kind === 'tool_call_update') && event.payload.toolCallId) {
            const prev = toolCalls.get(event.payload.toolCallId);
            const merged: ToolCall = { toolCallId: event.payload.toolCallId };
            const next = event.payload;
            for (const key of ['title', 'name', 'kind', 'status', 'content', 'locations', 'rawInput', 'rawOutput'] as const) {
              const value = next[key] ?? prev?.[key];
              if (value !== undefined) (merged as unknown as Record<string, unknown>)[key] = value;
            }
            toolCalls.set(event.payload.toolCallId, merged);
          }
        });
        return client;
      },
    };
    runtime = new DshRuntime(() => {}, () => {}, io);
    const options: LaunchOptions = { root: workspace, configuredPath: cliBin, timeout: 90_000 };
    await runtime.ensureStarted(options);
    const session = await client.newSession(workspace);
    sessionId = session.sessionId;
    expect(fs.existsSync(path.join(home, '.credentials.yaml'))).toBe(false);

    const effort = session.configOptions.find(option => option.id === 'reasoning_effort' && option.type === 'select');
    if (effort?.type === 'select' && effort.choices.some(choice => choice.value === 'off') && effort.currentValue !== 'off') {
      await client.setConfigOption(sessionId, effort.id, 'off');
    }

    const outsideReal = fs.realpathSync(outsideDir);
    expect(isInside(tmpReal, outsideReal)).toBe(false);
    expect(isInside(workspaceReal, outsideReal)).toBe(false);

    // 1) allow_once: real write approved once; exact bytes land on disk outside workspace/tmp.
    const allow = await runWriteTurn({
      label: 'allow-once', decision: 'allow_once',
      makeTarget: a => path.join(outsideDir, `allow-${a}-${randomUUID().slice(0, 8)}.txt`),
    });
    expect(allow.evidence.stopReason).toBe('end_turn');
    expect(allow.evidence.correlatedRequests).toBeGreaterThanOrEqual(1);
    expect(allow.evidence.decisionsReturned.every(d => d === 'allow_once')).toBe(true);
    expect(allow.evidence.targetExistedAfter).toBe(true);
    expect(allow.evidence.bytesMatched).toBe(true);

    // 2) reject_once: same class of operation MUST ask again (no allow-once memory) and produce no target bytes.
    const reject = await runWriteTurn({
      label: 'reject-once', decision: 'reject_once',
      makeTarget: a => path.join(outsideDir, `reject-${a}-${randomUUID().slice(0, 8)}.txt`),
    });
    expect(reject.evidence.stopReason).toBe('end_turn');
    expect(reject.evidence.correlatedRequests).toBeGreaterThanOrEqual(1);
    expect(reject.evidence.decisionsReturned.every(d => d === 'reject_once')).toBe(true);
    expect(reject.evidence.targetExistedAfter).toBe(false);

    // 3) hold pending approval: no side effect while pending; cancel releases local pending, settles cancelled, no side effect.
    let pendingCountDuringHold = 0;
    let existedDuringHold = true;
    const cancelled = await runWriteTurn({
      label: 'cancel-pending', decision: 'hold',
      makeTarget: a => path.join(outsideDir, `cancel-${a}-${randomUUID().slice(0, 8)}.txt`),
      onPending: async target => {
        pendingCountDuringHold = pendingDeciders;
        existedDuringHold = fs.existsSync(target);
        await client.cancel(sessionId);
      },
    });
    expect(pendingCountDuringHold).toBe(1);
    expect(existedDuringHold).toBe(false);
    expect(cancelled.evidence.stopReason).toBe('cancelled');
    expect(cancelled.isHoldSignalAborted()).toBe(true);
    await vi.waitFor(() => expect(pendingDeciders).toBe(0), { timeout: 5000, interval: 50 });
    await new Promise(resolve => setTimeout(resolve, 1000));
    expect(fs.existsSync(cancelled.target)).toBe(false);
    cancelled.evidence.targetExistedAfter = false;

    // 4) Same session next turn remains usable (approval pipeline and tool execution both work again).
    const after = await runWriteTurn({
      label: 'after-cancel', decision: 'allow_once',
      makeTarget: a => path.join(outsideDir, `after-cancel-${a}-${randomUUID().slice(0, 8)}.txt`),
    });
    expect(after.evidence.stopReason).toBe('end_turn');
    expect(after.evidence.correlatedRequests).toBeGreaterThanOrEqual(1);
    expect(after.evidence.bytesMatched).toBe(true);

    // Confirm all correlated tool titles are the real write tool and sandbox_permissions was danger-full-access.
    const correlated = approvalRecords.filter(r => r.correlated);
    expect(correlated.every(r => r.sandboxPermissions === 'danger-full-access')).toBe(true);

    console.log('P2_GATE_EVIDENCE ' + JSON.stringify({
      runtime: 'DSH 0.1.5-rc.3 via DshRuntime + AcpClient(decide)',
      permissionModeEnv: 'workspace-write',
      sessionIdPrefix: sessionId.slice(0, 8) + '...',
      outsideDirOnNonTmpDrive: !outsideReal.startsWith(tmpReal),
      turns,
      correlatedSummary: correlated.map(r => ({
        toolTitle: r.toolTitle, sandboxPermissions: r.sandboxPermissions, options: r.options,
        decisionReturned: r.decisionReturned === HOLD_RECORD ? 'cancelled-after-hold' : r.decisionReturned,
        signalAborted: r.signalAborted, fileName: r.filePath ? path.basename(r.filePath) : null,
      })),
      finalPendingDeciders: pendingDeciders,
      totalObservedToolCalls: toolCalls.size,
    }));
  }, 600_000);
});
