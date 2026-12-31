import crypto from 'node:crypto';
import type * as vscode from 'vscode';
import type { ContextChip } from '../../shared/messages.js';
import {
  MAX_CHIP_COMMAND_CHARS,
  MAX_TERMINAL_CONTENT_CHARS,
  stripTerminalControlSequences,
} from '../session/contextChips.js';

const MAX_CHIP_ID_CHARS = 64;
const MAX_SAFE_EXIT_CODE = 1_000_000;
const MAX_OPTION_LIMIT = 1_000_000;
const RAW_TAIL_SLACK_CHARS = 4096;
const REDACTED = '[redacted]';

export interface TerminalContextEventSources {
  readonly onDidStartTerminalShellExecution: vscode.Event<vscode.TerminalShellExecutionStartEvent>;
  readonly onDidEndTerminalShellExecution: vscode.Event<vscode.TerminalShellExecutionEndEvent>;
  readonly onDidCloseTerminal: vscode.Event<vscode.Terminal>;
}

/** Bounds for pending reads and retained failure summaries of the collector. */
export interface TerminalContextLimits {
  readonly maxContentChars: number;
  readonly maxCommandChars: number;
  readonly maxPendingExecutions: number;
  readonly maxPendingPerTerminal: number;
  readonly maxCachedTerminals: number;
}

export const DEFAULT_TERMINAL_CONTEXT_LIMITS: Readonly<TerminalContextLimits> = Object.freeze({
  maxContentChars: MAX_TERMINAL_CONTENT_CHARS,
  maxCommandChars: MAX_CHIP_COMMAND_CHARS,
  maxPendingExecutions: 16,
  maxPendingPerTerminal: 4,
  maxCachedTerminals: 16,
});

export interface TerminalContextCollectorOptions {
  readonly events: TerminalContextEventSources;
  /** Defaults to false: nothing is subscribed or read until the user opts in. */
  readonly enabled?: boolean;
  readonly limits?: Partial<TerminalContextLimits>;
  /** Override for deterministic tests; defaults to a random UUID. */
  readonly createId?: () => string;
}

/**
 * Tracks a credential that was still open at the end of the previous chunk.
 * A chunk-local redaction is not enough: once a token prefix is consumed, its
 * remaining characters must stay hidden even after the prefix is truncated.
 */
interface RedactionState {
  continuation: 'none' | 'token' | 'line' | 'quote-double' | 'quote-single' | 'pem';
  pemCarry: string;
}

const PRIVATE_KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const PRIVATE_KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;
const PEM_CARRY_CHARS = 128;
const SECRET_KEY_NAME = '(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|session[_-]?id)';

interface TrackedReplacement {
  readonly text: string;
  readonly openEnded: boolean;
  readonly lastGroups: readonly (string | undefined)[];
}

/** Replaces every match and reports whether a match still touched the text tail. */
function replaceAndTrack(
  text: string,
  pattern: RegExp,
  replacement: (groups: readonly (string | undefined)[]) => string,
): TrackedReplacement {
  let openEnded = false;
  let lastGroups: readonly (string | undefined)[] = [];
  const result = text.replace(pattern, (...args: unknown[]) => {
    const match = args[0] as string;
    const offset = args[args.length - 2] as number;
    const groups = args.slice(1, -2) as (string | undefined)[];
    if (offset + match.length === text.length) {
      openEnded = true;
      lastGroups = groups;
    }
    return replacement(groups);
  });
  return { text: result, openEnded, lastGroups };
}

function isCompleteQuotedValue(value: string | undefined): boolean {
  if (!value || value.length < 2) return false;
  const first = value[0];
  return (first === '"' || first === "'") && value[value.length - 1] === first;
}

const OPEN_QUOTED_KEY_DOUBLE = new RegExp(
  String.raw`(^|[^a-z0-9_-])([a-z0-9_-]*?${SECRET_KEY_NAME}[a-z0-9_-]*["']?\s*[:=]\s*)"([^"]*)$`,
  'i',
);
const OPEN_QUOTED_KEY_SINGLE = new RegExp(
  String.raw`(^|[^a-z0-9_-])([a-z0-9_-]*?${SECRET_KEY_NAME}[a-z0-9_-]*["']?\s*[:=]\s*)'([^']*)$`,
  'i',
);
const OPEN_QUOTED_FLAG_DOUBLE = /((?:^|\s)--?(?:password|passwd|token|secret|api[_-]?key|access[_-]?key|authorization)\s+)"([^"]*)$/i;
const OPEN_QUOTED_FLAG_SINGLE = /((?:^|\s)--?(?:password|passwd|token|secret|api[_-]?key|access[_-]?key|authorization)\s+)'([^']*)$/i;
const OPEN_QUOTED_USER_DOUBLE = /((?:^|\s)-u\s+)"([^"]*)$/i;
const OPEN_QUOTED_USER_SINGLE = /((?:^|\s)-u\s+)'([^']*)$/i;

interface OpenQuotedSecret {
  readonly index: number;
  readonly replacement: string;
  readonly continuation: 'quote-double' | 'quote-single';
}

/** Finds a sensitive quoted value whose closing quote has not arrived yet. */
function findOpenQuotedSecret(text: string): OpenQuotedSecret | null {
  const candidates: readonly {
    readonly pattern: RegExp;
    readonly quote: '"' | "'";
    readonly continuation: 'quote-double' | 'quote-single';
    readonly prefixGroups: 1 | 2;
  }[] = [
    { pattern: OPEN_QUOTED_KEY_DOUBLE, quote: '"', continuation: 'quote-double', prefixGroups: 2 },
    { pattern: OPEN_QUOTED_KEY_SINGLE, quote: "'", continuation: 'quote-single', prefixGroups: 2 },
    { pattern: OPEN_QUOTED_FLAG_DOUBLE, quote: '"', continuation: 'quote-double', prefixGroups: 1 },
    { pattern: OPEN_QUOTED_FLAG_SINGLE, quote: "'", continuation: 'quote-single', prefixGroups: 1 },
    { pattern: OPEN_QUOTED_USER_DOUBLE, quote: '"', continuation: 'quote-double', prefixGroups: 1 },
    { pattern: OPEN_QUOTED_USER_SINGLE, quote: "'", continuation: 'quote-single', prefixGroups: 1 },
  ];
  for (const candidate of candidates) {
    const match = candidate.pattern.exec(text);
    if (!match) continue;
    let prefix = '';
    for (let index = 1; index <= candidate.prefixGroups; index += 1) prefix += match[index] ?? '';
    return {
      index: match.index,
      replacement: prefix + candidate.quote + REDACTED + candidate.quote,
      continuation: candidate.continuation,
    };
  }
  return null;
}

/** Redacts token shapes and remembers any token that may continue in a later chunk. */
function redactTokenStages(text: string, state: RedactionState): string {
  let current = text;
  let openToken = false;
  let openLine = false;
  let result: TrackedReplacement;

  result = replaceAndTrack(
    current,
    /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/@:]+)(?::[^\s/@]*)?@/gi,
    groups => (groups[0] ?? '') + REDACTED + '@',
  );
  current = result.text;

  result = replaceAndTrack(
    current,
    /\b((?:proxy-)?authorization\s*[:=]\s*)(?:(?:bearer|basic|digest|negotiate|token)\s+)?[^\s,;"']+/gi,
    groups => (groups[0] ?? '') + REDACTED,
  );
  if (result.openEnded) openToken = true;
  current = result.text;

  result = replaceAndTrack(
    current,
    /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
    () => 'Bearer ' + REDACTED,
  );
  if (result.openEnded) openToken = true;
  current = result.text;

  result = replaceAndTrack(
    current,
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    () => REDACTED,
  );
  if (result.openEnded) openToken = true;
  current = result.text;

  result = replaceAndTrack(
    current,
    /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g,
    () => REDACTED,
  );
  if (result.openEnded) openToken = true;
  current = result.text;

  result = replaceAndTrack(
    current,
    /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})\b/g,
    () => REDACTED,
  );
  if (result.openEnded) openToken = true;
  current = result.text;

  result = replaceAndTrack(
    current,
    /\b((?:set-)?cookie\s*[:=]\s*)[^\r\n]+/gi,
    groups => (groups[0] ?? '') + REDACTED,
  );
  if (result.openEnded) openLine = true;
  current = result.text;

  result = replaceAndTrack(
    current,
    /(^|[^a-z0-9_-])([a-z0-9_-]*?(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|session[_-]?id)[a-z0-9_-]*["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&"']+)/gi,
    groups => (groups[0] ?? '') + (groups[1] ?? '') + REDACTED,
  );
  if (result.openEnded && !isCompleteQuotedValue(result.lastGroups[2])) openToken = true;
  current = result.text;

  result = replaceAndTrack(
    current,
    /((?:^|\s)--?(?:password|passwd|token|secret|api[_-]?key|access[_-]?key|authorization)\s+)("[^"]*"|'[^']*'|\S+)/gim,
    groups => (groups[0] ?? '') + REDACTED,
  );
  if (result.openEnded && !isCompleteQuotedValue(result.lastGroups[1])) openToken = true;
  current = result.text;

  result = replaceAndTrack(
    current,
    /((?:^|\s)-u\s+)("[^"]*"|'[^']*'|[^\s,;]+)/gi,
    groups => (groups[0] ?? '') + REDACTED,
  );
  if (result.openEnded && !isCompleteQuotedValue(result.lastGroups[1])) openToken = true;
  current = result.text;

  if (openLine) state.continuation = 'line';
  else if (openToken) state.continuation = 'token';
  return current;
}

function redactWithoutBlocks(text: string, state: RedactionState): string {
  const openQuote = findOpenQuotedSecret(text);
  if (!openQuote) return redactTokenStages(text, state);
  const head = text.slice(0, openQuote.index);
  const redactedHead = redactTokenStages(head, state);
  state.continuation = openQuote.continuation;
  state.pemCarry = '';
  return redactedHead + openQuote.replacement;
}

/** Runs the redaction pipeline, retaining open-block state across chunk boundaries. */
function redactTerminalTextWithState(text: string, state: RedactionState): string {
  const completeBlocks = replaceAndTrack(
    text,
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    () => '[redacted private key]',
  );
  const current = completeBlocks.text;
  const begin = PRIVATE_KEY_BEGIN.exec(current);
  if (!begin) return redactWithoutBlocks(current, state);
  const head = current.slice(0, begin.index);
  const tail = current.slice(begin.index);
  const redactedHead = redactWithoutBlocks(head, state);
  state.continuation = 'pem';
  state.pemCarry = tailSafe(tail, PEM_CARRY_CHARS);
  return redactedHead + '[redacted private key]';
}

/** Consumes leading bytes of a credential whose prefix was already redacted. */
function consumeContinuation(state: RedactionState, text: string): string {
  if (state.continuation === 'none') return text;
  if (state.continuation === 'token') {
    const boundary = text.search(/\s/);
    if (boundary < 0) return '';
    state.continuation = 'none';
    return text.slice(boundary);
  }
  if (state.continuation === 'line') {
    const boundary = text.search(/[\r\n]/);
    if (boundary < 0) return '';
    state.continuation = 'none';
    return text.slice(boundary);
  }
  if (state.continuation === 'pem') {
    const combined = state.pemCarry + text;
    const end = PRIVATE_KEY_END.exec(combined);
    if (!end) {
      state.pemCarry = tailSafe(combined, PEM_CARRY_CHARS);
      return '';
    }
    state.continuation = 'none';
    state.pemCarry = '';
    return combined.slice(end.index + end[0].length);
  }
  const quote = state.continuation === 'quote-double' ? '"' : "'";
  const quoteIndex = text.indexOf(quote);
  if (quoteIndex >= 0) {
    state.continuation = 'none';
    return text.slice(quoteIndex + 1);
  }
  return '';
}

/**
 * Redacts common credential shapes from terminal output or a command line:
 * PEM private keys, URL userinfo, Authorization/Cookie headers, bearer/JWT
 * tokens, well-known token prefixes and sensitive key/value or CLI-flag forms.
 * Unterminated quoted values and private-key blocks are redacted through the
 * end of the supplied text. This is a best-effort pattern filter, not a
 * guarantee that all secrets are recognized; raw output is never logged or
 * persisted by this module.
 */
export function redactTerminalText(text: string): string {
  return redactTerminalTextWithState(text, { continuation: 'none', pemCarry: '' });
}

interface FailureRecord {
  readonly chip: ContextChip;
  readonly sequence: number;
}

interface PendingExecution {
  readonly terminal: vscode.Terminal;
  readonly execution: vscode.TerminalShellExecution;
  command: string;
  readonly iterator: AsyncIterator<string>;
  readonly cancellation: Promise<void>;
  readonly resolveCancel: () => void;
  cancel: () => void;
  cancelled: boolean;
  settled: boolean;
  ended: boolean;
  readDone: boolean;
  exitCode: number | undefined;
  raw: string;
  observedChars: number;
  readonly redaction: RedactionState;
  dropped: boolean;
}

type ReadStep =
  | { readonly kind: 'next'; readonly result: IteratorResult<string> }
  | { readonly kind: 'cancel' };

function normalizeLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) return fallback;
  return Math.min(value, MAX_OPTION_LIMIT);
}

function tailSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let slice = text.slice(text.length - maxChars);
  const first = slice.charCodeAt(0);
  if (first >= 0xd800 && first <= 0xdbff) slice = slice.slice(1);
  return slice;
}

function headSafe(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  let slice = text.slice(0, maxChars);
  const last = slice.charCodeAt(slice.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) slice = slice.slice(0, -1);
  return slice;
}

function sanitizeCommand(value: unknown, maxChars: number): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  const cleaned = redactTerminalText(stripTerminalControlSequences(value)).replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxChars) return cleaned;
  return headSafe(cleaned, Math.max(0, maxChars - 1)) + '…';
}

/** Requests iterator shutdown without awaiting a possibly stuck async generator. */
function closeIterator(iterator: AsyncIterator<string>): void {
  try {
    const returned = iterator.return?.();
    if (returned && typeof returned.then === 'function') {
      void Promise.resolve(returned).catch(() => undefined);
    }
  } catch {
    // The iterator is being discarded; a failing return() must not break cleanup.
  }
}

/**
 * Reads user-enabled Shell Integration executions from the start, keeps only a
 * bounded tail, and exposes at most the latest explicit non-zero exit summary
 * per terminal (and the most recent of those globally). Unknown exit codes,
 * empty output and interrupted reads never become failure attachments.
 * It never accesses the clipboard and never adds anything to a draft by itself.
 */
export class TerminalContextCollector {
  private readonly events: TerminalContextEventSources;
  private readonly limits: TerminalContextLimits;
  private readonly createId: () => string;
  private readonly pending = new Map<vscode.TerminalShellExecution, PendingExecution>();
  private readonly failures = new Map<vscode.Terminal, FailureRecord>();
  private readonly subscriptions: vscode.Disposable[] = [];
  private failureSequence = 0;
  private idSequence = 0;
  private enabledFlag = false;
  private disposedFlag = false;

  constructor(options: TerminalContextCollectorOptions) {
    this.events = options.events;
    this.createId = options.createId ?? (() => crypto.randomUUID());
    this.limits = {
      maxContentChars: normalizeLimit(
        options.limits?.maxContentChars, DEFAULT_TERMINAL_CONTEXT_LIMITS.maxContentChars),
      maxCommandChars: normalizeLimit(
        options.limits?.maxCommandChars, DEFAULT_TERMINAL_CONTEXT_LIMITS.maxCommandChars),
      maxPendingExecutions: normalizeLimit(
        options.limits?.maxPendingExecutions, DEFAULT_TERMINAL_CONTEXT_LIMITS.maxPendingExecutions),
      maxPendingPerTerminal: normalizeLimit(
        options.limits?.maxPendingPerTerminal, DEFAULT_TERMINAL_CONTEXT_LIMITS.maxPendingPerTerminal),
      maxCachedTerminals: normalizeLimit(
        options.limits?.maxCachedTerminals, DEFAULT_TERMINAL_CONTEXT_LIMITS.maxCachedTerminals),
    };
    if (options.enabled === true) this.setEnabled(true);
  }

  get enabled(): boolean { return this.enabledFlag; }
  get disposed(): boolean { return this.disposedFlag; }
  get pendingCount(): number { return this.pending.size; }
  get failureCount(): number { return this.failures.size; }

  /**
   * Enables/disables capture. Disabling unsubscribes, interrupts active readers
   * and drops every pending and cached failure. Once disposed it is a no-op.
   */
  setEnabled(enabled: boolean): void {
    if (this.disposedFlag) return;
    if (enabled === this.enabledFlag) return;
    if (!enabled) {
      this.enabledFlag = false;
      this.clearState();
      this.unsubscribe();
      return;
    }
    this.enabledFlag = true;
    const disposables: vscode.Disposable[] = [];
    try {
      disposables.push(this.events.onDidStartTerminalShellExecution(event => this.onStart(event)));
      disposables.push(this.events.onDidEndTerminalShellExecution(event => this.onEnd(event)));
      disposables.push(this.events.onDidCloseTerminal(terminal => this.onClose(terminal)));
      this.subscriptions.push(...disposables);
    } catch (error) {
      for (const disposable of disposables) {
        try { disposable.dispose(); } catch { /* ignore cleanup failure */ }
      }
      this.enabledFlag = false;
      this.clearState();
      throw error;
    }
  }

  /** Clears caches and interrupts active readers while staying enabled/listening. */
  reset(): void {
    if (this.disposedFlag) return;
    this.clearState();
  }

  dispose(): void {
    if (this.disposedFlag) return;
    this.disposedFlag = true;
    this.enabledFlag = false;
    this.clearState();
    this.unsubscribe();
  }

  /** Returns a defensive copy of the most recent retained failure chip, or null. */
  latestFailure(): ContextChip | null {
    let latest: FailureRecord | undefined;
    for (const record of this.failures.values()) {
      if (!latest || record.sequence > latest.sequence) latest = record;
    }
    return latest ? { ...latest.chip } : null;
  }

  private unsubscribe(): void {
    const disposables = this.subscriptions.splice(0);
    for (const disposable of disposables) {
      try { disposable.dispose(); } catch { /* ignore cleanup failure */ }
    }
  }

  private clearState(): void {
    for (const pending of [...this.pending.values()]) this.cancelPending(pending);
    this.pending.clear();
    this.failures.clear();
  }

  private onStart(event: vscode.TerminalShellExecutionStartEvent): void {
    if (!this.enabledFlag || this.disposedFlag) return;
    try { this.beginExecution(event); }
    catch {
      // Shell Integration events are external input: never throw back into the emitter.
    }
  }

  private beginExecution(event: vscode.TerminalShellExecutionStartEvent): void {
    // Must happen synchronously in the start callback or early output is lost.
    const stream = event.execution.read();
    const iterator = stream[Symbol.asyncIterator]();
    const command = this.readCommand(event.execution);
    this.makeRoom(event.terminal);

    let resolveCancel: () => void = () => undefined;
    const cancellation = new Promise<void>(resolve => { resolveCancel = resolve; });
    const pending: PendingExecution = {
      terminal: event.terminal,
      execution: event.execution,
      command,
      iterator,
      cancellation,
      resolveCancel,
      cancel: () => undefined,
      cancelled: false,
      settled: false,
      ended: false,
      readDone: false,
      exitCode: undefined,
      raw: '',
      observedChars: 0,
      redaction: { continuation: 'none', pemCarry: '' },
      dropped: false,
    };
    pending.cancel = () => { this.cancelPending(pending); };
    this.pending.set(event.execution, pending);
    void this.consume(pending);
  }

  private readCommand(execution: vscode.TerminalShellExecution): string {
    try {
      return sanitizeCommand(execution.commandLine?.value, this.limits.maxCommandChars);
    } catch {
      return '';
    }
  }

  private makeRoom(terminal: vscode.Terminal): void {
    while (this.pending.size >= this.limits.maxPendingExecutions) {
      const oldest = this.pending.values().next();
      if (oldest.done) break;
      this.cancelPending(oldest.value);
    }
    let terminalCount = 0;
    for (const pending of this.pending.values()) {
      if (pending.terminal === terminal) terminalCount += 1;
    }
    while (terminalCount >= this.limits.maxPendingPerTerminal) {
      let oldestSame: PendingExecution | undefined;
      for (const pending of this.pending.values()) {
        if (pending.terminal === terminal) { oldestSame = pending; break; }
      }
      if (!oldestSame) break;
      this.cancelPending(oldestSame);
      terminalCount -= 1;
    }
  }

  private async consume(pending: PendingExecution): Promise<void> {
    try {
      while (!pending.cancelled) {
        const next = pending.iterator.next();
        const outcome = await Promise.race<ReadStep>([
          Promise.resolve(next).then(result => ({ kind: 'next', result } as const)),
          pending.cancellation.then(() => ({ kind: 'cancel' } as const)),
        ]);
        if (pending.cancelled || outcome.kind === 'cancel') return;
        if (outcome.result.done) break;
        if (typeof outcome.result.value === 'string') {
          this.appendOutput(pending, outcome.result.value);
        }
      }
      if (pending.cancelled) return;
      pending.readDone = true;
      this.maybeSettle(pending);
    } catch {
      this.abandon(pending);
    }
  }

  private appendOutput(pending: PendingExecution, chunk: string): void {
    if (!chunk) return;
    const capacity = this.limits.maxContentChars * 2 + RAW_TAIL_SLACK_CHARS;
    const sanitized = stripTerminalControlSequences(chunk);
    if (!sanitized) return;
    // Count every output character, including hidden credential bytes, so the
    // truncation flag still reflects the real amount of terminal output.
    pending.observedChars = Math.min(capacity + 1, pending.observedChars + sanitized.length);
    if (pending.observedChars > capacity) pending.dropped = true;
    // A secret whose prefix was redacted in an earlier chunk keeps consuming
    // continuation bytes until its delimiter arrives; those bytes never enter
    // the retained tail. Combine the rest with the rolling buffer before any
    // redaction/truncation so a prefix and value split across chunks still match.
    const remainder = consumeContinuation(pending.redaction, sanitized);
    if (!remainder) return;
    const processed = redactTerminalTextWithState(pending.raw + remainder, pending.redaction);
    if (processed.length > capacity) {
      pending.raw = tailSafe(processed, capacity);
      pending.dropped = true;
      return;
    }
    pending.raw = processed;
  }

  private onEnd(event: vscode.TerminalShellExecutionEndEvent): void {
    if (!this.enabledFlag || this.disposedFlag) return;
    const pending = this.pending.get(event.execution);
    if (!pending || pending.cancelled || pending.ended) return;
    // Output is settled solely by the read loop. The command line may become
    // more accurate by the end event, so prefer a non-empty final value and
    // otherwise keep the command captured synchronously at start.
    const command = this.readCommand(event.execution);
    if (command) pending.command = command;
    pending.ended = true;
    pending.exitCode = event.exitCode;
    try { this.maybeSettle(pending); }
    catch { this.abandon(pending); }
  }

  private onClose(terminal: vscode.Terminal): void {
    if (!this.enabledFlag || this.disposedFlag) return;
    for (const pending of [...this.pending.values()]) {
      if (pending.terminal === terminal) this.cancelPending(pending);
    }
    this.failures.delete(terminal);
  }

  private maybeSettle(pending: PendingExecution): void {
    if (pending.cancelled || pending.settled || !pending.readDone || !pending.ended) return;
    pending.settled = true;
    if (this.pending.get(pending.execution) === pending) this.pending.delete(pending.execution);

    const code = pending.exitCode;
    const explicitFailure = typeof code === 'number' && Number.isSafeInteger(code) &&
      code !== 0 && Math.abs(code) <= MAX_SAFE_EXIT_CODE;
    if (!explicitFailure) return;

    const summary = this.summarize(pending);
    if (!summary.content.trim()) {
      // A newer confirmed failure without usable output must not leave a stale
      // earlier command attachable as the "latest" failure for this terminal.
      this.failures.delete(pending.terminal);
      return;
    }
    this.rememberFailure(pending.terminal, this.makeChip(
      pending.command, summary.content, code, summary.truncated));
  }

  private summarize(pending: PendingExecution): { content: string; truncated: boolean } {
    const stripped = stripTerminalControlSequences(pending.raw);
    const redacted = redactTerminalText(stripped);
    const content = tailSafe(redacted, this.limits.maxContentChars);
    return {
      content,
      truncated: pending.dropped || redacted.length > this.limits.maxContentChars,
    };
  }

  private makeChip(command: string, content: string, exitCode: number, truncated: boolean): ContextChip {
    let rawId = '';
    try { rawId = this.createId(); } catch { rawId = ''; }
    if (typeof rawId !== 'string') rawId = '';
    const safeId = rawId.replace(/[^A-Za-z0-9_.-]/g, '-');
    let id = ('terminal-' + safeId).slice(0, MAX_CHIP_ID_CHARS);
    if (id === 'terminal-') {
      this.idSequence += 1;
      id = 'terminal-' + this.idSequence.toString(36);
    }
    return {
      id,
      kind: 'terminal',
      content,
      ...(command ? { command } : {}),
      exitCode,
      truncated,
    };
  }

  private rememberFailure(terminal: vscode.Terminal, chip: ContextChip): void {
    if (!this.failures.has(terminal) && this.failures.size >= this.limits.maxCachedTerminals) {
      let oldest: { terminal: vscode.Terminal; sequence: number } | undefined;
      for (const [key, record] of this.failures) {
        if (!oldest || record.sequence < oldest.sequence) {
          oldest = { terminal: key, sequence: record.sequence };
        }
      }
      if (oldest) this.failures.delete(oldest.terminal);
    }
    this.failures.delete(terminal);
    this.failureSequence += 1;
    this.failures.set(terminal, { chip, sequence: this.failureSequence });
  }

  private cancelPending(pending: PendingExecution): void {
    if (pending.cancelled) return;
    pending.cancelled = true;
    pending.settled = true;
    if (this.pending.get(pending.execution) === pending) this.pending.delete(pending.execution);
    closeIterator(pending.iterator);
    pending.resolveCancel();
  }

  private abandon(pending: PendingExecution): void {
    if (pending.cancelled) return;
    pending.cancelled = true;
    pending.settled = true;
    if (this.pending.get(pending.execution) === pending) this.pending.delete(pending.execution);
    closeIterator(pending.iterator);
    pending.resolveCancel();
  }
}
