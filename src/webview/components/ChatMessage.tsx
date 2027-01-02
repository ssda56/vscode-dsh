import { memo, useState } from 'react';
import type { ToolCall } from '../../protocol/agentClient';
import type { SessionItem } from '../../shared/messages';
import type { Labels } from '../i18n';
import { chipSubject, isTerminalChip } from '../approvals';
import { Markdown, CopyButton } from './Markdown';

function formatUnknown(value: unknown): string | null {
  if (value === undefined) return null;
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  if (text === undefined) return null;
  return text.length > 4000 ? text.slice(0, 4000) + '\n… [truncated]' : text;
}

type OpenLocation = (itemId: string, index: number) => void;

const ToolDetails = memo(function ToolDetails({
  itemId, tool, t, openLocation,
}: {
  itemId: string; tool: ToolCall; t: Labels; openLocation: OpenLocation;
}) {
  const [opened, setOpened] = useState(false);
  const title = tool.title || tool.name || tool.kind || t.tool;
  const input = opened ? formatUnknown(tool.rawInput) : null;
  const output = opened ? formatUnknown(tool.rawOutput) : null;
  const statusText = tool.status
    ? { pending: t.activityPending, in_progress: t.activityLive, completed: t.activityDone, failed: t.failed }[tool.status]
    : undefined;
  return (
    <details className="dsh-event" onToggle={event => setOpened(event.currentTarget.open)}>
      <summary className="dsh-tool-summary">
        <span className="dsh-tool-dot" data-state={tool.status ?? undefined} aria-hidden="true" />
        <span className="dsh-tool-name" title={title}>{title}</span>
        {tool.status && <span className="dsh-tool-status" data-state={tool.status}>{statusText}</span>}
      </summary>
      {opened && (
        <div className="dsh-tool-body mt-2 space-y-2 text-xs">
          {tool.locations?.map((location, index) => (
            <button key={index} className="dsh-link block text-left break-all"
              onClick={() => openLocation(itemId, index)}>
              {location.path}{location.line ? `:${location.line}` : ''}
            </button>
          ))}
          {input && <pre className="dsh-tool-pre max-h-36 overflow-auto p-2">{input}</pre>}
          {output && <pre className="dsh-tool-pre max-h-36 overflow-auto p-2">{output}</pre>}
          {tool.content?.map((content, index) => {
            if (content.type === 'content' && content.content.type === 'text') return <Markdown t={t} key={index} text={content.content.text} />;
            if (content.type === 'diff') return <pre key={index} className="dsh-tool-pre max-h-36 overflow-auto p-2">{content.newText}</pre>;
            if (content.type === 'terminal') return <code key={index}>{content.terminalId}</code>;
            return null;
          })}
        </div>
      )}
    </details>
  );
});

export const ChatMessage = memo(function ChatMessage({
  item, t, openLocation,
}: {
  item: SessionItem; t: Labels; openLocation: OpenLocation;
}) {
  if (item.type === 'user') {
    return (
      <article className="dsh-user space-y-1.5">
        <Markdown t={t} text={item.text} />
        {item.chips.length > 0 && (
          <div className="dsh-user-chips">
            {item.chips.map((chip, index) => (
              <div key={chip.id} className="dsh-user-chip break-all text-xs text-vscode-muted">
                {chip.relativePath && !isTerminalChip(chip)
                  ? <button className="dsh-link text-left" onClick={() => openLocation(item.id, index)}>{chipSubject(chip, t)}</button>
                  : chipSubject(chip, t)}
                {isTerminalChip(chip) && typeof chip.exitCode === 'number' && ` · ${t.terminalExitCode} ${chip.exitCode}`}
                {isTerminalChip(chip) && chip.truncated && ` · ${t.terminalTruncated}`}
              </div>
            ))}
          </div>
        )}
        {item.status !== 'sent' && (
          <span className="dsh-user-status text-xs text-vscode-muted">
            {item.status === 'sending' ? t.sending : item.status === 'failed' ? t.failed : t.messageInterrupted}
          </span>
        )}
      </article>
    );
  }
  if (item.type === 'assistant') {
    return (
      <article className="dsh-reply">
        <div className="dsh-reply-body">
          <Markdown t={t} text={item.text} />
        </div>
        {item.text && (
          <div className="dsh-reply-actions">
            <CopyButton text={() => item.text} t={t} />
          </div>
        )}
      </article>
    );
  }
  if (item.type === 'thought') {
    return (
      <details className="dsh-event">
        <summary className="dsh-thought-summary cursor-pointer">{t.thought}</summary>
        <div className="mt-2"><Markdown t={t} text={item.text} /></div>
      </details>
    );
  }
  return <ToolDetails itemId={item.id} tool={item.tool} t={t} openLocation={openLocation} />;
});
