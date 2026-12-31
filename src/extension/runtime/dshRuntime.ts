import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { AcpClient } from '../../protocol/acpClient.js';
import type { AgentCapabilities, AgentClient, PermissionDecider } from '../../protocol/agentClient.js';
import type { EnvStatus, RuntimeError } from '../../shared/messages.js';
import { locateDsh, LocateError, type DshLaunchTarget, type RuntimePaths } from './dshLocator.js';

export interface LaunchOptions extends RuntimePaths { root: string; configuredPath: string; timeout: number }

/** Safe, ready-only handle to the current ACP connection. */
export interface RuntimeConnection {
  client: AgentClient;
  connectionId: string;
  root: string;
  capabilities: AgentCapabilities;
}

interface Instance extends Omit<RuntimeConnection, 'capabilities'> {
  capabilities?: AgentCapabilities;
  generation: AbortController;
  child: ChildProcessWithoutNullStreams;
  exited: Promise<void>;
  ready: boolean;
  closed: boolean;
}

export interface RuntimeIo {
  locate: (root: string, configuredPath: string, paths: RuntimePaths) => Promise<DshLaunchTarget | null>;
  launch: (target: DshLaunchTarget, cwd: string) => ChildProcessWithoutNullStreams;
  connect: (child: ChildProcessWithoutNullStreams, decider?: PermissionDecider) => AgentClient;
  platform?: string;
  systemRoot?: string;
  /** Spawns taskkill and resolves with its exit code (rejects on spawn error). */
  runTaskkill?: (taskkillPath: string, pid: number) => Promise<number>;
}

export interface DshRuntimeOptions {
  /** Optional permission decider. Omitted means AcpClient fails closed (cancels every request). */
  permissionDecider?: PermissionDecider;
}

function defaultRunTaskkill(taskkillPath: string, pid: number): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const killer = spawn(taskkillPath, ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.once('error', reject);
    killer.once('close', code => resolve(code ?? 1));
  });
}

const system: Required<RuntimeIo> = {
  locate: (root, configuredPath, paths) => locateDsh(root, configuredPath, process.env, undefined, paths),
  launch: (target, cwd) => spawn(target.command, target.args, {
    cwd, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
  }),
  connect: (child, decider) => new AcpClient(child.stdout, child.stdin, decider),
  platform: process.platform,
  systemRoot: process.env.SystemRoot ?? '',
  runTaskkill: defaultRunTaskkill,
};

async function deadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  try { return await Promise.race([promise, limit]); } finally { if (timer) clearTimeout(timer); }
}

/** Serialize process replacement. A stale connection cannot publish or stop its successor. */
export class DshRuntime {
  private active?: Instance;
  private generation?: AbortController;
  private tail: Promise<void> = Promise.resolve();
  private key?: string;
  private permissionDecider?: PermissionDecider;

  constructor(private readonly publish: (status: EnvStatus) => void,
    private readonly log: (message: string) => void, private readonly io: RuntimeIo = system,
    options: DshRuntimeOptions = {}) {
    this.permissionDecider = options.permissionDecider;
  }

  /** Late-binding hook for composition roots; applies to subsequently created connections. */
  setPermissionDecider(decider?: PermissionDecider): void {
    this.permissionDecider = decider;
  }

  /** Returns a live client only after initialize succeeded and before teardown begins. */
  getConnection(): RuntimeConnection | undefined {
    const inst = this.active;
    if (!inst || !inst.ready || inst.closed || !inst.capabilities || inst.generation.signal.aborted) return undefined;
    return { client: inst.client, connectionId: inst.connectionId, root: inst.root, capabilities: inst.capabilities };
  }

  getClient(): AgentClient | undefined { return this.getConnection()?.client; }
  get connectionId(): string | undefined { return this.getConnection()?.connectionId; }

  ensureStarted(options: LaunchOptions, restart = false): Promise<void> {
    const key = JSON.stringify(options);
    if (!restart && this.key === key) return this.tail;
    this.generation?.abort();
    const generation = this.generation = new AbortController();
    this.key = key;
    this.publish({ state: 'checking' });
    this.tail = this.tail.catch(() => {}).then(async () => {
      await this.release();
      if (generation.signal.aborted) return;
      try {
        const target = await this.io.locate(options.root, options.configuredPath, options);
        if (generation.signal.aborted) return;
        if (!target) { this.publish({ state: 'dsh_missing' }); return; }
        await this.start(target, options, generation.signal);
      } catch (error) {
        if (!generation.signal.aborted) this.fail(error instanceof LocateError ? error.reason : 'launch', generation);
      }
    });
    return this.tail;
  }

  private fail(reason: RuntimeError, generation: AbortController): void {
    if (generation.signal.aborted || this.generation !== generation) return;
    this.log(`[runtime] ${reason}`);
    if (this.active) this.active.ready = false;
    this.publish({ state: 'process_error', reason });
    void this.stop();
  }

  private async start(target: DshLaunchTarget, options: LaunchOptions, signal: AbortSignal,): Promise<void> {
    const generation = this.generation!;
    const child = this.io.launch(target, options.root);
    let disconnectNotified = false;
    let localFailure = false;
    let inst: Instance | undefined;
    const disconnected = (reason: RuntimeError = 'disconnect') => {
      if (disconnectNotified || localFailure || signal.aborted) return;
      if (inst && (inst.closed || this.active !== inst)) return;
      disconnectNotified = true;
      this.fail(reason, generation);
    };
    const onChildError = () => disconnected('launch');
    const onExit = () => disconnected('disconnect');
    child.on('error', onChildError);
    child.once('exit', onExit);
    child.once('close', onExit);
    const exited = new Promise<void>(resolve => child.once('close', () => resolve()));
    child.stdin.on('error', onExit);
    child.stdout.on('error', onExit);
    child.stderr.on('error', onExit);
    // Drain stderr but never forward untrusted prompt text, credentials or tool output.
    let lines = 0;
    child.stderr.on('data', (chunk: Buffer) => {
      if (!signal.aborted && !disconnectNotified && lines++ < 20) this.log(`[runtime] stderr: ${chunk.length} bytes (redacted)`);
    });

    let client: AgentClient;
    try {
      client = this.io.connect(child, this.permissionDecider);
    } catch (error) {
      localFailure = true;
      // connect() failed before Instance registration: explicitly tear down the child tree.
      await this.terminateUnmanagedChild(child, exited);
      throw error;
    }
    const createdInst: Instance = {
      child, client, exited, root: options.root, connectionId: randomUUID(), generation,
      ready: false, closed: false,
    };
    inst = createdInst;
    this.active = createdInst;
    void client.closed.then(() => disconnected('disconnect'), () => disconnected('disconnect'));

    let rejectAbort!: (reason: Error) => void;
    const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
    const onAbort = () => rejectAbort(new Error('stopped'));
    signal.addEventListener('abort', onAbort, { once: true });
    const timeout = Number.isFinite(options.timeout)
      ? Math.min(300_000, Math.max(45_000, options.timeout)) : 45_000;
    try {
      const init = await deadline(Promise.race([
        aborted, client.initialize({ name: 'vscode-dsh', version: '0.1.0' }),
      ]), timeout);
      if (signal.aborted || this.active !== createdInst) return;
      createdInst.capabilities = init.capabilities;
      createdInst.ready = true;
      this.publish({ state: 'ready', agentName: init.agentName, dshPath: target.displayPath,
        cliVersion: target.version, nodeVersion: target.nodeVersion, capabilities: init.capabilities,
        launchSource: options.configuredPath.trim() ? 'configured' : 'auto', modelPatch: target.args.includes('--patch') });
    } catch (error) {
      if (!signal.aborted) this.fail(error instanceof Error && error.message === 'timeout' ? 'timeout' : 'handshake', generation);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  stop(): Promise<void> {
    this.key = undefined;
    this.generation?.abort();
    this.generation = undefined;
    this.tail = this.tail.catch(() => {}).then(() => this.release());
    return this.tail;
  }

  private fallbackChildKill(child: ChildProcessWithoutNullStreams): void {
    try { child.kill('SIGKILL'); } catch { try { child.kill(); } catch { /* already gone */ } }
  }

  private async forceKill(child: ChildProcessWithoutNullStreams, exited: Promise<void>): Promise<void> {
    if (child.exitCode == null && child.signalCode == null) {
      const platform = this.io.platform ?? process.platform;
      const systemRoot = this.io.systemRoot ?? process.env.SystemRoot ?? '';
      if (platform === 'win32' && child.pid && systemRoot) {
        const taskkill = path.join(systemRoot, 'System32', 'taskkill.exe');
        const runTaskkill = this.io.runTaskkill ?? defaultRunTaskkill;
        try {
          const code = await deadline(runTaskkill(taskkill, child.pid), 2000);
          // A non-zero taskkill exit must fall back to terminating the child directly.
          if (code !== 0) this.fallbackChildKill(child);
        } catch {
          this.fallbackChildKill(child);
        }
      } else {
        this.fallbackChildKill(child);
      }
      await deadline(exited, 1500).catch(() => this.log('[runtime] exit not confirmed'));
    }
  }

  private async terminateUnmanagedChild(child: ChildProcessWithoutNullStreams, exited: Promise<void>): Promise<void> {
    try {
      if (!child.stdin.destroyed) child.stdin.end();
    } catch { /* ignore */ }
    this.fallbackChildKill(child);
    try { await deadline(exited, 1000); }
    catch { await this.forceKill(child, exited); }
  }

  private async release(): Promise<void> {
    const inst = this.active;
    if (!inst) return;
    // Clear active synchronously so getConnection()/getClient() never expose a draining client.
    this.active = undefined;
    inst.closed = true;
    inst.ready = false;
    const { client, child, exited } = inst;
    try {
      try { await deadline(client.drain(), 1000); } catch { /* disconnected or stalled */ }
      try { if (!child.stdin.destroyed) child.stdin.end(); } catch { /* ignore */ }
      try { await deadline(exited, 3000); }
      catch { await this.forceKill(child, exited); }
    } finally {
      try { client.close(); } catch { /* already closed */ }
    }
  }
}
