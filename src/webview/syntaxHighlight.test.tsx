import fs from 'node:fs';
import path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { HighlightedCode } from './components/syntaxHighlight';
import { Markdown } from './components/Markdown';
import { App } from './App';
import { labels } from './i18n';

describe('HighlightedCode and Markdown syntax highlighting', () => {
  it('highlights keywords, strings, comments, numbers, types, and function calls safely', () => {
    const code = [
      '// comment',
      'export async function runTask(count: number): Promise<Result> {',
      '  const msg = "hello <script>";',
      '  return compute(count + 42, msg);',
      '}',
    ].join('\n');
    const html = renderToStaticMarkup(<HighlightedCode code={code} language="ts" />);
    expect(html).toContain('class="dsh-tok-comment"');
    expect(html).toContain('class="dsh-tok-keyword"');
    expect(html).toContain('class="dsh-tok-fn"');
    expect(html).toContain('class="dsh-tok-type"');
    expect(html).toContain('class="dsh-tok-string"');
    expect(html).toContain('class="dsh-tok-number"');
    // Must escape raw HTML inside strings (no XSS).
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('highlights diff hunks, additions, and deletions', () => {
    const diff = '@@ -1,2 +1,2 @@\n-old line\n+new line\n unchanged';
    const html = renderToStaticMarkup(<HighlightedCode code={diff} language="diff" />);
    expect(html).toContain('class="dsh-tok-diff-hunk"');
    expect(html).toContain('class="dsh-tok-diff-del"');
    expect(html).toContain('class="dsh-tok-diff-add"');
  });

  it('renders fenced code blocks in Markdown with language bar and syntax tokens', () => {
    const md = '```python\ndef greet(name):\n    return "hi"\n```';
    const html = renderToStaticMarkup(<Markdown text={md} t={labels.en} />);
    expect(html).toContain('class="dsh-code"');
    expect(html).toContain('python');
    expect(html).toContain('class="dsh-tok-keyword"');
    expect(html).toContain('class="dsh-tok-string"');
    expect(html.match(/<code\b/g)).toHaveLength(1);
    expect(html.match(/<\/code>/g)).toHaveLength(1);
  });

  it('does not nest double <code> elements for fenced code blocks without a language', () => {
    const md = '```\nplain code line\n```';
    const html = renderToStaticMarkup(<Markdown text={md} t={labels.en} />);
    expect(html).toContain('class="dsh-code"');
    expect(html).toContain('plain code line');
    expect(html.match(/<code\b/g)).toHaveLength(1);
    expect(html.match(/<\/code>/g)).toHaveLength(1);
    expect(html).not.toMatch(/<code[^>]*>\s*<code\b/);
  });
});

describe('root theme tokens and boot skeleton', () => {
  it('defines shared CSS theme variables on :root so the boot skeleton outside .dsh-chat is styled', () => {
    const html = renderToStaticMarkup(<App />);
    expect(html).toContain('class="dsh-boot-skeleton"');
    expect(html).toContain('class="dsh-status-card"');
    expect(html).toContain('class="dsh-pulse-dot"');

    const css = fs.readFileSync(path.resolve(__dirname, 'index.css'), 'utf8');
    const rootMatch = css.match(/:root\s*\{([^}]+)\}/);
    expect(rootMatch).not.toBeNull();
    const rootBlock = rootMatch![1]!;
    for (const token of ['--line:', '--line-soft:', '--muted:', '--accent:', '--ok:', '--err:', '--warn:', '--surface:', '--surface-elevated:', '--surface-subtle:']) {
      expect(rootBlock).toContain(token);
    }
    const chatMatch = css.match(/\.dsh-chat\s*\{([^}]+)\}/);
    expect(chatMatch).not.toBeNull();
    expect(chatMatch![1]!).not.toContain('--line:');
    expect(chatMatch![1]!).not.toContain('--surface:');
    expect(chatMatch![1]!).not.toContain('--accent:');
  });
});
