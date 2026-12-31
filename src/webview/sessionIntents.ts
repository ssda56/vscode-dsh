import type { WebviewToExtMessage } from '../shared/messages';
import { createClientId } from './clientId';

/** Strict P4 intents: closed key sets; views supply only a fresh operation id and an opaque cursor. */
export function sessionListIntent(cursor?: string): WebviewToExtMessage {
  const operationId = createClientId();
  return cursor === undefined ? { type: 'session/list', operationId } : { type: 'session/list', operationId, cursor };
}

export function sessionSwitchIntent(sessionId: string): WebviewToExtMessage {
  return { type: 'session/switch', operationId: createClientId(), sessionId };
}

export function clearHistoryIntent(): WebviewToExtMessage {
  return { type: 'history/clear', operationId: createClientId() };
}

export function clearAcceptedSnapshotsIntent(): WebviewToExtMessage {
  return { type: 'checkpoint/clearAccepted', operationId: createClientId() };
}
