import { useEffect, useRef } from 'react';
import type { EnvStatus, Locale, SessionLifecycle, SessionListState, WebviewToExtMessage } from '../../shared/messages';
import type { Labels } from '../i18n';
import { sessionListIntent, sessionSwitchIntent } from '../sessionIntents';
import { secondaryBtn } from './changeBarStyles';

export type Post = (message: WebviewToExtMessage) => void;

export interface SessionSwitcherProps {
  t: Labels;
  post: Post;
  locale: Locale;
  env: EnvStatus;
  sessionList: SessionListState;
  sessionState: SessionLifecycle;
  connectionId: string | null;
  currentSessionId?: string;
  canSwitch: boolean;
}

/** H5 capability gate: the switcher exists only while list, resume and close are all available. */
export function switcherCapable(env: EnvStatus): boolean {
  return env.state === 'ready' && env.capabilities.list && env.capabilities.resume && env.capabilities.close;
}

/**
 * One automatic page-1 list load per ready connection/session pair. Switching or creating a session
 * changes the identity, so the next ready projection refreshes the list without touching session state.
 */
export function sessionListIdentity(
  input: Pick<SessionSwitcherProps, 'env' | 'sessionState' | 'connectionId' | 'currentSessionId'>,
): string | undefined {
  if (!switcherCapable(input.env)) return undefined;
  if (input.sessionState !== 'ready' || typeof input.currentSessionId !== 'string' || input.currentSessionId.length === 0) {
    return undefined;
  }
  return `${input.connectionId ?? ''}\u0000${input.currentSessionId}`;
}

/** Display-only short id fallback; session ids are opaque and never parsed. */
export function shortSessionId(sessionId: string): string {
  return sessionId.length > 8 ? `${sessionId.slice(0, 8)}…` : sessionId;
}

export function formatSessionTime(updatedAt: string | undefined, locale: Locale): string | undefined {
  if (typeof updatedAt !== 'string' || updatedAt.length === 0) return undefined;
  const date = new Date(updatedAt);
  if (Number.isNaN(date.getTime())) return undefined;
  try {
    return new Intl.DateTimeFormat(locale === 'zh-CN' ? 'zh-CN' : 'en', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
  } catch {
    return date.toISOString();
  }
}

function sessionLabel(entry: SessionListState['items'][number]): string {
  const title = typeof entry.title === 'string' ? entry.title.trim() : '';
  return title.length > 0 ? title : shortSessionId(entry.sessionId);
}

/** Pure view; exported so tests can inspect control props without a DOM. */
export function SessionSwitcherView({ t, post, locale, env, sessionList, currentSessionId, canSwitch }: SessionSwitcherProps) {
  if (!switcherCapable(env)) return null;
  const others = sessionList.items.filter(entry => entry.sessionId !== currentSessionId);
  const loading = sessionList.status === 'loading';
  const disabled = !canSwitch || loading;
  const errorText = sessionList.message && sessionList.message.trim().length > 0 ? sessionList.message : t.sessionListError;
  return (
    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1 text-xs text-vscode-muted">
      <label className="flex min-w-0 max-w-full flex-wrap items-center gap-1">
        <span className="min-w-0 break-words">{t.sessionSwitchLabel}</span>
        <select
          aria-label={t.sessionSwitchLabel}
          className="min-w-0 max-w-full rounded border border-vscode-inputBorder bg-vscode-inputBg px-1 py-1 text-vscode-inputFg"
          value=""
          disabled={disabled}
          title={!canSwitch && !loading ? t.sessionSwitchUnavailable : undefined}
          onChange={event => {
            const target = event.target.value;
            event.currentTarget.value = '';
            if (target.length === 0 || target === currentSessionId) return;
            post(sessionSwitchIntent(target));
          }}
        >
          <option value="">{loading ? t.sessionListLoading : t.sessionSwitcherPlaceholder}</option>
          {others.map(entry => {
            const time = formatSessionTime(entry.updatedAt, locale);
            return (
              <option key={entry.sessionId} value={entry.sessionId} title={entry.cwd}>
                {sessionLabel(entry)}{time ? ` · ${time}` : ''}
              </option>
            );
          })}
        </select>
      </label>
      {sessionList.status === 'error' && <span role="alert" className="min-w-0 break-words text-vscode-error">{errorText}</span>}
      {sessionList.status === 'error' && (
        <button type="button" className={secondaryBtn} onClick={() => post(sessionListIntent())}>{t.sessionListRetry}</button>
      )}
      {sessionList.nextCursor !== undefined && (
        <button
          type="button"
          className={secondaryBtn}
          disabled={loading}
          onClick={() => post(sessionListIntent(sessionList.nextCursor))}
        >
          {t.sessionListLoadMore}
        </button>
      )}
      {sessionList.status === 'ready' && others.length === 0 && (
        <span className="min-w-0 break-words">{t.sessionListEmpty}</span>
      )}
    </div>
  );
}

/** Loads the first list page once per ready session identity; all switching stays host-owned. */
export function SessionSwitcher(props: SessionSwitcherProps) {
  const identity = sessionListIdentity(props);
  const requested = useRef<string | undefined>(undefined);
  const { post } = props;
  useEffect(() => {
    if (identity === undefined) { requested.current = undefined; return; }
    if (requested.current === identity) return;
    requested.current = identity;
    post(sessionListIntent());
  }, [identity, post]);
  return <SessionSwitcherView {...props} />;
}
