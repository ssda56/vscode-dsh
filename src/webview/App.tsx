import { useEffect, useRef, useState } from 'react';
import type { ExtToWebviewMessage, SessionState, WebviewToExtMessage } from '../shared/messages';
import { ChatMessage } from './components/ChatMessage';
import { ChatActivityGroup, groupChatItems } from './components/ActivityGroup';
import { ChatWelcome, Icon, IconButton } from './components/ChatControls';
import { ApprovalCard } from './components/ApprovalCard';
import { ChangeBar } from './components/ChangeBar';
import { ChatComposer } from './components/ChatComposer';
import { labels } from './i18n';
import { getVsCodeApi } from './vscodeApi';
import { footerPolicy } from './checkpoint';
import { createClientId } from './clientId';
import { historyNoticeKey } from './historyNotice';
import { SessionMenu, sessionMenuVisible } from './components/SessionMenu';
import { SessionDrawer } from './components/SessionDrawer';
import { Timeline } from './components/Timeline';
import { switcherCapable } from './components/SessionSwitcher';
import { modelResult, rememberModel, type PendingModel } from './modelCatalog';

const primary = 'rounded bg-vscode-btnBg px-3 py-1.5 text-vscode-btnFg hover:bg-vscode-btnHover disabled:hover:bg-vscode-btnBg';
const secondary = 'rounded bg-vscode-btnSecBg px-2 py-1 text-xs text-vscode-btnSecFg hover:opacity-90';
type ChatTab = 'chat' | 'trace' | 'changes';
type Post = (message: WebviewToExtMessage) => void;

export function App({ initialSnapshot, inEditor = false }: { initialSnapshot?: SessionState; inEditor?: boolean } = {}) {
  const api = getVsCodeApi();
  const [snapshot, setSnapshot] = useState<SessionState | undefined>(initialSnapshot);
  const [text, setText] = useState(initialSnapshot?.draft.text ?? '');
  const [newMessages, setNewMessages] = useState(false);
  const [away, setAway] = useState(false);
  const [tab, setTab] = useState<ChatTab>('chat');
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const latest = useRef(-1);
  const pending = useRef<string>();
  const pendingModel = useRef<PendingModel>();
  const clientId = useRef<string>();
  const sequence = useRef(0);
  const epoch = useRef<number>();
  const scroll = useRef<HTMLElement>(null);
  const nearBottom = useRef(true);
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

  const allItems = snapshot?.items ?? [];
  const items = tab === 'chat' ? allItems : [];
  const streamItems = tab === 'trace' ? allItems : items;
  const streamSignature = streamItems.map(item => `${item.id}:${item.type === 'assistant' || item.type === 'thought' || item.type === 'user' ? item.text.length + (item.type === 'user' ? item.status : '') : item.type === 'tool' ? item.tool.status ?? '' : ''}`).join('|');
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

  if (!snapshot) return <progress />;
  const { env, envRevision, draftEpoch, draft } = snapshot;
  const t = labels[snapshot.locale];
  const firstPrompt = allItems.find(item => item.type === 'user');
  const title = snapshot.sessionTitle?.trim()
    || snapshot.sessionList.items.find(entry => entry.sessionId === snapshot.sessionId)?.title?.trim()
    || firstPrompt?.text.trim().split('\n', 1)[0]?.slice(0, 80) || (env.state === 'ready' ? t.newSession : 'DSH');
  const policy = footerPolicy(snapshot.turnState);
  const reviewing = tab === 'changes' && env.state === 'ready' && snapshot.turnState === 'review' && !!snapshot.checkpoint;
  const historyNotice = historyNoticeKey(snapshot.history.coverage, snapshot.historyUnavailable);
  const post: Post = message => api.postMessage(message);
  const sendDraftUpdate = (nextText: string) => {
    const editId = createClientId();
    pending.current = editId;
    setText(nextText);
    sequence.current += 1;
    post({ type: 'draft/update', draftEpoch: epoch.current ?? draftEpoch, clientId: clientId.current!, sequence: sequence.current, text: nextText, editId });
  };
  const sessionReady = env.state === 'ready' && snapshot.sessionState === 'ready';
  const turnIdle = policy.turnIdle;
  const canSend = sessionReady && turnIdle && !snapshot.configPending && !pending.current && (text.trim().length > 0 || draft.chips.length > 0);
  const canStartSession = env.state === 'ready' && turnIdle && snapshot.sessionState !== 'creating' && snapshot.sessionState !== 'resuming';
  const showTab = (next: ChatTab) => {
    if (tab === next) return;
    nearBottom.current = true;
    setNewMessages(false);
    setAway(false);
    setTab(next);
  };
  const send = () => {
    if (!canSend) return;
    showTab('chat');
    post({ type: 'session/prompt', operationId: createClientId(), draftEpoch });
  };
  const scrollToLatest = () => {
    scroll.current?.scrollTo({ top: scroll.current.scrollHeight });
    setAway(false);
    nearBottom.current = true;
    setNewMessages(false);
  };
  const approvals = (Array.isArray(snapshot.approvals) ? snapshot.approvals : []).filter(item =>
    item && typeof item.requestId === 'string' && item.requestId.length > 0 && item.requestId.length <= 64 &&
    typeof item.turnId === 'string' && item.turnId.length > 0 && item.turnId.length <= 64,
  );

  return (
    <div className="dsh-chat flex h-full min-w-0 flex-col text-vscode-fg" data-tab={tab} data-reviewing={reviewing}>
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
      {sessionsOpen && <SessionDrawer t={t} post={post} locale={snapshot.locale} env={env}
        sessionList={snapshot.sessionList} sessionState={snapshot.sessionState} connectionId={snapshot.connectionId}
        currentSessionId={snapshot.sessionId} currentTitle={snapshot.sessionTitle?.trim() || title}
        currentPinned={snapshot.sessionPinned} canSwitch={snapshot.canSwitch} onClose={() => setSessionsOpen(false)} />}
      <main ref={scroll} hidden={reviewing} onScroll={event => {
        const element = event.currentTarget;
        const close = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
        nearBottom.current = close;
        setAway(!close);
        if (close) setNewMessages(false);
      }} className="dsh-stream relative min-h-0 flex-1 space-y-4 overflow-auto p-4" aria-live="polite">
        {env.state === 'checking' && <div className="space-y-2"><p>{t.checking}</p><button className={secondary} onClick={() => post({ type: 'env/openOutput' })}>{t.log}</button></div>}
        {env.state === 'restricted' && <section className="dsh-welcome">
          <Icon name="split" />
          <h2>{t.workspaceRequired}</h2>
          <p>{t[env.reason]}</p>
          {env.reason !== 'platform' && <button className={primary} onClick={() => post({ type: 'env/resolveRestriction', envRevision })}>{env.reason === 'trust' ? t.manageTrust : t.openFolder}</button>}
          {!inEditor && <button className="dsh-link" onClick={() => post({ type: 'view/openInEditorTab' })}>{t.tab}</button>}
        </section>}
        {env.state === 'ready' && snapshot.auth === 'auth_missing' && <p role="alert" className="text-vscode-error">{t.authMissing}</p>}
        {env.state === 'process_error' && <p className="text-vscode-error">{t[env.reason]}</p>}
        {env.state === 'dsh_missing' && <p>{t.missing}</p>}
        {(env.state === 'dsh_missing' || env.state === 'process_error') && <div className="flex flex-wrap gap-2">
          {env.state === 'dsh_missing' && <button className={primary} onClick={() => post({ type: 'env/installDsh', envRevision })}>{t.install}</button>}
          <button className={secondary} onClick={() => post({ type: 'env/recheck', envRevision })}>{t.retry}</button>
          <button className={secondary} onClick={() => post({ type: 'env/settings' })}>{t.settings}</button>
          <button className={secondary} onClick={() => post({ type: 'env/openOutput' })}>{t.log}</button>
        </div>}
        {snapshot.sessionState === 'creating' && <p>{t.creatingSession}</p>}
        {snapshot.sessionState === 'resuming' && <p>{t.resumingSession}</p>}
        {env.state === 'ready' && snapshot.canResume && <div className="space-y-2 rounded border border-vscode-border p-3">
          <p>{t.resumeAvailable}</p>
          <div className="flex gap-2"><button className={primary} onClick={() => post({ type: 'session/resume', operationId: createClientId() })}>{t.resumeSession}</button><button className={secondary} onClick={() => post({ type: 'session/new', operationId: createClientId() })}>{t.newSession}</button></div>
        </div>}
        {historyNotice && (
          <p
            role={historyNotice === 'historyUnreadable' ? 'alert' : 'status'}
            className={`rounded border border-vscode-border p-2 text-xs ${historyNotice === 'historyUnreadable' ? 'text-vscode-error' : 'text-vscode-muted'}`}
          >
            {t[historyNotice]}
          </p>
        )}
        {tab !== 'changes' && snapshot.plan && snapshot.plan.length > 0 && <details className="dsh-event">
          <summary className="cursor-pointer">{t.plan}</summary>
          <ol className="mt-2 space-y-1 text-xs">{snapshot.plan.map((entry, index) => <li key={index}>
            <span className="text-vscode-muted">[{entry.status} · {entry.priority}]</span> {entry.content}
          </li>)}</ol>
        </details>}
        {tab === 'changes' && !reviewing && sessionReady && <div className="dsh-welcome">
          <Icon name="files" />
          <h2>{turnIdle ? t.noChanges : t.changeWaiting}</h2>
          {turnIdle && <p>{t.changesHint}</p>}
        </div>}
        {tab === 'chat' && items.length === 0 && sessionReady && !historyNotice && !snapshot.plan?.length && !snapshot.error && turnIdle && (
          <ChatWelcome t={t} start={text || pending.current ? undefined : next => {
              sendDraftUpdate(next);
              input.current?.focus();
            }} />
        )}
        {tab === 'trace' ? <Timeline state={snapshot} t={t} openLocation={(itemId, index) =>
          post({ type: 'context/openLocation', itemId, index, version: snapshot.version })} />
          : groupChatItems(items).map(entry => entry.kind === 'activity'
            ? <ChatActivityGroup key={`activity:${entry.items[0]!.id}`} items={entry.items} t={t}
              openLocation={(itemId, index) => post({ type: 'context/openLocation', itemId, index, version: snapshot.version })} />
            : <ChatMessage key={entry.item.id} item={entry.item} t={t} openLocation={index =>
              post({ type: 'context/openLocation', itemId: entry.item.id, index, version: snapshot.version })} />)}
        {snapshot.turnState === 'running' && <p role="status" className="text-vscode-muted">{t.running}</p>}
        {snapshot.turnState === 'cancelling' && <p role="status" className="text-vscode-warning">{t.cancelling}</p>}
        {snapshot.turnState === 'interrupted' && <p role="alert" className="text-vscode-error">{t.interrupted}</p>}
        {snapshot.error && <p role="alert" className="break-words rounded border border-vscode-border p-2 text-vscode-error">{snapshot.error.message}</p>}
        {(away || newMessages) && items.length > 0 && <button className="dsh-latest" onClick={scrollToLatest}>
          {newMessages ? t.newMessages : t.backToBottom} ↓
        </button>}
      </main>
      {reviewing && snapshot.error && <p role="alert" className="text-vscode-error px-3">{snapshot.error.message}</p>}
      {approvals.length > 0 && (
        <section aria-label={t.approvals} className="max-h-[38%] min-w-0 shrink-0 space-y-2 overflow-y-auto border-t border-vscode-border p-3">
          <h2 className="text-xs font-semibold text-vscode-muted">{t.approvals}</h2>
          {approvals.map(item => <ApprovalCard key={item.requestId} item={item} t={t} post={post} />)}
        </section>
      )}
      <ChangeBar turnState={snapshot.turnState} checkpoint={snapshot.checkpoint} t={t} post={post} />
      <ChatComposer state={snapshot} input={input} text={text} pending={!!pending.current} canSend={canSend}
        post={post} edit={sendDraftUpdate} send={send} onRequest={request => { pendingModel.current = request; }} />
    </div>
  );
}
