import { describe, expect, it } from 'vitest';
import type { ToolCall, ToolLocation } from '../src/protocol/agentClient.js';
import type { ContextChip, SessionItem } from '../src/shared/messages.js';
import {
  HISTORY_SCHEMA_VERSION,
  MAX_HISTORY_CHIPS_PER_USER,
  MAX_HISTORY_CHIP_COMMAND_CHARS,
  MAX_HISTORY_CHIP_LANGUAGE_CHARS,
  MAX_HISTORY_CHIP_PATH_CHARS,
  MAX_HISTORY_TEXT_UNITS,
  MAX_HISTORY_TOOL_LOCATIONS,
  MAX_HISTORY_TOOL_LOCATION_CHARS,
  MAX_HISTORY_TOOL_NAME_CHARS,
  MAX_HISTORY_TOOL_SUMMARY_BYTES,
  MAX_HISTORY_TOOL_TITLE_CHARS,
  decodeHistoryHeader,
  decodeHistoryHeaderJson,
  decodeHistoryTurn,
  decodeHistoryTurnJson,
  type HistoryDelivery,
  type HistoryHeader,
  type HistoryTurn,
} from '../src/extension/history/historyTypes.js';
import { historySessionKey, historySourceKey, historyWorkspaceKey } from '../src/extension/history/historyKeys.js';
import {
  projectHistoryTurnToDisplay,
  projectHistoryTurnsToDisplay,
  projectLiveTurn,
} from '../src/extension/history/historyProjection.js';

const TURN_ID = 'turn-p4-1';
const OTHER_TURN = 'turn-other';
const T0 = '2026-01-02T03:04:05.000Z';
const T1 = '2026-01-02T03:04:06.750Z';
const WORKSPACE_KEY = historyWorkspaceKey('C:\\Users\\secret-user\\project', true);
const SOURCE_KEY = historySourceKey('C:\\Users\\secret-user\\.dsh', true);
const SESSION_ID = 'session-history-fixture';
const SESSION_KEY = historySessionKey(WORKSPACE_KEY, SOURCE_KEY, SESSION_ID);

const VALID_HEADER: HistoryHeader = {
  schemaVersion: 1,
  workspaceKey: WORKSPACE_KEY,
  sourceKey: SOURCE_KEY,
  sessionId: SESSION_ID,
  sourceKind: 'dsh-acp',
  createdAt: T0,
  localCoverage: 'locally-contiguous',
};

function liveFixture(): { items: SessionItem[]; userId: string; assistantId: string; toolId: string } {
  const userId = `user-${TURN_ID}-0`;
  const assistantId = `assistant-${TURN_ID}-2`;
  const toolId = `tool-${TURN_ID}-4`;
  const chips: ContextChip[] = [
    {
      id: 'chip-selection', relativePath: 'src/secret-path.ts', startLine: 5, endLine: 9,
      languageId: 'typescript', content: 'CHIP_CONTENT_SECRET', truncated: false,
    },
    {
      id: 'chip-terminal', kind: 'terminal', relativePath: 'src/terminal.ts', languageId: 'shell',
      content: 'TERMINAL_BODY_SECRET', command: 'echo TOKEN_SECRET_CMD', exitCode: 2,
      cwd: 'C:\\Users\\secret-user\\project', truncated: true,
    },
    { id: 'chip-manual', kind: 'manual', content: 'MANUAL_CHIP_SECRET' },
  ];
  const tool: ToolCall = {
    toolCallId: 'tc-1',
    title: 'Read secret file',
    name: 'read_file',
    kind: 'read',
    status: 'completed',
    locations: [{ path: 'src/secret-path.ts', line: 5 }],
    content: [
      { type: 'content', content: { type: 'text', text: 'TOOL_TEXT_SECRET' } },
      { type: 'diff', path: 'src/x.ts', oldText: 'OLD_DIFF_SECRET', newText: 'NEW_DIFF_SECRET' },
      { type: 'terminal', terminalId: 'TERMINAL_ID_SECRET' },
    ],
    rawInput: { apiKey: 'RAW_INPUT_SECRET' },
    rawOutput: { body: 'RAW_OUTPUT_SECRET' },
  };
  const items: SessionItem[] = [
    {
      id: userId, type: 'user', text: 'Please inspect the file; my draft secret is never persisted.',
      chips, turnId: TURN_ID, operationId: 'op-1', status: 'sending',
    },
    {
      id: `thought-${TURN_ID}-1`, type: 'thought', text: 'THOUGHT_SECRET',
      blocks: [{ type: 'text', text: 'THOUGHT_SECRET' }], turnId: TURN_ID,
    },
    {
      id: assistantId, type: 'assistant', text: 'Assistant answer',
      blocks: [
        { type: 'text', text: 'Assistant answer' },
        { type: 'image', data: 'IMAGE_SECRET_DATA', mimeType: 'image/png' },
      ],
      turnId: TURN_ID, messageId: 'msg-1',
    },
    { id: `tool-${OTHER_TURN}-0`, type: 'tool', toolCallId: 'tc-other', turnId: OTHER_TURN, tool: { toolCallId: 'tc-other', title: 'Other turn tool' } },
    { id: toolId, type: 'tool', toolCallId: 'tc-1', turnId: TURN_ID, tool },
  ];
  return { items, userId, assistantId, toolId };
}

function sampleTurn(overrides: Partial<HistoryTurn> = {}): HistoryTurn {
  return {
    schemaVersion: 1,
    turnId: TURN_ID,
    startedAt: T0,
    updatedAt: T1,
    outcome: 'completed',
    thoughtOmitted: true,
    items: [
      {
        id: 'user-1', type: 'user', turnId: TURN_ID, at: T0, text: 'hello', delivery: 'sent',
        chips: [
          { kind: 'selection', path: 'src/a.ts', line: 4, language: 'typescript' },
          { kind: 'terminal', commandExcerpt: 'npm test', exitCode: 1, truncated: true },
        ],
      },
      { id: 'assistant-1', type: 'assistant', turnId: TURN_ID, at: T1, text: 'done', truncated: true },
      {
        id: 'tool-1', type: 'tool', turnId: TURN_ID, at: T1, toolCallId: 'tc-1',
        summary: {
          title: 'Run tests', name: 'run', kind: 'execute', status: 'completed',
          locations: [{ path: 'src/a.ts', line: 4 }],
        },
      },
    ],
    ...overrides,
  };
}

describe('live -> history projection: whitelist and redaction', () => {
  it('drops thoughts, other turns and every non-whitelisted field', () => {
    const { items, userId, assistantId, toolId } = liveFixture();
    const record = projectLiveTurn({
      turnId: TURN_ID, startedAt: T0, updatedAt: T1, outcome: 'open', items,
      itemTimes: { [userId]: T0, [assistantId]: T1, [toolId]: T1 },
    });
    expect(record.schemaVersion).toBe(HISTORY_SCHEMA_VERSION);
    expect(record.turnId).toBe(TURN_ID);
    expect(record).toMatchObject({ startedAt: T0, updatedAt: T1, outcome: 'open', thoughtOmitted: true });
    expect(record.items.map(item => item.type)).toEqual(['user', 'assistant', 'tool']);
    expect(record.items.map(item => item.id)).toEqual([userId, assistantId, toolId]);
    expect(record.items.map(item => item.at)).toEqual([T0, T1, T1]);

    const json = JSON.stringify(record);
    for (const secret of [
      'THOUGHT_SECRET', 'TOOL_TEXT_SECRET', 'OLD_DIFF_SECRET', 'NEW_DIFF_SECRET', 'TERMINAL_ID_SECRET',
      'RAW_INPUT_SECRET', 'RAW_OUTPUT_SECRET', 'CHIP_CONTENT_SECRET', 'TERMINAL_BODY_SECRET',
      'MANUAL_CHIP_SECRET', 'IMAGE_SECRET_DATA', 'C:\\\\Users\\\\secret-user\\\\project', 'Other turn tool',
    ]) {
      expect(json).not.toContain(secret);
    }
    for (const forbiddenKey of ['"rawInput"', '"rawOutput"', '"content"', '"blocks"', '"terminalId"', '"cwd"', '"thought"', '"sending"', '"approval"']) {
      expect(json).not.toContain(forbiddenKey);
    }

    expect(record.items[0]).toEqual({
      id: userId, type: 'user', turnId: TURN_ID, at: T0,
      text: 'Please inspect the file; my draft secret is never persisted.',
      delivery: 'unknown',
      chips: [
        { kind: 'selection', path: 'src/secret-path.ts', line: 5, language: 'typescript' },
        { kind: 'terminal', path: 'src/terminal.ts', language: 'shell', commandExcerpt: 'echo TOKEN_SECRET_CMD', exitCode: 2, truncated: true },
        { kind: 'manual' },
      ],
    });
    expect(Object.keys(record.items[0]!).sort()).toEqual(['at', 'chips', 'delivery', 'id', 'text', 'turnId', 'type']);
    expect(record.items[1]).toEqual({ id: assistantId, type: 'assistant', turnId: TURN_ID, at: T1, text: 'Assistant answer' });
    expect(record.items[2]).toEqual({
      id: toolId, type: 'tool', turnId: TURN_ID, at: T1, toolCallId: 'tc-1',
      summary: {
        title: 'Read secret file', name: 'read_file', kind: 'read', status: 'completed',
        locations: [{ path: 'src/secret-path.ts', line: 5 }],
      },
    });
    const savedTool = record.items[2]!;
    expect(savedTool.type).toBe('tool');
    if (savedTool.type === 'tool') {
      expect(Object.keys(savedTool.summary).sort()).toEqual(['kind', 'locations', 'name', 'status', 'title']);
      expect(Object.hasOwn(savedTool.summary, 'incomplete')).toBe(false);
    }
    expect(decodeHistoryTurn(record).status).toBe('ok');
  });

  it('maps live user statuses to delivery and ignores other turns', () => {
    const statuses = ['sending', 'sent', 'failed', 'interrupted'] as const;
    const items: SessionItem[] = statuses.map((status, index) => ({
      id: `u-${index}`, type: 'user', text: `msg-${index}`, chips: [],
      turnId: TURN_ID, operationId: `op-${index}`, status,
    }));
    items.push({ id: 'other', type: 'user', text: 'other', chips: [], turnId: OTHER_TURN, operationId: 'op-x', status: 'sending' });
    const record = projectLiveTurn({ turnId: TURN_ID, startedAt: T0, updatedAt: T1, outcome: 'open', items });
    expect(record.items.map(item => item.type === 'user' ? item.delivery : 'nope')).toEqual([
      'unknown', 'sent', 'failed', 'interrupted',
    ]);
    expect(record.items.map(item => item.id)).toEqual(['u-0', 'u-1', 'u-2', 'u-3']);
  });

  it('stamps item times and normalizes timestamps to ISO UTC', () => {
    const items: SessionItem[] = [
      { id: 'u1', type: 'user', text: 'stamped', chips: [], turnId: TURN_ID, operationId: 'o1', status: 'sent' },
      { id: 'a1', type: 'assistant', text: 'fallback', blocks: [], turnId: TURN_ID },
    ];
    const record = projectLiveTurn({
      turnId: TURN_ID,
      startedAt: '2026-01-02T03:04:05Z',
      updatedAt: '2026-01-02T03:04:07+00:00',
      outcome: 'completed',
      items,
      itemTimes: { u1: '2026-01-02T03:04:06Z', a1: 'not-a-date' },
    });
    expect(record.startedAt).toBe('2026-01-02T03:04:05.000Z');
    expect(record.updatedAt).toBe('2026-01-02T03:04:07.000Z');
    expect(record.items[0]!.at).toBe('2026-01-02T03:04:06.000Z');
    expect(record.items[1]!.at).toBe('2026-01-02T03:04:07.000Z');
    expect(decodeHistoryTurn(record).status).toBe('ok');
  });
});

describe('live -> history projection: bounds', () => {
  it('bounds assistant and user text and flags only the assistant item', () => {
    const over = 'a'.repeat(MAX_HISTORY_TEXT_UNITS + 500);
    const exact = 'b'.repeat(MAX_HISTORY_TEXT_UNITS);
    const items: SessionItem[] = [
      { id: 'u-over', type: 'user', text: over, chips: [], turnId: TURN_ID, operationId: 'o1', status: 'sent' },
      { id: 'a-over', type: 'assistant', text: over, blocks: [], turnId: TURN_ID },
      { id: 'a-exact', type: 'assistant', text: exact, blocks: [], turnId: TURN_ID },
    ];
    const record = projectLiveTurn({ turnId: TURN_ID, startedAt: T0, updatedAt: T1, outcome: 'completed', items });
    const [user, overItem, exactItem] = record.items;
    if (!user || user.type !== 'user' || !overItem || overItem.type !== 'assistant' || !exactItem || exactItem.type !== 'assistant') {
      throw new Error('unexpected projection shape');
    }
    expect(user.text.length).toBe(MAX_HISTORY_TEXT_UNITS);
    expect(Object.hasOwn(user, 'truncated')).toBe(false);
    expect(overItem.text.length).toBe(MAX_HISTORY_TEXT_UNITS);
    expect(overItem.truncated).toBe(true);
    expect(exactItem.text.length).toBe(MAX_HISTORY_TEXT_UNITS);
    expect(Object.hasOwn(exactItem, 'truncated')).toBe(false);
    expect(decodeHistoryTurn(record).status).toBe('ok');
  });

  it('does not split a surrogate pair at the text bound', () => {
    const text = 'a'.repeat(MAX_HISTORY_TEXT_UNITS - 1) + '\u{1F600}';
    const record = projectLiveTurn({
      turnId: TURN_ID, startedAt: T0, updatedAt: T1, outcome: 'completed',
      items: [{ id: 'a-emoji', type: 'assistant', text, blocks: [], turnId: TURN_ID }],
    });
    const item = record.items[0]!;
    if (item.type !== 'assistant') throw new Error('expected assistant item');
    const saved = item.text;
    expect(item.truncated).toBe(true);
    expect(saved.length).toBe(MAX_HISTORY_TEXT_UNITS - 1);
    expect(/[\uD800-\uDFFF]/.test(saved)).toBe(false);
    expect(decodeHistoryTurn(record).status).toBe('ok');
  });

  it('keeps at most 32 chips and whitelists chip fields', () => {
    const chips: ContextChip[] = Array.from({ length: 40 }, (_, index) => ({
      id: `chip-${index}`, kind: 'manual' as const, content: `CHIP_SECRET_${index}`, cwd: `C:\\SECRET_CWD_${index}`,
    }));
    chips[0] = {
      id: 'chip-first', kind: 'terminal', relativePath: 'src/a.ts', startLine: 7, endLine: 12,
      languageId: 'shell', content: 'TERMINAL_SECRET', command: 'echo hi', exitCode: -1,
      truncated: true, source: 'terminal', cwd: 'C:\\SECRET_CWD',
    };
    const record = projectLiveTurn({
      turnId: TURN_ID, startedAt: T0, updatedAt: T1, outcome: 'completed',
      items: [{ id: 'u', type: 'user', text: 'hello', chips, turnId: TURN_ID, operationId: 'o', status: 'sent' }],
    });
    const user = record.items[0]!;
    if (user.type !== 'user') throw new Error('expected user item');
    expect(user.chips).toHaveLength(MAX_HISTORY_CHIPS_PER_USER);
    expect(user.chips[0]).toEqual({
      kind: 'terminal', path: 'src/a.ts', line: 7, language: 'shell',
      commandExcerpt: 'echo hi', exitCode: -1, truncated: true,
    });
    expect(Object.keys(user.chips[0]!).sort()).toEqual(['commandExcerpt', 'exitCode', 'kind', 'language', 'line', 'path', 'truncated']);
    const allowed = ['kind', 'path', 'line', 'language', 'commandExcerpt', 'exitCode', 'truncated'];
    for (const chip of user.chips) expect(Object.keys(chip).every(key => allowed.includes(key))).toBe(true);
    expect(user.chips.slice(1).every(chip => chip.kind === 'manual' && Object.keys(chip).length === 1)).toBe(true);
    expect(JSON.stringify(user)).not.toContain('SECRET_CWD');
    expect(JSON.stringify(user)).not.toContain('CHIP_SECRET');
    expect(JSON.stringify(user)).not.toContain('TERMINAL_SECRET');
    expect(decodeHistoryTurn(record).status).toBe('ok');
  });

  it('derives a legacy chip kind and preserves explicit source kinds', () => {
    const chips: ContextChip[] = [
      { id: 'c1', content: 'A', relativePath: 'a.ts', startLine: 1, endLine: 2, languageId: 'typescript' },
      { id: 'c2', content: 'B', source: 'manual' },
      { id: 'c3', content: 'C', source: 'terminal', command: 'ls', exitCode: 0 },
      { id: 'c4', content: 'D', kind: 'selection' },
    ];
    const record = projectLiveTurn({
      turnId: TURN_ID, startedAt: T0, updatedAt: T1, outcome: 'completed',
      items: [{ id: 'u', type: 'user', text: 'x', chips, turnId: TURN_ID, operationId: 'o', status: 'sent' }],
    });
    const user = record.items[0]!;
    if (user.type !== 'user') throw new Error('expected user item');
    expect(user.chips.map(chip => chip.kind)).toEqual(['selection', 'manual', 'terminal', 'selection']);
    expect(user.chips[1]).toEqual({ kind: 'manual' });
    expect(user.chips[2]).toEqual({ kind: 'terminal', commandExcerpt: 'ls', exitCode: 0 });
  });

  it('bounds chip path, language and command excerpt and flags the chip as truncated', () => {
    const chips: ContextChip[] = [
      {
        id: 'chip-over', kind: 'terminal', relativePath: 'p'.repeat(MAX_HISTORY_CHIP_PATH_CHARS + 20),
        languageId: 'l'.repeat(MAX_HISTORY_CHIP_LANGUAGE_CHARS + 20),
        command: 'c'.repeat(MAX_HISTORY_CHIP_COMMAND_CHARS + 20), exitCode: 0,
        content: 'CHIP_CONTENT_SECRET', cwd: 'C:\\SECRET_CHIP_CWD', truncated: false,
      },
      {
        id: 'chip-exact', kind: 'terminal', relativePath: 'p'.repeat(MAX_HISTORY_CHIP_PATH_CHARS),
        languageId: 'l'.repeat(MAX_HISTORY_CHIP_LANGUAGE_CHARS),
        command: 'c'.repeat(MAX_HISTORY_CHIP_COMMAND_CHARS), content: '',
      },
    ];
    const record = projectLiveTurn({
      turnId: TURN_ID, startedAt: T0, updatedAt: T1, outcome: 'completed',
      items: [{ id: 'u', type: 'user', text: 'x', chips, turnId: TURN_ID, operationId: 'o', status: 'sent' }],
    });
    const user = record.items[0]!;
    if (user.type !== 'user') throw new Error('expected user item');
    expect(user.chips).toHaveLength(2);
    expect(user.chips[0]).toEqual({
      kind: 'terminal',
      path: 'p'.repeat(MAX_HISTORY_CHIP_PATH_CHARS),
      language: 'l'.repeat(MAX_HISTORY_CHIP_LANGUAGE_CHARS),
      commandExcerpt: 'c'.repeat(MAX_HISTORY_CHIP_COMMAND_CHARS),
      exitCode: 0, truncated: true,
    });
    expect(user.chips[1]).toEqual({
      kind: 'terminal',
      path: 'p'.repeat(MAX_HISTORY_CHIP_PATH_CHARS),
      language: 'l'.repeat(MAX_HISTORY_CHIP_LANGUAGE_CHARS),
      commandExcerpt: 'c'.repeat(MAX_HISTORY_CHIP_COMMAND_CHARS),
    });
    expect(Object.hasOwn(user.chips[1]!, 'truncated')).toBe(false);
    const json = JSON.stringify(user);
    expect(json).not.toContain('CHIP_CONTENT_SECRET');
    expect(json).not.toContain('SECRET_CHIP_CWD');
    expect(decodeHistoryTurn(record)).toEqual({ status: 'ok', value: record });
  });

  it('bounds tool metadata and marks the summary incomplete', () => {
    const locations: ToolLocation[] = Array.from({ length: 12 }, (_, index) => ({
      path: `${String(index).padStart(2, '0')}${'p'.repeat(98)}`, line: index + 1,
    }));
    const tool: ToolCall = {
      toolCallId: 'tc-bounds',
      title: 'T'.repeat(300),
      name: 'N'.repeat(200),
      kind: 'execute',
      status: 'failed',
      locations,
      content: [{ type: 'diff', path: 'x', newText: 'DIFF_SECRET' }],
      rawInput: { token: 'RAW_SECRET' },
      rawOutput: 'RAW_OUT_SECRET',
    };
    const record = projectLiveTurn({
      turnId: TURN_ID, startedAt: T0, updatedAt: T1, outcome: 'failed',
      items: [{ id: 't', type: 'tool', toolCallId: 'tc-bounds', turnId: TURN_ID, tool }],
    });
    const item = record.items[0]!;
    if (item.type !== 'tool') throw new Error('expected tool item');
    expect(item.summary.title).toHaveLength(MAX_HISTORY_TOOL_TITLE_CHARS);
    expect(item.summary.name).toHaveLength(MAX_HISTORY_TOOL_NAME_CHARS);
    expect(item.summary.locations).toHaveLength(MAX_HISTORY_TOOL_LOCATIONS);
    expect(item.summary.locations![0]).toEqual({ path: `00${'p'.repeat(98)}`, line: 1 });
    expect(item.summary.incomplete).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(item.summary), 'utf8')).toBeLessThanOrEqual(MAX_HISTORY_TOOL_SUMMARY_BYTES);
    expect(decodeHistoryTurn(record).status).toBe('ok');
    const json = JSON.stringify(record);
    expect(json).not.toContain('DIFF_SECRET');
    expect(json).not.toContain('RAW_SECRET');
    expect(json).not.toContain('RAW_OUT_SECRET');
  });

  it('caps the serialized tool summary at 4 KiB by dropping trailing locations', () => {
    const locations: ToolLocation[] = Array.from({ length: 8 }, (_, index) => ({
      path: `${index}${'中'.repeat(499)}`, line: 1,
    }));
    const tool: ToolCall = { toolCallId: 'tc-big', title: 'Big', locations };
    const record = projectLiveTurn({
      turnId: TURN_ID, startedAt: T0, updatedAt: T1, outcome: 'completed',
      items: [{ id: 't', type: 'tool', toolCallId: 'tc-big', turnId: TURN_ID, tool }],
    });
    const item = record.items[0]!;
    if (item.type !== 'tool') throw new Error('expected tool item');
    expect(Buffer.byteLength(JSON.stringify(item.summary), 'utf8')).toBeLessThanOrEqual(MAX_HISTORY_TOOL_SUMMARY_BYTES);
    expect(item.summary.locations!.length).toBeGreaterThan(0);
    expect(item.summary.locations!.length).toBeLessThan(MAX_HISTORY_TOOL_LOCATIONS);
    expect(item.summary.incomplete).toBe(true);
    expect(item.summary.title).toBe('Big');
    expect(decodeHistoryTurn(record).status).toBe('ok');
  });

  it('persists a minimal tool summary without inventing fields', () => {
    const tool: ToolCall = {
      toolCallId: 'tc-empty', title: null, name: null, kind: null, status: null, locations: null,
      content: null, rawInput: { secret: 'RAW_INPUT_SECRET' },
    };
    const record = projectLiveTurn({
      turnId: TURN_ID, startedAt: T0, updatedAt: T1, outcome: 'completed',
      items: [{ id: 't', type: 'tool', toolCallId: 'tc-empty', turnId: TURN_ID, tool }],
    });
    const item = record.items[0]!;
    if (item.type !== 'tool') throw new Error('expected tool item');
    expect(item.summary).toEqual({});
    expect(JSON.stringify(record)).not.toContain('RAW_INPUT_SECRET');
    expect(decodeHistoryTurn(record).status).toBe('ok');
  });
});

describe('history -> display projection', () => {
  it('projects a persisted turn to SessionItem-compatible entries', () => {
    const display = projectHistoryTurnToDisplay(sampleTurn());
    expect(display.unfinished).toBe(false);
    expect(display.items).toHaveLength(3);
    const [user, assistant, tool] = display.items;
    if (!user || user.type !== 'user' || !assistant || assistant.type !== 'assistant' || !tool || tool.type !== 'tool') {
      throw new Error('unexpected display shape');
    }
    expect(user).toMatchObject({ id: 'user-1', type: 'user', turnId: TURN_ID, text: 'hello', status: 'sent' });
    expect(user.operationId).toBe('history:user-1');
    expect(user.chips).toEqual([
      {
        id: 'history:turn-p4-1:user-1:chip:0', content: '', kind: 'selection',
        relativePath: 'src/a.ts', startLine: 4, languageId: 'typescript',
      },
      {
        id: 'history:turn-p4-1:user-1:chip:1', content: '', kind: 'terminal',
        command: 'npm test', exitCode: 1, truncated: true,
      },
    ]);
    expect(user.chips[0]?.cwd).toBeUndefined();
    expect(Object.hasOwn(user.chips[0]!, 'endLine')).toBe(false);
    expect(assistant.blocks).toEqual([{ type: 'text', text: 'done' }]);
    expect(assistant.messageId).toBeUndefined();
    expect(tool.toolCallId).toBe('tc-1');
    expect(tool.tool.toolCallId).toBe('tc-1');
    expect(tool.tool.title).toBe('Run tests');
    expect(tool.tool.name).toBe('run');
    expect(tool.tool.kind).toBe('execute');
    expect(tool.tool.status).toBe('completed');
    expect(tool.tool.locations).toEqual([{ path: 'src/a.ts', line: 4 }]);
    expect(Object.keys(tool.tool).sort()).toEqual(['kind', 'locations', 'name', 'status', 'title', 'toolCallId']);
    expect(Object.hasOwn(tool.tool, 'content')).toBe(false);
    expect(Object.hasOwn(tool.tool, 'rawInput')).toBe(false);
    expect(Object.hasOwn(tool.tool, 'rawOutput')).toBe(false);
  });

  it('marks an open turn unfinished without restoring a live turn or spinner', () => {
    const open = sampleTurn({
      outcome: 'open',
      items: [
        { id: 'u-open', type: 'user', turnId: TURN_ID, at: T0, text: 'still running', delivery: 'unknown', chips: [] },
        { id: 'a-open', type: 'assistant', turnId: TURN_ID, at: T1, text: 'partial' },
        { id: 't-open', type: 'tool', turnId: TURN_ID, at: T1, toolCallId: 'tc-2', summary: { title: 'Shell', status: 'in_progress' } },
      ],
    });
    const display = projectHistoryTurnToDisplay(open);
    expect(Object.keys(display).sort()).toEqual(['items', 'unfinished']);
    expect(display.unfinished).toBe(true);
    expect(display.items).toHaveLength(3);
    const user = display.items[0]!;
    if (user.type !== 'user') throw new Error('expected user item');
    expect(user.status).toBe('interrupted');
    expect(user.status).not.toBe('sending');
    const tool = display.items[2]!;
    if (tool.type !== 'tool') throw new Error('expected tool item');
    expect(tool.tool.status).toBe('in_progress');
    expect(tool.toolCallId).toBe('tc-2');
    const json = JSON.stringify(display);
    for (const liveKey of ['sending', 'approvals', 'activeTurnId', 'turnState', 'checkpoint', 'configPending']) {
      expect(json).not.toContain(liveKey);
    }
    expect(display.items.every(item => item.turnId === TURN_ID)).toBe(true);
  });

  it('maps closed-turn deliveries and aggregates turns in order', () => {
    const deliveries: HistoryDelivery[] = ['unknown', 'sent', 'failed', 'interrupted'];
    const closed = sampleTurn({
      turnId: 'turn-closed',
      items: deliveries.map((delivery, index) => ({
        id: `u-${index}`, type: 'user' as const, turnId: 'turn-closed', at: T0,
        text: `m${index}`, delivery, chips: [],
      })),
    });
    const single = projectHistoryTurnToDisplay(closed);
    expect(single.unfinished).toBe(false);
    expect(single.items.map(item => item.type === 'user' ? item.status : 'nope')).toEqual(['sent', 'sent', 'failed', 'interrupted']);
    const open = sampleTurn({
      turnId: 'turn-open', outcome: 'open',
      items: [{ id: 'u-open', type: 'user', turnId: 'turn-open', at: T0, text: 'open', delivery: 'unknown', chips: [] }],
    });
    const combined = projectHistoryTurnsToDisplay([closed, open]);
    expect(combined.unfinished).toBe(true);
    expect(combined.items.map(item => item.id)).toEqual(['u-0', 'u-1', 'u-2', 'u-3', 'u-open']);
    expect(combined.items.at(-1)).toMatchObject({ status: 'interrupted' });
    expect(projectHistoryTurnsToDisplay([closed]).unfinished).toBe(false);
    expect(projectHistoryTurnsToDisplay([])).toEqual({ items: [], unfinished: false });
  });
});

describe('strict history decoding', () => {
  it('accepts headers and projections round-tripped through JSON', () => {
    expect(decodeHistoryHeader(VALID_HEADER)).toEqual({ status: 'ok', value: VALID_HEADER });
    expect(decodeHistoryHeaderJson(JSON.stringify(VALID_HEADER))).toEqual({ status: 'ok', value: VALID_HEADER });
    const { items } = liveFixture();
    const record = projectLiveTurn({ turnId: TURN_ID, startedAt: T0, updatedAt: T1, outcome: 'open', items });
    expect(record.schemaVersion).toBe(HISTORY_SCHEMA_VERSION);
    expect(decodeHistoryTurn(JSON.parse(JSON.stringify(record)))).toEqual({ status: 'ok', value: record });
    expect(decodeHistoryTurnJson(JSON.stringify(record))).toEqual({ status: 'ok', value: record });
    expect(decodeHistoryTurn(sampleTurn())).toEqual({ status: 'ok', value: sampleTurn() });
  });

  it('reports newer schema versions as unsupported without interpreting fields', () => {
    const futureHeader = { ...VALID_HEADER, schemaVersion: 2, futureField: { any: true } };
    expect(decodeHistoryHeader(futureHeader)).toEqual({ status: 'unsupported', schemaVersion: 2 });
    expect(decodeHistoryHeaderJson(JSON.stringify(futureHeader))).toEqual({ status: 'unsupported', schemaVersion: 2 });
    const futureTurn = { schemaVersion: 9, turnId: 'not/safe', items: 'not-an-array', futureField: true };
    expect(decodeHistoryTurn(futureTurn)).toEqual({ status: 'unsupported', schemaVersion: 9 });
    expect(decodeHistoryTurnJson(JSON.stringify(futureTurn))).toEqual({ status: 'unsupported', schemaVersion: 9 });
  });

  it('rejects malformed headers, unknown keys and non-hash directory keys', () => {
    const cases: unknown[] = [
      null, undefined, [], 'header', 42,
      { ...VALID_HEADER, extra: true },
      { ...VALID_HEADER, workspaceKey: 'C:\\Repo\\App' },
      { ...VALID_HEADER, workspaceKey: WORKSPACE_KEY.toUpperCase() },
      { ...VALID_HEADER, sourceKey: 'f'.repeat(63) },
      { ...VALID_HEADER, sourceKey: 'f'.repeat(65) },
      { ...VALID_HEADER, sessionId: '' },
      { ...VALID_HEADER, sessionId: 's'.repeat(129) },
      { ...VALID_HEADER, sourceKind: 'other-cli' },
      { ...VALID_HEADER, createdAt: '2026-01-02 03:04:05' },
      { ...VALID_HEADER, createdAt: '2026-02-30T00:00:00.000Z' },
      { ...VALID_HEADER, createdAt: '2026-01-02T03:04:05+00:00' },
      { ...VALID_HEADER, localCoverage: 'complete' },
      { ...VALID_HEADER, localCoverage: undefined },
      { ...VALID_HEADER, schemaVersion: undefined },
    ];
    for (const candidate of cases) expect(decodeHistoryHeader(candidate)).toEqual({ status: 'invalid' });
    expect(decodeHistoryHeader({ ...VALID_HEADER, sessionId: 's'.repeat(128) }).status).toBe('ok');
    const withoutSession: Record<string, unknown> = { ...VALID_HEADER };
    delete withoutSession['sessionId'];
    expect(decodeHistoryHeader(withoutSession)).toEqual({ status: 'invalid' });
  });

  it('rejects invalid schema versions and missing turn fields', () => {
    for (const version of [0, -1, 1.5, '1', null, true, undefined]) {
      expect(decodeHistoryHeader({ ...VALID_HEADER, schemaVersion: version })).toEqual({ status: 'invalid' });
      expect(decodeHistoryTurn({ ...sampleTurn(), schemaVersion: version })).toEqual({ status: 'invalid' });
    }
    const missingHeader: Record<string, unknown> = { ...VALID_HEADER };
    delete missingHeader['schemaVersion'];
    expect(decodeHistoryHeader(missingHeader)).toEqual({ status: 'invalid' });
    const missingTurn: Record<string, unknown> = { ...sampleTurn() };
    delete missingTurn['schemaVersion'];
    expect(decodeHistoryTurn(missingTurn)).toEqual({ status: 'invalid' });
  });

  it('rejects unknown fields, wrong types and missing fields in turns', () => {
    const base = sampleTurn();
    const cases: unknown[] = [
      null, undefined, [], 'turn', 42,
      { ...base, extra: true },
      { ...base, thoughtOmitted: false },
      { ...base, thoughtOmitted: undefined },
      { ...base, turnId: '../escape' },
      { ...base, turnId: 'a/b' },
      { ...base, turnId: '' },
      { ...base, startedAt: 'not-a-time' },
      { ...base, updatedAt: '2026-01-02T03:04:06Z' },
      { ...base, outcome: 'done' },
      { ...base, items: 'items' },
      { ...base, items: [null] },
    ];
    for (const candidate of cases) expect(decodeHistoryTurn(candidate)).toEqual({ status: 'invalid' });
    for (const key of ['turnId', 'startedAt', 'updatedAt', 'outcome', 'thoughtOmitted', 'items']) {
      const missing: Record<string, unknown> = { ...base };
      delete missing[key];
      expect(decodeHistoryTurn(missing)).toEqual({ status: 'invalid' });
    }
  });

  it('rejects non-whitelisted item fields and thought items', () => {
    const base = sampleTurn();
    const user = base.items[0]!;
    const assistant = base.items[1]!;
    const tool = base.items[2]!;
    if (user.type !== 'user' || assistant.type !== 'assistant' || tool.type !== 'tool') throw new Error('fixture');
    const withItem = (item: unknown) => ({ ...base, items: [item] });
    const cases: unknown[] = [
      withItem({ ...user, operationId: 'op-1' }),
      withItem({ ...user, status: 'sent' }),
      withItem({ ...user, text: 42 }),
      withItem({ ...user, delivery: 'sending' }),
      withItem({ ...user, turnId: OTHER_TURN }),
      withItem({ ...user, at: 'not-a-time' }),
      withItem({ ...user, id: '' }),
      withItem({ type: 'thought', id: 't', turnId: TURN_ID, at: T0, text: 'secret' }),
      withItem({ ...assistant, blocks: [] }),
      withItem({ ...assistant, truncated: false }),
      withItem({ ...assistant, thought: 'secret' }),
      withItem({ ...tool, content: [] }),
      withItem({ ...tool, rawInput: {} }),
      withItem({ ...tool, rawOutput: {} }),
      withItem({ ...tool, toolCallId: '' }),
      withItem({ ...tool, summary: { ...tool.summary, rawOutput: 'x' } }),
      withItem({ ...tool, summary: { ...tool.summary, command: 'ls' } }),
      withItem({ ...user, chips: [{ kind: 'selection', content: 'secret' }] }),
      withItem({ ...user, chips: [{ kind: 'selection', cwd: 'C:\\repo' }] }),
      withItem({ ...user, chips: [{ id: 'chip', kind: 'selection' }] }),
      withItem({ ...assistant, id: 'a', type: 'assistant', turnId: OTHER_TURN }),
    ];
    for (const candidate of cases) expect(decodeHistoryTurn(candidate)).toEqual({ status: 'invalid' });
  });

  it('enforces text, chip and tool-summary bounds when decoding', () => {
    const withItems = (items: unknown[]) => ({ ...sampleTurn(), items });
    const user = { id: 'u', type: 'user', turnId: TURN_ID, at: T0, text: 'ok', delivery: 'sent', chips: [] };
    const assistant = { id: 'a', type: 'assistant', turnId: TURN_ID, at: T0, text: 'ok' };
    const tool = { id: 't', type: 'tool', turnId: TURN_ID, at: T0, toolCallId: 'tc', summary: { title: 'ok' } };
    const cases: unknown[] = [
      withItems([{ ...user, text: 'a'.repeat(MAX_HISTORY_TEXT_UNITS + 1) }]),
      withItems([{ ...assistant, text: 'a'.repeat(MAX_HISTORY_TEXT_UNITS + 1) }]),
      withItems([{ ...user, chips: Array.from({ length: MAX_HISTORY_CHIPS_PER_USER + 1 }, () => ({ kind: 'manual' })) }]),
      withItems([{ ...tool, summary: { title: 'T'.repeat(MAX_HISTORY_TOOL_TITLE_CHARS + 1) } }]),
      withItems([{ ...tool, summary: { name: 'N'.repeat(MAX_HISTORY_TOOL_NAME_CHARS + 1) } }]),
      withItems([{ ...tool, summary: { locations: Array.from({ length: MAX_HISTORY_TOOL_LOCATIONS + 1 }, () => ({ path: 'a.ts' })) } }]),
      withItems([{ ...tool, summary: { locations: [{ path: 'p'.repeat(MAX_HISTORY_TOOL_LOCATION_CHARS + 1) }] } }]),
      withItems([{ ...tool, summary: { locations: [{ path: 'a.ts', line: 0 }] } }]),
      withItems([{ ...tool, summary: { locations: 'a.ts' } }]),
      withItems([{ ...tool, summary: { incomplete: false } }]),
      withItems([{ ...tool, summary: { kind: 'unknown' } }]),
      withItems([{ ...tool, summary: { status: 'running' } }]),
      withItems([{ ...tool, summary: [] }]),
      withItems([{ ...tool, summary: { title: 42 } }]),
      withItems([{ ...user, chips: [{ kind: 'selection', line: 0 }] }]),
      withItems([{ ...user, chips: [{ kind: 'selection', exitCode: 1.5 }] }]),
      withItems([{ ...user, chips: [{ kind: 'selection', truncated: false }] }]),
      withItems([{ ...user, chips: [null] }]),
      withItems([{ ...user, chips: [{ kind: 'other' }] }]),
    ];
    for (const candidate of cases) expect(decodeHistoryTurn(candidate)).toEqual({ status: 'invalid' });
    const boundarySummary = {
      title: 'T'.repeat(MAX_HISTORY_TOOL_TITLE_CHARS),
      name: 'N'.repeat(MAX_HISTORY_TOOL_NAME_CHARS),
      locations: [{ path: 'p'.repeat(MAX_HISTORY_TOOL_LOCATION_CHARS), line: 1 }],
      incomplete: true,
    };
    const accepted = withItems([
      { ...user, text: 'b'.repeat(MAX_HISTORY_TEXT_UNITS), chips: Array.from({ length: MAX_HISTORY_CHIPS_PER_USER }, () => ({ kind: 'manual' })) },
      { ...assistant, text: 'a'.repeat(MAX_HISTORY_TEXT_UNITS), truncated: true },
      { ...tool, summary: boundarySummary },
    ]);
    expect(decodeHistoryTurn(accepted).status).toBe('ok');
  });

  it('rejects over-long chip path, language and command excerpt when decoding', () => {
    const withChips = (chips: unknown[]) => ({
      ...sampleTurn(),
      items: [{ id: 'u', type: 'user', turnId: TURN_ID, at: T0, text: 'ok', delivery: 'sent', chips }],
    });
    const cases: unknown[] = [
      withChips([{ kind: 'selection', path: 'p'.repeat(MAX_HISTORY_CHIP_PATH_CHARS + 1) }]),
      withChips([{ kind: 'selection', language: 'l'.repeat(MAX_HISTORY_CHIP_LANGUAGE_CHARS + 1) }]),
      withChips([{ kind: 'terminal', commandExcerpt: 'c'.repeat(MAX_HISTORY_CHIP_COMMAND_CHARS + 1) }]),
    ];
    for (const candidate of cases) expect(decodeHistoryTurn(candidate)).toEqual({ status: 'invalid' });
    const boundary = withChips([{
      kind: 'terminal', path: 'p'.repeat(MAX_HISTORY_CHIP_PATH_CHARS),
      language: 'l'.repeat(MAX_HISTORY_CHIP_LANGUAGE_CHARS),
      commandExcerpt: 'c'.repeat(MAX_HISTORY_CHIP_COMMAND_CHARS), truncated: true,
    }]);
    expect(decodeHistoryTurn(boundary).status).toBe('ok');
  });

  it('round-trips a normal chip unchanged through projection, JSON and decoding', () => {
    const chip: ContextChip = {
      id: 'chip-normal', kind: 'terminal', relativePath: 'src/a.ts', startLine: 3, endLine: 9,
      languageId: 'shell', content: 'CHIP_CONTENT_SECRET', command: 'npm test -- --run', exitCode: 1,
      cwd: 'C:\\SECRET_CHIP_CWD', truncated: false,
    };
    const record = projectLiveTurn({
      turnId: TURN_ID, startedAt: T0, updatedAt: T1, outcome: 'completed',
      items: [{ id: 'u', type: 'user', text: 'x', chips: [chip], turnId: TURN_ID, operationId: 'o', status: 'sent' }],
    });
    const user = record.items[0]!;
    if (user.type !== 'user') throw new Error('expected user item');
    const expectedChip = {
      kind: 'terminal', path: 'src/a.ts', line: 3, language: 'shell',
      commandExcerpt: 'npm test -- --run', exitCode: 1,
    };
    expect(user.chips).toEqual([expectedChip]);
    expect(Object.hasOwn(user.chips[0]!, 'truncated')).toBe(false);
    const decoded = decodeHistoryTurn(JSON.parse(JSON.stringify(record)));
    expect(decoded).toEqual({ status: 'ok', value: record });
    if (decoded.status !== 'ok') throw new Error('expected decode success');
    const decodedUser = decoded.value.items[0]!;
    if (decodedUser.type !== 'user') throw new Error('expected user item');
    expect(decodedUser.chips).toEqual([expectedChip]);
  });

  it('rejects an over-4 KiB tool summary even when each field is in bounds', () => {
    const summary = { locations: Array.from({ length: 8 }, () => ({ path: 'p'.repeat(MAX_HISTORY_TOOL_LOCATION_CHARS) })) };
    expect(Buffer.byteLength(JSON.stringify(summary), 'utf8')).toBeGreaterThan(MAX_HISTORY_TOOL_SUMMARY_BYTES);
    const candidate = {
      ...sampleTurn(),
      items: [{ id: 't', type: 'tool', turnId: TURN_ID, at: T0, toolCallId: 'tc', summary }],
    };
    expect(decodeHistoryTurn(candidate)).toEqual({ status: 'invalid' });
  });

  it('never throws for hostile or partial input and rejects __proto__ keys', () => {
    const weird: unknown[] = [
      undefined, null, 0, Number.NaN, '', 'x', [], {}, { schemaVersion: 1 },
      { schemaVersion: 1, items: [null] },
    ];
    for (const value of weird) {
      expect(() => decodeHistoryHeader(value)).not.toThrow();
      expect(() => decodeHistoryTurn(value)).not.toThrow();
      expect(decodeHistoryHeader(value)).toEqual({ status: 'invalid' });
      expect(decodeHistoryTurn(value)).toEqual({ status: 'invalid' });
    }
    const proto = JSON.parse('{"schemaVersion":1,"__proto__":{"polluted":true}}') as unknown;
    expect(decodeHistoryHeader(proto)).toEqual({ status: 'invalid' });
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(decodeHistoryHeaderJson('{not json')).toEqual({ status: 'invalid' });
    expect(decodeHistoryTurnJson('')).toEqual({ status: 'invalid' });
    expect(decodeHistoryTurnJson('null')).toEqual({ status: 'invalid' });
  });
});
