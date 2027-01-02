import { createContext, isValidElement, memo, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { labels, type Labels } from '../i18n';
import ReactMarkdown, { type ExtraProps } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { HighlightedCode } from './syntaxHighlight';

const CopyLabels = createContext<Labels>(labels.en);

export function CopyButton({ text, t }: { text: () => string; t: Labels }) {
  const [status, setStatus] = useState<'copy' | 'copied' | 'manualCopy'>('copy');
  useEffect(() => {
    if (status === 'copy') return;
    const timer = window.setTimeout(() => setStatus('copy'), 2200);
    return () => window.clearTimeout(timer);
  }, [status]);
  return (
    <button type="button" className="dsh-copy" data-copied={status === 'copied' ? 'true' : undefined} onClick={async () => {
      try {
        await navigator.clipboard.writeText(text());
        setStatus('copied');
      } catch { setStatus('manualCopy'); }
    }}>
      <span aria-live="polite">{status === 'copied' ? `✓ ${t.copied}` : t[status]}</span>
    </button>
  );
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children);
  return '';
}

function CodeBlock({ children, node }: ExtraProps & { children?: ReactNode }) {
  const codeNode = node?.children[0];
  const classes = codeNode?.type === 'element' ? codeNode.properties.className : undefined;
  const languageClass = Array.isArray(classes) && classes.find(key => typeof key === 'string' && key.startsWith('language-'));
  const language = typeof languageClass === 'string' ? languageClass.slice(9) : '';
  const t = useContext(CopyLabels);
  const block = useRef<HTMLPreElement>(null);
  const rawCode = extractText(children);
  return (
    <div className="dsh-code">
      <div className="dsh-code-bar">
        <span className="dsh-code-lang min-w-0 truncate">{language || 'code'}</span>
        <CopyButton t={t} text={() => block.current?.textContent ?? rawCode} />
      </div>
      <pre ref={block} className="max-w-full overflow-auto p-3 text-xs">
        {language
          ? <code className={`language-${language}`}><HighlightedCode code={rawCode} language={language} /></code>
          : isValidElement(children) ? children : <code>{children}</code>}
      </pre>
    </div>
  );
}

const REMARK_PLUGINS = [remarkGfm];

const MARKDOWN_COMPONENTS = {
  a: ({ href, children }: { href?: string; children?: ReactNode }) => /^https?:\/\//i.test(href ?? '')
    ? <a href={href} target="_blank" rel="noreferrer">{children}</a>
    : <span>{children}</span>,
  img: ({ alt }: { alt?: string }) => <span>{alt ?? ''}</span>,
  pre: CodeBlock,
  code: ({ children, className }: { children?: ReactNode; className?: string }) =>
    <code className={className ? `${className} break-words` : 'break-words'}>{children}</code>,
  table: ({ children }: { children?: ReactNode }) => <div className="dsh-table-wrap max-w-full overflow-auto"><table>{children}</table></div>,
};

/** Safe Markdown only: no raw HTML, command links, remote images or injected nodes. */
export const Markdown = memo(function Markdown({ text, t }: { text: string; t: Labels }) {
  return (
    <CopyLabels.Provider value={t}>
      <div className="dsh-markdown space-y-2.5 break-words">
        <ReactMarkdown
          remarkPlugins={REMARK_PLUGINS}
          skipHtml
          components={MARKDOWN_COMPONENTS}
        >
          {text}
        </ReactMarkdown>
      </div>
    </CopyLabels.Provider>
  );
});
