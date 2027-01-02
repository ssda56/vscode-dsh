import { memo, useCallback, useEffect, useMemo, useRef, useState, type UIEvent } from 'react';
import type { ExtToWebviewMessage, SessionItem, SessionState, WebviewToExtMessage } from '../shared/messages';
import { ChatMessage } from './components/ChatMessage';
import { ChatActivityGroup, groupChatItems } from './components/ActivityGroup';
import { ChatWelcome, Icon, IconButton } from './components/ChatControls';
import { ApprovalCard } from './components/ApprovalCard';
import { ChangeBar } from './components/ChangeBar';
import { ChatComposer } from './components/ChatComposer';
import { labels, type Labels } from './i18n';
import { getVsCodeApi } from './vscodeApi';
import { footerPolicy } from './checkpoint';
import { createClientId } from './clientId';
import { historyNoticeKey, type HistoryNoticeKey } from './historyNotice';
import { SessionMenu, sessionMenuVisible } from './components/SessionMenu';
import { SessionDrawer } from './components/SessionDrawer';
import { Timeline } from './components/Timeline';
import { switcherCapable } from './components/SessionSwitcher';
import { modelResult, rememberModel, type PendingModel } from './modelCatalog';

const primary = 'rounded bg-vscode-btnBg px-3 py-1.5 text-vscode-btnFg hover:bg-vscode-btnHover disabled:hover:bg-vscode-btnBg';
const secondary = 'rounded bg-vscode-btnSecBg px-2 py-1 text-xs text-vscode-btnSecFg hover:opacity-90';
type ChatTab = 'chat' | 'trace' | 'changes';
type Post = (message: WebviewToExtMessage) => void;

/** Keep local edits until the host acknowledges them or replaces the draft epoch. */
function useHostDraft(initialSnapshot?: SessionState) {
  const api = getVsCodeApi();
  const [snapshot, setSnapshot] = useState<SessionState | undefined>(initialSnapshot);
  const [text, setText] = useState(initialSnapshot?.draft.text ?? '');
  const latest = useRef(-1);
  const pending = useRef<string>();
  const pendingModel = useRef<PendingModel>();
  const clientId = useRef<string>();
  const sequence = useRef(0);
  const epoch = useRef<number>();
  if (!clientId.current) clientId.current = createClientId();

  useEffect(() => {
    const receive = ({ data }: MessageEvent<ExtToWebviewMessage>) => {
      if (data?.type !== 'state/snapshot' || !data.state || data.state.version < latest.current) return;
      const epochChanged = epoch.current !== data.state.draftEpoch;
      epoch.current = data.state.draftEpoch;
      latest.current = data.state.version;
      document.documentElement.lang = data.state.locale;
      if (pendingModel.current) {
        const result = modelResult(pendingModel.current, data);
        const { value } = pendingModel.current.intent;
        if (result === 'confirmed' && typeof value === 'string') void rememberModel(value);
        if (result !== 'wait') pendingModel.current = undefined;
      }
      setSnapshot(data.state);
      if (epochChanged || data.editId === pending.current) pending.current = undefined;
      if (!pending.current) setText(data.state.draft.text);
    };
    window.addEventListener('message', receive);
    api.postMessage({ type: 'webview/ready' });
    return () => window.removeEventListener('message', receive);
  }, [api]);

  const post = useCallback<Post>(message => api.postMessage(message), [api]);
  const updateDraft = useCallback((nextText: string, draftEpoch: number) => {
    const editId = createClientId();
    pending.current = editId;
    setText(nextText);
    sequence.current += 1;
    post({
      type: 'draft/update', draftEpoch: epoch.current ?? draftEpoch, clientId: clientId.current!,
      sequence: sequence.current, text: nextText, editId,
    });
  }, [post]);
  const onRequest = useCallback((request: PendingModel) => { pendingModel.current = request; }, []);
  return { snapshot, text, pending: !!pending.current, post, updateDraft, onRequest };
}

function streamItemSignature(item: SessionItem): string {
  if (item.type === 'assistant' || item.type === 'thought' || item.type === 'user') {
    return `${item.id}:${item.text.length + (item.type === 'user' ? item.status : '')}`;
  }
  return `${item.id}:${item.type === 'tool' ? item.tool.status ?? '' : ''}`;
}

function useChatView(snapshot: SessionState | undefined) {
  const [newMessages, setNewMessages] = useState(false);
  const [away, setAway] = useState(false);
  const [tab, setTab] = useState<ChatTab>('chat');
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const scroll = useRef<HTMLElement>(null);
  const nearBottom = useRef(true);
  const allItems = snapshot?.items ?? [];
  const items = tab === 'chat' ? allItems : [];
  const streamItems = tab === 'trace' ? allItems : items;
  const streamSignature = streamItems.map(streamItemSignature).join('|');

  useEffect(() => {
    if (!snapshot || !streamSignature) return;
    if (nearBottom.current) {
      setNewMessages(false);
      const frame = requestAnimationFrame(() => {
        if (nearBottom.current) scroll.current?.scrollTo({ top: scroll.current.scrollHeight });
      });
      return () => cancelAnimationFrame(frame);
    } else {
      setNewMessages(true);
    }
  }, [streamSignature, tab, snapshot?.sessionId]);

  useEffect(() => {
    setTab('chat');
    setAway(false);
    setSessionsOpen(false);
    nearBottom.current = true;
    setNewMessages(false);
  }, [snapshot?.sessionId]);

  const showTab = (next: ChatTab) => {
    if (tab === next) return;
    nearBottom.current = true;
    setNewMessages(false);
    setAway(false);
    setTab(next);
  };

  const scrollToLatest = () => {
    scroll.current?.scrollTo({ top: scroll.current.scrollHeight });
    setAway(false);
    nearBottom.current = true;
    setNewMessages(false);
  };

  const onScroll = (event: UIEvent<HTMLElement>) => {
    const element = event.currentTarget;
    const close = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
    nearBottom.current = close;
    setAway(!close);
    if (close) setNewMessages(false);
  };

  return {
    allItems, items, tab, showTab, sessionsOpen, setSessionsOpen,
    scroll, onScroll, away, newMessages, scrollToLatest,
  };
}
type ChatView = ReturnType<typeof useChatView>;

function sessionTitle(snapshot: SessionState, allItems: SessionItem[], t: Labels) {
  const firstPrompt = allItems.find(item => item.type === 'user');
  return snapshot.sessionTitle?.trim()
    || snapshot.sessionList.items.find(entry => entry.sessionId === snapshot.sessionId)?.title?.trim()
    || firstPrompt?.text.trim().split('\n', 1)[0]?.slice(0, 80) || (snapshot.env.state === 'ready' ? t.newSession : 'DSH');
}

function sessionControls(snapshot: SessionState, tab: ChatTab, text: string, pending: boolean) {
  const { env, draft } = snapshot;
  const sessionReady = env.state === 'ready' && snapshot.sessionState === 'ready';
  const { turnIdle } = footerPolicy(snapshot.turnState);
  const reviewing = tab === 'changes' && env.state === 'ready' && snapshot.turnState === 'review' && !!snapshot.checkpoint;
  const canSend = sessionReady && turnIdle && !snapshot.configPending && !pending &&
    (text.trim().length > 0 || draft.chips.length > 0);
  const canStartSession = env.state === 'ready' && turnIdle && snapshot.sessionState !== 'creating' && snapshot.sessionState !== 'resuming';
  return { sessionReady, turnIdle, reviewing, canSend, canStartSession };
}
type SessionControls = ReturnType<typeof sessionControls>;

function visibleApprovals(snapshot: SessionState) {
  return (Array.isArray(snapshot.approvals) ? snapshot.approvals : []).filter(item =>
    item && typeof item.requestId === 'string' && item.requestId.length > 0 && item.requestId.length <= 64 &&
    typeof item.turnId === 'string' && item.turnId.length > 0 && item.turnId.length <= 64,
  );
}

interface SessionProps {
  snapshot: SessionState;
  t: Labels;
  post: Post;
}

interface HeaderProps extends SessionProps {
  view: ChatView;
  controls: SessionControls;
  title: string;
  inEditor: boolean;
}

function ChatHeader({ snapshot, t, post, view, controls, title, inEditor }: HeaderProps) {
  const { env } = snapshot;
  const { sessionsOpen, setSessionsOpen, tab, showTab, allItems } = view;
  const { sessionReady, canStartSession } = controls;
  return (
    <header className="dsh-header min-w-0 border-b border-vscode-border">
      <div className="flex min-w-0 items-center gap-1 px-3 pt-2">
        {switcherCapable(env) && <IconButton icon="history" label={t.sessionSwitchLabel}
          aria-expanded={sessionsOpen} onClick={() => setSessionsOpen(!sessionsOpen)} />}
        <strong className="min-w-0 flex-1 truncate px-1" title={title}>{title}</strong>
        {canStartSession && <IconButton icon="plus" label={t.newSession} disabled={snapshot.configPending}
          onClick={() => post({ type: 'session/new', operationId: createClientId() })} />}
        {!inEditor && <IconButton icon="split" label={t.tab} onClick={() => post({ type: 'view/openInEditorTab' })} />}
        {sessionMenuVisible(env, snapshot) && <SessionMenu t={t} post={post}
          canClearHistory={snapshot.canClearHistory} canClearAcceptedSnapshots={snapshot.canClearAcceptedSnapshots} />}
      </div>
      <nav className="dsh-tabs" aria-label={t.title}>
        <button aria-pressed={tab === 'chat'} onClick={() => showTab('chat')}>{t.chat}</button>
        <button aria-pressed={tab === 'trace'} disabled={!sessionReady && !allItems.length} onClick={() => showTab('trace')}>{t.trace}</button>
        <button aria-pressed={tab === 'changes'} disabled={!sessionReady && !snapshot.checkpoint} onClick={() => showTab('changes')}>
          {t.changes}{snapshot.checkpoint && <span className="dsh-count">{snapshot.checkpoint.changes.length}</span>}
        </button>
      </nav>
    </header>
  );
}

function EnvironmentNotices({ snapshot, t, post, inEditor }: SessionProps & { inEditor: boolean }) {
  const { env, envRevision } = snapshot;
  return (
    <>
      {env.state === 'checking' && (
        <div className="dsh-status-card" role="status">
          <div className="dsh-status-card-row">
            <span className="dsh-pulse-dot" aria-hidden="true" />
            <p className="min-w-0 flex-1">{t.checking}</p>
            <button className={secondary} onClick={() => post({ type: 'env/openOutput' })}>{t.log}</button>
          </div>
          <div className="dsh-skeleton-lines" aria-hidden="true">
            <span className="dsh-skeleton-line w-3/4" />
            <span className="dsh-skeleton-line w-1/2" />
          </div>
        </div>
      )}
      {env.state === 'restricted' && <section className="dsh-welcome">
        <div className="dsh-mark"><Icon name="split" /></div>
        <h2>{t.workspaceRequired}</h2>
        <p>{t[env.reason]}</p>
        {env.reason !== 'platform' && <button className={primary} onClick={() => post({ type: 'env/resolveRestriction', envRevision })}>{env.reason === 'trust' ? t.manageTrust : t.openFolder}</button>}
        {!inEditor && <button className="dsh-link" onClick={() => post({ type: 'view/openInEditorTab' })}>{t.tab}</button>}
      </section>}
      {env.state === 'ready' && snapshot.auth === 'auth_missing' && (
        <div role="alert" className="dsh-alert-card text-vscode-error">{t.authMissing}</div>
      )}
      {(env.state === 'dsh_missing' || env.state === 'process_error') && (
        <div className="dsh-alert-card space-y-2.5" role={env.state === 'process_error' ? 'alert' : 'status'}>
          {env.state === 'process_error' && <p className="text-vscode-error">{t[env.reason]}</p>}
          {env.state === 'dsh_missing' && <p>{t.missing}</p>}
          <div className="flex flex-wrap gap-2">
            {env.state === 'dsh_missing' && <button className={primary} onClick={() => post({ type: 'env/installDsh', envRevision })}>{t.install}</button>}
            <button className={secondary} onClick={() => post({ type: 'env/recheck', envRevision })}>{t.retry}</button>
            <button className={secondary} onClick={() => post({ type: 'env/settings' })}>{t.settings}</button>
            <button className={secondary} onClick={() => post({ type: 'env/openOutput' })}>{t.log}</button>
          </div>
        </div>
      )}
    </>
  );
}

function SessionNotices({ snapshot, t, post, tab, historyNotice }: SessionProps & {
  tab: ChatTab;
  historyNotice?: HistoryNoticeKey;
}) {
  const { env } = snapshot;
  return (
    <>
      {snapshot.sessionState === 'creating' && (
        <div className="dsh-status-card" role="status">
          <div className="dsh-status-card-row">
            <span className="dsh-pulse-dot" aria-hidden="true" />
            <p>{t.creatingSession}</p>
          </div>
        </div>
      )}
      {snapshot.sessionState === 'resuming' && (
        <div className="dsh-status-card" role="status">
          <div className="dsh-status-card-row">
            <span className="dsh-pulse-dot" aria-hidden="true" />
            <p>{t.resumingSession}</p>
          </div>
        </div>
      )}
      {env.state === 'ready' && snapshot.canResume && (
        <div className="dsh-card space-y-2.5">
          <p>{t.resumeAvailable}</p>
          <div className="flex flex-wrap gap-2">
            <button className={primary} onClick={() => post({ type: 'session/resume', operationId: createClientId() })}>{t.resumeSession}</button>
            <button className={secondary} onClick={() => post({ type: 'session/new', operationId: createClientId() })}>{t.newSession}</button>
          </div>
        </div>
      )}
      {historyNotice && (
        <p
          role={historyNotice === 'historyUnreadable' ? 'alert' : 'status'}
          className={`dsh-notice-pill text-xs ${historyNotice === 'historyUnreadable' ? 'dsh-alert-card text-vscode-error' : 'text-vscode-muted'}`}
        >
          {t[historyNotice]}
        </p>
      )}
      {tab !== 'changes' && snapshot.plan && snapshot.plan.length > 0 && <details className="dsh-event dsh-plan-card">
        <summary className="cursor-pointer font-medium">{t.plan}</summary>
        <ol className="mt-2 space-y-1.5 text-xs">{snapshot.plan.map((entry, index) => <li key={index} className="flex items-start gap-2">
          <span className="dsh-plan-badge shrink-0">{entry.status} · {entry.priority}</span>
          <span className="min-w-0 flex-1">{entry.content}</span>
        </li>)}</ol>
      </details>}
    </>
  );
}

function showWelcome(snapshot: SessionState, view: ChatView, controls: SessionControls, notice?: HistoryNoticeKey) {
  return view.tab === 'chat' && view.items.length === 0 && controls.sessionReady && !notice &&
    !snapshot.plan?.length && !snapshot.error && controls.turnIdle;
}

const ConversationItems = memo(function ConversationItems({
  snapshot, items, tab, sessionReady, turnIdle, reviewing, t, openLocation,
}: {
  snapshot: SessionState;
  items: readonly SessionItem[];
  tab: ChatTab;
  sessionReady: boolean;
  turnIdle: boolean;
  reviewing: boolean;
  t: Labels;
  openLocation: (itemId: string, index: number) => void;
}) {
  const grouped = useMemo(() => (tab === 'chat' ? groupChatItems(items) : []), [tab, items]);
  if (tab === 'changes') {
    if (reviewing || !sessionReady) return null;
    return (
      <div className="dsh-welcome">
        <div className="dsh-mark"><Icon name="files" /></div>
        <h2>{turnIdle ? t.noChanges : t.changeWaiting}</h2>
        {turnIdle && <p>{t.changesHint}</p>}
      </div>
    );
  }

  if (tab === 'trace') return <Timeline state={snapshot} t={t} openLocation={openLocation} />;
  return grouped.map(entry => entry.kind === 'activity'
    ? <ChatActivityGroup key={`activity:${entry.items[0]!.id}`} items={entry.items} t={t} openLocation={openLocation} />
    : <ChatMessage key={entry.item.id} item={entry.item} t={t} openLocation={openLocation} />);
});

function TurnFeedback({ snapshot, t, view }: { snapshot: SessionState; t: Labels; view: ChatView }) {
  const { away, newMessages, items, scrollToLatest } = view;
  return (
    <>
      {snapshot.turnState === 'running' && (
        <div role="status" className="dsh-working-pill">
          <span className="dsh-pulse-dot" aria-hidden="true" />
          <span>{t.running}</span>
        </div>
      )}
      {snapshot.turnState === 'cancelling' && (
        <div role="status" className="dsh-working-pill is-warning">
          <span className="dsh-pulse-dot" aria-hidden="true" />
          <span>{t.cancelling}</span>
        </div>
      )}
      {snapshot.turnState === 'interrupted' && <p role="alert" className="dsh-alert-card text-vscode-error">{t.interrupted}</p>}
      {snapshot.error && <p role="alert" className="dsh-alert-card break-words text-vscode-error">{snapshot.error.message}</p>}
      {(away || newMessages) && items.length > 0 && <button className="dsh-latest" onClick={scrollToLatest}>
        {newMessages ? t.newMessages : t.backToBottom} ↓
      </button>}
    </>
  );
}

export function App({ initialSnapshot, inEditor = false }: { initialSnapshot?: SessionState; inEditor?: boolean } = {}) {
  const { snapshot, text, pending, post, updateDraft, onRequest } = useHostDraft(initialSnapshot);
  const view = useChatView(snapshot);
  const input = useRef<HTMLTextAreaElement>(null);
  const versionRef = useRef(snapshot?.version ?? 0);
  versionRef.current = snapshot?.version ?? 0;
  const openLocation = useCallback((itemId: string, index: number) => {
    post({ type: 'context/openLocation', itemId, index, version: versionRef.current });
  }, [post]);
  if (!snapshot) {
    return (
      <div className="dsh-boot-skeleton" role="status" aria-busy="true">
        <div className="dsh-status-card">
          <div className="dsh-status-card-row">
            <span className="dsh-pulse-dot" aria-hidden="true" />
            <span className="dsh-skeleton-line w-32" />
          </div>
          <div className="dsh-skeleton-lines">
            <span className="dsh-skeleton-line w-full" />
            <span className="dsh-skeleton-line w-2/3" />
          </div>
        </div>
      </div>
    );
  }

  const { env, draftEpoch } = snapshot;
  const { tab, sessionsOpen, setSessionsOpen, showTab } = view;
  const t = labels[snapshot.locale];
  const common = { snapshot, t, post };
  const title = sessionTitle(snapshot, view.allItems, t);
  const controls = sessionControls(snapshot, tab, text, pending);
  const { reviewing, canSend } = controls;
  const historyNotice = historyNoticeKey(snapshot.history.coverage, snapshot.historyUnavailable);
  const approvals = visibleApprovals(snapshot);

  const sendDraftUpdate = (nextText: string) => updateDraft(nextText, draftEpoch);
  const send = () => {
    if (!canSend) return;
    showTab('chat');
    post({ type: 'session/prompt', operationId: createClientId(), draftEpoch });
  };

  return (
    <div className="dsh-chat flex h-full min-w-0 flex-col text-vscode-fg" data-tab={tab} data-reviewing={reviewing}>
      <ChatHeader {...common} view={view} controls={controls} title={title} inEditor={inEditor} />
      {sessionsOpen && <SessionDrawer t={t} post={post} locale={snapshot.locale} env={env}
        sessionList={snapshot.sessionList} sessionState={snapshot.sessionState} connectionId={snapshot.connectionId}
        currentSessionId={snapshot.sessionId} currentTitle={snapshot.sessionTitle?.trim() || title}
        currentPinned={snapshot.sessionPinned} canSwitch={snapshot.canSwitch} onClose={() => setSessionsOpen(false)} />}
      <main ref={view.scroll} hidden={reviewing} onScroll={view.onScroll}
        className="dsh-stream relative min-h-0 flex-1 space-y-4 overflow-auto p-4" aria-live="polite">
        <EnvironmentNotices {...common} inEditor={inEditor} />
        <SessionNotices {...common} tab={tab} historyNotice={historyNotice} />
        {showWelcome(snapshot, view, controls, historyNotice) && (
          <ChatWelcome t={t} start={text || pending ? undefined : next => {
            sendDraftUpdate(next);
            input.current?.focus();
          }} />
        )}
        <ConversationItems snapshot={snapshot} items={view.items} tab={tab}
          sessionReady={controls.sessionReady} turnIdle={controls.turnIdle} reviewing={reviewing}
          t={t} openLocation={openLocation} />
        <TurnFeedback snapshot={snapshot} t={t} view={view} />
      </main>
      {reviewing && snapshot.error && <p role="alert" className="text-vscode-error px-3">{snapshot.error.message}</p>}
      {approvals.length > 0 && (
        <section aria-label={t.approvals} className="max-h-[38%] min-w-0 shrink-0 space-y-2 overflow-y-auto border-t border-vscode-border p-3">
          <h2 className="text-xs font-semibold text-vscode-muted">{t.approvals}</h2>
          {approvals.map(item => <ApprovalCard key={item.requestId} item={item} t={t} post={post} />)}
        </section>
      )}
      <ChangeBar turnState={snapshot.turnState} checkpoint={snapshot.checkpoint} t={t} post={post} />
      <ChatComposer state={snapshot} input={input} text={text} pending={pending} canSend={canSend}
        post={post} edit={sendDraftUpdate} send={send} onRequest={onRequest} />
    </div>
  );
}
