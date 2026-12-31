import { useId, useState } from "react";
import type { ApprovalDecision, ApprovalRequestState, WebviewToExtMessage } from "../../shared/messages";
import { hasReliableApprovalSummary } from "../../shared/messages";
import {
  approvalDecisionMessage, approvalReasonText, approvalStatusText,
  offeredApprovalDecisions, primaryButton, secondaryButton,
} from "../approvals";
import type { Labels } from "../i18n";

export interface ApprovalCardProps {
  item: ApprovalRequestState;
  t: Labels;
  post: (message: WebviewToExtMessage) => void;
}

/**
 * Renders a single host-issued approval request from state.approvals.
 * - Only status === "pending" renders buttons, and only for offered options.
 * - Never focuses Allow by default; buttons are native keyboard-accessible.
 * - Buttons disappear once a snapshot settles status, showing the status instead.
 */
export function ApprovalCard({ item, t, post }: ApprovalCardProps) {
  const baseId = useId();
  const titleId = `${baseId}-title`;
  const descId = `${baseId}-desc`;
  const [deciding, setDeciding] = useState<ApprovalDecision | null>(null);
  const settled = item.status !== "pending";
  const summaryOk = hasReliableApprovalSummary(item.tool, item.toolCallId);
  const decisions = offeredApprovalDecisions(item);
  const tool = item.tool;
  const paths = Array.isArray(tool?.paths) ? tool.paths.filter(p => typeof p === "string" && p.trim().length > 0) : [];
  const command = typeof tool?.command === "string" && tool.command.trim() ? tool.command : null;
  const heading = tool?.title || tool?.name || command || (paths[0] ?? null) || t.approvalPending;
  const reasonText = settled ? approvalReasonText(item.reason, t) : null;
  const statusClass = item.status === "pending" ? "text-vscode-warning" : item.status === "allow_once" ? "text-vscode-success" : item.status === "reject_once" ? "text-vscode-error" : "text-vscode-muted";

  const decide = (decision: ApprovalDecision) => {
    if (settled || deciding || !decisions.includes(decision)) return;
    setDeciding(decision);
    post(approvalDecisionMessage(item, decision));
  };

  return (
    <section
      aria-labelledby={titleId}
      aria-describedby={descId}
      className={`min-w-0 rounded border p-2.5 ${item.status === "pending" ? "border-vscode-warning bg-vscode-editorBg" : "border-vscode-border bg-vscode-bg opacity-90"}`}
    >
      <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-1">
        <h3 id={titleId} className="min-w-0 break-words text-xs font-semibold text-vscode-fg">
          {heading}
        </h3>
        <span className={`shrink-0 text-xs ${statusClass}`}>
          {approvalStatusText(item, t)}
        </span>
      </div>

      <div id={descId} className="mt-1.5 min-w-0 space-y-1 text-xs">
        {command && (
          <div className="min-w-0">
            <span className="text-vscode-muted">{t.commandLabel}</span>
            <pre className="mt-0.5 max-h-32 overflow-auto whitespace-pre-wrap break-all rounded bg-vscode-bg p-1.5 font-mono text-xs text-vscode-fg">{command}</pre>
          </div>
        )}
        {paths.length > 0 && (
          <div className="min-w-0">
            <span className="text-vscode-muted">{t.pathsLabel}</span>
            <ul className="mt-0.5 space-y-0.5">
              {paths.map((path, index) => <li key={`${path}-${index}`} className="break-all font-mono text-vscode-fg">{path}</li>)}
            </ul>
          </div>
        )}
        {tool?.sandboxPermissions && <p className="break-words text-vscode-muted">{t.sandboxLabel}: {tool.sandboxPermissions}</p>}
        {tool?.justification && <p className="break-words text-vscode-muted">{tool.justification}</p>}
      </div>

      {!settled && !summaryOk && (
        <p className="mt-2 break-words text-xs text-vscode-error">{t.approvalMissingSummary}</p>
      )}

      {settled ? (
        <p role="status" className="mt-2 text-xs text-vscode-muted">
          {approvalStatusText(item, t)}{reasonText ? ` · ${reasonText}` : ""}
        </p>
      ) : (
        <div className="mt-2.5 space-y-1.5">
          <div className="flex flex-wrap gap-2">
            {decisions.includes("allow_once") && (
              <button
                type="button"
                className={primaryButton}
                disabled={deciding !== null}
                aria-label={`${t.approvalAllowOnce}: ${heading.slice(0, 120)}`}
                onClick={() => decide("allow_once")}
              >{t.approvalAllowOnce}</button>
            )}
            {decisions.includes("reject_once") && (
              <button
                type="button"
                className={secondaryButton}
                disabled={deciding !== null}
                aria-label={`${t.approvalRejectOnce}: ${heading.slice(0, 120)}`}
                onClick={() => decide("reject_once")}
              >{t.approvalRejectOnce}</button>
            )}
          </div>
          {deciding && <p role="status" className="text-xs text-vscode-muted">{t.approvalDeciding}</p>}
        </div>
      )}
    </section>
  );
}
