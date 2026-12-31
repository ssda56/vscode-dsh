/**
 * P4 pure local-history projections (no fs / vscode / controller / timers).
 *
 * Live -> history: whitelist-only projection of one live turn into the durable
 * HistoryTurn schema. Thought entries are dropped, tool content/rawInput/
 * rawOutput and chip content/cwd are never read into the record, text and tool
 * metadata are bounded, and tool summaries are additionally capped by their
 * serialized UTF-8 size.
 *
 * History -> display: a HistoryTurn becomes SessionItem-compatible display
 * entries. Persisted records have no live state: the result only carries a
 * display-only `unfinished` marker (plus an interrupted user status for an
 * open turn's unconfirmed delivery), never a live turn, `sending` spinner,
 * approval, config, plan or checkpoint data.
 */
import type { AgentContent, ToolCall } from '../../protocol/agentClient.js';
import type { ContextChip, SessionItem } from '../../shared/messages.js';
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
  isHistoryChipKind,
  isHistoryToolKind,
  isHistoryToolStatus,
  isHistoryTurnOutcome,
  type HistoryAssistantItem,
  type HistoryChip,
  type HistoryChipKind,
  type HistoryDelivery,
  type HistoryItem,
  type HistoryToolItem,
  type HistoryToolLocation,
  type HistoryToolSummary,
  type HistoryTurn,
  type HistoryTurnOutcome,
  type HistoryUserItem,
} from './historyTypes.js';

const EPOCH_ISO = '1970-01-01T00:00:00.000Z';

/** Normalizes any parseable date to `toISOString()`; otherwise returns fallback. */
function normalizeIso(value: unknown, fallback: string): string {
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) {
      try {
        return new Date(ms).toISOString();
      } catch {
        /* out-of-range date: use fallback */
      }
    }
  }
  return fallback;
}

/** Bounds text in UTF-16 code units without leaving a dangling high surrogate. */
function boundChars(value: string, max: number): { text: string; truncated: boolean } {
  if (value.length <= max) return { text: value, truncated: false };
  let cut = max;
  if (cut > 0) {
    const last = value.charCodeAt(cut - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
  }
  return { text: value.slice(0, cut), truncated: true };
}

export interface LiveTurnProjectionInput {
  turnId: string;
  startedAt: string;
  updatedAt: string;
  outcome: HistoryTurnOutcome;
  /** All live items; only entries whose turnId matches are projected. */
  items: readonly SessionItem[];
  /** Adoption time (ISO-8601) per live item id; missing/invalid entries use updatedAt. */
  itemTimes?: Readonly<Record<string, string | undefined>>;
}

function projectChip(chip: ContextChip): HistoryChip {
  const kind: HistoryChipKind = isHistoryChipKind(chip.kind)
    ? chip.kind
    : chip.source === 'terminal' || chip.source === 'manual'
      ? chip.source
      : 'selection';
  const out: HistoryChip = { kind };
  let cut = false;
  if (typeof chip.relativePath === 'string') {
    const bounded = boundChars(chip.relativePath, MAX_HISTORY_CHIP_PATH_CHARS);
    out.path = bounded.text;
    if (bounded.truncated) cut = true;
  }
  if (typeof chip.startLine === 'number' && Number.isSafeInteger(chip.startLine) && chip.startLine >= 1) {
    out.line = chip.startLine;
  }
  if (typeof chip.languageId === 'string') {
    const bounded = boundChars(chip.languageId, MAX_HISTORY_CHIP_LANGUAGE_CHARS);
    out.language = bounded.text;
    if (bounded.truncated) cut = true;
  }
  if (typeof chip.command === 'string') {
    const bounded = boundChars(chip.command, MAX_HISTORY_CHIP_COMMAND_CHARS);
    out.commandExcerpt = bounded.text;
    if (bounded.truncated) cut = true;
  }
  if (typeof chip.exitCode === 'number' && Number.isSafeInteger(chip.exitCode)) out.exitCode = chip.exitCode;
  if (chip.truncated === true || cut) out.truncated = true;
  // Deliberately never read: chip.id, content, endLine, cwd, source.
  return out;
}

function projectUserItem(item: Extract<SessionItem, { type: 'user' }>, at: string): HistoryUserItem {
  const chips: HistoryChip[] = [];
  for (const chip of item.chips) {
    if (chips.length >= MAX_HISTORY_CHIPS_PER_USER) break;
    chips.push(projectChip(chip));
  }
  const delivery: HistoryDelivery = item.status === 'sent' ? 'sent'
    : item.status === 'failed' ? 'failed'
      : item.status === 'interrupted' ? 'interrupted'
        : 'unknown';
  return {
    id: item.id, type: 'user', turnId: item.turnId, at,
    text: boundChars(item.text, MAX_HISTORY_TEXT_UNITS).text,
    delivery,
    chips,
  };
}

function projectAssistantItem(item: Extract<SessionItem, { type: 'assistant' }>, at: string): HistoryAssistantItem {
  const bounded = boundChars(item.text, MAX_HISTORY_TEXT_UNITS);
  const out: HistoryAssistantItem = { id: item.id, type: 'assistant', turnId: item.turnId, at, text: bounded.text };
  if (bounded.truncated) out.truncated = true;
  // Deliberately never read: item.blocks (images/resources/etc.).
  return out;
}

function projectToolSummary(tool: ToolCall): HistoryToolSummary {
  const summary: HistoryToolSummary = {};
  let incomplete = false;
  if (typeof tool.title === 'string') {
    const bounded = boundChars(tool.title, MAX_HISTORY_TOOL_TITLE_CHARS);
    summary.title = bounded.text;
    if (bounded.truncated) incomplete = true;
  }
  if (typeof tool.name === 'string') {
    const bounded = boundChars(tool.name, MAX_HISTORY_TOOL_NAME_CHARS);
    summary.name = bounded.text;
    if (bounded.truncated) incomplete = true;
  }
  if (isHistoryToolKind(tool.kind)) summary.kind = tool.kind;
  if (isHistoryToolStatus(tool.status)) summary.status = tool.status;
  if (Array.isArray(tool.locations)) {
    const locations: HistoryToolLocation[] = [];
    for (const location of tool.locations) {
      if (locations.length >= MAX_HISTORY_TOOL_LOCATIONS) {
        incomplete = true;
        break;
      }
      if (!location || typeof location.path !== 'string') {
        incomplete = true;
        continue;
      }
      const bounded = boundChars(location.path, MAX_HISTORY_TOOL_LOCATION_CHARS);
      if (bounded.truncated) incomplete = true;
      const entry: HistoryToolLocation = { path: bounded.text };
      if (typeof location.line === 'number' && Number.isSafeInteger(location.line) && location.line >= 1) {
        entry.line = location.line;
      }
      locations.push(entry);
    }
    if (locations.length > 0) summary.locations = locations;
    else if (tool.locations.length > 0) incomplete = true;
  }
  if (incomplete) summary.incomplete = true;
  // Hard caps on the serialized summary: drop trailing locations first, then name/title.
  while (Buffer.byteLength(JSON.stringify(summary), 'utf8') > MAX_HISTORY_TOOL_SUMMARY_BYTES) {
    if (summary.locations && summary.locations.length > 0) {
      const next = summary.locations.slice(0, -1);
      if (next.length > 0) summary.locations = next;
      else delete summary.locations;
      summary.incomplete = true;
      continue;
    }
    if (summary.name !== undefined) {
      delete summary.name;
      summary.incomplete = true;
      continue;
    }
    if (summary.title !== undefined) {
      delete summary.title;
      summary.incomplete = true;
      continue;
    }
    break;
  }
  // Deliberately never read: tool.content (text/diff/terminal), rawInput, rawOutput.
  return summary;
}

function projectToolItem(item: Extract<SessionItem, { type: 'tool' }>, at: string): HistoryToolItem {
  return {
    id: item.id, type: 'tool', turnId: item.turnId, at,
    toolCallId: item.toolCallId,
    summary: projectToolSummary(item.tool),
  };
}

/**
 * Project the live items of one turn into a HistoryTurn. Thought items, items of
 * other turns and all non-whitelisted fields are dropped. `itemTimes` lets the
 * host preserve the time it first adopted each display item; otherwise updatedAt
 * is used. The result is decodable by decodeHistoryTurn (schemaVersion 1).
 */
export function projectLiveTurn(input: LiveTurnProjectionInput): HistoryTurn {
  const updatedAt = normalizeIso(input.updatedAt, EPOCH_ISO);
  const startedAt = normalizeIso(input.startedAt, updatedAt);
  const items: HistoryItem[] = [];
  for (const item of input.items) {
    if (item.turnId !== input.turnId) continue;
    const stamp = input.itemTimes?.[item.id];
    const at = normalizeIso(stamp, updatedAt);
    if (item.type === 'user') items.push(projectUserItem(item, at));
    else if (item.type === 'assistant') items.push(projectAssistantItem(item, at));
    else if (item.type === 'tool') items.push(projectToolItem(item, at));
    // type === 'thought' is intentionally never persisted.
  }
  return {
    schemaVersion: HISTORY_SCHEMA_VERSION,
    turnId: input.turnId,
    startedAt,
    updatedAt,
    outcome: isHistoryTurnOutcome(input.outcome) ? input.outcome : 'open',
    thoughtOmitted: true,
    items,
  };
}

/** Display-only projection of persisted (or just-recorded) turns. */
export interface HistoryDisplayProjection {
  items: SessionItem[];
  /** True when at least one persisted turn was still open; display only, never a live turn. */
  unfinished: boolean;
}

function userDisplayStatus(delivery: HistoryDelivery, outcome: HistoryTurnOutcome): 'sent' | 'failed' | 'interrupted' {
  if (delivery === 'failed') return 'failed';
  if (delivery === 'interrupted') return 'interrupted';
  if (delivery === 'sent') return 'sent';
  // 'unknown' is a dispatched prompt whose confirmation was never recorded. An
  // open turn is marked unfinished (never 'sending'); a closed turn shows sent.
  return outcome === 'open' ? 'interrupted' : 'sent';
}

function displayChip(turnId: string, itemId: string, index: number, chip: HistoryChip): ContextChip {
  const out: ContextChip = {
    id: `history:${turnId}:${itemId}:chip:${index}`,
    // Chip content was never persisted; an empty string is a placeholder, not fabricated content.
    content: '',
    kind: chip.kind,
  };
  if (chip.path !== undefined) out.relativePath = chip.path;
  if (chip.line !== undefined) out.startLine = chip.line;
  if (chip.language !== undefined) out.languageId = chip.language;
  if (chip.commandExcerpt !== undefined) out.command = chip.commandExcerpt;
  if (chip.exitCode !== undefined) out.exitCode = chip.exitCode;
  if (chip.truncated === true) out.truncated = true;
  return out;
}

function displayItem(turn: HistoryTurn, item: HistoryItem): SessionItem {
  if (item.type === 'user') {
    return {
      id: item.id,
      type: 'user',
      text: item.text,
      chips: item.chips.map((chip, index) => displayChip(turn.turnId, item.id, index, chip)),
      turnId: item.turnId,
      operationId: `history:${item.id}`,
      status: userDisplayStatus(item.delivery, turn.outcome),
      at: item.at,
    };
  }
  if (item.type === 'assistant') {
    const blocks: AgentContent[] = item.text.length > 0 ? [{ type: 'text', text: item.text }] : [];
    return { id: item.id, type: 'assistant', text: item.text, blocks, turnId: item.turnId, at: item.at };
  }
  const tool: ToolCall = { toolCallId: item.toolCallId };
  if (item.summary.title !== undefined) tool.title = item.summary.title;
  if (item.summary.name !== undefined) tool.name = item.summary.name;
  if (item.summary.kind !== undefined) tool.kind = item.summary.kind;
  if (item.summary.status !== undefined) tool.status = item.summary.status;
  if (item.summary.locations !== undefined) {
    tool.locations = item.summary.locations.map(location => ({ ...location }));
  }
  // tool.content / rawInput / rawOutput were never persisted and stay absent.
  return { id: item.id, type: 'tool', toolCallId: item.toolCallId, turnId: item.turnId, tool, at: item.at };
}

/** One persisted turn -> SessionItem-compatible display entries (pure, no live state). */
export function projectHistoryTurnToDisplay(turn: HistoryTurn): HistoryDisplayProjection {
  return { items: turn.items.map(item => displayItem(turn, item)), unfinished: turn.outcome === 'open' };
}

/** Several turns in oldest -> newest order -> one display stream. */
export function projectHistoryTurnsToDisplay(turns: readonly HistoryTurn[]): HistoryDisplayProjection {
  const items: SessionItem[] = [];
  let unfinished = false;
  for (const turn of turns) {
    if (turn.outcome === 'open') unfinished = true;
    for (const item of turn.items) items.push(displayItem(turn, item));
  }
  return { items, unfinished };
}
