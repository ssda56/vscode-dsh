import { useEffect, useRef, useState } from 'react';
import type { EnvStatus, Locale, SessionLifecycle, SessionListEntry, SessionListState, WebviewToExtMessage } from '../../shared/messages';
import type { Labels } from '../i18n';
import { createClientId } from '../clientId';
import { sessionListIdentity, switcherCapable } from './SessionSwitcher';
import { sessionListIntent, sessionSwitchIntent } from '../sessionIntents';
import { Icon } from './ChatControls';

export interface SessionDrawerProps {
  t: Labels;
  post: (message: WebviewToExtMessage) => void;
  locale: Locale;
  env: EnvStatus;
  sessionList: SessionListState;
  sessionState: SessionLifecycle;
  connectionId: string | null;
  currentSessionId?: string;
  currentTitle?: string;
  currentPinned?: boolean;
  canSwitch: boolean;
  onClose: () => void;
}

function dayBucket(updatedAt: string | undefined, now: Date): 'today' | 'yesterday' | 'earlier' {
  if (!updatedAt) return 'earlier';
  const date = new Date(updatedAt);
  if (Number.isNaN(date.getTime())) return 'earlier';
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const day = new Date(date);
  day.setHours(0, 0, 0, 0);
  const days = Math.round((start.getTime() - day.getTime()) / 86_400_000);
  return days <= 0 ? 'today' : days === 1 ? 'yesterday' : 'earlier';
}

function displayTitle(entry: SessionListEntry, t: Labels): string {
  const title = typeof entry.title === 'string' ? entry.title.trim() : '';
  return title || (entry.sessionId.length > 8 ? entry.sessionId.slice(0, 8) + '…' : entry.sessionId) || t.sessionCurrent;
}

function formatTime(entry: SessionListEntry, locale: Locale): string | undefined {
  if (!entry.updatedAt) return undefined;
  const date = new Date(entry.updatedAt);
  if (Number.isNaN(date.getTime())) return undefined;
  try {
    return new Intl.DateTimeFormat(locale === 'zh-CN' ? 'zh-CN' : 'en', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
  } catch { return date.toISOString(); }
}

/** Host-owned session list with local-only search, grouping, pin and rename controls. */
export function SessionDrawer({ t, post, locale, env, sessionList, sessionState, connectionId, currentSessionId,
  currentTitle, currentPinned, canSwitch, onClose }: SessionDrawerProps) {
  const [query, setQuery] = useState('');
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const requested = useRef<string | undefined>(undefined);
  const identity = sessionListIdentity({ env, sessionState, connectionId, currentSessionId });
  useEffect(() => {
    if (identity === undefined) { requested.current = undefined; return; }
    if (requested.current === identity) return;
    requested.current = identity;
    post(sessionListIntent());
  }, [identity, post]);
  useEffect(() => { search.current?.focus(); }, []);

  if (!switcherCapable(env)) return null;
  const currentEntry = currentSessionId ? sessionList.items.find(entry => entry.sessionId === currentSessionId) : undefined;
  const effectiveCurrent: SessionListEntry | undefined = currentSessionId ? {
    ...(currentEntry ?? { sessionId: currentSessionId, cwd: '' }),
    ...(currentTitle !== undefined ? { title: currentTitle } : {}),
    ...(currentPinned !== undefined ? { pinned: currentPinned } : currentEntry?.pinned !== undefined ? { pinned: currentEntry.pinned } : {}),
  } : undefined;
  const allEntries: SessionListEntry[] = [
    ...(effectiveCurrent ? [effectiveCurrent] : []),
    ...sessionList.items.filter(entry => entry.sessionId !== currentSessionId),
  ];
  const terms = query.toLowerCase().trim().split(/s+/).filter(Boolean);
  const visible = allEntries.filter(entry => {
    const searchable = [displayTitle(entry, t), entry.sessionId, entry.cwd].join(' ').toLowerCase();
    return terms.every(term => searchable.includes(term));
  });
  const now = new Date();
  const groups: Array<{ key: string; label: string; items: SessionListEntry[] }> = [
    { key: 'pinned', label: t.sessionPinnedGroup, items: visible.filter(entry => entry.pinned) },
    { key: 'today', label: t.sessionToday, items: visible.filter(entry => !entry.pinned && dayBucket(entry.updatedAt, now) === 'today') },
    { key: 'yesterday', label: t.sessionYesterday, items: visible.filter(entry => !entry.pinned && dayBucket(entry.updatedAt, now) === 'yesterday') },
    { key: 'earlier', label: t.sessionEarlier, items: visible.filter(entry => !entry.pinned && dayBucket(entry.updatedAt, now) === 'earlier') },
  ].filter(group => group.items.length > 0);
  const loading = sessionList.status === 'loading';
  const switchingDisabled = !canSwitch || loading || sessionState !== 'ready';
  const errorText = sessionList.message && sessionList.message.trim().length > 0 ? sessionList.message : t.sessionListError;
  const saveRename = () => {
    if (!renaming) return;
    const title = renaming.title.trim();
    post({ type: 'session/rename', operationId: createClientId(), sessionId: renaming.id, title });
    setRenaming(null);
  };
  return (
    <div className="dsh-drawer" role="dialog" aria-modal="true" aria-label={t.sessionsTitle} onKeyDown={event => {
      if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.stopPropagation(); onClose(); }
    }}>
      <div className="dsh-drawer-head">
        <strong>{t.sessionsTitle}</strong>
        <button type="button" className="dsh-icon" aria-label={t.sessionsClose} title={t.sessionsClose} onClick={onClose}><Icon name="close" /></button>
      </div>
      <div className="dsh-drawer-actions">
        <button type="button" className="dsh-new-session" disabled={!canSwitch || loading || sessionState !== 'ready'}
          onClick={() => post({ type: 'session/new', operationId: createClientId() })}>+ {t.newSession}</button>
        <span className="dsh-drawer-hint">{t.sessionDrawerHint}</span>
      </div>
      <label className="dsh-session-search">
        <Icon name="search" />
        <input ref={search} value={query} onChange={event => setQuery(event.target.value)} placeholder={t.sessionSearchPlaceholder}
          aria-label={t.sessionSearchPlaceholder} spellCheck={false} />
      </label>
      <div className="dsh-session-scroll">
        {sessionList.status === 'loading' && sessionList.items.length === 0 && <p role="status">{t.sessionListLoading}</p>}
        {sessionList.status === 'error' && <div className="dsh-session-error"><p role="alert">{errorText}</p>
          <button type="button" onClick={() => post(sessionListIntent())}>{t.sessionListRetry}</button></div>}
        {sessionList.status === 'ready' && visible.length === 0 && <p>{query.trim() ? t.sessionSearchEmpty : t.sessionListEmpty}</p>}
        {groups.map(group => <section key={group.key} aria-label={group.label} className="dsh-session-group">
          <h3>{group.label}</h3>
          <ul>
            {group.items.map(entry => {
              const isCurrent = entry.sessionId === currentSessionId;
              const title = displayTitle(entry, t);
              const isRenaming = renaming?.id === entry.sessionId;
              const time = formatTime(entry, locale);
              return <li key={entry.sessionId} className={isCurrent ? 'dsh-session-item is-current' : 'dsh-session-item'}>
                <div className="dsh-session-row">
                  <button type="button" className="dsh-session-open" disabled={isCurrent || switchingDisabled}
                    aria-current={isCurrent ? 'true' : undefined} title={title}
                    onClick={() => { if (!isCurrent) post(sessionSwitchIntent(entry.sessionId)); }}>
                    <span className="dsh-session-title">{title}{isCurrent && <span className="dsh-session-badge">{t.sessionCurrent}</span>}</span>
                    <small>{time ?? entry.cwd ?? entry.sessionId}</small>
                  </button>
                  <button type="button" className="dsh-icon" aria-label={(entry.pinned ? t.sessionUnpin : t.sessionPin) + ': ' + title}
                    title={entry.pinned ? t.sessionUnpin : t.sessionPin} aria-pressed={entry.pinned === true}
                    onClick={() => post({ type: 'session/pin', operationId: createClientId(), sessionId: entry.sessionId, pinned: entry.pinned !== true })}>
                    <Icon name="pin" />
                  </button>
                  <button type="button" className="dsh-icon" aria-label={t.sessionRename + ': ' + title} title={t.sessionRename}
                    onClick={() => setRenaming({ id: entry.sessionId, title: entry.title ?? '' })}><Icon name="edit" /></button>
                </div>
                {isRenaming && <form className="dsh-session-rename" onSubmit={event => { event.preventDefault(); saveRename(); }}>
                  <input autoFocus value={renaming.title} maxLength={200} aria-label={t.sessionRename}
                    placeholder={t.sessionRenamePlaceholder} onChange={event => setRenaming({ id: entry.sessionId, title: event.target.value })}
                    onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setRenaming(null); } }} />
                  <button type="submit" className="dsh-link">{t.sessionRenameSave}</button>
                  <button type="button" className="dsh-link" onClick={() => setRenaming(null)}>{t.sessionRenameCancel}</button>
                </form>}
              </li>;
            })}
          </ul>
        </section>)}
        {sessionList.nextCursor !== undefined && <button type="button" className="dsh-load-more" disabled={loading}
          onClick={() => post(sessionListIntent(sessionList.nextCursor))}>{t.sessionListLoadMore}</button>}
      </div>
    </div>
  );
}
