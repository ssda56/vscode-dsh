import { memo } from 'react';
import type { SessionItem } from '../../shared/messages';
import type { Labels } from '../i18n';
import { ChatMessage } from './ChatMessage';

export type ActivityItem = Extract<SessionItem, { type: 'thought' | 'tool' }>;
export type ChatDisplayEntry =
  | { kind: 'item'; item: SessionItem }
  | { kind: 'activity'; items: ActivityItem[] };

/** Fold contiguous reasoning/tool activity; user messages and final replies stay visible. */
export function groupChatItems(items: readonly SessionItem[]): ChatDisplayEntry[] {
  const entries: ChatDisplayEntry[] = [];
  let activity: ActivityItem[] = [];
  const flush = () => {
    if (activity.length) entries.push({ kind: 'activity', items: activity });
    activity = [];
  };
  for (const item of items) {
    if (item.type === 'thought' || item.type === 'tool') {
      activity.push(item);
    } else {
      flush();
      entries.push({ kind: 'item', item });
    }
  }
  flush();
  return entries;
}

function activityState(items: readonly ActivityItem[], t: Labels): { label?: string; state?: 'failed' | 'in_progress' | 'completed' } {
  const tools = items.flatMap(item => item.type === 'tool' ? [item.tool] : []);
  if (tools.some(tool => tool.status === 'failed')) return { label: t.failed, state: 'failed' };
  if (tools.some(tool => tool.status === 'pending' || tool.status === 'in_progress')) return { label: t.activityLive, state: 'in_progress' };
  if (tools.length && tools.every(tool => tool.status === 'completed')) return { label: t.activityDone, state: 'completed' };
  return {};
}

export const ChatActivityGroup = memo(function ChatActivityGroup({ items, t, openLocation }: {
  items: readonly ActivityItem[];
  t: Labels;
  openLocation: (itemId: string, index: number) => void;
}) {
  const { label: status, state } = activityState(items, t);
  return (
    <details className="dsh-activity-group" data-count={items.length}>
      <summary className="dsh-activity-summary" data-state={state}>
        <span className="dsh-activity-dot" data-state={state} aria-hidden="true" />
        <span className="dsh-activity-title">{t.activityDetails}</span>
        <span className="dsh-activity-count">{items.length} {t.activitySteps}</span>
        {status && <span className="dsh-activity-status" data-state={state}>{status}</span>}
      </summary>
      <div className="dsh-activity-items">
        {items.map(item => <ChatMessage key={item.id} item={item} t={t} openLocation={openLocation} />)}
      </div>
    </details>
  );
});
