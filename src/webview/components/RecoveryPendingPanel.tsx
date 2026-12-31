import type { CheckpointReviewView } from '../../shared/messages';
import type { Labels } from '../i18n';
import { canRecoverFromCurrentDisk } from '../checkpoint';
import { primaryBtn } from './changeBarStyles';

export interface RecoveryPendingPanelProps {
  cp: CheckpointReviewView;
  t: Labels;
  busy: boolean;
  onRecover: () => void;
  titleId?: string;
  descriptionId?: string;
}

/**
 * Restart-discovered review with no sealed manifest. The host has not scanned the current
 * disk yet; generating a review is an explicit, host-confirmed action, never automatic.
 */
export function RecoveryPendingPanel({
  cp, t, busy, onRecover, titleId = 'cp-recovery-title', descriptionId = 'cp-recovery-description',
}: RecoveryPendingPanelProps) {
  return (
    <section
      aria-labelledby={titleId}
      className="min-w-0 space-y-1.5 rounded border border-vscode-warning bg-vscode-editorBg p-2 text-xs"
    >
      <h3 id={titleId} className="break-words text-xs font-semibold text-vscode-fg">{t.cpRecoveryPendingTitle}</h3>
      <p role="status" className="break-words text-vscode-warning">{t.cpRecoveryPendingUnknown}</p>
      <p className="break-words text-vscode-muted">{t.cpRecoveryPendingNotScanned}</p>
      <p id={descriptionId} className="break-words text-vscode-muted">{t.cpRecoveryPendingExplanation}</p>
      <p className="break-words text-vscode-muted">{t.cpRecoveryPendingConfirmHint}</p>
      <button
        type="button"
        className={`${primaryBtn} min-w-0 max-w-full whitespace-normal break-words text-left`}
        disabled={busy || !canRecoverFromCurrentDisk(cp)}
        aria-describedby={descriptionId}
        onClick={onRecover}
      >{t.cpRecoverFromDisk}</button>
    </section>
  );
}
