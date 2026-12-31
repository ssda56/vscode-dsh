import type { WebviewToExtMessage } from '../shared/messages';

interface VsCodeApi {
  postMessage(message: WebviewToExtMessage): void;
  getState(): unknown;
  setState(state: unknown): void;
}

declare global {
  interface Window {
    acquireVsCodeApi?: () => VsCodeApi;
  }
}

let cachedApi: VsCodeApi | null = null;

/** Exact strict intent for attaching the host-owned latest terminal failure. Never carries text/command/exitCode. */
export function addTerminalFailureIntent(draftEpoch: number): WebviewToExtMessage {
  return { type: 'context/addTerminalFailure', draftEpoch };
}

export function getVsCodeApi(): VsCodeApi {
  if (cachedApi) {
    return cachedApi;
  }
  if (typeof window !== 'undefined' && typeof window.acquireVsCodeApi === 'function') {
    cachedApi = window.acquireVsCodeApi();
    return cachedApi;
  }
  // Fallback stub for standalone browser preview (`npm run dev:webview`)
  cachedApi = {
    postMessage: (msg) => {
      if (msg.type === 'webview/ready') {
        window.postMessage({ type: 'state/snapshot', state: { version: 0, envRevision: 0, draftEpoch: 0, locale: 'en',
          env: { state: 'dsh_missing' }, auth: 'unknown', draft: { text: '', chips: [], draftRevision: 0 },
          connectionId: null, sessionState: 'none', canResume: false, historyUnavailable: false,
          sessionList: { status: 'idle', items: [] }, history: { coverage: 'none' },
          canSwitch: false, canClearHistory: false, canClearAcceptedSnapshots: false,
          turnState: 'idle', config: [], configPending: false, items: [], approvals: [], error: null } }, window.location.origin);
      }
    },
    getState: () => undefined,
    setState: () => {},
  };
  return cachedApi;
}
