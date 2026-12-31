import { useEffect, useId, useRef, useState } from 'react';
import type { ConfigChoice } from '../../protocol/agentClient';
import type { SessionState, WebviewToExtMessage } from '../../shared/messages';
import { labels } from '../i18n';
import {
  canSetConfig, catalogFor, configIntent, filterGroups, modelOptions, pickerKey, recentModels, type PendingModel,
} from '../modelCatalog';

type Post = (message: WebviewToExtMessage) => void;
type Catalog = ReturnType<typeof catalogFor>;

function routeName(choice: ConfigChoice) {
  return choice.group ? `${choice.group.name} / ${choice.name}` : choice.name;
}

function ModelSource({ state, catalog, post }: { state: SessionState; catalog: Catalog; post: Post }) {
  const { env } = state;
  if (env.state !== 'ready') return null;
  const t = labels[state.locale];
  const source = env.launchSource === 'configured' ? t.cliConfigured : env.launchSource === 'auto' ? t.cliAuto : t.notReported;
  const overlay = env.modelPatch === undefined ? t.notReported : env.modelPatch ? t.patchSupplied : t.patchOff;
  return (
    <section className="dsh-model-source" aria-label={t.modelSource}>
      <strong>{t.providers} {catalog.providerCount || t.notReported} · {t.modelCount} {catalog.choices.length}</strong>
      {catalog.ambiguous && <p role="alert" className="text-vscode-warning">{t.modelDuplicates}</p>}
      <p>{t.modelSourceHelp}</p>
      <dl>
        <dt>DSH CLI</dt><dd>{env.cliVersion || t.notReported} · {source}</dd>
        <dt>Node</dt><dd>{env.nodeVersion || t.notReported}</dd>
        <dt>ACP --patch</dt><dd>{overlay}</dd>
        <dt>{t.cliPath}</dt><dd>{env.dshPath}</dd>
      </dl>
      <p>{t.modelRefreshHelp}</p>
      <div className="flex flex-wrap gap-3">
        <button className="dsh-link" onClick={() => post({ type: 'env/settings' })}>{t.settings}</button>
        <button className="dsh-link" onClick={() => post({ type: 'env/openOutput' })}>{t.log}</button>
      </div>
    </section>
  );
}

interface ModelPanelProps {
  catalog: Catalog;
  state: SessionState;
  post: Post;
  select: (value: string) => void;
  close: () => void;
}

export function ModelPanel({ catalog, state, post, select, close }: ModelPanelProps) {
  const { choices, current } = catalog;
  const t = labels[state.locale];
  const id = useId();
  const search = useRef<HTMLInputElement>(null);
  const info = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState('');
  const [hovered, setHovered] = useState(current?.value);
  const [recent, setRecent] = useState<string[]>([]);
  const [onlyRecent, setOnlyRecent] = useState(false);
  const canPick = canSetConfig(state) && choices.length > 0;
  const [diagnostics, setDiagnostics] = useState(false);
  const showInfo = !canPick || diagnostics;
  const canRefresh = state.turnState === 'idle' && !state.configPending && !state.checkpoint &&
    state.sessionState !== 'creating' && state.sessionState !== 'resuming';
  const groups = filterGroups(onlyRecent ? choices.filter(choice => recent.includes(choice.value)) : choices, query);
  const visible = groups.flat();
  const activeIndex = Math.max(0, visible.findIndex(choice => choice.value === hovered));
  const active = visible[activeIndex];
  const activeId = active ? `${id}-${activeIndex}` : undefined;

  useEffect(() => {
    let mounted = true;
    void recentModels(choices).then(values => { if (mounted) setRecent(values); });
    return () => { mounted = false; };
  }, [state.configRevision]);
  useEffect(() => { (showInfo ? info : search).current?.focus(); }, [showInfo]);
  useEffect(() => {
    if (activeId && !showInfo) document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' });
  }, [activeId, showInfo, query, onlyRecent]);

  const choose = (choice: ConfigChoice) => {
    if (!canPick) return;
    close();
    if (choice.value !== current?.value) select(choice.value);
  };
  let index = 0;
  return (
    <div className="dsh-model-panel" role="dialog" aria-label={t.model} onKeyDown={event => {
      if (event.target !== search.current && event.key !== 'Escape') return;
      const action = pickerKey(event.key, event.nativeEvent.isComposing || event.keyCode === 229, activeIndex, visible.length);
      if (action === undefined) return;
      event.preventDefault();
      event.stopPropagation();
      if (action === 'close') close();
      else if (action === 'select') choose(active!);
      else setHovered(visible[action]!.value);
    }}>
      {!showInfo && <>
        <div className="dsh-model-search">
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5">
            <circle cx="8" cy="8" r="5.5" /><path d="m12 12 5 5" />
          </svg>
          <input ref={search} role="combobox" aria-autocomplete="list" aria-expanded="true" aria-controls={id}
            aria-activedescendant={activeId} aria-label={t.searchModels} placeholder={t.searchModels} spellCheck={false}
            autoComplete="off" value={query} onChange={event => { setQuery(event.target.value); setHovered(undefined); }} />
          {recent.length > 0 && <button aria-pressed={onlyRecent} onClick={() => {
            setOnlyRecent(!onlyRecent);
            setHovered(undefined);
            search.current?.focus();
          }}>{t.recentModels}</button>}
        </div>
        <div id={id} role="listbox" className="dsh-model-list" aria-label={t.model}>
          {groups.map(group => {
            const provider = group[0]!.group;
            const name = provider?.name || provider?.id || t.otherModels;
            return <div key={JSON.stringify(provider?.id) ?? 'ungrouped'} role="group" aria-label={name}>
              <div className="dsh-model-provider" title={provider?.id}>{name}</div>
              {group.map(choice => {
                const optionId = `${id}-${index++}`;
                const selected = choice.value === current?.value;
                return <div role="option" id={optionId} key={choice.value} aria-selected={selected}
                  title={choice.description || routeName(choice)} data-active={choice === active}
                  onMouseDown={event => event.preventDefault()} onMouseMove={() => setHovered(choice.value)}
                  onClick={() => choose(choice)}>
                  <span>{choice.name}</span>{selected && <span aria-hidden="true">✓</span>}
                </div>;
              })}
            </div>;
          })}
        </div>
        {!active && <p role="status" className="p-3 text-vscode-muted">{t.modelsNotFound}</p>}
      </>}
      {showInfo && <ModelSource state={state} catalog={catalog} post={post} />}
      <div className="dsh-model-actions">
        <button ref={info} onClick={() => canPick ? setDiagnostics(!diagnostics) : close()}>
          {!canPick ? t.closePicker : diagnostics ? t.backToModels : t.modelSource}
          {!showInfo && catalog.ambiguous &&
            <span className="text-vscode-warning"> ⚠</span>}
        </button>
        <button disabled={!canRefresh} title={t.modelRefreshHelp} onClick={() => {
          close();
          post({ type: 'env/refreshModels', envRevision: state.envRevision });
        }}>↻ {t.refreshModels}</button>
      </div>
    </div>
  );
}

export function ModelPicker({ state, post, onRequest }: {
  state: SessionState; post: Post; onRequest: (request: PendingModel) => void;
}) {
  const t = labels[state.locale];
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const { model } = modelOptions(state.config);
  const catalog = catalogFor(model);
  const current = catalog.current;
  const title = current ? routeName(current) : catalog.choices.length ? t.chooseModel : t.modelSource;
  const close = () => { setOpen(false); trigger.current?.focus(); };

  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
    };
  }, [open]);
  useEffect(() => { setOpen(false); }, [state.sessionId, state.connectionId, state.configRevision]);

  return (
    <div ref={root} className="min-w-0 max-w-full">
      <button ref={trigger} className="dsh-model-trigger" title={title} aria-label={`${t.model}: ${title}`}
        aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="truncate" aria-live="polite">{title}</span>
        <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor"><path d="m2 4 4 4 4-4" /></svg>
      </button>
      {open && <ModelPanel state={state} catalog={catalog} close={close} post={post} select={value => {
        const intent = model && configIntent(state, model, value);
        if (!intent) return;
        onRequest({ intent, connectionId: state.connectionId, envRevision: state.envRevision });
        post(intent);
      }} />}
    </div>
  );
}

export function ReasoningPicker({ state, post }: { state: SessionState; post: Post }) {
  const t = labels[state.locale];
  const { reasoning } = modelOptions(state.config);
  const efforts = catalogFor(reasoning);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  useEffect(() => { setOpen(false); }, [state.sessionId, state.connectionId, state.configRevision]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
    };
  }, [open]);
  if (!reasoning || !efforts.choices.length) return null;
  const choices = efforts.choices;
  const currentIndex = Math.max(0, choices.findIndex(choice => choice.value === reasoning.currentValue));
  const close = () => { setOpen(false); trigger.current?.focus(); };
  const choose = (value: string) => {
    setOpen(false);
    trigger.current?.focus();
    const intent = configIntent(state, reasoning, value);
    if (intent) post(intent);
  };
  const move = (delta: number) => {
    const next = (active + delta + choices.length) % choices.length;
    setActive(next);
    root.current?.querySelector<HTMLButtonElement>('[data-reasoning-index="' + next + '"]')?.focus();
  };
  return (
    <div ref={root} className="dsh-reasoning">
      <span className="dsh-reasoning-label">{t.reasoning}</span>
      <button ref={trigger} type="button" className="dsh-reasoning-trigger" disabled={!canSetConfig(state)}
        title={`${t.reasoning}: ${efforts.current?.name ?? t.notReported}`} aria-haspopup="listbox" aria-expanded={open}
        aria-label={`${t.reasoning}: ${efforts.current?.name ?? t.notReported}`} onClick={() => {
          setActive(currentIndex);
          setOpen(!open);
        }}>
        <span className="truncate">{efforts.current?.name ?? t.notReported}</span>
        <span aria-hidden="true">⌄</span>
      </button>
      {open && <div className="dsh-reasoning-panel" role="dialog" aria-label={t.reasoningChoose} onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); close(); }
        else if (event.key === 'ArrowDown') { event.preventDefault(); move(1); }
        else if (event.key === 'ArrowUp') { event.preventDefault(); move(-1); }
      }}>
        <div role="listbox" aria-label={t.reasoning} className="dsh-reasoning-list">
          {choices.map((choice, index) => <button type="button" role="option" key={choice.value}
            data-reasoning-index={index} aria-selected={choice.value === reasoning.currentValue}
            title={choice.description} onMouseMove={() => setActive(index)}
            onFocus={() => setActive(index)} onClick={() => choose(choice.value)}>
            <span>{choice.name}</span>{choice.value === reasoning.currentValue && <span aria-hidden="true">✓</span>}
          </button>)}
        </div>
      </div>}
    </div>
  );
}
