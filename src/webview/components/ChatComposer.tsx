import { useEffect, useRef, useState, type RefObject } from 'react';
import type { SessionState, WebviewToExtMessage } from '../../shared/messages';
import { labels } from '../i18n';
import { createClientId } from '../clientId';
import { footerPolicy, checkpointRecoveryState } from '../checkpoint';
import { modelOptions, type PendingModel } from '../modelCatalog';
import { Icon, IconButton } from './ChatControls';
import { ModelPicker, ReasoningPicker } from './ModelPicker';
import { ContextChipCard } from './ContextChipCard';
import { AddTerminalFailureButton, ManualPasteBox } from './ManualPasteBox';
import { PermissionPanel } from './PermissionPanel';

interface ComposerProps {
  state: SessionState;
  input: RefObject<HTMLTextAreaElement>;
  text: string;
  pending: boolean;
  canSend: boolean;
  edit: (text: string) => void;
  send: () => void;
  post: (message: WebviewToExtMessage) => void;
  onRequest: (model: PendingModel) => void;
}

export function ChatComposer({ state, input, text, pending, canSend, edit, send, post, onRequest }: ComposerProps) {
  const { draft, draftEpoch, env, usage } = state;
  const t = labels[state.locale];
  const policy = footerPolicy(state.turnState);
  const recovery = state.checkpoint && checkpointRecoveryState(state.checkpoint) === 'pending';
  const composing = useRef(false);
  const fileButton = useRef<HTMLButtonElement>(null);
  const [panel, setPanel] = useState<'context' | 'approval' | 'status'>();
  const disabled = env.state === 'restricted';
  const percent = usage && usage.size > 0 ? Math.round(100 * usage.used / usage.size) : undefined;
  useEffect(() => { setPanel(undefined); }, [state.sessionId, draftEpoch]);
  useEffect(() => { if (panel === 'context') fileButton.current?.focus(); }, [panel]);
  const pick = (type: 'context/addSelection' | 'context/referenceFile') => {
    if (pending || disabled) return;
    setPanel(undefined);
    input.current?.focus();
    post({ type, draftEpoch, draftRevision: draft.draftRevision });
  };
  return (
    <footer className="dsh-footer" onKeyDown={event => {
      if (panel && event.key === 'Escape' && !event.nativeEvent.isComposing) {
        setPanel(undefined);
        input.current?.focus();
      }
    }}>
      <div className="dsh-composer">
        {!disabled && <div className="dsh-context" hidden={panel !== 'context'}>
          <div className="flex flex-wrap gap-2">
            <button ref={fileButton} disabled={pending} onClick={() => pick('context/referenceFile')} title={t.fileHint}>@ {t.addFile}</button>
            <button disabled={pending} onClick={() => pick('context/addSelection')}>{t.addSelection}</button>
            <AddTerminalFailureButton draftEpoch={draftEpoch} t={t} post={post} />
          </div>
          <ManualPasteBox currentText={text} t={t} insertDraft={edit} />
        </div>}
       {panel === 'approval' && <p className="dsh-info">{t.approvalHelp}</p>}
        {panel === 'approval' && <PermissionPanel state={state} t={t} />}
        {state.activeEditor && <div className="dsh-current-file" title={t.currentFileHint}>
          <Icon name="files" />
          <span className="dsh-current-file-label">{t.currentFile}</span>
          <span className="dsh-current-file-path">{state.activeEditor.relativePath}</span>
          {state.activeEditor.dirty && <span className="dsh-current-file-dirty">{t.currentFileDirty}</span>}
        </div>}
        {draft.chips.length > 0 && <div className="dsh-attachments">
          {draft.chips.map(chip => <ContextChipCard key={chip.id} chip={chip} draftEpoch={draftEpoch} t={t} post={post} />)}
        </div>}
        <div className="dsh-input" data-text={text}>
          <textarea ref={input} title={t.composeKeys}
            className="block w-full bg-transparent p-2 text-vscode-inputFg"
            disabled={env.state === 'restricted'} aria-label={t.draft}
            placeholder={env.state === 'restricted' ? t.workspaceRequired : t.placeholder}
            rows={2} maxLength={65536} value={text}
            onCompositionStart={() => { composing.current = true; }}
            onCompositionEnd={() => { composing.current = false; }}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.shiftKey && canSend && !composing.current && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                send();
              }
            }}
            onChange={event => edit(event.target.value)}
          />
        </div>
        {!disabled && /(^|\s)@$/.test(text) && panel !== 'context' && <button className="dsh-file-suggestion"
          disabled={pending} onClick={() => pick('context/referenceFile')}>@ {t.addFile} · {t.fileHint}</button>}
        <div className="dsh-tools">
          <IconButton className="dsh-add" icon="plus" label={t.attach} disabled={disabled}
            aria-expanded={panel === 'context'} onClick={() => setPanel(panel === 'context' ? undefined : 'context')} />
          {env.state === 'ready' && <button className="dsh-permission" aria-expanded={panel === 'approval'}
            title={t.approvalHelp} aria-label={t.onRequest} onClick={() => setPanel(panel === 'approval' ? undefined : 'approval')}>
            <Icon name="shield" /><span>{t.onRequest}</span>
          </button>}
          <div className="dsh-route">
            {env.state === 'ready' && <ModelPicker state={state} post={post} onRequest={onRequest} />}
          </div>
          {policy.showCancel && state.activeTurnId
            ? <IconButton className="dsh-stop" icon="stop" label={state.turnState === 'preparing' ? t.cancelPreparing : t.stop}
                disabled={policy.cancelDisabled} onClick={() => post({ type: 'session/cancel', turnId: state.activeTurnId!, operationId: createClientId() })} />
            : <IconButton className="dsh-send" icon="send" label={t.send} disabled={!canSend} onClick={send} />}
        </div>
      </div>
      {state.configPending && <p role="status">{t.configPending}</p>}
      {state.turnState === 'review' && <p>{recovery ? t.reviewPendingRecoveryHint : t.reviewDraftHint}</p>}
      {state.sessionState === 'ready' && !modelOptions(state.config).model?.choices.length && <p>{t.noConfig}</p>}
      {policy.showP3ScopeNotice && <p>{t.preparingScopeNote}</p>}
      {env.state === 'ready' && <>
        <div className="dsh-meta">
          <ReasoningPicker state={state} post={post} />
          {usage && percent !== undefined && <span className="dsh-usage" title={`${usage.used} / ${usage.size}`}>
            <progress max={100} value={percent} aria-label={t.usage} />{t.usage} {percent}%
          </span>}
          <button aria-expanded={panel === 'status'} onClick={() => setPanel(panel === 'status' ? undefined : 'status')}>
            <span className="text-vscode-success">●</span> {t.connected} ⌄
          </button>
        </div>
        {panel === 'status' && <div className="dsh-info">
          <p>{env.agentName} · {env.dshPath} {env.cliVersion}</p>
          <p>{state.auth === 'verified' ? t.verified : state.auth === 'auth_missing' ? t.authMissing : t.unknown}</p>
          <p>{t.scope} · {t.notice}</p>
        </div>}
        {usage && <p hidden={panel !== 'status'}>{t.usage}: {usage.used} / {usage.size}
          {usage.cost ? ` · ${usage.cost.amount} ${usage.cost.currency}` : ''}</p>}
      </>}
    </footer>
  );
}
