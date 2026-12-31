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

function activityStatus(items: readonly ActivityItem[], t: Labels): string | undefined {
  const tools = items.flatMap(item => item.type === 'tool' ? [item.tool] : []);
  if (tools.some(tool => tool.status === 'failed')) return t.failed;
  if (tools.some(tool => tool.status === 'pending' || tool.status === 'in_progress')) return t.activityLive;
  if (tools.length && tools.every(tool => tool.status === 'completed')) return t.activityDone;
  return undefined;
}

export function ChatActivityGroup({ items, t, openLocation }: {
  items: readonly ActivityItem[];
  t: Labels;
  openLocation: (itemId: string, index: number) => void;
}) {
  const status = activityStatus(items, t);
  return <details className="dsh-activity-group" data-count={items.length}>
    <summary className="dsh-activity-summary">
      <span>{t.activityDetails}</span>
      <span className="dsh-activity-count">{items.length} {t.activitySteps}</span>
      {status && <span className="dsh-activity-status">{status}</span>}
    </summary>
    <div className="dsh-activity-items">
      {items.map(item => <ChatMessage key={item.id} item={item} t={t}
        openLocation={index => openLocation(item.id, index)} />)}
    </div>
  </details>;
}
