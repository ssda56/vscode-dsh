import type { CheckpointChangeView, CheckpointReviewView } from '../../shared/messages';
import type { Labels } from '../i18n';
import {
  canRevertFile,
  changeReasonText,
  changeStatusLabel,
  changeTypeBadge,
  changeTypeLabel,
  formatSignedLines,
  isFileRestorable,
  reviewStateLabel,
} from '../checkpoint';
import { badge, secondaryBtn } from './changeBarStyles';

export function FileChangeRow({
  cp,
  file,
  t,
  locked,
  onRevertFile,
  onDiff,
  onReviewSource,
  onKeepFile,
}: {
  cp: CheckpointReviewView;
  file: CheckpointChangeView;
  t: Labels;
  locked: boolean;
  onRevertFile: (fileId: string) => void;
  onDiff: (fileId: string) => void;
  onReviewSource: (fileId: string) => void;
  onKeepFile: (fileId: string) => void;
}) {
  const reasonText = changeReasonText(file.reason, t);
  const restorable = canRevertFile(cp, file);
  return (
    <li className="min-w-0 space-y-1.5 rounded border border-vscode-border bg-vscode-editorBg p-2">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
        <span className={`${badge} font-mono text-vscode-fg`} aria-hidden="true">{changeTypeBadge(file.changeType)}</span>
        <span className="sr-only">{changeTypeLabel(file.changeType, t)}</span>
        <span className="min-w-0 break-all font-mono text-vscode-fg">{file.pathKey}</span>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        <span className="font-mono text-vscode-muted">{formatSignedLines(file.addedLines, '+')} / {formatSignedLines(file.removedLines, '−')}</span>
        <span className={badge}>{changeStatusLabel(file.status, t)}</span>
        <span className={badge}>{reviewStateLabel(file.reviewState, t)}</span>
      </div>
      {reasonText && <p className="break-words text-xs text-vscode-warning">{t.cpReasonGeneric}: {reasonText}</p>}
      <div className="flex flex-wrap gap-1.5">
        <button
          type="button"
          className={secondaryBtn}
          aria-label={`${t.cpViewDiff}: ${file.pathKey}`}
          onClick={() => onDiff(file.fileId)}
        >{t.cpViewDiff}</button>
        {isFileRestorable(file) && (
          <button
            type="button"
            className={secondaryBtn}
            disabled={locked || !restorable}
            aria-label={`${t.cpRevertFile}: ${file.pathKey}`}
            onClick={() => onRevertFile(file.fileId)}
          >{t.cpRevertFile}</button>
        )}
        {file.reviewState !== 'acknowledged' && (
          <button
            type="button"
            className={secondaryBtn}
            disabled={locked}
            aria-label={`${t.cpReviewSource}: ${file.pathKey}`}
            onClick={() => onReviewSource(file.fileId)}
          >{t.cpReviewSource}</button>
        )}
        {file.reviewState !== 'kept' && (
          <button
            type="button"
            className={secondaryBtn}
            disabled={locked}
            aria-label={`${t.cpKeepFile}: ${file.pathKey}`}
            onClick={() => onKeepFile(file.fileId)}
          >{t.cpKeepFile}</button>
        )}
      </div>
    </li>
  );
}
