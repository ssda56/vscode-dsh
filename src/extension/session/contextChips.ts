import type { ContextChip } from '../../shared/messages.js';

/** Bounded attachment limits shared by draft admission and prompt formatting. */
export const MAX_CHIP_CONTENT_CHARS = 32_768;
export const MAX_TERMINAL_CONTENT_CHARS = 32_768;
export const MAX_CHIP_COMMAND_CHARS = 2_048;
export const MAX_CHIP_PATH_CHARS = 512;
export const MAX_DRAFT_CHIPS = 32;
const MAX_LINE_NUMBER = 10_000_000;

function hasControlChars(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[\x00-\x1f\x7f]/.test(value);
}

/** Returns a normalized workspace-relative POSIX path, or null if absolute / escaping / malformed. */
export function normalizeRelativePath(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_CHIP_PATH_CHARS) return null;
  if (hasControlChars(value)) return null;
  const unified = value.replaceAll('\\', '/');
  if (unified.startsWith('/') || unified.startsWith('//') || /^[A-Za-z]:/.test(unified)) return null;
  const parts: string[] = [];
  for (const segment of unified.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  if (parts.length === 0) return null;
  const normalized = parts.join('/');
  return normalized.length <= MAX_CHIP_PATH_CHARS ? normalized : null;
}

export function isSafeRelativePath(value: unknown): value is string {
  return normalizeRelativePath(value) !== null;
}

function redactInline(text: string): string {
  return text
    .replace(/bearer\s+[a-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\bsk-[a-z0-9_-]{6,}\b/gi, '[redacted-key]')
    .replace(/\b(api[_-]?key|token|secret|password|authorization)(\s*[=:]\s*)\S+/gi, '$1$2[redacted]');
}

function cleanSingleLine(value: unknown, maxLength: number, fallback = ''): string {
  if (typeof value !== 'string') return fallback;
  const cleaned = Array.from(redactInline(value), ch => {
    const code = ch.charCodeAt(0);
    return code < 32 || (code >= 127 && code <= 159) ? ' ' : ch;
  }).join('').replace(/\s+/g, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength - 1) + '…' : cleaned;
}

/** Strips ANSI escape sequences and C0/C1 controls (except tab and newline) from terminal text. */
export function stripTerminalControlSequences(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -\/]*[@-~]/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '');
}

function sliceTailSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let slice = text.slice(text.length - maxChars);
  const first = slice.charCodeAt(0);
  if (first >= 0xd800 && first <= 0xdbff) slice = slice.slice(1);
  return slice;
}

function sliceHeadSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let slice = text.slice(0, maxChars);
  const last = slice.charCodeAt(slice.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) slice = slice.slice(0, -1);
  return slice;
}

export function isTerminalContextChip(chip: ContextChip): boolean {
  return chip.kind === 'terminal' || chip.source === 'terminal' ||
    typeof chip.exitCode === 'number' || typeof chip.command === 'string';
}

/**
 * Bounds and sanitizes a draft chip. Returns null for unsafe paths, invalid IDs
 * or empty content so callers can reject without touching the draft.
 */
export function normalizeContextChip(input: ContextChip): ContextChip | null {
  if (!input || typeof input !== 'object') return null;
  if (typeof input.id !== 'string' || input.id.length === 0 || input.id.length > 64 || hasControlChars(input.id)) return null;
  if (typeof input.content !== 'string' || input.content.length === 0) return null;

  if (isTerminalContextChip(input)) {
    const cleaned = stripTerminalControlSequences(input.content);
    if (!cleaned.trim()) return null;
    const content = sliceTailSafe(cleaned, MAX_TERMINAL_CONTENT_CHARS);
    const exitCode = typeof input.exitCode === 'number' && Number.isSafeInteger(input.exitCode) &&
      Math.abs(input.exitCode) <= 1_000_000 ? input.exitCode : undefined;
    const command = cleanSingleLine(input.command, MAX_CHIP_COMMAND_CHARS);
    const languageId = cleanSingleLine(input.languageId, 64, 'text').replace(/[^A-Za-z0-9_+#.-]/g, '') || 'text';
    const relativePath = input.relativePath !== undefined ? normalizeRelativePath(input.relativePath) : null;
    return {
      id: input.id,
      kind: 'terminal',
      content,
      languageId,
      truncated: input.truncated === true || cleaned.length > MAX_TERMINAL_CONTENT_CHARS,
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(command ? { command } : {}),
      ...(relativePath ? { relativePath } : {}),
    };
  }

  const relativePath = normalizeRelativePath(input.relativePath);
  if (!relativePath) return null;
  // Keep ordinary code whitespace/unicode, strip only C0/C1 control noise.
  // eslint-disable-next-line no-control-regex
  const cleanContent = input.content.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '');
  if (!cleanContent) return null;
  const content = sliceHeadSafe(cleanContent, MAX_CHIP_CONTENT_CHARS);
  const start = Number.isSafeInteger(input.startLine) && (input.startLine ?? 0) > 0
    ? Math.min(MAX_LINE_NUMBER, Math.floor(input.startLine!)) : 1;
  const end = Number.isSafeInteger(input.endLine) && (input.endLine ?? 0) >= start
    ? Math.min(MAX_LINE_NUMBER, Math.floor(input.endLine!)) : start;
  const languageId = cleanSingleLine(input.languageId, 64, 'text');
  const kind = input.kind === 'manual' || input.source === 'manual' ? 'manual' as const : undefined;
  return {
    id: input.id,
    ...(kind ? { kind } : {}),
    relativePath,
    startLine: start,
    endLine: end,
    languageId,
    content,
    ...((input.truncated === true || cleanContent.length > MAX_CHIP_CONTENT_CHARS) ? { truncated: true } : {}),
  };
}

export function sameContextChip(a: ContextChip, b: ContextChip): boolean {
  return a.id === b.id && a.relativePath === b.relativePath && a.startLine === b.startLine &&
    a.endLine === b.endLine && a.languageId === b.languageId && a.content === b.content &&
    a.kind === b.kind && a.source === b.source && a.command === b.command &&
    a.exitCode === b.exitCode && a.truncated === b.truncated;
}
