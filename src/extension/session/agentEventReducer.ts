/**
 * Pure reducer for ACP agent update events.
 *
 * The controller owns connection/session/turn authorization, draft bookkeeping on the turn,
 * the single SessionState commit and broadcasts. This module only turns an already-authorized
 * event plus explicit state/turn inputs into a state patch; it performs no I/O and keeps no
 * module-level mutable state.
 */
import type { AgentContent, AgentEvent, PlanItem, ToolCall } from '../../protocol/agentClient.js';
import type { SessionItem, SessionState } from '../../shared/messages.js';

/** Read-only part of SessionState needed to derive the next patch. */
export interface AgentEventStateSlice {
  readonly items: readonly SessionItem[];
  /** Current plan; carried through every accepted output patch while defined. */
  readonly plan: PlanItem[] | undefined;
  readonly draft: SessionState['draft'];
  readonly draftEpoch: number;
}

/** Explicit descriptor of the current turn already authorized by the controller. */
export interface AgentEventTurnContext {
  readonly turnId: string;
  readonly userItemId: string;
  readonly draftEpoch: number;
  readonly draftRevision: number;
  readonly draftHandled: boolean;
}

export interface AgentEventContext {
  /**
   * `null` means no current turn owns the event. The controller supplies it for no active
   * turn and for every stale connection, session or turn rejected by its ownership gate.
   */
  readonly turn: AgentEventTurnContext | null;
}

export interface AgentEventOutputPatch {
  readonly items: SessionItem[];
  /** Present only when the first output event clears an unchanged draft. */
  readonly draft?: SessionState['draft'];
  /** Present when a plan exists or a plan event supplied one. */
  readonly plan?: PlanItem[];
  /** Present only for a usage event. */
  readonly usage?: SessionState['usage'];
}

export type AgentEventReduction =
  | { readonly kind: 'ignored' }
  | { readonly kind: 'config'; readonly patch: Pick<SessionState, 'config'> }
  | { readonly kind: 'output'; readonly patch: AgentEventOutputPatch; readonly draftHandled: true };

function appendContent(
  text: string,
  blocks: readonly AgentContent[],
  content: AgentContent,
): { text: string; blocks: AgentContent[] } {
  return { text: content.type === 'text' ? text + content.text : text, blocks: [...blocks, content] };
}

/** Merge only present fields; explicit nulls clear nullable fields. */
function mergeToolCall(base: ToolCall, patch: ToolCall): ToolCall {
  const next: ToolCall = { ...base, toolCallId: base.toolCallId };
  const keys: readonly (keyof Omit<ToolCall, 'toolCallId'>)[] = [
    'title', 'name', 'kind', 'status', 'content', 'locations', 'rawInput', 'rawOutput',
  ];
  const target = next as unknown as Record<string, unknown>;
  for (const key of keys) {
    const value = patch[key];
    if (value !== undefined) target[key] = value;
  }
  return next;
}

/** Matches the controller's 'sent' transition for the local user item. */
function markUserItemSent(items: readonly SessionItem[], userItemId: string): SessionItem[] {
  return items.map(item => item.id === userItemId && item.type === 'user'
    ? { ...item, status: 'sent' }
    : item);
}

/**
 * Maps one AgentEvent to the patch the controller should commit.
 *
 * Config updates are accepted without a current turn. All other events require an explicit
 * turn descriptor; user echoes and non-output kinds are ignored. Output events consume the
 * draft on the first delivery (returned as `draftHandled`) and mark the turn's user item sent.
 */
export function reduceAgentEvent(
  state: AgentEventStateSlice,
  event: AgentEvent,
  context: AgentEventContext,
): AgentEventReduction {
  if (event.kind === 'config') {
    return { kind: 'config', patch: { config: event.payload.configOptions } };
  }

  const turn = context.turn;
  if (!turn) return { kind: 'ignored' };

  if (event.kind === 'message' && event.payload.role === 'user') return { kind: 'ignored' };

  const isOutputEvent = event.kind === 'message' || event.kind === 'thought' ||
    event.kind === 'tool_call' || event.kind === 'tool_call_update' || event.kind === 'plan' || event.kind === 'usage';
  if (!isOutputEvent) return { kind: 'ignored' };

  let draftPatch: SessionState['draft'] | undefined;
  let handledItems: readonly SessionItem[] = state.items;
  let draftHandled = turn.draftHandled;
  if (!turn.draftHandled) {
    draftHandled = true;
    if (state.draftEpoch === turn.draftEpoch && state.draft.draftRevision === turn.draftRevision) {
      draftPatch = { text: '', chips: [], draftRevision: state.draft.draftRevision + 1 };
    }
    handledItems = markUserItemSent(handledItems, turn.userItemId);
  }
  const items = handledItems.slice();

  let plan: PlanItem[] | undefined = state.plan;
  let usage: SessionState['usage'];

  if (event.kind === 'message' || event.kind === 'thought') {
    const type = event.kind === 'message' ? 'assistant' as const : 'thought' as const;
    const messageId = event.payload.messageId;
    let index = -1;
    if (messageId !== undefined) {
      for (let i = items.length - 1; i >= 0; i--) {
        const item = items[i]!;
        if (item.type === type && item.turnId === turn.turnId && item.messageId === messageId) { index = i; break; }
      }
    } else {
      const last = items[items.length - 1];
      if (last && last.type === type && last.turnId === turn.turnId && last.messageId === undefined) index = items.length - 1;
    }
    if (index >= 0) {
      const prev = items[index] as Extract<SessionItem, { type: 'assistant' | 'thought' }>;
      const merged = appendContent(prev.text, prev.blocks, event.payload.content);
      items[index] = { ...prev, ...merged };
    } else {
      const init = appendContent('', [], event.payload.content);
      items.push({
        id: `${type}-${turn.turnId}-${items.length}`, type, ...init, turnId: turn.turnId,
        ...(messageId !== undefined ? { messageId } : {}),
      });
    }
  } else if (event.kind === 'tool_call' || event.kind === 'tool_call_update') {
    const patch = event.payload;
    const index = items.findIndex(item => item.type === 'tool' && item.turnId === turn.turnId && item.toolCallId === patch.toolCallId);
    if (index >= 0) {
      const prev = items[index] as Extract<SessionItem, { type: 'tool' }>;
      items[index] = { ...prev, tool: mergeToolCall(prev.tool, patch) };
    } else {
      items.push({
        id: `tool-${turn.turnId}-${items.length}`, type: 'tool', toolCallId: patch.toolCallId,
        turnId: turn.turnId, tool: { ...patch },
      });
    }
  } else if (event.kind === 'plan') {
    plan = event.payload.entries;
  } else if (event.kind === 'usage') {
    usage = { used: event.payload.used, size: event.payload.size,
      ...(event.payload.cost ? { cost: { ...event.payload.cost } } : {}) };
  }

  const patch: AgentEventOutputPatch = {
    items,
    ...(draftPatch !== undefined ? { draft: draftPatch } : {}),
    ...(plan !== undefined ? { plan } : {}),
    ...(usage !== undefined ? { usage } : {}),
  };
  return { kind: 'output', patch, draftHandled: true };
}
