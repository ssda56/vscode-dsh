import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { EnvStatus, SessionItem, SessionState } from '../shared/messages';
import { labels } from './i18n';
import { PermissionPanel } from './components/PermissionPanel';
import { SessionDrawer } from './components/SessionDrawer';
import { Timeline } from './components/Timeline';
import { App } from './App';
import { groupChatItems } from './components/ActivityGroup';
import { ReasoningPicker } from './components/ModelPicker';

const t = labels.en;
const caps = { list: true, resume: true, close: true, image: false };
const env: EnvStatus = { state: 'ready', agentName: 'DSH', dshPath: 'bin.js', capabilities: caps };
function state(overrides: Partial<SessionState> = {}): SessionState {
  return {
    version: 1, envRevision: 0, draftEpoch: 0, locale: 'en', env, auth: 'unknown',
    draft: { text: '', chips: [], draftRevision: 0 }, connectionId: 'conn', sessionState: 'ready', sessionId: 's1',
    canResume: false, historyUnavailable: false, sessionList: { status: 'ready', items: [] },
    history: { coverage: 'none' }, canSwitch: true, canClearHistory: false, canClearAcceptedSnapshots: false,
    turnState: 'idle', config: [], configRevision: 1, configPending: false, items: [], approvals: [], error: null,
    ...overrides,
  };
}

describe('P6.3 reasoning and permission surfaces', () => {
  it('shows only ACP-provided reasoning levels and preserves opaque current values', () => {
    const config = [{
      id: 'reasoning_effort', name: 'Reasoning', category: 'thought_level', type: 'select' as const, currentValue: ' deep value ',
      choices: [{ value: ' deep value ', name: 'Deep' }, { value: 'quick', name: 'Quick' }],
    }];
    const html = renderToStaticMarkup(<ReasoningPicker state={state({ config })} post={() => {}} />);
    expect(html).toContain('Deep');
    expect(html).toContain('aria-haspopup="listbox"');
    expect(html).not.toContain('role="listbox"');
    expect(renderToStaticMarkup(<ReasoningPicker state={state({ config: [], configPending: true })} post={() => {}} />)).toBe('');
    expect(renderToStaticMarkup(<ReasoningPicker state={state({ config, configPending: true })} post={() => {}} />)).toContain('disabled=""');
  });

  it('states the per-request permission policy and never renders a mode switcher', () => {
    const html = renderToStaticMarkup(<PermissionPanel state={state({ approvals: [{
      requestId: 'r1', turnId: 't1', sessionId: 's1', toolCallId: 'c1', status: 'pending', options: ['allow_once'],
      tool: { toolCallId: 'c1', command: 'echo safe', paths: [] },
    }] })} t={t} />);
    expect(html).toContain(t.permissionPolicy);
    expect(html).toContain(t.permissionPolicyNote);
    expect(html).toContain(`${t.permissionPending}: 1`);
    expect(html).not.toContain('<select');
    expect(html).not.toContain('role="radio"');
  });
});

describe('P6.4 session drawer', () => {
  it('groups pinned/current/local sessions and exposes search, pin, rename and pagination controls', () => {
    const now = Date.now();
    const yesterday = new Date(now - 24 * 60 * 60 * 1000).toISOString();
    const html = renderToStaticMarkup(<SessionDrawer t={t} post={() => {}} locale="en" env={env}
      sessionList={{ status: 'ready', nextCursor: 'next', items: [
        { sessionId: 'pinned', cwd: 'D:/work', title: 'Pinned task', pinned: true, updatedAt: new Date(now).toISOString() },
        { sessionId: 'other', cwd: 'D:/work', title: 'Recent task', updatedAt: new Date(now).toISOString() },
        { sessionId: 'old', cwd: 'D:/work', title: 'Old task', updatedAt: yesterday },
      ] }} sessionState="ready" connectionId="conn" currentSessionId="s1" currentTitle="Current task"
      currentPinned={false} canSwitch onClose={() => {}} />);
    expect(html).toContain(t.sessionsTitle);
    expect(html).toContain(t.sessionPinnedGroup);
    expect(html).toContain(t.sessionToday);
    expect(html).toContain(t.sessionYesterday);
    expect(html).toContain(t.sessionCurrent);
    expect(html).toContain('Pinned task');
    expect(html).toContain('Current task');
    expect(html).toContain(t.sessionSearchPlaceholder);
    expect(html).toContain(t.sessionListLoadMore);
    expect(html).toContain(t.sessionRename);
    expect(html).toContain(t.sessionPin);
    expect(html).toContain('disabled=""');
  });
});

describe('P6.5 task timeline', () => {
  it('shows host timestamps, tool status and duration without leaking raw tool output', () => {
    const html = renderToStaticMarkup(<Timeline state={state({
      turnState: 'idle', turnStartedAt: '2026-04-01T10:00:00.000Z', turnFinishedAt: '2026-04-01T10:00:03.000Z',
      items: [
        { id: 'u1', type: 'user', text: 'Inspect the project', chips: [], turnId: 't1', operationId: 'op', status: 'sent', at: '2026-04-01T10:00:00.000Z' },
        { id: 'a1', type: 'assistant', text: 'The answer is in the file.', blocks: [], turnId: 't1', at: '2026-04-01T10:00:02.000Z' },
        { id: 'tool1', type: 'tool', turnId: 't1', toolCallId: 'c1', at: '2026-04-01T10:00:01.000Z', updatedAt: '2026-04-01T10:00:02.000Z',
          tool: { toolCallId: 'c1', title: 'Read main.ts', kind: 'read', status: 'completed', locations: [{ path: 'src/main.ts', line: 12 }], rawOutput: 'RAW_TOOL_SECRET' } },
      ],
      approvals: [{ requestId: 'r1', turnId: 't1', sessionId: 's1', toolCallId: 'c1', status: 'allow_once', options: ['allow_once'],
        requestedAt: '2026-04-01T10:00:00.500Z', settledAt: '2026-04-01T10:00:01.000Z', tool: { toolCallId: 'c1', command: 'npm test', paths: [] } }],
    })} t={t} openLocation={() => {}} />);
    expect(html).toContain(t.timelineTitle);
    expect(html).toContain(t.timelineTurnStart);
    expect(html).toContain(t.timelineApproval);
    expect(html).toContain(t.timelineTool);
    expect(html).toContain('Read main.ts');
    expect(html).toContain('src/main.ts');
    expect(html).toContain(t.activityDone);
    expect(html).toContain(`${t.timelineDuration}: 3.0 s`);
    expect(html).not.toContain('RAW_TOOL_SECRET');
  });
});


describe('P6.6 current file and folded activity', () => {
  it('groups contiguous reasoning/tool items but keeps user messages and replies separate', () => {
    const items: SessionItem[] = [
      { id: 'u1', type: 'user', text: 'Read the guide', chips: [], turnId: 't1', operationId: 'op', status: 'sent' },
      { id: 'r1', type: 'thought', text: 'Look at the file', blocks: [], turnId: 't1' },
      { id: 't1', type: 'tool', toolCallId: 'c1', turnId: 't1', tool: { toolCallId: 'c1', title: 'Read guide', status: 'completed' } },
      { id: 'r2', type: 'thought', text: 'Then summarize', blocks: [], turnId: 't1' },
      { id: 'a1', type: 'assistant', text: 'Summary', blocks: [], turnId: 't1' },
      { id: 't2', type: 'tool', toolCallId: 'c2', turnId: 't1', tool: { toolCallId: 'c2', title: 'Next', status: 'in_progress' } },
    ];
    const entries = groupChatItems(items);
    expect(entries.map(entry => entry.kind)).toEqual(['item', 'activity', 'item', 'activity']);
    expect(entries[1]?.kind === 'activity' && entries[1].items.map(item => item.id)).toEqual(['r1', 't1', 'r2']);
  });

  it('renders the active file and one collapsed activity group in the chat', () => {
    const items: SessionItem[] = [
      { id: 'u1', type: 'user', text: 'Read the guide', chips: [], turnId: 't1', operationId: 'op', status: 'sent' },
      { id: 'r1', type: 'thought', text: 'Look at the file', blocks: [], turnId: 't1' },
      { id: 't1', type: 'tool', toolCallId: 'c1', turnId: 't1', tool: { toolCallId: 'c1', title: 'Read guide', status: 'completed' } },
      { id: 'r2', type: 'thought', text: 'Then summarize', blocks: [], turnId: 't1' },
      { id: 'a1', type: 'assistant', text: 'Summary', blocks: [], turnId: 't1' },
    ];
    const html = renderToStaticMarkup(<App initialSnapshot={state({
      activeEditor: { relativePath: 'docs/guide.md', languageId: 'markdown', dirty: true },
      items,
    })} />);
    expect(html).toContain('docs/guide.md');
    expect(html).toContain(t.currentFile);
    expect(html).toContain(t.currentFileDirty);
    expect(html).toContain(t.activityDetails);
    expect(html).toContain(`${3} ${t.activitySteps}`);
    expect(html).toContain('<details class="dsh-activity-group" data-count="3">');
    expect(html).not.toContain('open=""');
    expect(html).toContain('Read the guide');
    expect(html).toContain('Summary');
  });
});
