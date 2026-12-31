import { createContext, memo, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { labels, type Labels } from '../i18n';
import ReactMarkdown, { type ExtraProps } from 'react-markdown';
import remarkGfm from 'remark-gfm';

const CopyLabels = createContext<Labels>(labels.en);

export function CopyButton({ text, t }: { text: () => string; t: Labels }) {
  const [status, setStatus] = useState<'copy' | 'copied' | 'manualCopy'>('copy');
  useEffect(() => {
    if (status === 'copy') return;
    const timer = window.setTimeout(() => setStatus('copy'), 2200);
    return () => window.clearTimeout(timer);
  }, [status]);
  return <button type="button" className="dsh-copy" onClick={async () => {
    try {
      await navigator.clipboard.writeText(text());
      setStatus('copied');
    } catch { setStatus('manualCopy'); }
  }}><span aria-live="polite">{t[status]}</span></button>;
}

function CodeBlock({ children, node }: ExtraProps & { children?: ReactNode }) {
  const code = node?.children[0];
  const classes = code?.type === 'element' ? code.properties.className : undefined;
  const language = Array.isArray(classes) && classes.find(key => typeof key === 'string' && key.startsWith('language-'));
  const t = useContext(CopyLabels);
  const block = useRef<HTMLPreElement>(null);
  return <div className="dsh-code">
    <div className="dsh-code-bar"><span className="min-w-0 truncate">{typeof language === 'string' ? language.slice(9) : '</>'}</span>
      <CopyButton t={t} text={() => block.current?.textContent ?? ''} />
    </div>
    <pre ref={block} className="max-w-full overflow-auto p-3 text-xs">{children}</pre>
  </div>;
}

/** Safe Markdown only: no raw HTML, command links, remote images or injected nodes. */
export const Markdown = memo(function Markdown({ text, t }: { text: string; t: Labels }) {
  return (
    <CopyLabels.Provider value={t}><div className="dsh-markdown space-y-2 break-words">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        components={{
          a: ({ href, children }) => /^https?:\/\//i.test(href ?? '')
            ? <a href={href} target="_blank" rel="noreferrer">{children}</a>
            : <span>{children}</span>,
          img: ({ alt }) => <span>{alt ?? ''}</span>,
          pre: CodeBlock,
          code: ({ children, className }) => <code className={`${className ?? ''} break-words`}>{children}</code>,
          table: ({ children }) => <div className="max-w-full overflow-auto"><table>{children}</table></div>,
        }}
      >
        {text}
      </ReactMarkdown>
    </div></CopyLabels.Provider>
  );
});
