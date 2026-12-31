import type { ContextChip, WebviewToExtMessage } from "../../shared/messages";
import { chipSubject, isTerminalChip, secondaryButton } from "../approvals";
import type { Labels } from "../i18n";

export interface ContextChipCardProps {
  chip: ContextChip;
  draftEpoch: number;
  t: Labels;
  post: (message: WebviewToExtMessage) => void;
}

/** Previewable, removable draft attachment for selection and terminal chips. */
export function ContextChipCard({ chip, draftEpoch, t, post }: ContextChipCardProps) {
  const terminal = isTerminalChip(chip);
  const subject = chipSubject(chip, t);
  const hasExitCode = typeof chip.exitCode === "number" && Number.isFinite(chip.exitCode);
  const hasLines = typeof chip.startLine === "number";
  return (
    <div className="flex min-w-0 items-start gap-2">
      <details className="min-w-0 flex-1 rounded border border-vscode-border bg-vscode-editorBg">
        <summary className="cursor-pointer break-words p-1.5 text-xs text-vscode-fg">
          {terminal ? (
            <span className="inline-flex max-w-full flex-wrap items-center gap-x-2 gap-y-0.5">
              <span className="font-semibold">{t.terminalChip}</span>
              {chip.command && <code className="break-all font-mono text-vscode-muted">{chip.command}</code>}
              {hasExitCode && (
                <span className={chip.exitCode === 0 ? "text-vscode-muted" : "text-vscode-error"}>
                  {t.terminalExitCode}: {chip.exitCode}
                </span>
              )}
              {chip.truncated && <span className="text-vscode-warning">{t.terminalTruncated}</span>}
            </span>
          ) : (
            <span className="break-all">
              {hasLines ? subject : (chip.relativePath ?? subject)}{chip.languageId ? ` · ${chip.languageId}` : ""}
            </span>
          )}
        </summary>
        <div className="min-w-0 space-y-1 border-t border-vscode-border p-1.5 text-xs">
          {terminal && chip.command && <p className="break-all font-mono text-vscode-muted">{t.commandLabel}: {chip.command}</p>}
          {terminal && hasExitCode && <p className="text-vscode-muted">{t.terminalExitCode}: {chip.exitCode}</p>}
          <pre className="max-h-40 max-w-full overflow-auto whitespace-pre-wrap break-all rounded bg-vscode-bg p-2 font-mono text-xs text-vscode-fg">{chip.content}</pre>
        </div>
      </details>
      <button
        type="button"
        className={`${secondaryButton} shrink-0`}
        aria-label={`${t.remove}: ${subject.slice(0, 120)}`}
        onClick={() => post({ type: "draft/removeChip", id: chip.id, draftEpoch })}
      >×</button>
    </div>
  );
}
