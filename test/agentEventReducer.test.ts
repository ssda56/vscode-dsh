import { describe, expect, it } from 'vitest';
import type { AgentContent, AgentEvent, PlanItem, ToolCall, ToolStatus } from '../src/protocol/agentClient.js';
import type { ConfigOption, ContextChip, SessionItem } from '../src/shared/messages.js';
import {
  reduceAgentEvent,
  type AgentEventOutputPatch,
  type AgentEventStateSlice,
  type AgentEventTurnContext,
} from '../src/extension/session/agentEventReducer.js';

const TURN_ID = 'turn-1';
const SESSION_ID = 'session-1';
const USER_ITEM_ID = 'user-turn-1';
const CHIP: ContextChip = {
  id: 'chip-1', relativePath: 'src/a.ts', startLine: 1, endLine: 2, languageId: 'typescript', content: 'const x = 1;',
};
const CONFIG_OPTIONS: ConfigOption[] = [{
  id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'm1',
  choices: [{ value: 'm1', name: 'M1' }],
}];

type UserItem = Extract<SessionItem, { type: 'user' }>;
type AssistantItem = Extract<SessionItem, { type: 'assistant' }>;
type ThoughtItem = Extract<SessionItem, { type: 'thought' }>;
type ToolItem = Extract<SessionItem, { type: 'tool' }>;

function userItem(overrides: Partial<UserItem> = {}): UserItem {
  return {
    id: USER_ITEM_ID, type: 'user', text: 'Request', chips: [], turnId: TURN_ID,
    operationId: 'op-1', status: 'sending', ...overrides,
  };
}

function assistantItem(id: string, text: string, options: { messageId?: string; turnId?: string } = {}): AssistantItem {
  return {
    id, type: 'assistant', text, blocks: text === '' ? [] : [{ type: 'text', text }],
    turnId: options.turnId ?? TURN_ID,
    ...(options.messageId !== undefined ? { messageId: options.messageId } : {}),
  };
}

function thoughtItem(id: string, text: string, options: { messageId?: string; turnId?: string } = {}): ThoughtItem {
  return {
    id, type: 'thought', text, blocks: text === '' ? [] : [{ type: 'text', text }],
    turnId: options.turnId ?? TURN_ID,
    ...(options.messageId !== undefined ? { messageId: options.messageId } : {}),
  };
}

function toolItem(id: string, tool: ToolCall, turnId = TURN_ID): ToolItem {
  return { id, type: 'tool', toolCallId: tool.toolCallId, turnId, tool };
}

function baseState(overrides: Partial<AgentEventStateSlice> = {}): AgentEventStateSlice {
  return {
    items: [],
    plan: undefined,
    draft: { text: '', chips: [], draftRevision: 0 },
    draftEpoch: 0,
    ...overrides,
  };
}

function makeTurn(overrides: Partial<AgentEventTurnContext> = {}): AgentEventTurnContext {
  return {
    turnId: TURN_ID, userItemId: USER_ITEM_ID, draftEpoch: 0, draftRevision: 0,
    draftHandled: false, ...overrides,
  };
}

function block(text: string): AgentContent {
  return { type: 'text', text };
}

function messageEvent(
  content: AgentContent,
  options: { role?: 'user' | 'agent'; messageId?: string } = {},
): AgentEvent {
  return {
    sessionId: SESSION_ID,
    kind: 'message',
    payload: { role: options.role ?? 'agent', content, ...(options.messageId !== undefined ? { messageId: options.messageId } : {}) },
  };
}

function thoughtEvent(content: AgentContent, options: { messageId?: string } = {}): AgentEvent {
  return {
    sessionId: SESSION_ID,
    kind: 'thought',
    payload: { content, ...(options.messageId !== undefined ? { messageId: options.messageId } : {}) },
  };
}

function toolEvent(kind: 'tool_call' | 'tool_call_update', payload: ToolCall): AgentEvent {
  return { sessionId: SESSION_ID, kind, payload };
}

function planEvent(entries: PlanItem[]): AgentEvent {
  return { sessionId: SESSION_ID, kind: 'plan', payload: { entries } };
}

function usageEvent(used: number, size: number, cost?: { amount: number; currency: string }): AgentEvent {
  return { sessionId: SESSION_ID, kind: 'usage', payload: { used, size, ...(cost ? { cost } : {}) } };
}

function configEvent(options: ConfigOption[] = CONFIG_OPTIONS): AgentEvent {
  return { sessionId: SESSION_ID, kind: 'config', payload: { configOptions: options } };
}

const commandsEvent: AgentEvent = { sessionId: SESSION_ID, kind: 'commands', payload: { commands: [] } };
const modeEvent: AgentEvent = { sessionId: SESSION_ID, kind: 'mode', payload: { currentModeId: 'default' } };
const sessionInfoEvent: AgentEvent = { sessionId: SESSION_ID, kind: 'session_info', payload: {} };
const unsupportedEvent: AgentEvent = { sessionId: SESSION_ID, kind: 'unsupported', payload: { updateType: 'future' } };

function output(
  state: AgentEventStateSlice,
  event: AgentEvent,
  turnContext: AgentEventTurnContext | null = makeTurn(),
) {
  const result = reduceAgentEvent(state, event, { turn: turnContext });
  if (result.kind !== 'output') throw new Error(`Expected an output reduction, got ${result.kind}`);
  return result;
}

function applyOutput(state: AgentEventStateSlice, turnContext: AgentEventTurnContext, event: AgentEvent): {
  state: AgentEventStateSlice; turn: AgentEventTurnContext; patch: AgentEventOutputPatch;
} {
  const result = output(state, event, turnContext);
  const hasPlan = Object.prototype.hasOwnProperty.call(result.patch, 'plan');
  const nextState: AgentEventStateSlice = {
    ...state,
    items: result.patch.items,
    draft: result.patch.draft ?? state.draft,
    plan: hasPlan ? result.patch.plan : state.plan,
  };
  return { state: nextState, turn: { ...turnContext, draftHandled: result.draftHandled }, patch: result.patch };
}

function asUser(item: SessionItem | undefined): UserItem {
  if (!item || item.type !== 'user') throw new Error('Expected a user item');
  return item;
}
function asAssistant(item: SessionItem | undefined): AssistantItem {
  if (!item || item.type !== 'assistant') throw new Error('Expected an assistant item');
  return item;
}
function asThought(item: SessionItem | undefined): ThoughtItem {
  if (!item || item.type !== 'thought') throw new Error('Expected a thought item');
  return item;
}
function asTool(item: SessionItem | undefined): ToolItem {
  if (!item || item.type !== 'tool') throw new Error('Expected a tool item');
  return item;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

describe('P3.5.1 pure agent event reducer', () => {
  it('applies config options without a turn and leaves turn-owned fields out of the patch', () => {
    const state = baseState({
      items: [userItem()],
      plan: [{ content: 'current', priority: 'high', status: 'in_progress' }],
      draft: { text: 'typed', chips: [CHIP], draftRevision: 2 },
      draftEpoch: 4,
    });
    const result = reduceAgentEvent(state, configEvent(), { turn: null });
    expect(result).toEqual({ kind: 'config', patch: { config: CONFIG_OPTIONS } });
    if (result.kind !== 'config') throw new Error('Expected a config reduction');
    expect(result.patch.config).toBe(CONFIG_OPTIONS);
    expect(Object.keys(result.patch)).toEqual(['config']);
    expect(reduceAgentEvent(state, configEvent(), { turn: makeTurn() })).toEqual({
      kind: 'config', patch: { config: CONFIG_OPTIONS },
    });
    expect(asUser(state.items[0]).status).toBe('sending');
    expect(state.draft.text).toBe('typed');
  });

  it('ignores non-config events when no authorized current turn exists (idle or stale connection/session/turn)', () => {
    const state = baseState({
      items: [userItem()],
      draft: { text: 'typed', chips: [CHIP], draftRevision: 1 },
    });
    const events: AgentEvent[] = [
      messageEvent(block('hello')),
      messageEvent(block('echo'), { role: 'user' }),
      thoughtEvent(block('hmm')),
      toolEvent('tool_call', { toolCallId: 'tc-1', status: 'pending' }),
      toolEvent('tool_call_update', { toolCallId: 'tc-1', status: 'completed' }),
      planEvent([]),
      usageEvent(1, 10),
      commandsEvent,
      modeEvent,
      sessionInfoEvent,
      unsupportedEvent,
    ];
    for (const event of events) {
      expect(reduceAgentEvent(state, event, { turn: null })).toEqual({ kind: 'ignored' });
    }
    expect(asUser(state.items[0]).status).toBe('sending');
    expect(state.draft.text).toBe('typed');
  });

  it('ignores user echoes and non-output kinds even with a current turn, without consuming the draft', () => {
    const state = baseState({
      items: [userItem()],
      draft: { text: 'typed', chips: [CHIP], draftRevision: 1 },
    });
    const turnContext = makeTurn({ draftRevision: 1 });
    const events: AgentEvent[] = [
      messageEvent(block('echo'), { role: 'user', messageId: 'm-user' }),
      commandsEvent,
      modeEvent,
      sessionInfoEvent,
      unsupportedEvent,
    ];
    for (const event of events) {
      expect(reduceAgentEvent(state, event, { turn: turnContext })).toEqual({ kind: 'ignored' });
    }
    expect(asUser(state.items[0]).status).toBe('sending');
    expect(state.draft.text).toBe('typed');
    expect(turnContext.draftHandled).toBe(false);
  });

  it('consumes an unchanged draft and marks the user item sent on the first accepted output event', () => {
    const reply = block('reply');
    const state = baseState({
      items: [userItem(), assistantItem('assistant-turn-1-1', 'prior', { messageId: 'm-prior' })],
      draft: { text: 'typed', chips: [CHIP], draftRevision: 2 },
      draftEpoch: 4,
    });
    const result = output(state, messageEvent(reply), makeTurn({ draftEpoch: 4, draftRevision: 2 }));
    expect(result.draftHandled).toBe(true);
    expect(result.patch.items).not.toBe(state.items);
    expect(result.patch.items).toHaveLength(3);
    expect(result.patch.items[0]).not.toBe(state.items[0]);
    expect(result.patch.items[0]).toEqual(userItem({ status: 'sent' }));
    expect(result.patch.items[1]).toBe(state.items[1]);
    expect(result.patch.items[2]).toEqual({
      id: 'assistant-turn-1-2', type: 'assistant', text: 'reply', blocks: [reply], turnId: TURN_ID,
    });
    expect(result.patch.items[2]).not.toHaveProperty('messageId');
    expect((result.patch.items[2] as AssistantItem).blocks[0]).toBe(reply);
    expect(result.patch.draft).toEqual({ text: '', chips: [], draftRevision: 3 });
    expect(result.patch).not.toHaveProperty('plan');
    expect(result.patch).not.toHaveProperty('usage');
    expect(asUser(state.items[0]).status).toBe('sending');
    expect(state.draft).toEqual({ text: 'typed', chips: [CHIP], draftRevision: 2 });
  });

  it('sets draftHandled without clearing a draft whose epoch or revision differs, but still marks the user sent', () => {
    const cases = [
      { stateEpoch: 1, stateRevision: 2, turnEpoch: 0, turnRevision: 2 },
      { stateEpoch: 1, stateRevision: 3, turnEpoch: 1, turnRevision: 2 },
    ];
    for (const mismatch of cases) {
      const state = baseState({
        items: [userItem()],
        draft: { text: 'typed', chips: [CHIP], draftRevision: mismatch.stateRevision },
        draftEpoch: mismatch.stateEpoch,
      });
      const result = output(state, messageEvent(block('reply')), makeTurn({
        draftEpoch: mismatch.turnEpoch, draftRevision: mismatch.turnRevision,
      }));
      expect(result.draftHandled).toBe(true);
      expect(result.patch).not.toHaveProperty('draft');
      expect(asUser(result.patch.items[0]).status).toBe('sent');
      expect(state.draft.text).toBe('typed');
    }
  });

  it('does not clear the draft or touch the user item after the turn already handled its first output', () => {
    const state = baseState({
      items: [userItem()],
      draft: { text: 'typed', chips: [CHIP], draftRevision: 2 },
    });
    const result = output(state, thoughtEvent(block('later')), makeTurn({ draftHandled: true, draftRevision: 2 }));
    expect(result.draftHandled).toBe(true);
    expect(result.patch).not.toHaveProperty('draft');
    expect(result.patch.items[0]).toBe(state.items[0]);
    expect(asUser(result.patch.items[0]).status).toBe('sending');
    expect(result.patch.items[1]?.id).toBe('thought-turn-1-1');
  });

  it('marks the matching user item sent regardless of prior status and only for type user', () => {
    const state = baseState({
      items: [
        userItem({ status: 'failed' }),
        userItem({ id: 'another-user', status: 'sending' }),
        assistantItem(USER_ITEM_ID, 'same id, different type'),
      ],
    });
    const result = output(state, thoughtEvent(block('next')));
    expect(asUser(result.patch.items[0]).status).toBe('sent');
    expect(result.patch.items[0]).not.toBe(state.items[0]);
    expect(result.patch.items[1]).toBe(state.items[1]);
    expect(asUser(result.patch.items[1]).status).toBe('sending');
    expect(result.patch.items[2]).toBe(state.items[2]);
  });

  it('appends assistant and thought items in delivery order with sequence-derived ids and optional messageId keys', () => {
    const assistantContent = block('hello');
    const thoughtContent = block('considering');
    const imageContent: AgentContent = { type: 'image', data: 'abc', mimeType: 'image/png' };
    const state = baseState();
    const turnContext = makeTurn({ draftHandled: true });
    const first = applyOutput(state, turnContext, messageEvent(assistantContent));
    const second = applyOutput(first.state, first.turn, thoughtEvent(thoughtContent, { messageId: 'th-1' }));
    const third = applyOutput(second.state, second.turn, messageEvent(imageContent, { messageId: 'm-img' }));
    expect(third.patch.items).toEqual([
      { id: 'assistant-turn-1-0', type: 'assistant', text: 'hello', blocks: [assistantContent], turnId: TURN_ID },
      { id: 'thought-turn-1-1', type: 'thought', text: 'considering', blocks: [thoughtContent], turnId: TURN_ID, messageId: 'th-1' },
      { id: 'assistant-turn-1-2', type: 'assistant', text: '', blocks: [imageContent], turnId: TURN_ID, messageId: 'm-img' },
    ]);
    expect(third.patch.items[0]).not.toHaveProperty('messageId');
    expect(asAssistant(third.patch.items[0]).blocks[0]).toBe(assistantContent);
    expect(asThought(third.patch.items[1]).blocks[0]).toBe(thoughtContent);
    expect(asAssistant(third.patch.items[2]).blocks[0]).toBe(imageContent);
  });

  it('uses backward messageId lookup and matches only the same item type', () => {
    const third = block('third');
    const state = baseState({
      items: [
        assistantItem('assistant-turn-1-0', 'first', { messageId: 'm-1' }),
        thoughtItem('thought-turn-1-1', 'thought', { messageId: 'm-1' }),
        assistantItem('assistant-turn-1-2', 'second', { messageId: 'm-1' }),
        toolItem('tool-turn-1-3', { toolCallId: 'tc-1', status: 'pending' }),
        assistantItem('assistant-turn-1-4', 'other', { messageId: 'm-2' }),
      ],
    });
    const turnContext = makeTurn({ draftHandled: true });
    const result = output(state, messageEvent(third, { messageId: 'm-1' }), turnContext);
    expect(result.patch.items).toHaveLength(5);
    expect(result.patch.items[0]).toBe(state.items[0]);
    expect(result.patch.items[1]).toBe(state.items[1]);
    const merged = asAssistant(result.patch.items[2]);
    expect(merged.id).toBe('assistant-turn-1-2');
    expect(merged.messageId).toBe('m-1');
    expect(merged.text).toBe('secondthird');
    expect(merged.blocks).toHaveLength(2);
    expect(merged.blocks[0]).toBe(asAssistant(state.items[2]).blocks[0]);
    expect(merged.blocks[1]).toBe(third);
    expect(result.patch.items[3]).toBe(state.items[3]);
    expect(result.patch.items[4]).toBe(state.items[4]);
    expect(asAssistant(state.items[2]).text).toBe('second');

    const thoughtResult = output(state, thoughtEvent(block('more'), { messageId: 'm-1' }), turnContext);
    const mergedThought = asThought(thoughtResult.patch.items[1]);
    expect(mergedThought.text).toBe('thoughtmore');
    expect(asAssistant(thoughtResult.patch.items[2]).text).toBe('second');
  });

  it('merges messageId-less output only into the immediately preceding item of the same type and turn', () => {
    let state = baseState();
    let turnContext = makeTurn({ draftHandled: true });
    const send = (event: AgentEvent) => {
      const next = applyOutput(state, turnContext, event);
      state = next.state;
      turnContext = next.turn;
      return next.patch;
    };
    send(messageEvent(block('a')));
    send(messageEvent(block('b')));
    expect(asAssistant(state.items[0]).text).toBe('ab');
    expect(asAssistant(state.items[0]).blocks).toHaveLength(2);
    send(toolEvent('tool_call', { toolCallId: 'tc-1', status: 'pending' }));
    send(messageEvent(block('c')));
    send(thoughtEvent(block('t1')));
    send(thoughtEvent(block('t2')));
    expect(asThought(state.items[3]).text).toBe('t1t2');
    send(messageEvent(block('d')));
    expect(state.items.map(item => item.id)).toEqual([
      'assistant-turn-1-0', 'tool-turn-1-1', 'assistant-turn-1-2', 'thought-turn-1-3', 'assistant-turn-1-4',
    ]);
    expect(state.items.map(item => item.type)).toEqual(['assistant', 'tool', 'assistant', 'thought', 'assistant']);
    expect(asTool(state.items[1]).toolCallId).toBe('tc-1');
  });

  it('keeps messageId-less fragments separate from messageId-bearing ones and still finds earlier messageIds', () => {
    const state = baseState({ items: [assistantItem('assistant-turn-1-0', 'first', { messageId: 'm-1' })] });
    const turnContext = makeTurn({ draftHandled: true });
    const plain = output(state, messageEvent(block('plain')), turnContext);
    expect(plain.patch.items).toHaveLength(2);
    expect(asAssistant(plain.patch.items[1]).id).toBe('assistant-turn-1-1');
    expect(plain.patch.items[1]).not.toHaveProperty('messageId');
    const older = output(state, messageEvent(block('more'), { messageId: 'm-1' }), turnContext);
    expect(older.patch.items).toHaveLength(1);
    expect(asAssistant(older.patch.items[0]).text).toBe('firstmore');
    const withLastId = baseState({
      items: [assistantItem('assistant-turn-1-0', 'first', { messageId: 'm-1' })],
    });
    const afterId = output(withLastId, messageEvent(block('plain')), turnContext);
    expect(afterId.patch.items).toHaveLength(2);
    expect(afterId.patch.items[1]).not.toHaveProperty('messageId');
  });

  it('concatenates only text blocks into item text while appending every block by reference', () => {
    const first = block('one');
    const image: AgentContent = { type: 'image', data: 'abc', mimeType: 'image/png' };
    const last = block('two');
    const turnContext = makeTurn({ draftHandled: true });
    let state = baseState();
    for (const content of [first, image, last]) {
      const next = applyOutput(state, turnContext, messageEvent(content, { messageId: 'm-1' }));
      state = next.state;
    }
    expect(state.items).toHaveLength(1);
    const merged = asAssistant(state.items[0]);
    expect(merged.text).toBe('onetwo');
    expect(merged.blocks).toHaveLength(3);
    expect(merged.blocks[0]).toBe(first);
    expect(merged.blocks[1]).toBe(image);
    expect(merged.blocks[2]).toBe(last);
    const thought = asThought(output(baseState(), thoughtEvent(image, { messageId: 'th-1' }), turnContext).patch.items[0]);
    expect(thought.text).toBe('');
    expect(thought.blocks[0]).toBe(image);
  });

  it('does not merge message or thought fragments across turn ids', () => {
    const state = baseState({
      items: [
        assistantItem('assistant-turn-1-0', 'old', { turnId: 'turn-1', messageId: 'm-1' }),
        assistantItem('assistant-turn-1-1', 'plain', { turnId: 'turn-1' }),
      ],
    });
    const staleTurn = makeTurn({ turnId: 'turn-2', draftHandled: true });
    const withId = output(state, messageEvent(block('new'), { messageId: 'm-1' }), staleTurn);
    expect(withId.patch.items).toHaveLength(3);
    expect(asAssistant(withId.patch.items[2]).id).toBe('assistant-turn-2-2');
    expect(asAssistant(withId.patch.items[2]).messageId).toBe('m-1');
    const withoutId = output(state, messageEvent(block('new')), staleTurn);
    expect(withoutId.patch.items).toHaveLength(3);
    expect(asAssistant(withoutId.patch.items[2]).id).toBe('assistant-turn-2-2');
    expect(withoutId.patch.items[2]).not.toHaveProperty('messageId');
    expect(asAssistant(withoutId.patch.items[1]).text).toBe('plain');
  });

  it('appends tool_call and unmatched tool_call_update events with a shallow payload copy', () => {
    const payload: ToolCall = {
      toolCallId: 'tc-1', title: 'Read file', name: 'read_file', kind: 'read', status: 'pending',
      content: [{ type: 'content', content: block('body') }],
      locations: [{ path: 'src/a.ts', line: 3 }],
      rawInput: { path: 'src/a.ts' }, rawOutput: null,
    };
    const turnContext = makeTurn({ draftHandled: true });
    const result = output(baseState(), toolEvent('tool_call', payload), turnContext);
    const item = asTool(result.patch.items[0]);
    expect(item).toEqual({
      id: 'tool-turn-1-0', type: 'tool', toolCallId: 'tc-1', turnId: TURN_ID, tool: payload,
    });
    expect(item.tool).not.toBe(payload);
    expect(item.tool.content).toBe(payload.content);
    expect(item.tool.locations).toBe(payload.locations);
    expect(item.tool.rawInput).toBe(payload.rawInput);

    const existing = toolItem('tool-turn-1-0', { toolCallId: 'tc-existing', title: 'Existing' });
    const state = baseState({ items: [existing] });
    const updatePayload: ToolCall = { toolCallId: 'tc-2', status: 'in_progress' };
    const appended = output(state, toolEvent('tool_call_update', updatePayload), turnContext);
    expect(appended.patch.items).toHaveLength(2);
    expect(appended.patch.items[0]).toBe(existing);
    const newItem = asTool(appended.patch.items[1]);
    expect(newItem.id).toBe('tool-turn-1-1');
    expect(newItem.tool).toEqual(updatePayload);
    expect(newItem.tool).not.toBe(updatePayload);
  });

  it('applies tool status transitions in delivery order, including regressions and null', () => {
    let state = baseState();
    let turnContext = makeTurn({ draftHandled: true });
    const transitions: Array<ToolStatus | null> = ['in_progress', 'completed', 'failed', 'pending', null];
    const first = applyOutput(state, turnContext, toolEvent('tool_call', {
      toolCallId: 'tc-1', title: 'Run', status: 'pending',
    }));
    state = first.state;
    turnContext = first.turn;
    expect(asTool(first.patch.items[0]).tool.status).toBe('pending');
    for (const status of transitions) {
      const previousTool = asTool(state.items[0]).tool;
      const next = applyOutput(state, turnContext, toolEvent('tool_call_update', { toolCallId: 'tc-1', status }));
      const item = asTool(next.patch.items[0]);
      expect(next.patch.items).toHaveLength(1);
      expect(item.id).toBe('tool-turn-1-0');
      expect(item.tool.toolCallId).toBe('tc-1');
      expect(item.tool.title).toBe('Run');
      expect(item.tool.status).toBe(status);
      expect(item.tool).not.toBe(previousTool);
      state = next.state;
      turnContext = next.turn;
    }
  });

  it('copies only defined whitelisted tool fields, clears explicit nulls, and ignores extra payload keys', () => {
    const baseTool: ToolCall = {
      toolCallId: 'tc-1', title: 'Base title', name: 'base-name', kind: 'read', status: 'in_progress',
      content: [{ type: 'content', content: block('base') }], locations: [{ path: 'a.ts' }],
      rawInput: { a: 1 }, rawOutput: { b: 2 },
    };
    const base = toolItem('tool-turn-1-0', baseTool);
    const update = {
      toolCallId: 'tc-1', title: undefined, name: null, kind: undefined, status: undefined, content: undefined,
      locations: null, rawInput: null, rawOutput: { done: true }, extra: 'ignored',
    } as ToolCall & { extra: string };
    const result = output(baseState({ items: [base] }), toolEvent('tool_call_update', update), makeTurn({ draftHandled: true }));
    const updated = asTool(result.patch.items[0]);
    expect(updated.tool).toEqual({
      toolCallId: 'tc-1', title: 'Base title', name: null, kind: 'read', status: 'in_progress',
      content: baseTool.content, locations: null, rawInput: null, rawOutput: update.rawOutput,
    });
    expect(updated.tool).not.toBe(baseTool);
    expect(updated.tool.content).toBe(baseTool.content);
    expect(updated.tool.rawOutput).toBe(update.rawOutput);
    expect(updated.tool).not.toHaveProperty('extra');
    expect(base.tool).toEqual(baseTool);
  });

  it('updates only the first tool item matching the current turn and toolCallId', () => {
    const first = toolItem('tool-turn-1-0', { toolCallId: 'tc-1', title: 'first', status: 'pending' });
    const second = toolItem('tool-turn-1-1', { toolCallId: 'tc-1', title: 'second', status: 'pending' });
    const otherTurn = toolItem('tool-turn-2-2', { toolCallId: 'tc-1', title: 'other-turn', status: 'pending' }, 'turn-2');
    const state = baseState({ items: [first, second, otherTurn] });
    const result = output(state, toolEvent('tool_call_update', {
      toolCallId: 'tc-1', title: 'updated', status: 'completed',
    }), makeTurn({ draftHandled: true }));
    expect(result.patch.items).toHaveLength(3);
    expect(asTool(result.patch.items[0]).tool).toMatchObject({ title: 'updated', status: 'completed' });
    expect(result.patch.items[1]).toBe(second);
    expect(result.patch.items[2]).toBe(otherTurn);
    expect(asTool(result.patch.items[1]).tool.title).toBe('second');
    expect(asTool(result.patch.items[2]).tool.title).toBe('other-turn');
  });

  it('replaces the plan with the supplied entries by reference and counts plan events as output', () => {
    const previous: PlanItem[] = [{ content: 'old', priority: 'low', status: 'pending' }];
    const entries: PlanItem[] = [{ content: 'new', priority: 'high', status: 'in_progress' }];
    const state = baseState({
      items: [userItem()],
      plan: previous,
      draft: { text: 'queued', chips: [CHIP], draftRevision: 1 },
    });
    const result = output(state, planEvent(entries), makeTurn({ draftRevision: 1 }));
    expect(result.patch.plan).toBe(entries);
    expect(result.patch.plan).not.toBe(previous);
    expect(result.patch.items).not.toBe(state.items);
    expect(asUser(result.patch.items[0]).status).toBe('sent');
    expect(result.patch.draft).toEqual({ text: '', chips: [], draftRevision: 2 });
    expect(result.patch).not.toHaveProperty('usage');
    const emptyEntries: PlanItem[] = [];
    const cleared = output(state, planEvent(emptyEntries), makeTurn({ draftHandled: true }));
    expect(cleared.patch.plan).toBe(emptyEntries);
    expect(cleared.patch.plan).toEqual([]);
  });

  it('carries the existing plan through every accepted output patch and omits keys that are not produced', () => {
    const existingPlan: PlanItem[] = [{ content: 'existing', priority: 'medium', status: 'pending' }];
    const stateWithPlan = baseState({ plan: existingPlan });
    const handled = makeTurn({ draftHandled: true });
    const outputEvents: AgentEvent[] = [
      messageEvent(block('reply')),
      thoughtEvent(block('thought')),
      toolEvent('tool_call', { toolCallId: 'tc-1', status: 'pending' }),
      toolEvent('tool_call_update', { toolCallId: 'tc-1', status: 'completed' }),
      usageEvent(3, 20),
    ];
    for (const event of outputEvents) {
      const result = output(stateWithPlan, event, handled);
      expect(Object.prototype.hasOwnProperty.call(result.patch, 'plan')).toBe(true);
      expect(result.patch.plan).toBe(existingPlan);
    }
    const replacement: PlanItem[] = [{ content: 'next', priority: 'high', status: 'pending' }];
    expect(output(stateWithPlan, planEvent(replacement), handled).patch.plan).toBe(replacement);

    const stateWithoutPlan = baseState();
    for (const event of [
      messageEvent(block('reply')),
      thoughtEvent(block('thought')),
      toolEvent('tool_call', { toolCallId: 'tc-1', status: 'pending' }),
      toolEvent('tool_call_update', { toolCallId: 'tc-1', status: 'completed' }),
    ]) {
      const result = output(stateWithoutPlan, event, handled);
      expect(Object.keys(result.patch)).toEqual(['items']);
      expect(result.patch).not.toHaveProperty('plan');
      expect(result.patch).not.toHaveProperty('usage');
      expect(result.patch).not.toHaveProperty('draft');
    }
    const usageOnly = output(stateWithoutPlan, usageEvent(3, 20), handled);
    expect(usageOnly.patch).not.toHaveProperty('plan');
    expect(usageOnly.patch).toHaveProperty('usage');
    const planOnly = output(stateWithoutPlan, planEvent(replacement), handled);
    expect(planOnly.patch).toHaveProperty('plan');
    expect(planOnly.patch).not.toHaveProperty('usage');
  });

  it('maps usage used, size and a cloned cost while preserving the plan pass-through', () => {
    const cost = { amount: 0.25, currency: 'USD' };
    const plan: PlanItem[] = [{ content: 'existing', priority: 'low', status: 'pending' }];
    const state = baseState({ plan });
    const turnContext = makeTurn({ draftHandled: true });
    const event = usageEvent(12, 100, cost);
    if (event.kind !== 'usage') throw new Error('Expected a usage event');
    const result = output(state, event, turnContext);
    expect(result.patch.usage).toEqual({ used: 12, size: 100, cost: { amount: 0.25, currency: 'USD' } });
    expect(result.patch.usage).not.toBe(event.payload);
    expect(result.patch.usage?.cost).not.toBe(cost);
    expect(result.patch.usage?.cost).toEqual(cost);
    expect(result.patch.items).not.toBe(state.items);
    expect(result.patch.items).toEqual(state.items);
    expect(result.patch.plan).toBe(plan);
    expect(result.patch).not.toHaveProperty('draft');

    const withoutCost = output(state, usageEvent(4, 16), turnContext);
    expect(withoutCost.patch.usage).toEqual({ used: 4, size: 16 });
    expect(withoutCost.patch.usage).not.toHaveProperty('cost');
  });

  it('applies repeated deliveries without deduplication or sequence filtering', () => {
    const handled = makeTurn({ draftHandled: true });
    const message = messageEvent(block('dup'), { messageId: 'm-1' });
    const first = applyOutput(baseState(), handled, message);
    const second = applyOutput(first.state, first.turn, message);
    expect(second.patch.items).toHaveLength(1);
    const merged = asAssistant(second.patch.items[0]);
    expect(merged.text).toBe('dupdup');
    expect(merged.blocks).toHaveLength(2);

    const firstPlan = output(baseState(), planEvent([]), handled);
    const secondPlan = output(baseState(), planEvent([]), handled);
    expect(firstPlan.patch.items).not.toBe(secondPlan.patch.items);

    const state = baseState({ items: [toolItem('tool-turn-1-0', { toolCallId: 'tc-1', status: 'pending' })] });
    const update = toolEvent('tool_call_update', { toolCallId: 'tc-1', status: 'completed' });
    const once = applyOutput(state, handled, update);
    const twice = applyOutput(once.state, once.turn, update);
    expect(twice.patch.items).toHaveLength(1);
    expect(asTool(twice.patch.items[0]).tool.status).toBe('completed');
  });

  it('reduces frozen state, event, turn and content inputs without mutating them', () => {
    const existingTool: ToolCall = { toolCallId: 'tc-1', title: 'Existing', status: 'pending' };
    const state = deepFreeze(baseState({
      items: [
        userItem(),
        assistantItem('assistant-turn-1-1', 'old', { messageId: 'm-1' }),
        thoughtItem('thought-turn-1-2', 'old thought', { messageId: 'm-2' }),
        toolItem('tool-turn-1-3', existingTool),
      ],
      plan: [{ content: 'existing', priority: 'low', status: 'pending' }],
      draft: { text: 'draft', chips: [CHIP], draftRevision: 1 },
      draftEpoch: 2,
    }));
    const turnContext = deepFreeze(makeTurn({ draftEpoch: 2, draftRevision: 1 }));
    const messageContent = deepFreeze(block('next'));
    const entries = deepFreeze([{ content: 'plan', priority: 'high' as const, status: 'pending' as const }]);
    const cost = deepFreeze({ amount: 1, currency: 'USD' });
    const events: AgentEvent[] = [
      deepFreeze(messageEvent(messageContent, { messageId: 'm-1' })),
      deepFreeze(thoughtEvent(deepFreeze(block('more')), { messageId: 'm-2' })),
      deepFreeze(toolEvent('tool_call_update', deepFreeze({ toolCallId: 'tc-1', status: 'completed' as const }))),
      deepFreeze(planEvent(entries)),
      deepFreeze(usageEvent(1, 2, cost)),
      deepFreeze(configEvent()),
    ];
    for (const event of events) {
      const result = reduceAgentEvent(state, event, { turn: turnContext });
      expect(result.kind).toBe(event.kind === 'config' ? 'config' : 'output');
    }
    expect(turnContext.draftHandled).toBe(false);
    expect(state.draft.text).toBe('draft');
    expect(asUser(state.items[0]).status).toBe('sending');
    expect(asAssistant(state.items[1]).text).toBe('old');
    expect(asTool(state.items[3]).tool.status).toBe('pending');
  });
});
