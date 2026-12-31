import { useEffect, useId, useRef, useState } from 'react';
import type {
  CheckpointReviewView,
  TurnState,
  WebviewToExtMessage,
} from '../../shared/messages';
import type { Labels } from '../i18n';
import {
  acceptTurnMessage,
  canEndReview,
  canRevertTurn,
  changeBarLocalReducer,
  changeBarVisible,
  checkpointRecoveryState,
  confirmTargetForReview,
  createCheckpointOperationId,
  diffOpenMessage,
  executeConfirmedIntent,
  formatSignedLines,
  initialChangeBarLocalState,
  isCheckpointSettling,
  keepFileMessage,
  outcomeLabel,
  recoverTurnIntent,
  reviewFileMessage,
  revertTurnBlockerText,
  revertTurnBlockers,
  type ConfirmTarget,
} from '../checkpoint';
import { ConfirmationPanel } from './ConfirmationPanel';
import { FileChangeRow } from './FileChangeRow';
import { RecoveryPendingPanel } from './RecoveryPendingPanel';
import { RestoreResultPanel } from './RestoreResultPanel';
import { ScopeDetails } from './ScopeDetails';
import { badge, primaryBtn, secondaryBtn } from './changeBarStyles';

export { ConfirmationPanel, RecoveryPendingPanel, RestoreResultPanel };
export type { ConfirmationPanelProps } from './ConfirmationPanel';
export type { RecoveryPendingPanelProps } from './RecoveryPendingPanel';

export type Post = (message: WebviewToExtMessage) => void;

export interface ChangeBarProps {
  turnState: TurnState;
  checkpoint?: CheckpointReviewView;
  t: Labels;
  post: Post;
  /** SSR/state tests only; production omits this prop. */
  initialConfirmation?: ConfirmTarget | null;
}

function CheckpointReviewBar({
  cp,
  t,
  post,
  initialConfirmation = null,
}: {
  cp: CheckpointReviewView;
  t: Labels;
  post: Post;
  initialConfirmation?: ConfirmTarget | null;
}) {
  const titleId = useId();
  const confirmId = useId();
  const recoveryTitleId = useId();
  const recoveryDescriptionId = useId();
  const recovery = checkpointRecoveryState(cp);
  const settling = isCheckpointSettling(cp);
  const pendingRecovery = recovery === 'pending';
  const canEnd = canEndReview(cp);
  const [local, setLocal] = useState(() =>
    initialChangeBarLocalState(initialConfirmation, cp.turnId, cp.revision, recovery));
  const signature = `${cp.turnId}:${cp.revision}:${cp.busy}:${settling}:${recovery}`;
  const lastSignature = useRef(signature);

  useEffect(() => {
    if (lastSignature.current !== signature) {
      lastSignature.current = signature;
      setLocal(prev => changeBarLocalReducer(prev, { type: 'snapshot', turnId: cp.turnId, revision: cp.revision, busy: cp.busy }, cp));
    }
  }, [signature, cp]);

  useEffect(() => {
    if (!local.pendingOperationId) return;
    const timer = setTimeout(() => {
      setLocal(prev => prev.pendingOperationId ? { ...prev, pendingOperationId: null } : prev);
    }, 15000);
    return () => clearTimeout(timer);
  }, [local.pendingOperationId]);

  const locked = cp.busy || settling || local.pendingOperationId !== null;
  const blockers = revertTurnBlockers(cp);
  const confirmTarget = confirmTargetForReview(local, cp);

  const runMutation = (build: (operationId: string) => WebviewToExtMessage | null) => {
    if (locked) return;
    const operationId = createCheckpointOperationId();
    const message = build(operationId);
    if (!message) return;
    post(message);
    setLocal(prev => changeBarLocalReducer(prev, { type: 'posted', operationId }, cp));
  };

  const openConfirm = (target: ConfirmTarget) => {
    setLocal(prev => changeBarLocalReducer(prev, { type: 'openConfirm', target }, cp));
  };

  const recoverCurrent = () => {
    if (locked) return;
    const operationId = createCheckpointOperationId();
    const message = recoverTurnIntent(cp, operationId);
    if (!message) return;
    post(message);
    setLocal(prev => changeBarLocalReducer(prev, { type: 'posted', operationId }, cp));
  };

  const confirmCurrent = () => {
    const currentTarget = confirmTargetForReview(local, cp);
    if (!currentTarget || locked) return;
    const operationId = createCheckpointOperationId();
    if (executeConfirmedIntent(currentTarget, cp, operationId, post)) {
      setLocal(prev => changeBarLocalReducer(prev, { type: 'posted', operationId }, cp));
    }
  };

  return (
    <section
      aria-labelledby={titleId}
      className="dsh-review flex max-h-[45%] min-h-0 w-full min-w-0 flex-col border-t border-vscode-border bg-vscode-bg text-vscode-fg"
    >
      <div className="min-w-0 space-y-1 border-b border-vscode-border px-2.5 py-2">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <h2 id={titleId} className="text-xs font-semibold text-vscode-fg">{t.cpTitle}</h2>
            {recovery === 'generated' && <span className={badge}>{t.cpRecoveryGeneratedBadge}</span>}
          </div>
          <span className={badge}>{t.cpOutcomeLabel}: {outcomeLabel(pendingRecovery ? 'interrupted' : cp.outcome, t)}</span>
        </div>
        {!pendingRecovery && (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <span className="font-semibold text-vscode-fg">A {cp.summary.added} · M {cp.summary.modified} · D {cp.summary.deleted}</span>
            <span className="font-mono text-vscode-muted">
              {formatSignedLines(cp.addedLines, '+')} / {formatSignedLines(cp.removedLines, '−')}
            </span>
            {cp.lineStatsPartial && <span className="text-vscode-warning">({t.cpPartialShort})</span>}
          </div>
        )}
      </div>

      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2.5">
        {!pendingRecovery && !cp.reconciled && <p role="alert" className="break-words text-xs text-vscode-error">{t.cpNotReconciled}</p>}
        {cp.error && <p role="alert" className="break-words text-xs text-vscode-error">{cp.error}</p>}
        {!pendingRecovery && <p role="status" className="break-words text-xs text-vscode-muted">{t.cpReviewOpenHint}</p>}
        {(cp.busy || local.pendingOperationId) && <p role="status" className="text-xs text-vscode-warning">{t.cpBusy}</p>}
        {settling && (
          <p role="status" aria-live="polite" className="break-words text-xs text-vscode-warning">{t.cpSettling}</p>
        )}
        {recovery === 'generated' && (
          <p role="note" className="break-words text-xs text-vscode-muted">{t.cpRecoveryGeneratedExplanation}</p>
        )}
        {pendingRecovery && (
          <RecoveryPendingPanel
            cp={cp}
            t={t}
            busy={locked}
            onRecover={recoverCurrent}
            titleId={recoveryTitleId}
            descriptionId={recoveryDescriptionId}
          />
        )}

        <ScopeDetails cp={cp} t={t} />

        {!pendingRecovery && cp.changes.length > 0 && (
          <ul className="space-y-1.5">
            {cp.changes.map(file => (
              <FileChangeRow
                key={file.fileId}
                cp={cp}
                file={file}
                t={t}
                locked={locked}
                onRevertFile={fileId => openConfirm({ kind: 'revertFile', fileId })}
                onDiff={fileId => {
                  const message = diffOpenMessage(cp, fileId);
                  if (message) post(message);
                }}
                onReviewSource={fileId => runMutation(opId => reviewFileMessage(cp, fileId, opId))}
                onKeepFile={fileId => runMutation(opId => keepFileMessage(cp, fileId, opId))}
              />
            ))}
          </ul>
        )}

        {!pendingRecovery && blockers.length > 0 && (
          <ul className="space-y-0.5 text-xs text-vscode-muted">
            {blockers.map(b => <li key={b} className="break-words">{revertTurnBlockerText(b, t)}</li>)}
          </ul>
        )}

        {canEnd && (
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              className={primaryBtn}
              disabled={locked}
              onClick={() => runMutation(opId => acceptTurnMessage(cp, opId))}
            >{t.cpAccept}</button>
            {!pendingRecovery && (
              <button
                type="button"
                className={secondaryBtn}
                disabled={locked || !canRevertTurn(cp)}
                onClick={() => openConfirm({ kind: 'revertTurn' })}
              >{t.cpRevertTurn}</button>
            )}
            <button
              type="button"
              className={secondaryBtn}
              disabled={locked}
              onClick={() => openConfirm({ kind: 'clearTurn' })}
            >{t.cpClearTurn}</button>
          </div>
        )}

        {canEnd && confirmTarget && (
          <ConfirmationPanel
            target={confirmTarget}
            cp={cp}
            t={t}
            busy={locked}
            titleId={confirmId}
            onConfirm={confirmCurrent}
            onCancel={() => setLocal(prev => changeBarLocalReducer(prev, { type: 'cancelConfirm' }, cp))}
          />
        )}

        {!pendingRecovery && cp.lastResult && <RestoreResultPanel result={cp.lastResult} t={t} />}
      </div>
    </section>
  );
}

/**
 * P3 ChangeBar. Renders only in preparing/settling/review; driven entirely by host
 * snapshots so the sidebar WebviewView and editor WebviewPanel stay synchronized.
 */
export function ChangeBar({ turnState, checkpoint, t, post, initialConfirmation = null }: ChangeBarProps) {
  if (!changeBarVisible(turnState)) return null;
  if (turnState === 'preparing') {
    return (
      <section aria-label={t.preparingBaseline} className="min-w-0 shrink-0 border-t border-vscode-border bg-vscode-bg px-3 py-2 text-xs text-vscode-fg">
        <p role="status" className="break-words">{t.preparingBaseline}</p>
        <p className="mt-1 break-words text-vscode-muted">{t.preparingScopeNote}</p>
      </section>
    );
  }
  if (turnState === 'settling') {
    return (
      <section aria-label={t.settlingChanges} className="min-w-0 shrink-0 border-t border-vscode-border bg-vscode-bg px-3 py-2 text-xs text-vscode-fg">
        <p role="status" className="break-words">{t.settlingChanges}</p>
      </section>
    );
  }
  if (!checkpoint) return null;
  return <CheckpointReviewBar cp={checkpoint} t={t} post={post} initialConfirmation={initialConfirmation} />;
}
