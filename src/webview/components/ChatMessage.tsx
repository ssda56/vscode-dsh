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

type OpenLocation = (index: number) => void;

function ToolDetails({ tool, t, openLocation }: { tool: ToolCall; t: Labels; openLocation: OpenLocation }) {
  const title = tool.title || tool.name || tool.kind || t.tool;
  const input = formatUnknown(tool.rawInput);
  const output = formatUnknown(tool.rawOutput);
  return (
    <details className="dsh-event">
      <summary className="dsh-tool-summary">
        <span className="dsh-tool-name" title={title}>{title}</span>
        {tool.status && <span className="dsh-tool-status" data-state={tool.status}>
          {{ pending: t.activityPending, in_progress: t.activityLive, completed: t.activityDone, failed: t.failed }[tool.status]}
        </span>}
      </summary>
      <div className="mt-2 space-y-2 text-xs">
        {tool.locations?.map((location, index) => <button key={index} className="dsh-link block text-left break-all"
          onClick={() => openLocation(index)}>{location.path}{location.line ? `:${location.line}` : ''}</button>)}
        {input && <pre className="max-h-36 overflow-auto bg-vscode-editorBg p-2">{input}</pre>}
        {output && <pre className="max-h-36 overflow-auto bg-vscode-editorBg p-2">{output}</pre>}
        {tool.content?.map((content, index) => {
          if (content.type === 'content' && content.content.type === 'text') return <Markdown t={t} key={index} text={content.content.text} />;
          if (content.type === 'diff') return <pre key={index} className="max-h-36 overflow-auto bg-vscode-editorBg p-2">{content.newText}</pre>;
          if (content.type === 'terminal') return <code key={index}>{content.terminalId}</code>;
          return null;
        })}
      </div>
    </details>
  );
}

export function ChatMessage({ item, t, openLocation }: { item: SessionItem; t: Labels; openLocation: OpenLocation }) {
  if (item.type === 'user') {
    return (
      <article className="dsh-user space-y-1">
        <Markdown t={t} text={item.text} />
        {item.chips.map((chip, index) => <div key={chip.id} className="break-all text-xs text-vscode-muted">
          {chip.relativePath && !isTerminalChip(chip)
            ? <button className="dsh-link text-left" onClick={() => openLocation(index)}>{chipSubject(chip, t)}</button>
            : chipSubject(chip, t)}
          {isTerminalChip(chip) && typeof chip.exitCode === 'number' && ` · ${t.terminalExitCode} ${chip.exitCode}`}
          {isTerminalChip(chip) && chip.truncated && ` · ${t.terminalTruncated}`}
        </div>)}
        {item.status !== 'sent' && <span className="text-xs text-vscode-muted">{item.status === 'sending' ? t.sending : item.status === 'failed' ? t.failed : t.messageInterrupted}</span>}
      </article>
    );
  }
  if (item.type === 'assistant') return <article className="dsh-reply">
    <Markdown t={t} text={item.text} />
    {item.text && <CopyButton text={() => item.text} t={t} />}
  </article>;
  if (item.type === 'thought') {
    return <details className="dsh-event"><summary className="cursor-pointer">{t.thought}</summary><div className="mt-2"><Markdown t={t} text={item.text} /></div></details>;
  }
  return <ToolDetails tool={item.tool} t={t} openLocation={openLocation} />;
}
