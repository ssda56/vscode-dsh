import path from 'node:path';
import { CheckpointError, type ExcludeReason, type ScopePolicy, type ScopePolicyInput } from './types.js';

export const MAX_PATH_KEY_LENGTH = 512;
export const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;

const WINDOWS_RESERVED = new Set([
  'con', 'prn', 'aux', 'nul', 'conin$', 'conout$',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function canonicalStringList(values: readonly string[], field: string): string[] {
  if (!Array.isArray(values)) {
    throw new CheckpointError('MANIFEST_INVALID', `${field} must be an array of strings`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string' || !value || value.includes('\0') || value.includes('/') || value.includes('\\')) {
      throw new CheckpointError('MANIFEST_INVALID', `${field} contains invalid basename pattern/name`);
    }
    const lower = value.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      out.push(lower);
    }
  }
  out.sort();
  return out;
}

function positiveInt(value: unknown, field: string, min: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    throw new CheckpointError('MANIFEST_INVALID', `${field} must be a safe integer >= ${min}`);
  }
  return value;
}

export function resolveScopePolicy(input: ScopePolicyInput = {}): ScopePolicy {
  if (!isPlainObject(input)) {
    throw new CheckpointError('MANIFEST_INVALID', 'scope policy input must be an object');
  }
  const allowedKeys = new Set([
    'maxFileBytes', 'maxFiles', 'maxTotalBytes', 'maxScannedEntries', 'maxDurationMs',
    'vcsDirNames', 'dependencyDirNames', 'artifactDirNames', 'excludeDirNames',
    'sensitiveFilePatterns', 'excludeFilePatterns',
  ]);
  for (const key of Object.keys(input)) {
    if (!allowedKeys.has(key)) {
      throw new CheckpointError('MANIFEST_INVALID', `unknown scope policy key: ${key}`);
    }
  }
  const pick = <T,>(key: keyof ScopePolicy, fallback: T): T =>
    (input[key] === undefined ? fallback : (input[key] as T));

  const policy: ScopePolicy = {
    maxFileBytes: positiveInt(pick('maxFileBytes', DEFAULT_MAX_FILE_BYTES), 'maxFileBytes', 1),
    maxFiles: positiveInt(pick('maxFiles', 20_000), 'maxFiles', 1),
    maxTotalBytes: positiveInt(pick('maxTotalBytes', 256 * 1024 * 1024), 'maxTotalBytes', 1),
    maxScannedEntries: positiveInt(pick('maxScannedEntries', 200_000), 'maxScannedEntries', 1),
    maxDurationMs: positiveInt(pick('maxDurationMs', 30_000), 'maxDurationMs', 1),
    vcsDirNames: canonicalStringList(pick('vcsDirNames', ['.git', '.hg', '.svn']), 'vcsDirNames'),
    dependencyDirNames: canonicalStringList(pick('dependencyDirNames', ['node_modules', 'bower_components', '.pnpm-store', '.venv', 'venv']), 'dependencyDirNames'),
    artifactDirNames: canonicalStringList(pick('artifactDirNames', [
      'dist', 'out', 'build', 'coverage', '.next', '.nuxt', '.output', '.cache', '.parcel-cache',
      '.turbo', '.vite', '.vscode-test', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache',
      '.gradle', 'target', 'obj',
    ]), 'artifactDirNames'),
    excludeDirNames: canonicalStringList(pick('excludeDirNames', []), 'excludeDirNames'),
    sensitiveFilePatterns: canonicalStringList(pick('sensitiveFilePatterns', [
      '.env', '.env.*', '*.pem', '*.key', '*.p12', '*.pfx', '*.keystore', '*.jks',
      'id_rsa', 'id_rsa.*', 'id_dsa', 'id_dsa.*', 'id_ecdsa', 'id_ecdsa.*', 'id_ed25519', 'id_ed25519.*',
      '.credentials.yaml', '.credentials.yml',
    ]), 'sensitiveFilePatterns'),
    excludeFilePatterns: canonicalStringList(pick('excludeFilePatterns', []), 'excludeFilePatterns'),
  };
  return policy;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(item => canonicalJson(item)).join(',') + ']';
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(record[k])).join(',') + '}';
}

export function assertValidTurnId(turnId: unknown): string {
  if (typeof turnId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(turnId)) {
    throw new CheckpointError('TURN_ID_INVALID', 'turnId must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$');
  }
  return turnId;
}

function assertValidSegment(segment: string, full: string): void {
  if (!segment || segment === '.' || segment === '..') {
    throw new CheckpointError('PATH_INVALID', `invalid path segment in ${full}`, { pathKey: full });
  }
  if (segment.length > 255) {
    throw new CheckpointError('PATH_INVALID', `path segment exceeds 255 chars in ${full}`, { pathKey: full });
  }
  if (segment.endsWith('.') || segment.endsWith(' ')) {
    throw new CheckpointError('PATH_INVALID', `path segment has trailing dot/space in ${full}`, { pathKey: full });
  }
  const stem = segment.split('.')[0]?.toLowerCase() ?? '';
  if (WINDOWS_RESERVED.has(stem)) {
    throw new CheckpointError('PATH_INVALID', `reserved Windows device name in ${full}`, { pathKey: full });
  }
}

/** Strictly validate a workspace-relative POSIX pathKey; never silently sanitizes traversal or aliases. */
export function normalizeRelativePath(input: string): string {
  if (typeof input !== 'string' || input.length === 0 || input.length > MAX_PATH_KEY_LENGTH) {
    throw new CheckpointError('PATH_INVALID', 'pathKey must be 1..512 characters');
  }
  if (input.includes('\\') || input.startsWith('/') || /^[A-Za-z]:/.test(input) || input.includes(':')) {
    throw new CheckpointError('PATH_INVALID', `pathKey must be relative POSIX without drive/ADS: ${input}`, { pathKey: input });
  }
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code < 32 || code === 127 || code === 0x202e) {
      throw new CheckpointError('PATH_INVALID', 'pathKey contains control or bidi-override characters', { pathKey: input });
    }
  }
  if (/[<>"|?*]/.test(input)) {
    throw new CheckpointError('PATH_INVALID', 'pathKey contains forbidden Windows filename characters', { pathKey: input });
  }
  const segments = input.split('/');
  for (const segment of segments) assertValidSegment(segment, input);
  return input;
}

export const assertValidPathKey = normalizeRelativePath;

export function pathKeyFromAbsolute(workspaceRoot: string, absolutePath: string): string {
  if (typeof workspaceRoot !== 'string' || !workspaceRoot || typeof absolutePath !== 'string' || !absolutePath) {
    throw new CheckpointError('PATH_INVALID', 'workspaceRoot and absolutePath must be non-empty strings');
  }
  const rootAbs = path.resolve(workspaceRoot);
  const targetAbs = path.resolve(absolutePath);
  const rel = path.relative(rootAbs, targetAbs);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw new CheckpointError('PATH_OUTSIDE_ROOT', `path escapes workspace root: ${absolutePath}`);
  }
  return normalizeRelativePath(rel.split(path.sep).join('/'));
}

export function isSamePath(a: string, b: string, caseInsensitive = process.platform === 'win32'): boolean {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return caseInsensitive ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

export function isContainedPath(rootAbs: string, candidateAbs: string, caseInsensitive = process.platform === 'win32'): boolean {
  const root = caseInsensitive ? path.resolve(rootAbs).toLowerCase() : path.resolve(rootAbs);
  const candidate = caseInsensitive ? path.resolve(candidateAbs).toLowerCase() : path.resolve(candidateAbs);
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

/** Resolve a validated pathKey under canonicalRoot, refusing any escape. */
export function resolvePathInsideRoot(canonicalRoot: string, pathKey: string): string {
  const key = normalizeRelativePath(pathKey);
  const full = path.resolve(canonicalRoot, ...key.split('/'));
  if (!isContainedPath(canonicalRoot, full) || isSamePath(full, canonicalRoot)) {
    throw new CheckpointError('PATH_OUTSIDE_ROOT', `pathKey resolves outside root: ${pathKey}`, { pathKey });
  }
  return full;
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const globCache = new Map<string, RegExp>();

export function globToRegExp(pattern: string): RegExp {
  const key = pattern.toLowerCase();
  const cached = globCache.get(key);
  if (cached) return cached;
  let source = '^';
  for (const ch of pattern) {
    if (ch === '*') source += '.*';
    else if (ch === '?') source += '.';
    else source += escapeRegExp(ch);
  }
  source += '$';
  const re = new RegExp(source, 'i');
  if (globCache.size < 512) globCache.set(key, re);
  return re;
}

export function classifyDirectoryName(name: string, policy: ScopePolicy): ExcludeReason | null {
  const lower = name.toLowerCase();
  const inList = (list: readonly string[]) => list.some(item => item.toLowerCase() === lower);
  if (inList(policy.vcsDirNames)) return 'vcs';
  if (inList(policy.dependencyDirNames)) return 'dependency';
  if (inList(policy.artifactDirNames)) return 'artifact';
  if (inList(policy.excludeDirNames)) return 'excluded_dir';
  return null;
}

export function classifyFileName(name: string, policy: ScopePolicy): ExcludeReason | null {
  for (const pattern of policy.sensitiveFilePatterns) {
    if (globToRegExp(pattern).test(name)) return 'sensitive';
  }
  for (const pattern of policy.excludeFilePatterns) {
    if (globToRegExp(pattern).test(name)) return 'excluded_pattern';
  }
  return null;
}

/** True when any directory segment or the basename itself falls under policy exclusions. */
export function isPathKeyExcludedByPolicy(pathKey: string, policy: ScopePolicy): ExcludeReason | null {
  const segments = pathKey.split('/');
  for (let i = 0; i < segments.length - 1; i++) {
    const dirReason = classifyDirectoryName(segments[i] ?? '', policy);
    if (dirReason) return dirReason;
  }
  const base = segments[segments.length - 1] ?? '';
  return classifyFileName(base, policy) ?? classifyDirectoryName(base, policy);
}

/** Byte-level plain text check: no NUL, only standard whitespace C0 controls, strict UTF-8. */
export function isPlainTextBuffer(buffer: Buffer): boolean {
  for (let i = 0; i < buffer.length; i++) {
    const b = buffer[i] ?? 0;
    if (b === 0) return false;
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0c && b !== 0x0d) return false;
  }
  try {
    new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(buffer);
    return true;
  } catch {
    return false;
  }
}

export function decodeUtf8(buffer: Buffer): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(buffer);
}

/** Splits text into logical lines without a trailing phantom line; handles LF, CRLF and lone CR. */
export function splitTextLines(text: string): string[] {
  if (text.length === 0) return [];
  const parts = text.split(/\r\n|\n|\r/);
  if (/(?:\r\n|\n|\r)$/.test(text)) parts.pop();
  return parts;
}

export function countTextLines(text: string): number {
  return splitTextLines(text).length;
}

/** Exact LCS-based added/removed line counts; returns null when quadratic budget would be exceeded. */
export function computeLineDelta(
  beforeText: string,
  afterText: string,
  maxCells = 4_000_000,
): { addedLines: number; removedLines: number } | null {
  const a = splitTextLines(beforeText);
  const b = splitTextLines(afterText);
  let start = 0;
  const maxPrefix = Math.min(a.length, b.length);
  while (start < maxPrefix && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const n = endA - start;
  const m = endB - start;
  if (n === 0) return { addedLines: m, removedLines: 0 };
  if (m === 0) return { addedLines: 0, removedLines: n };
  if (n * m > maxCells) return null;

  const width = m + 1;
  let prev = new Uint32Array(width);
  let curr = new Uint32Array(width);
  for (let i = 1; i <= n; i++) {
    const ai = a[start + i - 1];
    for (let j = 1; j <= m; j++) {
      curr[j] = ai === b[j - 1]
        ? (prev[j - 1] ?? 0) + 1
        : Math.max(prev[j] ?? 0, curr[j - 1] ?? 0);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
    curr.fill(0);
  }
  const lcs = prev[m] ?? 0;
  return { addedLines: m - lcs, removedLines: n - lcs };
}