import type { CheckpointReviewView } from '../../shared/messages';
import type { Labels } from '../i18n';
import {
  canEndReview,
  changeStatusLabel,
  isFileRestorable,
  restoreEffectText,
  reviewStateLabel,
  type ConfirmTarget,
} from '../checkpoint';
import { primaryBtn, secondaryBtn } from './changeBarStyles';

export interface ConfirmationPanelProps {
  target: ConfirmTarget;
  cp: CheckpointReviewView;
  t: Labels;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  titleId?: string;
}

/** Hook-free inline confirmation (no overlay). Escape cancels locally without posting. */
export function ConfirmationPanel({ target, cp, t, busy, onConfirm, onCancel, titleId = 'cp-confirm-title' }: ConfirmationPanelProps) {
  // No restore/clear confirmation may render while a pending restart review is unsealed.
  if (!canEndReview(cp)) return null;
  const fileForTarget = target.kind === 'revertFile' ? cp.changes.find(c => c.fileId === target.fileId) : undefined;
  const restoreTargets = target.kind === 'revertFile'
    ? (fileForTarget && isFileRestorable(fileForTarget) ? [fileForTarget] : [])
    : target.kind === 'revertTurn'
      ? cp.changes.filter(isFileRestorable)
      : [];
  const notRestored = target.kind === 'revertTurn'
    ? cp.changes.filter(c => !isFileRestorable(c))
    : [];
  const title = target.kind === 'revertFile'
    ? t.cpConfirmRevertFileTitle
    : target.kind === 'revertTurn'
      ? t.cpConfirmRevertTurnTitle
      : t.cpConfirmClearTitle;

  return (
    <div
      role="group"
      aria-labelledby={titleId}
      className="min-w-0 space-y-2 rounded border border-vscode-warning bg-vscode-bg p-2 text-xs"
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          onCancel();
        }
      }}
    >
      <p id={titleId} className="break-words font-semibold text-vscode-fg">{title}</p>

      {target.kind === 'clearTurn' ? (
        <p className="break-words text-vscode-fg">{t.cpClearWarning}</p>
      ) : (
        <>
          <ul className="space-y-1.5">
            {restoreTargets.map(file => (
              <li key={file.fileId} className="min-w-0 rounded border border-vscode-border p-1.5">
                <div className="break-all font-mono text-vscode-fg">{file.pathKey}</div>
                <div className="text-vscode-muted">{restoreEffectText(file.changeType, t)}</div>
                <div className="text-vscode-muted">{reviewStateLabel(file.reviewState, t)}</div>
              </li>
            ))}
          </ul>
          {notRestored.length > 0 && (
            <div className="min-w-0">
              <p className="text-vscode-muted">{t.cpNotRestoredInBatch}</p>
              <ul className="mt-0.5 space-y-0.5 text-vscode-muted">
                {notRestored.map(file => (
                  <li key={file.fileId} className="break-all">{file.pathKey} · {changeStatusLabel(file.status, t)}</li>
                ))}
              </ul>
            </div>
          )}
          <p className="text-vscode-muted">{t.cpConfirmNonAtomic}</p>
          <p className="text-vscode-muted">{t.cpConfirmNoSideEffects}</p>
          <p className="text-vscode-muted">{t.cpConfirmPreflight}</p>
          <p className="text-vscode-muted">{t.cpConfirmSourceInDialog}</p>
        </>
      )}

      <div className="flex flex-wrap gap-2">
        <button type="button" className={primaryBtn} disabled={busy} onClick={onConfirm}>{t.cpConfirmBtn}</button>
        <button type="button" className={secondaryBtn} onClick={onCancel}>{t.cpCancelBtn}</button>
      </div>
    </div>
  );
}
