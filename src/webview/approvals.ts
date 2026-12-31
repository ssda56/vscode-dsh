import type { ApprovalDecision, ApprovalCancelReason, ApprovalRequestState, ContextChip, WebviewToExtMessage } from '../shared/messages';
import { hasReliableApprovalSummary } from '../shared/messages';
import type { Labels } from './i18n';

export { hasReliableApprovalSummary };

/** Matches the host's terminal chip bound and draft text bound. */
export const MAX_MANUAL_PASTE_CHARS = 32_768;
export const MAX_DRAFT_TEXT_CHARS = 65_536;

export const primaryButton = 'rounded bg-vscode-btnBg px-3 py-1.5 text-xs text-vscode-btnFg hover:bg-vscode-btnHover disabled:hover:bg-vscode-btnBg';
export const secondaryButton = 'rounded bg-vscode-btnSecBg px-2 py-1 text-xs text-vscode-btnSecFg hover:opacity-90';

/**
 * Only pending cards expose buttons, and only for offered one-shot decisions.
 * Allow once additionally requires the shared reliable summary gate (command/path).
 */
export function offeredApprovalDecisions(
  item: Pick<ApprovalRequestState, 'status' | 'options' | 'tool' | 'toolCallId'>,
): ApprovalDecision[] {
  if (item.status !== 'pending' || !Array.isArray(item.options)) return [];
  const summaryOk = hasReliableApprovalSummary(item.tool, item.toolCallId);
  return (['allow_once', 'reject_once'] as const).filter(decision =>
    item.options.includes(decision) && (decision === 'reject_once' || summaryOk),
  );
}

/** Exact 4-key wire message; isWebviewMessage rejects any extra key. */
export function approvalDecisionMessage(
  item: Pick<ApprovalRequestState, 'requestId' | 'turnId'>,
  decision: ApprovalDecision,
): WebviewToExtMessage {
  return { type: 'approval/decide', requestId: item.requestId, turnId: item.turnId, decision };
}

export function approvalStatusText(item: ApprovalRequestState, t: Labels): string {
  switch (item.status) {
    case 'pending': return t.approvalPending;
    case 'allow_once': return t.approvalAllowedOnce;
    case 'reject_once': return t.approvalRejected;
    case 'cancelled': return t.approvalCancelled;
    default: return t.approvalCancelled;
  }
}

export function approvalReasonText(reason: ApprovalCancelReason | undefined, t: Labels): string | null {
  switch (reason) {
    case undefined: return null;
    case 'cancelled': return t.approvalReasonCancelled;
    case 'turn_settled': return t.approvalReasonTurnSettled;
    case 'view_closed': return t.approvalReasonViewClosed;
    case 'disconnected': return t.approvalReasonDisconnected;
    case 'reset': return t.approvalReasonReset;
    case 'shutdown': return t.approvalReasonShutdown;
    case 'session_changed': return t.approvalReasonSessionChanged;
    default: return t.approvalReasonCancelled;
  }
}

/** Avoid splitting a surrogate pair when slicing from the start or end. */
export function sliceTailSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let slice = text.slice(text.length - maxChars);
  const first = slice.charCodeAt(0);
  if (first >= 0xd800 && first <= 0xdbff) slice = slice.slice(1);
  return slice;
}

export function sliceHeadSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let slice = text.slice(0, maxChars);
  const last = slice.charCodeAt(slice.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) slice = slice.slice(0, -1);
  return slice;
}

/**
 * Builds bounded draft text for manual paste fallback. Insertion never sends a
 * prompt: the user reviews the draft and explicitly presses Send afterwards.
 */
export function buildManualPasteDraft(
  currentText: string,
  pasted: string,
  maxTotalChars = MAX_DRAFT_TEXT_CHARS,
): { text: string; truncated: boolean } {
  const tailBounded = sliceTailSafe(pasted, MAX_MANUAL_PASTE_CHARS);
  const pasteTruncated = tailBounded.length !== pasted.length;
  if (!tailBounded.trim()) return { text: currentText, truncated: false };
  const separator = currentText.length === 0 || currentText.endsWith('\n') ? '' : '\n\n';
  const combined = currentText + separator + tailBounded;
  const bounded = sliceHeadSafe(combined, maxTotalChars);
  return { text: bounded, truncated: pasteTruncated || bounded !== combined };
}

/** Terminal chips carry command/exit metadata; selection chips carry line ranges. */
export function isTerminalChip(chip: ContextChip): boolean {
  return chip.kind === 'terminal' || chip.source === 'terminal' ||
    typeof chip.exitCode === 'number' || typeof chip.command === 'string';
}

export function chipSubject(chip: ContextChip, t: Labels): string {
  if (isTerminalChip(chip)) {
    const cmd = typeof chip.command === 'string' && chip.command.trim() ? chip.command.trim() : '';
    return cmd ? `${t.terminalChip}: ${cmd.slice(0, 120)}` : t.terminalChip;
  }
  if (chip.relativePath) {
    const start = chip.startLine ?? 1;
    const end = chip.endLine ?? start;
    return `${chip.relativePath}:${start}–${end}`;
  }
  return t.terminalChip;
}
