import { isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  isWebviewMessage, type EnvStatus, type SessionListState, type SessionState, type WebviewToExtMessage,
} from '../shared/messages';
import { labels } from './i18n';
import { historyNoticeKey } from './historyNotice';
import { clearAcceptedSnapshotsIntent, clearHistoryIntent, sessionListIntent, sessionSwitchIntent } from './sessionIntents';
import { App } from './App';
import { ModelPanel } from './components/ModelPicker';
import { catalogFor, configIntent, filterGroups, modelResult, pickerKey, type SelectOption } from './modelCatalog';
import { SessionMenu, sessionMenuVisible } from './components/SessionMenu';
import {
  SessionSwitcher,
  SessionSwitcherView,
  formatSessionTime,
  sessionListIdentity,
  shortSessionId,
  switcherCapable,
  type SessionSwitcherProps,
} from './components/SessionSwitcher';
import { findButtonsByText, noopPost } from './p3WebviewFixtures';

const tEn = labels.en;
const tZh = labels['zh-CN'];

function readyEnv(capabilities: { list: boolean; resume: boolean; close: boolean }): EnvStatus {
  return {
    state: 'ready',
    agentName: 'DSH',
    dshPath: 'dsh',
    cliVersion: '0.1.5-rc.3',
    capabilities: { ...capabilities, image: false },
  };
}

const allCapabilities = { list: true, resume: true, close: true };

function appState(overrides: Partial<SessionState> = {}): SessionState {
  return {
    version: 1,
    envRevision: 0,
    draftEpoch: 0,
    locale: 'en',
    env: readyEnv(allCapabilities),
    auth: 'verified',
    draft: { text: '', chips: [], draftRevision: 0 },
    connectionId: 'conn-1',
    sessionState: 'ready',
    sessionId: 'current-session',
    canResume: false,
    historyUnavailable: false,
    sessionList: { status: 'ready', items: [] },
    history: { coverage: 'local' },
    canSwitch: true,
    canClearHistory: false,
    canClearAcceptedSnapshots: false,
    turnState: 'idle',
    config: [],
    configPending: false,
    items: [],
    approvals: [],
    error: null,
    ...overrides,
  };
}

function switcherProps(overrides: Partial<SessionSwitcherProps> = {}): SessionSwitcherProps {
  return {
    t: tEn,
    post: noopPost,
    locale: 'en',
    env: readyEnv(allCapabilities),
    sessionList: { status: 'ready', items: [] },
    sessionState: 'ready',
    connectionId: 'conn-1',
    currentSessionId: 'current-session',
    canSwitch: true,
    ...overrides,
  };
}

function selectOpenTag(html: string): string {
  const start = html.indexOf('<select');
  expect(start).toBeGreaterThanOrEqual(0);
  const end = html.indexOf('>', start);
  return html.slice(start, end + 1);
}

function findByType(root: ReactNode, type: string): Array<{ props: Record<string, unknown> }> {
  const found: Array<{ props: Record<string, unknown> }> = [];
  const visit = (node: ReactNode): void => {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (!isValidElement(node)) return;
    if (node.type === type) found.push(node as unknown as { props: Record<string, unknown> });
    visit((node.props as { children?: ReactNode }).children);
  };
  visit(root);
  return found;
}

describe('P6 model selector', () => {
  const first = { name: 'Same model', value: 'opaque-left', group: { id: 'a', name: 'First' } };
  const second = { name: 'Same model', value: '  /?右  ', group: { id: 'other-route', name: 'Second' } };
  const model: SelectOption = { type: 'select', id: 'route', category: 'model', name: 'Model',
    choices: [first, second], currentValue: first.value };
  const state = appState({ config: [model], configRevision: 3 });
  it('groups equal display names and searches provider labels, ids and model words without parsing routes', () => {
    expect(filterGroups(model.choices, 'same')).toEqual([[first], [second]]);
    expect(filterGroups(model.choices, '  MODEL   second ')).toEqual([[second]]);
    expect(filterGroups(model.choices, 'Other-Route')).toEqual([[second]]);
    expect(filterGroups(model.choices, 'opaque')).toEqual([]);
    const duplicate = { ...model, choices: [first, second, second] };
    expect(catalogFor(duplicate)).toMatchObject({ ambiguous: true, choices: [first] });
    expect(configIntent({ ...state, config: [duplicate] }, duplicate, second.value)).toBeUndefined();
  });
  it('binds opaque selections and recent history to a successful receipt in the same session', () => {
    const intent = configIntent(state, model, second.value)!;
    expect(intent).toMatchObject({ value: second.value, sessionId: state.sessionId, configId: 'route', configRevision: 3 });
    expect(isWebviewMessage(intent)).toBe(true);
    expect(configIntent(state, model, first.value)).toBeUndefined();
    expect(configIntent({ ...state, configPending: true }, model, second.value)).toBeUndefined();
    expect(configIntent({ ...state, turnState: 'running' }, model, second.value)).toBeUndefined();
    const pending = { intent, envRevision: state.envRevision, connectionId: state.connectionId };
    const receipt = { type: 'state/snapshot' as const, operationId: intent.operationId,
      state: { ...state, configRevision: 4, config: [{ ...model, currentValue: second.value }] } };
    expect(modelResult(pending, { ...receipt, operationId: 'elsewhere' })).toBe('wait');
    expect(modelResult(pending, { ...receipt, state })).toBe('discard');
    expect(modelResult(pending, { ...receipt, state: { ...receipt.state, sessionId: 'other' } })).toBe('discard');
    expect(modelResult(pending, receipt)).toBe('confirmed');
  });
  it('wraps keyboard selection and ignores IME enter and empty matches', () => {
    expect(pickerKey('ArrowDown', false, 1, 2)).toBe(0);
    expect(pickerKey('ArrowUp', false, 0, 2)).toBe(1);
    expect(pickerKey('Enter', true, 0, 2)).toBeUndefined();
    expect(pickerKey('Enter', false, 0, 0)).toBeUndefined();
    expect(pickerKey('Enter', false, 0, 2)).toBe('select');
    expect(pickerKey('Escape', false, 0, 0)).toBe('close');
  });
  it.each(['en', 'zh-CN'] as const)('renders the current provider, accessible selection and source without posting (%s)', locale => {
    const sent: unknown[] = [];
    const panel = (s: SessionState) => renderToStaticMarkup(<ModelPanel state={{ ...s, locale }} catalog={catalogFor(model)}
      post={msg => sent.push(msg)} select={value => sent.push(value)} close={() => {}} />);
    const html = panel(state);
    expect(html).toContain('role="combobox"');
    expect(html).toContain('role="listbox"');
    expect(html).toContain('aria-selected="true"');
    expect(html).not.toContain('opaque-left');
    expect(renderToStaticMarkup(<App initialSnapshot={state} />)).toContain('First / Same model');
    const info = panel({ ...state, turnState: 'running' });
    expect(info).toContain(labels[locale].modelSourceHelp);
    expect(info).toContain('disabled=""');
    expect(sent).toEqual([]);
  });
});

describe('P6.2 conversation surfaces', () => {
  it.each(['en', 'zh-CN'] as const)('shows starter drafts, permission information and host context only (%s)', locale => {
    const t = labels[locale];
    const empty = renderToStaticMarkup(<App initialSnapshot={appState({ locale })} inEditor />);
    expect(empty).toContain(t.changes);
    expect(empty).toContain(t.exploreProject);
    expect(empty).toContain(t.onRequest);
    expect(empty).not.toContain('class="dsh-usage"');
    const withDraft = appState({ locale, usage: { used: 1, size: 4 }, draft: { text: '看看 @', draftRevision: 5, chips: [] } });
    const filled = renderToStaticMarkup(<App initialSnapshot={withDraft} inEditor />);
    expect(filled).not.toContain(t.exploreProject);
    expect(filled).toContain('class="dsh-file-suggestion"');
    expect(filled).toContain(t.fileHint);
    expect(filled).toContain(`${t.usage} 25%`);
    const running = renderToStaticMarkup(<App initialSnapshot={{ ...withDraft, turnState: 'running', activeTurnId: 'running' }} />);
    expect(running).toContain('dsh-stop');
    expect(running).not.toContain('dsh-send');
  });

  it('renders safe copy controls, tool state and collapsed reasoning without command links', () => {
    const state = appState({ items: [
      { id: 'a', type: 'assistant', turnId: 't', blocks: [], text: '```ts\nfoo()\n```\n[cmd](command:run) ![img](https://example.org/hidden.png)' },
      { id: 'b', type: 'thought', turnId: 't', blocks: [], text: 'reasoning' },
      { id: 'c', type: 'tool', turnId: 't', toolCallId: 'id', tool: { toolCallId: 'id', title: 'Read', status: 'completed' } },
    ] });
    const html = renderToStaticMarkup(<App initialSnapshot={state} />);
    expect(html).toContain('class="dsh-code"');
    expect(html.match(/class="dsh-copy"/g)).toHaveLength(2);
    expect(html.match(/<details class="dsh-event">/g)).toHaveLength(2);
    expect(html).toContain(tEn.activityDone);
    expect(html).not.toContain('command:run');
    expect(html).not.toContain('hidden.png');
  });
});

describe('Chat layout and workspace onboarding', () => {
  it('accepts only a revision, never a path or command, for workspace setup', () => {
    const intent = { type: 'env/resolveRestriction', envRevision: 0 };
    expect(isWebviewMessage(intent)).toBe(true);
    for (const extra of [{ command: 'other' }, { path: 'D:/' }, { envRevision: -1 }]) {
      expect(isWebviewMessage({ ...intent, ...extra })).toBe(false);
    }
  });

  it.each(['en', 'zh-CN'] as const)('shows the appropriate action, with no active composer (%s)', locale => {
    const t = labels[locale];
    for (const reason of ['folder', 'trust', 'platform'] as const) {
      const state = appState({ locale, env: { state: 'restricted', reason } });
      const html = renderToStaticMarkup(<App initialSnapshot={state} inEditor />);
      expect(html).toContain(t[reason]);
      expect(html.includes(t.openFolder)).toBe(reason === 'folder');
      expect(html.includes(t.manageTrust)).toBe(reason === 'trust');
      expect(html).not.toContain(t.tab);
      expect(html).toMatch(/<textarea[^>]*disabled/);
      expect(html).toMatch(/<button[^>]*dsh-send[^>]*disabled/);
      expect(html).not.toContain(t.connected);
    }
  });

  it('shows the current title, chat, activity, and only host-supplied usage', () => {
    const state = appState({ sessionList: { status: 'ready', items: [{ sessionId: 'current-session', title: 'Current task', cwd: 'D:/' }] } });
    const sidebar = renderToStaticMarkup(<App initialSnapshot={state} />);
    expect(sidebar).toContain(tEn.tab);
    expect(sidebar).toContain('Current task');
    expect(sidebar).toContain(`>${tEn.chat}</button>`);
    expect(sidebar).toContain(`>${tEn.trace}</button>`);
    expect(sidebar).not.toContain(`${tEn.usage}:`);
    const editor = renderToStaticMarkup(<App inEditor initialSnapshot={{ ...state, usage: { used: 123, size: 456 } }} />);
    expect(editor).toContain(`${tEn.usage}: 123 / 456`);
    expect(editor).not.toContain(tEn.tab);
  });
});

describe('P4 session switcher capability gate and rendering', () => {
  it('is hidden unless list, resume and close are all truly available', () => {
    const missingCases = [
      { list: false, resume: true, close: true },
      { list: true, resume: false, close: true },
      { list: true, resume: true, close: false },
      { list: false, resume: false, close: false },
    ];
    for (const capabilities of missingCases) {
      const env = readyEnv(capabilities);
      expect(switcherCapable(env)).toBe(false);
      expect(renderToStaticMarkup(<SessionSwitcher {...switcherProps({ env })} />)).toBe('');
    }
    const nonReady: EnvStatus[] = [
      { state: 'checking' },
      { state: 'restricted', reason: 'trust' },
      { state: 'dsh_missing' },
      { state: 'process_error', reason: 'launch' },
    ];
    for (const env of nonReady) {
      expect(switcherCapable(env)).toBe(false);
      expect(renderToStaticMarkup(<SessionSwitcher {...switcherProps({ env })} />)).toBe('');
    }
    expect(switcherCapable(readyEnv(allCapabilities))).toBe(true);
  });

  it('renders a native select when all capabilities are present', () => {
    const html = renderToStaticMarkup(<SessionSwitcher {...switcherProps()} />);
    expect(html).toContain('<select');
    expect(html).toContain('aria-label="Switch session"');
    expect(html).toContain('>Switch session…</option>');
    expect(html).not.toContain('undefined');
  });

  it('lists other sessions with local title and time, excluding the current session, and falls back to a short id', () => {
    const sessionList: SessionListState = {
      status: 'ready',
      items: [
        { sessionId: 'alpha-1234567890', cwd: '/workspace', title: 'Fix the build', updatedAt: '2026-01-02T03:04:05.000Z' },
        { sessionId: 'abcdefghijklmnop', cwd: '/workspace' },
        { sessionId: 'current-session', cwd: '/workspace', title: 'Current title should be hidden' },
      ],
    };
    const html = renderToStaticMarkup(<SessionSwitcher {...switcherProps({ sessionList })} />);
    expect(html).toContain('>Fix the build · ');
    expect(html).toContain('>abcdefgh…</option>');
    expect(html).not.toContain('Current title should be hidden');
    expect(html).not.toContain('Invalid Date');
    expect(html).not.toContain('undefined');
    expect(shortSessionId('abcdefghijklmnop')).toBe('abcdefgh…');
    expect(shortSessionId('short')).toBe('short');
    expect(formatSessionTime(undefined, 'en')).toBeUndefined();
    expect(formatSessionTime('not-a-date', 'en')).toBeUndefined();
    expect(formatSessionTime('2026-01-02T03:04:05.000Z', 'zh-CN')).toBeTruthy();
  });

  it('offers load more only when nextCursor exists and sends a strict cursor intent', () => {
    const withoutMore = SessionSwitcherView(switcherProps({ sessionList: { status: 'ready', items: [] } }));
    expect(findButtonsByText(withoutMore, tEn.sessionListLoadMore)).toHaveLength(0);

    const posts: WebviewToExtMessage[] = [];
    const withMore = SessionSwitcherView(switcherProps({
      post: message => posts.push(message),
      sessionList: { status: 'ready', items: [], nextCursor: 'cursor-page-2' },
    }));
    const buttons = findButtonsByText(withMore, tEn.sessionListLoadMore);
    expect(buttons).toHaveLength(1);
    (buttons[0]!.props.onClick as () => void)();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ type: 'session/list', cursor: 'cursor-page-2' });
    expect(Object.keys(posts[0]!).sort()).toEqual(['cursor', 'operationId', 'type']);
    expect(isWebviewMessage(posts[0]!)).toBe(true);
  });

  it('disables switching when !canSwitch or while the list is loading, and explains why', () => {
    const disabled = selectOpenTag(renderToStaticMarkup(<SessionSwitcher {...switcherProps({ canSwitch: false })} />));
    expect(disabled).toContain('disabled=""');
    expect(disabled).toContain('title="Switching is unavailable right now."');
    const enabled = selectOpenTag(renderToStaticMarkup(<SessionSwitcher {...switcherProps({ canSwitch: true })} />));
    expect(enabled).not.toContain('disabled');
    const loadingHtml = renderToStaticMarkup(<SessionSwitcher {...switcherProps({
      sessionList: { status: 'loading', items: [] },
    })} />);
    expect(selectOpenTag(loadingHtml)).toContain('disabled=""');
    expect(loadingHtml).toContain('>Loading sessions…</option>');
  });

  it('shows empty and error states and retries with a strict page-one list intent', () => {
    const empty = renderToStaticMarkup(<SessionSwitcherView {...switcherProps({ sessionList: { status: 'ready', items: [] } })} />);
    expect(empty).toContain('No other sessions in this workspace.');

    const posts: WebviewToExtMessage[] = [];
    const errorView = SessionSwitcherView(switcherProps({
      post: message => posts.push(message),
      sessionList: { status: 'error', items: [], message: 'The session list could not be loaded.' },
    }));
    const html = renderToStaticMarkup(errorView);
    expect(html).toContain('role="alert"');
    expect(html).toContain('The session list could not be loaded.');
    const retry = findButtonsByText(errorView, tEn.sessionListRetry);
    expect(retry).toHaveLength(1);
    (retry[0]!.props.onClick as () => void)();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ type: 'session/list' });
    expect(Object.keys(posts[0]!).sort()).toEqual(['operationId', 'type']);
    expect(isWebviewMessage(posts[0]!)).toBe(true);
  });

  it('posts exactly one strict session/switch intent on selection and resets only the native control value', () => {
    const posts: WebviewToExtMessage[] = [];
    const view = SessionSwitcherView(switcherProps({ post: message => posts.push(message) }));
    const select = findByType(view, 'select')[0];
    expect(select).toBeDefined();
    const onChange = select!.props.onChange as (event: { target: { value: string }; currentTarget: { value: string } }) => void;

    const event = { target: { value: 'other-session' }, currentTarget: { value: 'other-session' } };
    onChange(event);
    expect(event.currentTarget.value).toBe('');
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ type: 'session/switch', sessionId: 'other-session' });
    expect(Object.keys(posts[0]!).sort()).toEqual(['operationId', 'sessionId', 'type']);
    expect(isWebviewMessage(posts[0]!)).toBe(true);

    onChange({ target: { value: '' }, currentTarget: { value: '' } });
    onChange({ target: { value: 'current-session' }, currentTarget: { value: 'current-session' } });
    expect(posts).toHaveLength(1);
  });

  it('loads page one once per ready connection/session identity', () => {
    const base = switcherProps();
    const first = sessionListIdentity(base);
    expect(first).toBeDefined();
    expect(sessionListIdentity({ ...base })).toBe(first);
    expect(sessionListIdentity({ ...base, currentSessionId: 'another-session' })).not.toBe(first);
    expect(sessionListIdentity({ ...base, connectionId: 'conn-2' })).not.toBe(first);
    expect(sessionListIdentity({ ...base, sessionState: 'resuming' })).toBeUndefined();
    expect(sessionListIdentity({ ...base, sessionState: 'resume_available' })).toBeUndefined();
    expect(sessionListIdentity({ ...base, currentSessionId: undefined })).toBeUndefined();
    expect(sessionListIdentity({ ...base, env: readyEnv({ list: false, resume: true, close: true }) })).toBeUndefined();
  });
});

describe('P4 session menu and strict intents', () => {
  it('builds only the contracted keys and passes the shared host validator', () => {
    const cases: Array<[WebviewToExtMessage, string[]]> = [
      [sessionListIntent(), ['operationId', 'type']],
      [sessionListIntent('opaque-cursor'), ['cursor', 'operationId', 'type']],
      [sessionSwitchIntent('session-1'), ['operationId', 'sessionId', 'type']],
      [clearHistoryIntent(), ['operationId', 'type']],
      [clearAcceptedSnapshotsIntent(), ['operationId', 'type']],
    ];
    for (const [message, keys] of cases) {
      expect(Object.keys(message).sort()).toEqual(keys);
      expect(isWebviewMessage(message)).toBe(true);
    }
    expect(isWebviewMessage({ ...sessionSwitchIntent('session-1'), cwd: '/workspace' })).toBe(false);
    expect(isWebviewMessage({ ...sessionSwitchIntent('session-1'), title: 'forged' })).toBe(false);
    expect(isWebviewMessage({ ...sessionListIntent(), cursor: 5 })).toBe(false);
    expect(isWebviewMessage({ ...clearHistoryIntent(), force: true })).toBe(false);
    expect(isWebviewMessage({ ...clearAcceptedSnapshotsIntent(), confirmed: true })).toBe(false);
    expect(isWebviewMessage({ ...sessionSwitchIntent('session-1'), sessionId: '' })).toBe(false);
  });

  it('menu buttons send only the right cleanup intents with no local confirmation', () => {
    const posts: WebviewToExtMessage[] = [];
    const root = SessionMenu({
      t: tEn, post: message => posts.push(message), canClearHistory: true, canClearAcceptedSnapshots: true,
    });
    const history = findButtonsByText(root, tEn.clearHistory);
    const accepted = findButtonsByText(root, tEn.clearAcceptedSnapshots);
    expect(history).toHaveLength(1);
    expect(accepted).toHaveLength(1);
    (history[0]!.props.onClick as () => void)();
    (accepted[0]!.props.onClick as () => void)();
    expect(posts).toHaveLength(2);
    expect(posts[0]!.type).toBe('history/clear');
    expect(posts[1]!.type).toBe('checkpoint/clearAccepted');
    for (const message of posts) {
      expect(Object.keys(message).sort()).toEqual(['operationId', 'type']);
      expect(isWebviewMessage(message)).toBe(true);
      expect('force' in message).toBe(false);
      expect('confirm' in message).toBe(false);
    }
    const ids = posts.map(message => (message as { operationId: string }).operationId);
    expect(new Set(ids).size).toBe(2);
  });

  it('gates each cleanup entry behind its own host capability', () => {
    const cases: Array<{ history: boolean; accepted: boolean }> = [
      { history: false, accepted: false },
      { history: true, accepted: false },
      { history: false, accepted: true },
      { history: true, accepted: true },
    ];
    for (const { history, accepted } of cases) {
      const root = SessionMenu({ t: tEn, post: noopPost, canClearHistory: history, canClearAcceptedSnapshots: accepted });
      expect(findButtonsByText(root, tEn.clearHistory)).toHaveLength(history ? 1 : 0);
      expect(findButtonsByText(root, tEn.clearAcceptedSnapshots)).toHaveLength(accepted ? 1 : 0);
    }
    const zh = renderToStaticMarkup(SessionMenu({
      t: tZh, post: noopPost, canClearHistory: true, canClearAcceptedSnapshots: true,
    }));
    expect(zh).toContain(tZh.sessionMenu);
    expect(zh).toContain(tZh.clearHistory);
    expect(zh).toContain(tZh.clearAcceptedSnapshots);
  });

  it('renders no App session menu unless the ready host exposes a cleanup capability', () => {
    expect(sessionMenuVisible(readyEnv(allCapabilities), { canClearHistory: false, canClearAcceptedSnapshots: false })).toBe(false);
    expect(sessionMenuVisible({ state: 'checking' }, { canClearHistory: true, canClearAcceptedSnapshots: true })).toBe(false);
    expect(sessionMenuVisible(readyEnv(allCapabilities), { canClearHistory: true, canClearAcceptedSnapshots: false })).toBe(true);
    expect(sessionMenuVisible(readyEnv(allCapabilities), { canClearHistory: false, canClearAcceptedSnapshots: true })).toBe(true);
    const cases: Array<{ history: boolean; accepted: boolean }> = [
      { history: false, accepted: false },
      { history: true, accepted: false },
      { history: false, accepted: true },
      { history: true, accepted: true },
    ];
    for (const { history, accepted } of cases) {
      const html = renderToStaticMarkup(<App initialSnapshot={appState({
        canClearHistory: history, canClearAcceptedSnapshots: accepted,
      })} />);
      expect(html.includes(`aria-label="${tEn.sessionMenu}"`)).toBe(history || accepted);
      expect(html.includes(tEn.clearHistory)).toBe(history);
      expect(html.includes(tEn.clearAcceptedSnapshots)).toBe(accepted);
    }
    const early = renderToStaticMarkup(<App initialSnapshot={appState({
      env: { state: 'checking' }, canClearHistory: true, canClearAcceptedSnapshots: true,
    })} />);
    expect(early).not.toContain(tEn.sessionMenu);
  });
});

describe('P4 copy, history notices and narrow-layout guard', () => {
  it('keeps both label tables symmetric, non-empty and fills every new key', () => {
    expect(Object.keys(labels.en).sort()).toEqual(Object.keys(labels['zh-CN']).sort());
    for (const locale of [labels.en, labels['zh-CN']]) {
      for (const value of Object.values(locale)) {
        expect(typeof value).toBe('string');
        expect(value.length).toBeGreaterThan(0);
      }
    }
    const added = [
      'sessionSwitchLabel', 'sessionSwitcherPlaceholder', 'sessionSwitchUnavailable', 'sessionListLoading',
      'sessionListEmpty', 'sessionListError', 'sessionListRetry', 'sessionListLoadMore', 'sessionMenu',
      'clearHistory', 'clearAcceptedSnapshots', 'historyUnreadable', 'historyPrefixUnavailable',
    ] as const;
    for (const key of added) {
      expect(tEn[key].length).toBeGreaterThan(0);
      expect(tZh[key].length).toBeGreaterThan(0);
    }
  });

  it('no longer claims that file protection or rollback is not provided', () => {
    expect(tEn.notice).not.toContain('File protection and rollback are not provided');
    expect(tEn.notice).not.toMatch(/not provided/i);
    expect(tZh.notice).not.toContain('不提供文件修改保护或回滚');
    expect(tEn.notice).toMatch(/review/i);
    expect(tEn.notice).toMatch(/snapshot/i);
    expect(tEn.notice).toMatch(/not undone/i);
    expect(tZh.notice).toContain('审查');
    expect(tZh.notice).toContain('快照');
    expect(tZh.notice).toContain('不会撤销');
  });

  it('maps host-confirmed coverage to one truthful notice and never shows a notice for a complete local record', () => {
    expect(historyNoticeKey('local', false)).toBeUndefined();
    expect(historyNoticeKey('local', true)).toBeUndefined();
    expect(historyNoticeKey('none', true)).toBe('historyUnavailable');
    expect(historyNoticeKey('none', false)).toBeUndefined();
    expect(historyNoticeKey('prefix-unavailable', true)).toBe('historyPrefixUnavailable');
    expect(historyNoticeKey('prefix-unavailable', false)).toBe('historyPrefixUnavailable');
    expect(historyNoticeKey('unreadable', true)).toBe('historyUnreadable');
    expect(historyNoticeKey('unreadable', false)).toBe('historyUnreadable');
    expect(tEn.historyUnreadable).toMatch(/left untouched/i);
    expect(tZh.historyUnreadable).toContain('原样保留');
  });

  it('adds no fixed-width class or inline width to the new controls and keeps wrapping/min-w-0', () => {
    const switcherHtml = renderToStaticMarkup(<SessionSwitcher {...switcherProps({
      sessionList: { status: 'error', items: [], message: 'error', nextCursor: 'next' },
    })} />);
    const menuHtml = renderToStaticMarkup(SessionMenu({
      t: tEn, post: noopPost, canClearHistory: true, canClearAcceptedSnapshots: true,
    }));
    for (const html of [switcherHtml, menuHtml]) {
      expect(html).not.toContain('style=');
      expect(html).not.toMatch(/\swidth=/);
      const classAttributes = [...html.matchAll(/class="([^"]*)"/g)].map(match => match[1]!);
      expect(classAttributes.length).toBeGreaterThan(0);
      for (const attributes of classAttributes) {
        for (const token of attributes.split(/\s+/)) {
          if (!/^(?:min-|max-)?w-/.test(token)) continue;
          expect(['min-w-0', 'max-w-full']).toContain(token);
        }
      }
    }
    expect(switcherHtml).toContain('min-w-0');
    expect(switcherHtml).toContain('flex-wrap');
    expect(menuHtml).toContain('min-w-0');
    expect(menuHtml).toContain('flex-wrap');
  });
});
