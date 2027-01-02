import { memo, useMemo, type ReactNode } from 'react';
import type { ApprovalRequestState, SessionItem, SessionState } from '../../shared/messages';
import type { Labels } from '../i18n';
import { approvalStatusText } from '../approvals';
import { Markdown } from './Markdown';

interface TimelineProps {
  state: SessionState;
  t: Labels;
  openLocation: (itemId: string, index: number) => void;
}

type TimelineKind = 'start' | 'user' | 'assistant' | 'thought' | 'tool' | 'approval' | 'end';

interface TimelineEvent {
  key: string;
  kind: TimelineKind;
  label: string;
  at?: string;
  status?: string;
  detail?: ReactNode;
  durationMs?: number;
  order: number;
}

function isoMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function formatClock(at: string | undefined, locale: string): string | undefined {
  const ms = isoMs(at);
  if (ms === undefined) return undefined;
  try {
    return new Intl.DateTimeFormat(locale === 'zh-CN' ? 'zh-CN' : 'en', { timeStyle: 'medium', hour12: false }).format(new Date(ms));
  } catch { return new Date(ms).toISOString(); }
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)} s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes} m ${Math.round(seconds % 60)} s`;
}

function shortText(value: string, max = 160): string {
  const collapsed = value.replace(/\s+/g, ' ').trim();
  return collapsed.length > max ? collapsed.slice(0, max - 1) + '…' : collapsed;
}

function toolStatusLabel(item: Extract<SessionItem, { type: 'tool' }>, t: Labels): string {
  switch (item.tool.status) {
    case 'pending': return t.activityPending;
    case 'in_progress': return t.activityLive;
    case 'completed': return t.activityDone;
    case 'failed': return t.failed;
    default: return t.notReported;
  }
}

function approvalTitle(item: ApprovalRequestState): string {
  return item.tool.title || item.tool.name || item.tool.command || item.tool.paths?.[0] || item.tool.toolCallId;
}

function itemEvents(state: SessionState, t: Labels, openLocation: TimelineProps['openLocation'], startOrder: number): TimelineEvent[] {
  const events: TimelineEvent[] = [];
  let order = startOrder;
  for (const item of state.items) {
    if (item.type === 'user') {
      events.push({ key: item.id, kind: 'user', label: t.timelineRequest, at: item.at, order: order++,
        detail: <p className="dsh-timeline-preview">{shortText(item.text, 240)}</p> });
    } else if (item.type === 'assistant') {
      events.push({ key: item.id, kind: 'assistant', label: t.timelineResponse, at: item.at, order: order++,
        detail: <p className="dsh-timeline-preview">{shortText(item.text, 240)}</p> });
    } else if (item.type === 'thought') {
      events.push({ key: item.id, kind: 'thought', label: t.timelineThought, at: item.at, order: order++,
        detail: <details className="dsh-event"><summary>{t.timelineThought}</summary><div className="mt-2"><Markdown t={t} text={item.text} /></div></details> });
    } else {
      const started = isoMs(item.at);
      const updated = isoMs(item.updatedAt);
      const durationMs = started !== undefined && updated !== undefined ? updated - started : undefined;
      const locations = item.tool.locations ?? [];
      events.push({ key: item.id, kind: 'tool', label: item.tool.title || item.tool.name || item.tool.kind || t.timelineTool,
        at: item.at, status: toolStatusLabel(item, t), durationMs, order: order++,
        detail: (
          <details className="dsh-event">
            <summary>{t.timelineTool}</summary>
            <div className="mt-2 space-y-1.5 text-xs">
              <p>{item.tool.kind ?? t.notReported} · {toolStatusLabel(item, t)}</p>
              {locations.map((location, index) => <button type="button" key={index} className="dsh-link block text-left break-all"
                onClick={() => openLocation(item.id, index)}>{location.path}{location.line ? `:${location.line}` : ''}</button>)}
            </div>
          </details>
        ) });
    }
  }
  for (const approval of state.approvals ?? []) {
    events.push({ key: 'approval-' + approval.requestId, kind: 'approval', label: t.timelineApproval,
      at: approval.requestedAt, status: approvalStatusText(approval, t),
      durationMs: isoMs(approval.requestedAt) !== undefined && isoMs(approval.settledAt) !== undefined
        ? (isoMs(approval.settledAt)! - isoMs(approval.requestedAt)!) : undefined,
      order: order++,
      detail: <div className="dsh-timeline-detail">
        <strong>{approvalTitle(approval)}</strong>
        {approval.tool.command && <p><span className="text-vscode-muted">{t.commandLabel}</span> <code>{shortText(approval.tool.command, 300)}</code></p>}
        {(approval.tool.paths ?? []).length > 0 && <p className="break-all"><span className="text-vscode-muted">{t.pathsLabel}</span> {approval.tool.paths.join(', ')}</p>}
      </div> });
  }
  return events;
}

export const Timeline = memo(function Timeline({ state, t, openLocation }: TimelineProps) {
  const events = useMemo(() => {
    const list: TimelineEvent[] = [];
    let order = 0;
    if (state.turnStartedAt && (state.activeTurnId || state.turnFinishedAt)) {
      list.push({ key: 'turn-start-' + state.turnStartedAt, kind: 'start', label: t.timelineTurnStart,
        at: state.turnStartedAt, order: order++ });
    }
    list.push(...itemEvents(state, t, openLocation, order));
    order += state.items.length + (state.approvals?.length ?? 0) + 1;
    if (state.turnFinishedAt) {
      const label = state.turnState === 'review' ? t.timelineReview
        : state.turnState === 'interrupted' ? t.timelineInterrupted
          : state.error ? t.failed : t.timelineEnded;
      const started = isoMs(state.turnStartedAt);
      const ended = isoMs(state.turnFinishedAt);
      list.push({ key: 'turn-end-' + state.turnFinishedAt, kind: 'end', label, at: state.turnFinishedAt,
        order, durationMs: started !== undefined && ended !== undefined ? ended - started : undefined });
    }
    list.sort((left, right) => {
      const a = isoMs(left.at);
      const b = isoMs(right.at);
      return a !== undefined && b !== undefined && a !== b ? a - b : left.order - right.order;
    });
    return list;
  }, [state.items, state.approvals, state.turnStartedAt, state.turnFinishedAt, state.activeTurnId, state.turnState, state.error, t, openLocation]);
  if (events.length === 0) return <div className="dsh-welcome"><p>{t.noTrace}</p></div>;
  return (
    <div className="dsh-timeline" role="list" aria-label={t.timelineTitle}>
      {events.map(event => {
        const clock = formatClock(event.at, state.locale);
        const duration = event.durationMs !== undefined ? formatDuration(event.durationMs) : undefined;
        return (
          <article key={event.key} className="dsh-timeline-event" role="listitem" data-kind={event.kind}>
            <span className="dsh-timeline-dot" aria-hidden="true">
              {event.kind === 'end' ? '✓' : event.kind === 'approval' ? '!' : event.kind === 'tool' ? '▸' : '●'}
            </span>
            <div className="dsh-timeline-body">
              <div className="dsh-timeline-meta">
                <strong>{event.label}</strong>
                {event.status && <span className="dsh-timeline-status">{event.status}</span>}
                <span>{clock ?? t.timelineNoTime}</span>
                {duration && <span>{t.timelineDuration}: {duration}</span>}
              </div>
              {event.detail}
            </div>
          </article>
        );
      })}
      {state.turnStartedAt && state.activeTurnId && (
        <p role="status" className="dsh-timeline-running">{t.timelineActive}…</p>
      )}
      {state.plan && state.plan.length > 0 && (
        <details className="dsh-event dsh-timeline-plan">
          <summary>{t.timelinePlan}</summary>
          <ol className="mt-2 space-y-1 text-xs">{state.plan.map((entry, index) => <li key={index}>
            <span className="text-vscode-muted">[{entry.status} · {entry.priority}]</span> {entry.content}
          </li>)}</ol>
        </details>
      )}
    </div>
  );
});
