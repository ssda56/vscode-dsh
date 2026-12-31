import type {
  AgentCapabilities, AgentClient, AgentEvent, AgentInitializeResult, AgentSession, AgentSessionPage,
  ConfigOption, PromptBlock, PromptResult,
} from '../src/protocol/agentClient.js';

export interface Deferred<T> { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void }

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

export function defaultCapabilities(overrides: Partial<AgentCapabilities> = {}): AgentCapabilities {
  return { list: true, resume: true, close: true, image: false, ...overrides };
}

/** Manual-promise AgentClient for deterministic tests without sleeps. */
export class MockAgentClient implements AgentClient {
  readonly closed: Promise<void>;
  private readonly closedDeferred = deferred<void>();
  private readonly listeners = new Set<(event: AgentEvent) => void>();
  private readonly listenerHistory: Array<(event: AgentEvent) => void> = [];

  capabilities: AgentCapabilities;
  initResult: AgentInitializeResult;
  initializeError?: unknown;

  readonly newRequests: Array<{ cwd: string; d: Deferred<AgentSession> }> = [];
  readonly resumeRequests: Array<{ sessionId: string; cwd: string; d: Deferred<AgentSession> }> = [];
  readonly configRequests: Array<{ sessionId: string; configId: string; value: string | boolean; d: Deferred<ConfigOption[]> }> = [];
  readonly promptRequests: Array<{ sessionId: string; blocks: PromptBlock[]; d: Deferred<PromptResult> }> = [];
  readonly cancelCalls: string[] = [];
  readonly closeSessionCalls: string[] = [];
  drainCalls = 0;
  closeCalls = 0;
  cancelError?: unknown;

  constructor(capabilities: AgentCapabilities = defaultCapabilities()) {
    this.capabilities = capabilities;
    this.closed = this.closedDeferred.promise;
    this.initResult = { agentName: 'mock-dsh', capabilities };
  }

  async initialize(): Promise<AgentInitializeResult> {
    if (this.initializeError !== undefined) throw this.initializeError;
    return this.initResult;
  }
  async listSessions(): Promise<AgentSessionPage> { return { sessions: [] }; }
  newSession(cwd: string): Promise<AgentSession> {
    const d = deferred<AgentSession>();
    this.newRequests.push({ cwd, d });
    return d.promise;
  }
  resumeSession(sessionId: string, cwd: string): Promise<AgentSession> {
    const d = deferred<AgentSession>();
    this.resumeRequests.push({ sessionId, cwd, d });
    return d.promise;
  }
  setConfigOption(sessionId: string, configId: string, value: string | boolean): Promise<ConfigOption[]> {
    const d = deferred<ConfigOption[]>();
    this.configRequests.push({ sessionId, configId, value, d });
    return d.promise;
  }
  prompt(sessionId: string, blocks: PromptBlock[]): Promise<PromptResult> {
    const d = deferred<PromptResult>();
    this.promptRequests.push({ sessionId, blocks, d });
    return d.promise;
  }
  cancel(sessionId: string): Promise<void> {
    this.cancelCalls.push(sessionId);
    return this.cancelError !== undefined ? Promise.reject(this.cancelError) : Promise.resolve();
  }
  async closeSession(sessionId: string): Promise<void> { this.closeSessionCalls.push(sessionId); }
  onUpdate(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    this.listenerHistory.push(listener);
    return () => { this.listeners.delete(listener); };
  }
  async drain(): Promise<void> { this.drainCalls += 1; }
  close(): void { this.closeCalls += 1; this.closedDeferred.resolve(); }

  emit(event: AgentEvent): void { for (const listener of [...this.listeners]) listener(event); }
  /** Invokes even unsubscribed callbacks to simulate an in-flight delivery from an old turn. */
  emitStale(event: AgentEvent): void { for (const listener of this.listenerHistory) listener(event); }
  endTransport(): void { this.closedDeferred.resolve(); }
}
