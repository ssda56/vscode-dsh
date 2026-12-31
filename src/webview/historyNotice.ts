import type { SessionState } from '../shared/messages';

export type HistoryNoticeKey = 'historyUnreadable' | 'historyPrefixUnavailable' | 'historyUnavailable';

/**
 * Host-confirmed local-history coverage maps to one notice. A complete local record shows none;
 * missing history after resume keeps the legacy compatibility notice, never a fabricated replay.
 */
export function historyNoticeKey(
  coverage: SessionState['history']['coverage'],
  historyUnavailable: boolean,
): HistoryNoticeKey | undefined {
  if (coverage === 'unreadable') return 'historyUnreadable';
  if (coverage === 'prefix-unavailable') return 'historyPrefixUnavailable';
  if (coverage === 'local') return undefined;
  return historyUnavailable ? 'historyUnavailable' : undefined;
}
