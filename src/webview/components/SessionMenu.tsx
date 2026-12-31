import type { EnvStatus, SessionState, WebviewToExtMessage } from '../../shared/messages';
import type { Labels } from '../i18n';
import { clearAcceptedSnapshotsIntent, clearHistoryIntent } from '../sessionIntents';
import { secondaryBtn } from './changeBarStyles';

export interface SessionMenuProps {
  t: Labels;
  post: (message: WebviewToExtMessage) => void;
  /** Host-confirmed gate for clearing local chat history; hidden while the host does not allow it. */
  canClearHistory: boolean;
  /** Host-confirmed gate for clearing accepted checkpoint snapshots; hidden when the host cannot clear. */
  canClearAcceptedSnapshots: boolean;
}

/** The menu exists only for a ready host that exposes at least one cleanup capability. */
export function sessionMenuVisible(
  env: EnvStatus,
  snapshot: Pick<SessionState, 'canClearHistory' | 'canClearAcceptedSnapshots'>,
): boolean {
  return env.state === 'ready' && (snapshot.canClearHistory || snapshot.canClearAcceptedSnapshots);
}

/**
 * Two independent cleanup entries. Both buttons only send strict intents; the extension-host modal
 * that explains exactly what is deleted is the sole confirmation. No local state is changed here.
 */
export function SessionMenu({ t, post, canClearHistory, canClearAcceptedSnapshots }: SessionMenuProps) {
  return (
    <details className="dsh-menu min-w-0 max-w-full text-xs" onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
    }} onKeyDown={event => {
      if (event.key === 'Escape') {
        event.currentTarget.open = false;
        event.currentTarget.querySelector('summary')?.focus();
      }
    }}>
      <summary
        aria-label={t.sessionMenu}
        title={t.sessionMenu}
        className="dsh-icon"
      >
        <span aria-hidden="true">•••</span>
      </summary>
      <div className="mt-1 flex min-w-0 max-w-full flex-wrap items-center gap-2 rounded border border-vscode-border bg-vscode-bg p-2">
        {canClearHistory && (
          <button type="button" className={secondaryBtn} onClick={() => post(clearHistoryIntent())}>{t.clearHistory}</button>
        )}
        {canClearAcceptedSnapshots && (
          <button type="button" className={secondaryBtn} onClick={() => post(clearAcceptedSnapshotsIntent())}>{t.clearAcceptedSnapshots}</button>
        )}
      </div>
    </details>
  );
}
