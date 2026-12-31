import type { ConfigChoice, ConfigOption } from '../protocol/agentClient';
import type { ExtToWebviewMessage, SessionState, WebviewToExtMessage } from '../shared/messages';
import { createClientId } from './clientId';
import { getVsCodeApi } from './vscodeApi';

export type SelectOption = Extract<ConfigOption, { type: 'select' }>;
type ConfigIntent = Extract<WebviewToExtMessage, { type: 'session/setConfig' }>;

/** Presentation names can collide across providers. ACP routes are opaque and must round-trip as-is. */
export function modelOptions(config: ConfigOption[]) {
  const selects = config.filter((option): option is SelectOption => option.type === 'select');
  return {
    model: selects.find(option => option.category === 'model' || option.id === 'model'),
    reasoning: selects.find(option => option.category === 'thought_level' || option.id === 'reasoning_effort'),
  };
}

export function catalogFor(option: SelectOption | undefined) {
  const counts = new Map<string, number>();
  for (const { value } of option?.choices ?? []) counts.set(value, (counts.get(value) ?? 0) + 1);
  const choices = option?.choices.filter(item => counts.get(item.value) === 1) ?? [];
  return {
    choices,
    ambiguous: choices.length !== (option?.choices.length ?? 0),
    current: choices.find(item => item.value === option?.currentValue),
    providerCount: new Set(choices.flatMap(item => item.group ? [item.group.id] : [])).size,
  };
}

export function filterGroups(choices: ConfigChoice[], query: string) {
  const terms = query.toLowerCase().trim().split(/\s+/);
  const groups = new Map<string | undefined, ConfigChoice[]>();
  for (const item of choices) {
    const searchable = [item.name, item.group?.name, item.group?.id].join(' ').toLowerCase();
    if (!terms.every(term => searchable.includes(term))) continue;
    const id = item.group?.id;
    const group = groups.get(id);
    if (group) group.push(item);
    else groups.set(id, [item]);
  }
  return [...groups.values()];
}

export function pickerKey(key: string, composing: boolean, active: number, count: number) {
  if (composing) return;
  if (key === 'Escape') return 'close';
  if (!count) return;
  if (key === 'Enter') return 'select';
  if (key === 'ArrowDown') return (active + 1) % count;
  if (key === 'ArrowUp') return (active + count - 1) % count;
}

export function canSetConfig(state: SessionState): boolean {
  return state.env.state === 'ready' && !!state.sessionId && state.sessionState === 'ready' &&
    state.turnState === 'idle' && !state.configPending && !state.checkpoint;
}

export function configIntent(state: SessionState, option: SelectOption, value: string): ConfigIntent | undefined {
  if (!canSetConfig(state) || !state.sessionId || option.currentValue === value || !state.config.includes(option) ||
      !catalogFor(option).choices.some(choice => choice.value === value)) return undefined;
  return {
    type: 'session/setConfig', configId: option.id, value, operationId: createClientId(),
    sessionId: state.sessionId, configRevision: state.configRevision ?? 0,
  };
}

export interface PendingModel {
  intent: ConfigIntent;
  connectionId: string | null;
  envRevision: number;
}

/** An unrelated draft update or another view's operation is not confirmation. */
export function modelResult(pending: PendingModel, { state, operationId }: ExtToWebviewMessage) {
  const { intent } = pending;
  if (state.env.state !== 'ready' || state.connectionId !== pending.connectionId ||
      state.envRevision !== pending.envRevision || state.sessionId !== intent.sessionId) return 'discard';
  if (operationId !== intent.operationId || state.configPending) return 'wait';
  const model = modelOptions(state.config).model;
  return !state.error && (state.configRevision ?? 0) > intent.configRevision && model?.id === intent.configId &&
    catalogFor(model).current?.value === intent.value ? 'confirmed' : 'discard';
}

// Only bounded fingerprints go into webview state, never raw route values, names or credentials.
async function fingerprint(value: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function recentState() {
  const previous = getVsCodeApi().getState();
  const state = previous && typeof previous === 'object' ? previous : {};
  const recent = 'recentModels' in state && Array.isArray(state.recentModels)
    ? state.recentModels.slice(0, 5).filter((key): key is string => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key)) : [];
  return { state, recent };
}

export async function rememberModel(value: string) {
  try {
    const key = await fingerprint(value);
    const { state, recent } = recentState();
    getVsCodeApi().setState({ ...state, recentModels: [key, ...recent.filter(id => id !== key)].slice(0, 5) });
  } catch { /* Recents are optional; they must never block communication with ACP. */ }
}

export async function recentModels(choices: ConfigChoice[]): Promise<string[]> {
  try {
    const { recent } = recentState();
    if (!recent.length) return [];
    const values = new Map(await Promise.all(choices.map(async item => [await fingerprint(item.value), item.value] as const)));
    return recent.flatMap(id => values.has(id) ? [values.get(id)!] : []);
  } catch { return []; }
}
