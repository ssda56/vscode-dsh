/**
 * Pure accepted-marker core for readers of accepted.json.
 * Filesystem access, path checks, size limits, link checks, re-read timing, and error mapping
 * stay at each call site. It deliberately has no schema-version, prompt-state, or retry policy.
 */
import { Buffer } from 'node:buffer';
import { isPlainObject } from '../scope.js';

export interface AcceptedMarkerBinding {
  readonly turnId: string;
  readonly baselineDigest: string;
}

export type AcceptedMarkerParseResult =
  | { readonly ok: true; readonly marker: AcceptedMarkerBinding }
  | { readonly ok: false; readonly kind: 'invalid-json'; readonly cause: unknown }
  | { readonly ok: false; readonly kind: 'not-bound' };

/**
 * Matches only the common production binding rule: a non-array object whose turnId and
 * baselineDigest equal the caller-supplied values. Extra fields are intentionally ignored.
 * Callers retain any stronger file-level checks and all caller-specific error mapping.
 */
export function matchesAcceptedMarker(value: unknown, binding: AcceptedMarkerBinding): boolean {
  return isPlainObject(value)
    && value.turnId === binding.turnId
    && value.baselineDigest === binding.baselineDigest;
}

/**
 * Decodes bytes with the same UTF-8 rules as Buffer/readFile('utf8'), parses JSON, then applies
 * the common binding rule. It imposes no byte limit or schema beyond that binding; those remain
 * caller-owned. Invalid JSON preserves its cause for callers that currently retain it.
 */
export function parseAcceptedMarker(bytes: Uint8Array, binding: AcceptedMarkerBinding): AcceptedMarkerParseResult {
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    return { ok: false, kind: 'invalid-json', cause };
  }
  if (!matchesAcceptedMarker(parsed, binding)) return { ok: false, kind: 'not-bound' };
  return {
    ok: true,
    marker: { turnId: binding.turnId, baselineDigest: binding.baselineDigest },
  };
}
