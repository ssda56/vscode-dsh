import { useState } from "react";
import type { WebviewToExtMessage } from "../../shared/messages";
import { buildManualPasteDraft, secondaryButton } from "../approvals";
import type { Labels } from "../i18n";
import { addTerminalFailureIntent } from "../vscodeApi";

type Post = (message: WebviewToExtMessage) => void;

export interface ManualPasteBoxProps {
  currentText: string;
  t: Labels;
  insertDraft: (nextText: string) => void;
  draftEpoch?: number;
  post?: Post;
}

/**
 * Explicit button attaching the host's latest terminal failure to the draft.
 * Posts only the strict { type, draftEpoch } intent and never auto-sends a prompt.
 */
export function AddTerminalFailureButton({ draftEpoch, t, post }: {
  draftEpoch: number;
  t: Pick<Labels, "terminalAttachLatest">;
  post: Post;
}) {
  return (
    <button type="button" className={secondaryButton} onClick={() => post(addTerminalFailureIntent(draftEpoch))}>
      {t.terminalAttachLatest}
    </button>
  );
}

/**
 * Manual paste fallback when terminal integration is unavailable. Pasted text
 * only enters the draft after an explicit click and is never auto-submitted.
 */
export function ManualPasteBox({ currentText, t, insertDraft, draftEpoch, post }: ManualPasteBoxProps) {
  const [pasteText, setPasteText] = useState("");
  const trimmedEmpty = pasteText.trim().length === 0;
  const preview = trimmedEmpty ? null : buildManualPasteDraft(currentText, pasteText);

  const insert = () => {
    if (trimmedEmpty) return;
    const built = buildManualPasteDraft(currentText, pasteText);
    if (built.text === currentText) return;
    insertDraft(built.text);
    setPasteText("");
  };

  return (
    <details className="rounded border border-vscode-border p-2 text-xs">
      <summary className="cursor-pointer text-vscode-muted">{t.manualTerminal}</summary>
      <div className="mt-2 min-w-0 space-y-2">
        <p className="text-vscode-muted">{t.manualTerminalHint}</p>
        <textarea
          className="max-h-40 w-full resize-y rounded border border-vscode-inputBorder bg-vscode-inputBg p-2 text-vscode-inputFg"
          aria-label={t.manualTerminal}
          placeholder={t.manualTerminalPlaceholder}
          rows={2}
          maxLength={131072}
          value={pasteText}
          onChange={event => setPasteText(event.target.value)}
        />
        {preview?.truncated && <p className="text-vscode-warning">{t.manualTerminalTruncatedNotice}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={secondaryButton} disabled={trimmedEmpty} onClick={insert}>
            {t.manualTerminalAdd}
          </button>
          {draftEpoch !== undefined && post && (
            <AddTerminalFailureButton draftEpoch={draftEpoch} t={t} post={post} />
          )}
        </div>
      </div>
    </details>
  );
}
