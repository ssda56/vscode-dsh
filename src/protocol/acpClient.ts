import { randomUUID } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import {
  client, ndJsonStream,
  type AvailableCommand as AcpAvailableCommand,
  type ClientConnection,
  type ContentBlock as AcpContentBlock,
  type InitializeRequest,
  type InitializeResponse,
  type ListSessionsResponse,
  type NewSessionResponse,
  type PermissionOption,
  type PlanEntry as AcpPlanEntry,
  type PromptRequest,
  type PromptResponse,
  type RequestPermissionRequest as AcpPermissionRequest,
  type RequestPermissionResponse,
  type ResumeSessionResponse,
  type SessionConfigOption as AcpSessionConfigOption,
  type SessionConfigSelectOption as AcpSessionConfigSelectOption,
  type SessionModeState as AcpSessionModeState,
  type SessionUpdate,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
  type StopReason as AcpStopReason,
  type ToolCall as AcpToolCall,
  type ToolCallContent as AcpToolCallContent,
  type ToolCallLocation as AcpToolCallLocation,
  type ToolCallStatus as AcpToolCallStatus,
  type ToolCallUpdate as AcpToolCallUpdate,
  type ToolKind as AcpToolKind,
} from '@agentclientprotocol/sdk';
import type {
  AgentClient, AgentCommand, AgentContent, AgentEvent, AgentInitializeResult, AgentSession, AgentSessionInfo,
  AgentSessionModes, AgentSessionPage, ClientInfo, ConfigChoice, ConfigOption, PermissionDecision,
  PermissionDecider, PermissionDeciderOutcome, PermissionRequest, PermissionToolSummary,
  PlanItem, PromptBlock, PromptResult, ToolCall, ToolContent,
  ToolKind, ToolLocation, ToolStatus,
} from './agentClient.js';

type PermissionChoices = ReadonlyMap<PermissionDecision, string>;

const DECISIONS: readonly PermissionDecision[] = ['allow_once', 'reject_once'];
/** Bounded caches so long-lived sessions or noisy tool streams cannot grow memory unboundedly. */
const MAX_CACHED_TOOL_SESSIONS = 16;
const MAX_CACHED_TOOLS_PER_SESSION = 128;
const MAX_PENDING_APPROVALS = 64;

function cancelled(): RequestPermissionResponse {
  return { outcome: { outcome: 'cancelled' } };
}

/**
 * Only a uniquely offered kind is safe to map back to one concrete option ID.
 * Non-empty optionIds must be globally unique across ALL options (including
 * allow_always/reject_always or unknown kinds) before kind filtering.
 */
function permissionChoices(options: readonly PermissionOption[]): PermissionChoices {
  const choices = new Map<PermissionDecision, string>();
  const optionIds = new Set<string>();
  for (const option of options) {
    if (typeof option.optionId !== 'string' || option.optionId.length === 0) continue;
    if (optionIds.has(option.optionId)) return new Map();
    optionIds.add(option.optionId);
  }
  for (const decision of DECISIONS) {
    const matches = options.filter(option => option.kind === decision);
    if (matches.length !== 1) continue;
    const option = matches[0]!;
    if (typeof option.optionId === 'string' && option.optionId.length > 0) {
      choices.set(decision, option.optionId);
    }
  }
  return choices;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Field-level merge: sparse updates never overwrite previously observed fields with undefined. */
function mergeCachedTool(base: ToolCall | undefined, patch: ToolCall): ToolCall {
  if (!base) return { ...patch, toolCallId: patch.toolCallId };
  const merged: ToolCall = { ...base, toolCallId: patch.toolCallId };
  const keys: readonly (keyof Omit<ToolCall, 'toolCallId' | 'rawInput'>)[] = [
    'title', 'name', 'kind', 'status', 'content', 'locations', 'rawOutput',
  ];
  const target = merged as unknown as Record<string, unknown>;
  for (const key of keys) {
    const value = patch[key];
    if (value !== undefined) target[key] = value;
  }
  if (patch.rawInput !== undefined) {
    merged.rawInput = isPlainRecord(base.rawInput) && isPlainRecord(patch.rawInput)
      ? { ...base.rawInput, ...patch.rawInput }
      : patch.rawInput;
  }
  return merged;
}

function cleanSummaryText(value: string, maxLength: number): string {
  const redacted = value
    .replace(/bearer\s+[a-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\bsk-[a-z0-9_-]{6,}\b/gi, '[redacted-key]')
    .replace(/\b(api[_-]?key|token|secret|password|authorization)(\s*[=:]\s*)\S+/gi, '$1$2[redacted]');
  const withoutControls = Array.from(redacted, ch => {
    const code = ch.charCodeAt(0);
    return code < 32 || (code >= 127 && code <= 159) ? ' ' : ch;
  }).join('').replace(/\s+/g, ' ').trim();
  return withoutControls.length > maxLength ? withoutControls.slice(0, maxLength - 1) + '…' : withoutControls;
}

/** Builds a display-only summary exclusively from the correlated cached tool call. */
function buildToolSummary(tool: ToolCall): PermissionToolSummary {
  const summary: PermissionToolSummary = { toolCallId: tool.toolCallId, paths: [] };
  if (typeof tool.title === 'string') {
    const title = cleanSummaryText(tool.title, 200);
    if (title) summary.title = title;
  }
  if (typeof tool.name === 'string') {
    const name = cleanSummaryText(tool.name, 100);
    if (name) summary.name = name;
  }
  if (typeof tool.kind === 'string') summary.kind = tool.kind;
  const paths: string[] = [];
  const addPath = (value: unknown) => {
    if (typeof value !== 'string') return;
    const cleaned = cleanSummaryText(value, 500);
    if (cleaned && paths.length < 8 && !paths.includes(cleaned)) paths.push(cleaned);
  };
  if (Array.isArray(tool.locations)) {
    for (const location of tool.locations) addPath(location?.path);
  }
  if (isPlainRecord(tool.rawInput)) {
    addPath(tool.rawInput.file_path);
    addPath(tool.rawInput.path);
    if (typeof tool.rawInput.command === 'string') {
      const command = cleanSummaryText(tool.rawInput.command, 800);
      if (command) summary.command = command;
    }
    if (typeof tool.rawInput.sandbox_permissions === 'string') {
      const sandbox = cleanSummaryText(tool.rawInput.sandbox_permissions, 64);
      if (sandbox) summary.sandboxPermissions = sandbox;
    }
    if (typeof tool.rawInput.justification === 'string') {
      const justification = cleanSummaryText(tool.rawInput.justification, 400);
      if (justification) summary.justification = justification;
    }
  }
  summary.paths = paths;
  return summary;
}

export class AcpClient implements AgentClient {
  private readonly connection: ClientConnection;
  private readonly listeners = new Set<(event: AgentEvent) => void>();
  private readonly sessions = new Set<string>();
  private readonly approvals = new Map<AbortController, string>();
  private readonly toolCache = new Map<string, Map<string, ToolCall>>();
  private supportsClose = false;
  private accepting = true;
  private closeRequested = false;

  constructor(stdout: Readable, stdin: Writable, private readonly decide?: PermissionDecider) {
    // Keep stdout in byte mode: the SDK owns framing and UTF-8 decoding.
    const stream = ndJsonStream(Writable.toWeb(stdin), Readable.toWeb(stdout));
    this.connection = client({ name: 'vscode-dsh' })
      .onNotification('session/update', ({ params }) => {
        let event: AgentEvent;
        try {
          event = mapSessionUpdate(params.sessionId, params.update);
        } catch {
          event = { sessionId: params.sessionId, kind: 'unsupported', payload: { updateType: 'malformed' } };
        }
        if (this.sessions.has(params.sessionId) &&
            (event.kind === 'tool_call' || event.kind === 'tool_call_update')) {
          this.rememberToolCall(params.sessionId, event.payload);
        }
        for (const listener of [...this.listeners]) {
          try { listener(event); } catch { /* consumer failures must not break ACP */ }
        }
      })
      .onRequest('session/request_permission', async ({ params, signal }) =>
        this.requestPermission(params, signal))
      .connect(stream);
    const finish = () => this.shutdownLocal();
    void this.closed.then(finish, finish);
  }

  get closed() { return this.connection.closed; }

  private shutdownLocal() {
    this.accepting = false;
    this.cancelApprovals();
    this.sessions.clear();
    this.toolCache.clear();
    this.listeners.clear();
  }

  private rememberToolCall(sessionId: string, tool: ToolCall): void {
    if (typeof tool.toolCallId !== 'string' || !tool.toolCallId) return;
    let map = this.toolCache.get(sessionId);
    if (!map) {
      map = new Map<string, ToolCall>();
      if (this.toolCache.size >= MAX_CACHED_TOOL_SESSIONS) {
        const oldest = this.toolCache.keys().next().value;
        if (oldest !== undefined) this.toolCache.delete(oldest);
      }
    }
    const next = mergeCachedTool(map.get(tool.toolCallId), tool);
    map.delete(tool.toolCallId);
    map.set(tool.toolCallId, next);
    while (map.size > MAX_CACHED_TOOLS_PER_SESSION) {
      const oldestTool = map.keys().next().value;
      if (oldestTool === undefined) break;
      map.delete(oldestTool);
    }
    this.toolCache.delete(sessionId);
    this.toolCache.set(sessionId, map);
  }

  private cancelApprovals(sessionId?: string) {
    for (const [pending, id] of this.approvals) {
      if (sessionId === undefined || sessionId === id) pending.abort();
    }
  }

  /** Bumped on every request so the host can correlate decisions across both views. */
  private async requestPermission(params: AcpPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse> {
    if (!this.accepting || !this.decide || signal.aborted || !this.sessions.has(params.sessionId)) {
      return cancelled();
    }
    if (this.approvals.size >= MAX_PENDING_APPROVALS) return cancelled();
    const choices = permissionChoices(params.options);
    if (choices.size === 0) return cancelled();
    const toolCallId = params.toolCall?.toolCallId;
    if (typeof toolCallId !== 'string' || toolCallId.length === 0) return cancelled();
    const cachedTool = this.toolCache.get(params.sessionId)?.get(toolCallId);
    const request: PermissionRequest = {
      requestId: randomUUID(),
      sessionId: params.sessionId,
      toolCallId,
      options: [...choices.keys()],
      ...(cachedTool ? { tool: buildToolSummary(cachedTool) } : {}),
    };
    const pending = new AbortController();
    this.approvals.set(pending, params.sessionId);
    const abort = () => pending.abort();
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) pending.abort();
    let onPendingAbort: () => void = () => {};
    try {
      const stopped = new Promise<'cancelled'>((resolve) => {
        onPendingAbort = () => resolve('cancelled');
        if (pending.signal.aborted) { resolve('cancelled'); return; }
        pending.signal.addEventListener('abort', onPendingAbort, { once: true });
      });
      let decision: PermissionDeciderOutcome | undefined;
      try {
        decision = await Promise.race([stopped, Promise.resolve().then(() => this.decide!(request, pending.signal))]);
      } catch {
        return cancelled();
      }
      if (pending.signal.aborted || signal.aborted) return cancelled();
      if (decision === 'cancelled') return cancelled();
      if (decision !== 'allow_once' && decision !== 'reject_once') return cancelled();
      const optionId = choices.get(decision);
      if (optionId === undefined) return cancelled();
      return { outcome: { outcome: 'selected', optionId } };
    } finally {
      this.approvals.delete(pending);
      signal.removeEventListener('abort', abort);
      pending.signal.removeEventListener('abort', onPendingAbort);
    }
  }

  onUpdate(listener: (event: AgentEvent) => void) {
    if (!this.accepting) return () => {};
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async initialize(clientInfo: ClientInfo): Promise<AgentInitializeResult> {
    const init = await this.connection.agent.request<InitializeResponse, InitializeRequest>('initialize', {
      protocolVersion: 1, clientCapabilities: {}, clientInfo,
    });
    if (init.protocolVersion !== 1) throw new Error('Unsupported ACP version');
    const caps = init.agentCapabilities;
    this.supportsClose = !!caps?.sessionCapabilities?.close;
    return {
      agentName: init.agentInfo?.name ?? 'ACP',
      capabilities: {
        list: !!caps?.sessionCapabilities?.list,
        resume: !!caps?.sessionCapabilities?.resume,
        close: !!caps?.sessionCapabilities?.close,
        image: !!caps?.promptCapabilities?.image,
      },
    };
  }

  async listSessions(cwd: string, cursor?: string): Promise<AgentSessionPage> {
    const page = await this.connection.agent.request<ListSessionsResponse>('session/list', { cwd, cursor });
    return mapSessionPage(page);
  }

  async newSession(cwd: string): Promise<AgentSession> {
    if (!this.accepting) throw new Error('Connection is closing');
    const session = await this.connection.agent.request<NewSessionResponse>('session/new', { cwd, mcpServers: [] });
    if (!this.accepting) throw new Error('Connection is closing');
    if (typeof session.sessionId !== 'string' || session.sessionId.length === 0) throw new Error('Invalid session id');
    const mapped = mapSession(session.sessionId, session);
    this.sessions.add(session.sessionId);
    return mapped;
  }

  async resumeSession(sessionId: string, cwd: string): Promise<AgentSession> {
    if (!this.accepting) throw new Error('Connection is closing');
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new Error('Invalid session id');
    const session = await this.connection.agent.request<ResumeSessionResponse>('session/resume', {
      sessionId, cwd, mcpServers: [],
    });
    if (!this.accepting) throw new Error('Connection is closing');
    const mapped = mapSession(sessionId, session);
    this.sessions.add(sessionId);
    return mapped;
  }

  async setConfigOption(sessionId: string, configId: string, value: string | boolean): Promise<ConfigOption[]> {
    const params: SetSessionConfigOptionRequest = typeof value === 'boolean'
      ? { sessionId, configId, value, type: 'boolean' }
      : { sessionId, configId, value };
    const response = await this.connection.agent.request<SetSessionConfigOptionResponse, SetSessionConfigOptionRequest>(
      'session/set_config_option', params,
    );
    return (response.configOptions ?? []).map(mapConfigOption);
  }

  async prompt(sessionId: string, blocks: PromptBlock[]): Promise<PromptResult> {
    if (!this.accepting) throw new Error('Connection is closing');
    const prompt = blocks.map(toWireContent);
    const response = await this.connection.agent.request<PromptResponse, PromptRequest>('session/prompt', {
      sessionId, prompt,
    });
    return { stopReason: mapStopReason(response.stopReason) };
  }

  cancel(sessionId: string) {
    this.cancelApprovals(sessionId);
    return this.connection.agent.notify('session/cancel', { sessionId });
  }

  async closeSession(sessionId: string) {
    this.cancelApprovals(sessionId);
    // Keep local tracking until the real RPC succeeds: a failed close must not look closed
    // (permissions stay routed to the decider and drain can still close the session).
    await this.connection.agent.request('session/close', { sessionId });
    this.sessions.delete(sessionId);
    this.toolCache.delete(sessionId);
  }

  async drain() {
    this.accepting = false;
    this.cancelApprovals();
    const ids = [...this.sessions];
    this.sessions.clear();
    this.toolCache.clear();
    if (this.supportsClose) {
      await Promise.allSettled(ids.map(id => this.closeSession(id)));
    } else {
      // Fallback when session/close is unsupported: cancel outstanding session work.
      await Promise.allSettled(ids.map(id => this.cancel(id)));
    }
  }

  close() {
    this.shutdownLocal();
    if (this.closeRequested) return;
    this.closeRequested = true;
    this.connection.close();
  }
}

function mapSessionPage(page: ListSessionsResponse): AgentSessionPage {
  const sessions = page.sessions.map((session): AgentSessionInfo => {
    const info: AgentSessionInfo = { sessionId: session.sessionId, cwd: session.cwd };
    if (session.title != null) info.title = session.title;
    if (session.updatedAt != null) info.updatedAt = session.updatedAt;
    return info;
  });
  const result: AgentSessionPage = { sessions };
  if (page.nextCursor != null) result.nextCursor = page.nextCursor;
  return result;
}

function mapSession(sessionId: string, source: {
  configOptions?: AcpSessionConfigOption[] | null;
  modes?: AcpSessionModeState | null;
}): AgentSession {
  const session: AgentSession = {
    sessionId,
    configOptions: (source.configOptions ?? []).map(mapConfigOption),
  };
  if (source.modes != null) session.modes = mapModes(source.modes);
  return session;
}

function mapModes(modes: AcpSessionModeState): AgentSessionModes {
  return {
    currentModeId: modes.currentModeId,
    availableModes: modes.availableModes.map(mode => ({
      id: mode.id,
      name: mode.name,
      ...(mode.description != null ? { description: mode.description } : {}),
    })),
  };
}

function mapConfigOption(option: AcpSessionConfigOption): ConfigOption {
  const raw = option as unknown as {
    id: string;
    name: string;
    description?: string | null;
    category?: string | null;
    type?: string;
    currentValue: string | boolean;
    options?: Array<AcpSessionConfigSelectOption | {
      group: string; name: string; options: AcpSessionConfigSelectOption[];
    }>;
  };
  const common = {
    id: raw.id,
    name: raw.name,
    ...(raw.description != null ? { description: raw.description } : {}),
    ...(raw.category != null ? { category: raw.category } : {}),
  };
  if (raw.type === 'boolean' || typeof raw.currentValue === 'boolean') {
    return { ...common, type: 'boolean', currentValue: raw.currentValue === true };
  }
  const rawOptions = raw.options ?? [];
  const choices: ConfigChoice[] = [];
  for (const entry of rawOptions) {
    if ('options' in entry) {
      for (const item of entry.options) {
        choices.push({ ...mapConfigChoice(item), group: { id: entry.group, name: entry.name } });
      }
    } else {
      choices.push(mapConfigChoice(entry));
    }
  }
  return {
    ...common,
    type: 'select',
    currentValue: String(raw.currentValue),
    choices,
  };
}

function mapConfigChoice(choice: AcpSessionConfigSelectOption): ConfigChoice {
  return {
    value: choice.value,
    name: choice.name,
    ...(choice.description != null ? { description: choice.description } : {}),
  };
}

function mapContent(content: AcpContentBlock): AgentContent | undefined {
  switch (content.type) {
    case 'text':
      return { type: 'text', text: content.text };
    case 'image':
      return {
        type: 'image', data: content.data, mimeType: content.mimeType,
        ...(content.uri != null ? { uri: content.uri } : {}),
      };
    case 'audio':
      return { type: 'audio', data: content.data, mimeType: content.mimeType };
    case 'resource_link':
      return {
        type: 'resource_link', uri: content.uri, name: content.name,
        ...(content.title != null ? { title: content.title } : {}),
        ...(content.description != null ? { description: content.description } : {}),
        ...(content.mimeType != null ? { mimeType: content.mimeType } : {}),
      };
    case 'resource': {
      const resource = content.resource;
      if ('text' in resource) {
        return {
          type: 'resource',
          resource: {
            type: 'text', uri: resource.uri, text: resource.text,
            ...(resource.mimeType != null ? { mimeType: resource.mimeType } : {}),
          },
        };
      }
      return {
        type: 'resource',
        resource: {
          type: 'blob', uri: resource.uri, blob: resource.blob,
          ...(resource.mimeType != null ? { mimeType: resource.mimeType } : {}),
        },
      };
    }
    default:
      return undefined;
  }
}

function toWireContent(block: PromptBlock): AcpContentBlock {
  switch (block.type) {
    case 'text':
      return { type: 'text', text: block.text };
    case 'image':
      return {
        type: 'image', data: block.data, mimeType: block.mimeType,
        ...(block.uri != null ? { uri: block.uri } : {}),
      };
    case 'audio':
      return { type: 'audio', data: block.data, mimeType: block.mimeType };
    case 'resource_link':
      return {
        type: 'resource_link', uri: block.uri, name: block.name,
        ...(block.title != null ? { title: block.title } : {}),
        ...(block.description != null ? { description: block.description } : {}),
        ...(block.mimeType != null ? { mimeType: block.mimeType } : {}),
      };
    case 'resource':
      if (block.resource.type === 'text') {
        return {
          type: 'resource',
          resource: {
            uri: block.resource.uri, text: block.resource.text,
            ...(block.resource.mimeType != null ? { mimeType: block.resource.mimeType } : {}),
          },
        };
      }
      return {
        type: 'resource',
        resource: {
          uri: block.resource.uri, blob: block.resource.blob,
          ...(block.resource.mimeType != null ? { mimeType: block.resource.mimeType } : {}),
        },
      };
  }
}

function mapToolKind(kind: AcpToolKind): ToolKind {
  switch (kind) {
    case 'read': return 'read';
    case 'edit': return 'edit';
    case 'delete': return 'delete';
    case 'move': return 'move';
    case 'search': return 'search';
    case 'execute': return 'execute';
    case 'think': return 'think';
    case 'fetch': return 'fetch';
    case 'switch_mode': return 'switch_mode';
    default: return 'other';
  }
}

function mapToolStatus(status: AcpToolCallStatus): ToolStatus | undefined {
  switch (status) {
    case 'pending': return 'pending';
    case 'in_progress': return 'in_progress';
    case 'completed': return 'completed';
    case 'failed': return 'failed';
    default: return undefined;
  }
}

function mapToolLocation(location: AcpToolCallLocation): ToolLocation {
  return { path: location.path, ...(location.line != null ? { line: location.line } : {}) };
}

function mapToolContents(items: readonly AcpToolCallContent[]): ToolContent[] {
  const result: ToolContent[] = [];
  for (const item of items) {
    if (item.type === 'content') {
      const content = mapContent(item.content);
      if (content) result.push({ type: 'content', content });
    } else if (item.type === 'diff') {
      result.push({
        type: 'diff', path: item.path, newText: item.newText,
        ...(item.oldText != null ? { oldText: item.oldText } : {}),
      });
    } else if (item.type === 'terminal') {
      result.push({ type: 'terminal', terminalId: item.terminalId });
    }
  }
  return result;
}

function mapToolCall(update: AcpToolCall | AcpToolCallUpdate): ToolCall {
  const tool: ToolCall = { toolCallId: update.toolCallId };
  if (update.title !== undefined) tool.title = update.title;
  if (update.name !== undefined) tool.name = update.name;
  if (update.kind !== undefined) tool.kind = update.kind === null ? null : mapToolKind(update.kind);
  if (update.status !== undefined) {
    if (update.status === null) tool.status = null;
    else {
      const status = mapToolStatus(update.status);
      if (status !== undefined) tool.status = status;
    }
  }
  if (update.content !== undefined) {
    tool.content = update.content === null ? null : mapToolContents(update.content);
  }
  if (update.locations !== undefined) {
    tool.locations = update.locations === null ? null : update.locations.map(mapToolLocation);
  }
  if (update.rawInput !== undefined) tool.rawInput = update.rawInput;
  if (update.rawOutput !== undefined) tool.rawOutput = update.rawOutput;
  return tool;
}

function mapPlanEntry(entry: AcpPlanEntry): PlanItem {
  return {
    content: entry.content,
    priority: entry.priority === 'high' || entry.priority === 'low' ? entry.priority : 'medium',
    status: entry.status === 'in_progress' || entry.status === 'completed' ? entry.status : 'pending',
  };
}

function mapCommand(command: AcpAvailableCommand): AgentCommand {
  return {
    name: command.name,
    description: command.description,
    ...(command.input != null ? { inputHint: command.input.hint } : {}),
  };
}

function mapStopReason(reason: AcpStopReason): PromptResult['stopReason'] {
  switch (reason) {
    case 'end_turn': return 'end_turn';
    case 'max_tokens': return 'max_tokens';
    case 'max_turn_requests': return 'max_turn_requests';
    case 'refusal': return 'refusal';
    case 'cancelled': return 'cancelled';
    default: return 'unknown';
  }
}

function mapSessionUpdate(sessionId: string, update: SessionUpdate): AgentEvent {
  switch (update.sessionUpdate) {
    case 'user_message_chunk':
    case 'agent_message_chunk': {
      const content = mapContent(update.content);
      if (!content) return { sessionId, kind: 'unsupported', payload: { updateType: update.sessionUpdate } };
      return {
        sessionId, kind: 'message',
        payload: {
          role: update.sessionUpdate === 'user_message_chunk' ? 'user' : 'agent',
          ...(update.messageId != null ? { messageId: update.messageId } : {}),
          content,
        },
      };
    }
    case 'agent_thought_chunk': {
      const content = mapContent(update.content);
      if (!content) return { sessionId, kind: 'unsupported', payload: { updateType: update.sessionUpdate } };
      return {
        sessionId, kind: 'thought',
        payload: {
          ...(update.messageId != null ? { messageId: update.messageId } : {}),
          content,
        },
      };
    }
    case 'tool_call':
      return { sessionId, kind: 'tool_call', payload: mapToolCall(update) };
    case 'tool_call_update':
      return { sessionId, kind: 'tool_call_update', payload: mapToolCall(update) };
    case 'plan':
      return { sessionId, kind: 'plan', payload: { entries: update.entries.map(mapPlanEntry) } };
    case 'available_commands_update':
      return { sessionId, kind: 'commands', payload: { commands: update.availableCommands.map(mapCommand) } };
    case 'current_mode_update':
      return { sessionId, kind: 'mode', payload: { currentModeId: update.currentModeId } };
    case 'config_option_update':
      return {
        sessionId, kind: 'config',
        payload: { configOptions: update.configOptions.map(mapConfigOption) },
      };
    case 'session_info_update':
      return {
        sessionId, kind: 'session_info',
        payload: {
          ...(update.title !== undefined ? { title: update.title } : {}),
          ...(update.updatedAt !== undefined ? { updatedAt: update.updatedAt } : {}),
        },
      };
    case 'usage_update':
      return {
        sessionId, kind: 'usage',
        payload: {
          used: update.used, size: update.size,
          ...(update.cost != null ? { cost: { amount: update.cost.amount, currency: update.cost.currency } } : {}),
        },
      };
    default: {
      const unknown = update as { sessionUpdate?: unknown };
      return {
        sessionId, kind: 'unsupported',
        payload: { updateType: typeof unknown.sessionUpdate === 'string' ? unknown.sessionUpdate : 'unknown' },
      };
    }
  }
}
