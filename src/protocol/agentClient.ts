/**
 * Extension-owned protocol boundary.
 *
 * These types are deliberately independent of @agentclientprotocol/sdk. Only
 * acpClient.ts knows the wire schema and explicitly maps it into this contract.
 */

export interface ClientInfo {
  name: string;
  version: string;
}

/** Capabilities discovered from the ACP handshake, never inferred from versions. */
export interface AgentCapabilities {
  list: boolean;
  resume: boolean;
  close: boolean;
  image: boolean;
}

export interface AgentInitializeResult {
  agentName: string;
  capabilities: AgentCapabilities;
}

export interface AgentSessionInfo {
  sessionId: string;
  cwd: string;
  title?: string;
  updatedAt?: string;
}

export interface AgentSessionPage {
  sessions: AgentSessionInfo[];
  /** Opaque cursor; absent when there are no more pages. */
  nextCursor?: string;
}

export interface ConfigGroup {
  id: string;
  name: string;
}

export interface ConfigChoice {
  value: string;
  name: string;
  description?: string;
  /** Present when the ACP option came from a grouped select. */
  group?: ConfigGroup;
}

interface ConfigOptionBase {
  id: string;
  name: string;
  description?: string;
  category?: string;
}

/** Select options are normalized to an ordered flat list with optional group metadata. */
export type ConfigOption =
  | (ConfigOptionBase & {
    type: 'select';
    currentValue: string;
    choices: ConfigChoice[];
  })
  | (ConfigOptionBase & {
    type: 'boolean';
    currentValue: boolean;
  });

export interface AgentSessionMode {
  id: string;
  name: string;
  description?: string;
}

export interface AgentSessionModes {
  currentModeId: string;
  availableModes: AgentSessionMode[];
}

export interface AgentSession {
  sessionId: string;
  configOptions: ConfigOption[];
  modes?: AgentSessionModes;
}

export type ResourceContent =
  | { type: 'text'; uri: string; mimeType?: string; text: string }
  | { type: 'blob'; uri: string; mimeType?: string; blob: string };

/** Extension-owned content blocks used by prompts, messages, and tool results. */
export type AgentContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string; uri?: string }
  | { type: 'audio'; data: string; mimeType: string }
  | {
    type: 'resource_link';
    uri: string;
    name: string;
    title?: string;
    description?: string;
    mimeType?: string;
  }
  | { type: 'resource'; resource: ResourceContent };

export type PromptBlock = AgentContent;

export interface PromptResult {
  stopReason: 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled' | 'unknown';
}

export type ToolKind =
  | 'read' | 'edit' | 'delete' | 'move' | 'search'
  | 'execute' | 'think' | 'fetch' | 'switch_mode' | 'other';

export type ToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed';

export interface ToolLocation {
  path: string;
  line?: number;
}

export type ToolContent =
  | { type: 'content'; content: AgentContent }
  | { type: 'diff'; path: string; oldText?: string; newText: string }
  | { type: 'terminal'; terminalId: string };

/**
 * Normalized tool call state. For tool_call_update events, fields absent on
 * the wire remain absent here so callers can merge without overwriting state.
 * Explicit nulls are preserved where the wire can clear a value.
 */
export interface ToolCall {
  toolCallId: string;
  title?: string | null;
  name?: string | null;
  kind?: ToolKind | null;
  status?: ToolStatus | null;
  content?: ToolContent[] | null;
  locations?: ToolLocation[] | null;
  rawInput?: unknown;
  rawOutput?: unknown;
}

export interface PlanItem {
  content: string;
  priority: 'high' | 'medium' | 'low';
  status: 'pending' | 'in_progress' | 'completed';
}

export interface AgentCommand {
  name: string;
  description: string;
  inputHint?: string;
}

export interface UsageCost {
  amount: number;
  currency: string;
}

/** Narrowed by `kind`; each payload is owned by this extension. */
export type AgentEvent =
  | { sessionId: string; kind: 'message'; payload: { role: 'user' | 'agent'; messageId?: string; content: AgentContent } }
  | { sessionId: string; kind: 'thought'; payload: { messageId?: string; content: AgentContent } }
  | { sessionId: string; kind: 'tool_call'; payload: ToolCall }
  | { sessionId: string; kind: 'tool_call_update'; payload: ToolCall }
  | { sessionId: string; kind: 'plan'; payload: { entries: PlanItem[] } }
  | { sessionId: string; kind: 'commands'; payload: { commands: AgentCommand[] } }
  | { sessionId: string; kind: 'mode'; payload: { currentModeId: string } }
  | { sessionId: string; kind: 'config'; payload: { configOptions: ConfigOption[] } }
  | { sessionId: string; kind: 'session_info'; payload: { title?: string | null; updatedAt?: string | null } }
  | { sessionId: string; kind: 'usage'; payload: { used: number; size: number; cost?: UsageCost } }
  | { sessionId: string; kind: 'unsupported'; payload: { updateType: string } };

/** The decisions a user may select. */
export type PermissionDecision = 'allow_once' | 'reject_once';

/** Decider outcome: a selected one-shot option, or explicit cancellation (never auto-allow). */
export type PermissionDeciderOutcome = PermissionDecision | 'cancelled';

/**
 * Bounded, redacted summary of the correlated tool call, built only from prior
 * tool_call / tool_call_update events for the same (sessionId, toolCallId).
 * Never contains wire option IDs or raw file contents.
 */
export interface PermissionToolSummary {
  toolCallId: string;
  title?: string;
  name?: string;
  kind?: ToolKind;
  command?: string;
  paths: string[];
  sandboxPermissions?: string;
  justification?: string;
}

/**
 * A permission request exposed to the extension. It intentionally carries no
 * SDK request object and no wire option IDs. Kinds with multiple offered
 * options are ambiguous and are not listed in `options`; the adapter maps a
 * listed decision to the unique offered option of that kind.
 */
export interface PermissionRequest {
  /** Adapter-generated UUID identifying this single request. */
  requestId: string;
  sessionId: string;
  toolCallId: string;
  options: PermissionDecision[];
  /** Correlated tool summary; absent when no matching tool_call was observed. */
  tool?: PermissionToolSummary;
}

/** The optional constructor callback that can present and answer one live request. */
export type PermissionDecider = (
  request: PermissionRequest,
  signal: AbortSignal,
) => PermissionDeciderOutcome | Promise<PermissionDeciderOutcome>;

export interface AgentClient {
  readonly closed: Promise<void>;
  initialize(info: ClientInfo): Promise<AgentInitializeResult>;
  listSessions(cwd: string, cursor?: string): Promise<AgentSessionPage>;
  newSession(cwd: string): Promise<AgentSession>;
  resumeSession(sessionId: string, cwd: string): Promise<AgentSession>;
  setConfigOption(sessionId: string, configId: string, value: string | boolean): Promise<ConfigOption[]>;
  prompt(sessionId: string, blocks: PromptBlock[]): Promise<PromptResult>;
  cancel(sessionId: string): Promise<void>;
  closeSession(sessionId: string): Promise<void>;
  onUpdate(listener: (event: AgentEvent) => void): () => void;
  drain(): Promise<void>;
  close(): void;
}
