/**
 * P4 local chat-history schema types, bounds and strict codecs.
 *
 * Pure Node (no fs / vscode / controller). Files are JSON documents with
 * schemaVersion 1. Decoding is strict: every object rejects unknown keys and
 * values outside their schema bounds. A newer schema version is reported as
 * `unsupported` without interpreting any other field so callers can preserve
 * the file untouched and read-only.
 *
 * Persisted whitelist (never anything else): message text, turn/item
 * timestamps, outcome/delivery, redacted chip metadata and a bounded tool
 * summary. Thought text, tool content/rawInput/rawOutput, terminal ids, diff
 * content, chip content/cwd, draft text and credentials are never part of
 * this schema and therefore can never be serialized from it.
 */
import type { ToolKind, ToolStatus } from '../../protocol/agentClient.js';
import { isCheckpointTurnId } from '../../shared/messages.js';
import { HISTORY_SOURCE_KIND, isHistoryKey } from './historyKeys.js';

export const HISTORY_SCHEMA_VERSION = 1 as const;

/** Text cap per message, measured in UTF-16 code units. */
export const MAX_HISTORY_TEXT_UNITS = 65_536;
/** UTF-8 bytes of JSON.stringify(summary). */
export const MAX_HISTORY_TOOL_SUMMARY_BYTES = 4 * 1024;
export const MAX_HISTORY_TOOL_TITLE_CHARS = 200;
export const MAX_HISTORY_TOOL_NAME_CHARS = 100;
export const MAX_HISTORY_TOOL_LOCATIONS = 8;
export const MAX_HISTORY_TOOL_LOCATION_CHARS = 500;
export const MAX_HISTORY_CHIPS_PER_USER = 32;
/** Chip metadata caps (UTF-16 code units). Commands match the webview's 120-character excerpt. */
export const MAX_HISTORY_CHIP_PATH_CHARS = 500;
export const MAX_HISTORY_CHIP_LANGUAGE_CHARS = 100;
export const MAX_HISTORY_CHIP_COMMAND_CHARS = 120;
/** Durable budget for one session (header + all turn files). */
export const MAX_HISTORY_SESSION_BYTES = 8 * 1024 * 1024;
export const MAX_HISTORY_WORKSPACE_SESSIONS = 50;
export const MAX_HISTORY_WORKSPACE_BYTES = 50 * 1024 * 1024;
export const HISTORY_RETENTION_DAYS = 30;
export const HISTORY_RETENTION_MS = HISTORY_RETENTION_DAYS * 24 * 60 * 60 * 1000;

export type HistoryCoverage = 'locally-contiguous' | 'prefix-unavailable';
export type HistoryTurnOutcome = 'open' | 'completed' | 'cancelled' | 'failed' | 'interrupted';
export type HistoryDelivery = 'unknown' | 'sent' | 'failed' | 'interrupted';
export type HistoryChipKind = 'selection' | 'terminal' | 'manual';
export type HistoryToolKind = ToolKind;
export type HistoryToolStatus = ToolStatus;

/** Fixed, redacted codes: safe for logs (never message text, paths or ids). */
export type HistoryErrorCode =
  | 'HISTORY_DISABLED'
  | 'HISTORY_IO'
  | 'HISTORY_CORRUPT'
  | 'HISTORY_SCHEMA'
  | 'HISTORY_CLEAR_FAILED';

export interface HistoryChip {
  kind: HistoryChipKind;
  path?: string;
  line?: number;
  language?: string;
  commandExcerpt?: string;
  exitCode?: number;
  truncated?: true;
}

export interface HistoryUserItem {
  id: string;
  type: 'user';
  turnId: string;
  /** ISO-8601 UTC timestamp stamped by the host when it adopted the display item. */
  at: string;
  text: string;
  delivery: HistoryDelivery;
  chips: HistoryChip[];
}

export interface HistoryAssistantItem {
  id: string;
  type: 'assistant';
  turnId: string;
  at: string;
  text: string;
  truncated?: true;
}

export interface HistoryToolLocation {
  path: string;
  line?: number;
}

/** Bounded, redacted tool metadata; never tool content, raw input or raw output. */
export interface HistoryToolSummary {
  title?: string;
  name?: string;
  kind?: HistoryToolKind;
  status?: HistoryToolStatus;
  locations?: HistoryToolLocation[];
  /** True when any summary field was shortened or dropped to meet bounds. */
  incomplete?: true;
}

export interface HistoryToolItem {
  id: string;
  type: 'tool';
  turnId: string;
  at: string;
  toolCallId: string;
  summary: HistoryToolSummary;
}

export type HistoryItem = HistoryUserItem | HistoryAssistantItem | HistoryToolItem;

/** One persisted turn file (turns/<turnId>.json). */
export interface HistoryTurn {
  schemaVersion: 1;
  turnId: string;
  startedAt: string;
  updatedAt: string;
  outcome: HistoryTurnOutcome;
  thoughtOmitted: true;
  items: HistoryItem[];
}

/** One persisted session header (header.json). Raw sessionId lives only here. */
export interface HistoryHeader {
  schemaVersion: 1;
  workspaceKey: string;
  sourceKey: string;
  sessionId: string;
  sourceKind: typeof HISTORY_SOURCE_KIND;
  createdAt: string;
  localCoverage: HistoryCoverage;
}

/** Result of loading one session's local record. */
export type HistoryLoadResult =
  | { status: 'none' }
  /** turns are ordered oldest -> newest; an open turn is display-only. */
  | { status: 'local'; coverage: HistoryCoverage; turns: HistoryTurn[] }
  /** Schema/corrupt/io/unsupported: the caller must leave files untouched. */
  | { status: 'unreadable'; code: HistoryErrorCode };

/** Bounded local metadata used to enrich the session list (missing -> omitted). */
export interface HistorySummary {
  sessionId: string;
  title?: string;
  updatedAt?: string;
  coverage: HistoryCoverage;
  /** Host-confirmed local pin metadata; absent when not pinned. */
  pinned?: boolean;
}

/** User-authored local metadata stored separately from the v1 turn schema. */
export interface HistoryMetadataPatch {
  pinned?: boolean;
  title?: string | null;
}

/** Result of clearing the current workspace's local chat history. */
export type HistoryClearResult =
  | { status: 'cleared'; deletedSessions: number; deletedTurns: number }
  | { status: 'failed'; code: HistoryErrorCode };

export type HistoryDecodeResult<T> =
  | { status: 'ok'; value: T }
  | { status: 'unsupported'; schemaVersion: number }
  | { status: 'invalid' };

const TURN_OUTCOMES: readonly HistoryTurnOutcome[] = ['open', 'completed', 'cancelled', 'failed', 'interrupted'];
const DELIVERIES: readonly HistoryDelivery[] = ['unknown', 'sent', 'failed', 'interrupted'];
const CHIP_KINDS: readonly HistoryChipKind[] = ['selection', 'terminal', 'manual'];
const TOOL_KINDS: readonly ToolKind[] = [
  'read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other',
];
const TOOL_STATUSES: readonly ToolStatus[] = ['pending', 'in_progress', 'completed', 'failed'];

export function isHistoryTurnOutcome(value: unknown): value is HistoryTurnOutcome {
  return typeof value === 'string' && (TURN_OUTCOMES as readonly string[]).includes(value);
}

export function isHistoryDelivery(value: unknown): value is HistoryDelivery {
  return typeof value === 'string' && (DELIVERIES as readonly string[]).includes(value);
}

export function isHistoryChipKind(value: unknown): value is HistoryChipKind {
  return typeof value === 'string' && (CHIP_KINDS as readonly string[]).includes(value);
}

export function isHistoryToolKind(value: unknown): value is ToolKind {
  return typeof value === 'string' && (TOOL_KINDS as readonly string[]).includes(value);
}

export function isHistoryToolStatus(value: unknown): value is ToolStatus {
  return typeof value === 'string' && (TOOL_STATUSES as readonly string[]).includes(value);
}

const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Strict ISO-8601 UTC (`toISOString()`) timestamp; impossible dates are rejected. */
export function isHistoryTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !TIMESTAMP_PATTERN.test(value)) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

/** Safe turn id (also used as the turn file name; no separators or traversal). */
export function isHistoryTurnId(value: unknown): value is string {
  return isCheckpointTurnId(value);
}

const HEADER_KEYS = ['schemaVersion', 'workspaceKey', 'sourceKey', 'sessionId', 'sourceKind', 'createdAt', 'localCoverage'] as const;
const TURN_KEYS = ['schemaVersion', 'turnId', 'startedAt', 'updatedAt', 'outcome', 'thoughtOmitted', 'items'] as const;
const USER_ITEM_KEYS = ['id', 'type', 'turnId', 'at', 'text', 'delivery', 'chips'] as const;
const ASSISTANT_ITEM_KEYS = ['id', 'type', 'turnId', 'at', 'text', 'truncated'] as const;
const TOOL_ITEM_KEYS = ['id', 'type', 'turnId', 'at', 'toolCallId', 'summary'] as const;
const CHIP_KEYS = ['kind', 'path', 'line', 'language', 'commandExcerpt', 'exitCode', 'truncated'] as const;
const SUMMARY_KEYS = ['title', 'name', 'kind', 'status', 'locations', 'incomplete'] as const;
const LOCATION_KEYS = ['path', 'line'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function onlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(record).every(key => allowed.includes(key));
}

function has(record: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(record, key);
}

function decodeSchemaVersion(record: Record<string, unknown>):
  { status: 'ok' } | { status: 'unsupported'; schemaVersion: number } | { status: 'invalid' } {
  if (!has(record, 'schemaVersion')) return { status: 'invalid' };
  const version = record['schemaVersion'];
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) return { status: 'invalid' };
  if (version > HISTORY_SCHEMA_VERSION) return { status: 'unsupported', schemaVersion: version };
  if (version !== HISTORY_SCHEMA_VERSION) return { status: 'invalid' };
  return { status: 'ok' };
}

function decodeChip(input: unknown): HistoryChip | null {
  if (!isRecord(input) || !onlyKeys(input, CHIP_KEYS)) return null;
  const kind = input['kind'];
  if (!isHistoryChipKind(kind)) return null;
  const chip: HistoryChip = { kind };
  if (has(input, 'path')) {
    const value = input['path'];
    if (typeof value !== 'string' || value.length > MAX_HISTORY_CHIP_PATH_CHARS) return null;
    chip.path = value;
  }
  if (has(input, 'line')) {
    const value = input['line'];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) return null;
    chip.line = value;
  }
  if (has(input, 'language')) {
    const value = input['language'];
    if (typeof value !== 'string' || value.length > MAX_HISTORY_CHIP_LANGUAGE_CHARS) return null;
    chip.language = value;
  }
  if (has(input, 'commandExcerpt')) {
    const value = input['commandExcerpt'];
    if (typeof value !== 'string' || value.length > MAX_HISTORY_CHIP_COMMAND_CHARS) return null;
    chip.commandExcerpt = value;
  }
  if (has(input, 'exitCode')) {
    const value = input['exitCode'];
    if (typeof value !== 'number' || !Number.isSafeInteger(value)) return null;
    chip.exitCode = value;
  }
  if (has(input, 'truncated')) {
    if (input['truncated'] !== true) return null;
    chip.truncated = true;
  }
  return chip;
}

function decodeLocations(input: unknown): HistoryToolLocation[] | null {
  if (!Array.isArray(input) || input.length > MAX_HISTORY_TOOL_LOCATIONS) return null;
  const locations: HistoryToolLocation[] = [];
  for (const raw of input) {
    if (!isRecord(raw) || !onlyKeys(raw, LOCATION_KEYS)) return null;
    const path = raw['path'];
    if (typeof path !== 'string' || path.length > MAX_HISTORY_TOOL_LOCATION_CHARS) return null;
    const location: HistoryToolLocation = { path };
    if (has(raw, 'line')) {
      const line = raw['line'];
      if (typeof line !== 'number' || !Number.isSafeInteger(line) || line < 1) return null;
      location.line = line;
    }
    locations.push(location);
  }
  return locations;
}

function decodeToolSummary(input: unknown): HistoryToolSummary | null {
  if (!isRecord(input) || !onlyKeys(input, SUMMARY_KEYS)) return null;
  const summary: HistoryToolSummary = {};
  if (has(input, 'title')) {
    const value = input['title'];
    if (typeof value !== 'string' || value.length > MAX_HISTORY_TOOL_TITLE_CHARS) return null;
    summary.title = value;
  }
  if (has(input, 'name')) {
    const value = input['name'];
    if (typeof value !== 'string' || value.length > MAX_HISTORY_TOOL_NAME_CHARS) return null;
    summary.name = value;
  }
  if (has(input, 'kind')) {
    const value = input['kind'];
    if (!isHistoryToolKind(value)) return null;
    summary.kind = value;
  }
  if (has(input, 'status')) {
    const value = input['status'];
    if (!isHistoryToolStatus(value)) return null;
    summary.status = value;
  }
  if (has(input, 'locations')) {
    const locations = decodeLocations(input['locations']);
    if (!locations) return null;
    summary.locations = locations;
  }
  if (has(input, 'incomplete')) {
    if (input['incomplete'] !== true) return null;
    summary.incomplete = true;
  }
  if (Buffer.byteLength(JSON.stringify(summary), 'utf8') > MAX_HISTORY_TOOL_SUMMARY_BYTES) return null;
  return summary;
}

function decodeCommonItem(input: Record<string, unknown>, turnId: string):
  { id: string; turnId: string; at: string } | null {
  const id = input['id'];
  const itemTurnId = input['turnId'];
  const at = input['at'];
  if (typeof id !== 'string' || id.length === 0) return null;
  if (itemTurnId !== turnId) return null;
  if (!isHistoryTimestamp(at)) return null;
  return { id, turnId: itemTurnId, at };
}

function decodeItem(input: unknown, turnId: string): HistoryItem | null {
  if (!isRecord(input)) return null;
  const type = input['type'];
  if (type !== 'user' && type !== 'assistant' && type !== 'tool') return null;
  const common = decodeCommonItem(input, turnId);
  if (!common) return null;
  if (type === 'user') {
    if (!onlyKeys(input, USER_ITEM_KEYS)) return null;
    const text = input['text'];
    const delivery = input['delivery'];
    const rawChips = input['chips'];
    if (typeof text !== 'string' || text.length > MAX_HISTORY_TEXT_UNITS) return null;
    if (!isHistoryDelivery(delivery)) return null;
    if (!Array.isArray(rawChips) || rawChips.length > MAX_HISTORY_CHIPS_PER_USER) return null;
    const chips: HistoryChip[] = [];
    for (const raw of rawChips) {
      const chip = decodeChip(raw);
      if (!chip) return null;
      chips.push(chip);
    }
    return { ...common, type: 'user', text, delivery, chips };
  }
  if (type === 'assistant') {
    if (!onlyKeys(input, ASSISTANT_ITEM_KEYS)) return null;
    const text = input['text'];
    if (typeof text !== 'string' || text.length > MAX_HISTORY_TEXT_UNITS) return null;
    const item: HistoryAssistantItem = { ...common, type: 'assistant', text };
    if (has(input, 'truncated')) {
      if (input['truncated'] !== true) return null;
      item.truncated = true;
    }
    return item;
  }
  if (!onlyKeys(input, TOOL_ITEM_KEYS)) return null;
  const toolCallId = input['toolCallId'];
  if (typeof toolCallId !== 'string' || toolCallId.length === 0) return null;
  const summary = decodeToolSummary(input['summary']);
  if (!summary) return null;
  return { ...common, type: 'tool', toolCallId, summary };
}

/** Strict header decode. Newer schema versions return `unsupported` without field interpretation. */
export function decodeHistoryHeader(input: unknown): HistoryDecodeResult<HistoryHeader> {
  if (!isRecord(input)) return { status: 'invalid' };
  const version = decodeSchemaVersion(input);
  if (version.status !== 'ok') return version;
  if (!onlyKeys(input, HEADER_KEYS)) return { status: 'invalid' };
  const workspaceKey = input['workspaceKey'];
  const sourceKey = input['sourceKey'];
  const sessionId = input['sessionId'];
  const sourceKind = input['sourceKind'];
  const createdAt = input['createdAt'];
  const localCoverage = input['localCoverage'];
  if (!isHistoryKey(workspaceKey) || !isHistoryKey(sourceKey)) return { status: 'invalid' };
  if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 128) return { status: 'invalid' };
  if (sourceKind !== HISTORY_SOURCE_KIND) return { status: 'invalid' };
  if (!isHistoryTimestamp(createdAt)) return { status: 'invalid' };
  if (localCoverage !== 'locally-contiguous' && localCoverage !== 'prefix-unavailable') return { status: 'invalid' };
  return {
    status: 'ok',
    value: {
      schemaVersion: HISTORY_SCHEMA_VERSION, workspaceKey, sourceKey, sessionId,
      sourceKind, createdAt, localCoverage,
    },
  };
}

/** Strict turn decode. Unknown item types (including omitted thoughts) are rejected. */
export function decodeHistoryTurn(input: unknown): HistoryDecodeResult<HistoryTurn> {
  if (!isRecord(input)) return { status: 'invalid' };
  const version = decodeSchemaVersion(input);
  if (version.status !== 'ok') return version;
  if (!onlyKeys(input, TURN_KEYS)) return { status: 'invalid' };
  const turnId = input['turnId'];
  const startedAt = input['startedAt'];
  const updatedAt = input['updatedAt'];
  const outcome = input['outcome'];
  const rawItems = input['items'];
  if (!isHistoryTurnId(turnId)) return { status: 'invalid' };
  if (!isHistoryTimestamp(startedAt) || !isHistoryTimestamp(updatedAt)) return { status: 'invalid' };
  if (!isHistoryTurnOutcome(outcome)) return { status: 'invalid' };
  if (input['thoughtOmitted'] !== true) return { status: 'invalid' };
  if (!Array.isArray(rawItems)) return { status: 'invalid' };
  const items: HistoryItem[] = [];
  for (const raw of rawItems) {
    const item = decodeItem(raw, turnId);
    if (!item) return { status: 'invalid' };
    items.push(item);
  }
  return { status: 'ok', value: { schemaVersion: HISTORY_SCHEMA_VERSION, turnId, startedAt, updatedAt, outcome, thoughtOmitted: true, items } };
}

function decodeJson<T>(json: string, decode: (value: unknown) => HistoryDecodeResult<T>): HistoryDecodeResult<T> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return { status: 'invalid' };
  }
  return decode(parsed);
}

/** JSON text wrapper: malformed JSON is `invalid`; newer versions stay `unsupported`. */
export function decodeHistoryHeaderJson(json: string): HistoryDecodeResult<HistoryHeader> {
  return decodeJson(json, decodeHistoryHeader);
}

export function decodeHistoryTurnJson(json: string): HistoryDecodeResult<HistoryTurn> {
  return decodeJson(json, decodeHistoryTurn);
}
