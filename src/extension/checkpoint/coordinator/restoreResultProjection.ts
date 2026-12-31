/**
 * Pure restore-result projection (P3.5.1).
 *
 * Projects the engine's RestoreResult into the Webview DTO. The projection only
 * echoes the supplied operationId; locale, scope and revision are not inputs because
 * the current contract does not use them here. No I/O, RPC, broadcast or controller
 * state access belongs in this module.
 */
import type {
  CheckpointRestoreItemView,
  CheckpointRestoreResultView,
} from '../../../shared/messages.js';
import type { RestoreItemResult, RestoreResult } from '../restore.js';

const MAX_MESSAGE_LENGTH = 300;
const MAX_ITEMS_PER_BUCKET = 1024;
const MAX_ISSUES = 64;

/** Keep the controller's existing single-line, bounded-summary semantics. */
function oneLine(value: string, max: number): string {
  const clean = Array.from(value, ch => {
    const code = ch.charCodeAt(0);
    return code < 32 || (code >= 127 && code <= 159) ? ' ' : ch;
  }).join('').replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, max - 1) + '…' : clean;
}

function mapRestoreItem(item: RestoreItemResult): CheckpointRestoreItemView {
  return {
    fileId: item.fileId, pathKey: item.pathKey, changeType: item.changeType,
    bucket: item.bucket, code: item.code, message: oneLine(item.message ?? '', MAX_MESSAGE_LENGTH),
  };
}

/**
 * Project one restore result. Field values and top-level status are passed through
 * verbatim; counts describe the full input buckets even when the projected lists are capped.
 */
export function mapRestoreResult(result: RestoreResult, operationId: string): CheckpointRestoreResultView {
  const b = result.buckets;
  const cap = (list: readonly RestoreItemResult[]) => list.slice(0, MAX_ITEMS_PER_BUCKET).map(mapRestoreItem);
  return {
    operationId,
    mode: result.mode,
    status: result.status,
    ok: result.ok,
    turnId: result.turnId,
    buckets: { restored: cap(b.restored), failed: cap(b.failed), skipped: cap(b.skipped), kept: cap(b.kept) },
    counts: { restored: b.restored.length, failed: b.failed.length, skipped: b.skipped.length, kept: b.kept.length },
    issues: (Array.isArray(result.issues) ? result.issues : []).slice(0, MAX_ISSUES).map(issue => ({
      code: String(issue.code), message: oneLine(String(issue.message ?? ''), MAX_MESSAGE_LENGTH),
      ...(issue.fileId !== undefined ? { fileId: issue.fileId } : {}),
      ...(issue.pathKey !== undefined ? { pathKey: issue.pathKey } : {}),
    })),
  };
}
