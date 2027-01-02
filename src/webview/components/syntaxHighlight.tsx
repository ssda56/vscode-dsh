import { memo, useMemo, type ReactNode } from 'react';

type TokenKind = 'comment' | 'string' | 'keyword' | 'number' | 'type' | 'fn' | 'punct' | 'diff-add' | 'diff-del' | 'diff-hunk' | 'plain';

interface Token {
  kind: TokenKind;
  text: string;
}

const KEYWORDS = new Set([
  // JS/TS
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do',
  'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'from', 'function', 'if', 'implements', 'import',
  'in', 'instanceof', 'interface', 'let', 'new', 'null', 'of', 'package', 'private', 'protected', 'public', 'readonly',
  'return', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'type', 'typeof', 'undefined', 'var', 'void',
  'while', 'with', 'yield', 'as', 'is', 'keyof', 'satisfies', 'declare', 'namespace', 'abstract', 'override',
  // Python
  'def', 'elif', 'except', 'global', 'lambda', 'None', 'nonlocal', 'not', 'or', 'and', 'pass', 'raise', 'True', 'False', 'with', 'assert', 'del',
  // Rust / Go / C-like / SQL
  'fn', 'pub', 'mut', 'impl', 'struct', 'trait', 'match', 'mod', 'use', 'where', 'loop', 'move', 'ref', 'crate', 'self', 'Self',
  'func', 'go', 'defer', 'chan', 'select', 'range', 'map', 'struct', 'nil', 'fallthrough',
  'int', 'long', 'float', 'double', 'char', 'bool', 'boolean', 'string', 'void', 'auto', 'extern', 'sizeof', 'typedef',
  'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'JOIN', 'LEFT', 'RIGHT', 'INNER',
  'ON', 'GROUP', 'BY', 'ORDER', 'LIMIT', 'AS', 'AND', 'OR', 'NOT', 'NULL', 'CREATE', 'TABLE', 'ALTER', 'DROP', 'INDEX',
  // Shell / PowerShell
  'if', 'then', 'else', 'elif', 'fi', 'for', 'do', 'done', 'while', 'case', 'esac', 'echo', 'export', 'local', 'exit',
]);

const DIFF_LANGS = new Set(['diff', 'patch']);
const HASH_COMMENT_LANGS = new Set(['py', 'python', 'sh', 'bash', 'zsh', 'shell', 'ps1', 'powershell', 'pwsh', 'yaml', 'yml', 'toml', 'rb', 'ruby', 'dockerfile', 'makefile', 'ini', 'env']);
const SQL_LANGS = new Set(['sql', 'postgres', 'postgresql', 'mysql', 'sqlite']);
const JSON_LANGS = new Set(['json', 'jsonc', 'json5']);

const MAX_HIGHLIGHT_CHARS = 24_000;

function tokenizeDiff(code: string): Token[] {
  const lines = code.split('\n');
  const tokens: Token[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const suffix = i < lines.length - 1 ? '\n' : '';
    let kind: TokenKind = 'plain';
    if (line.startsWith('@@')) kind = 'diff-hunk';
    else if (line.startsWith('+') && !line.startsWith('+++')) kind = 'diff-add';
    else if (line.startsWith('-') && !line.startsWith('---')) kind = 'diff-del';
    tokens.push({ kind, text: line + suffix });
  }
  return tokens;
}

function tokenizeCode(code: string, lang: string): Token[] {
  if (!code || code.length > MAX_HIGHLIGHT_CHARS) {
    return [{ kind: 'plain', text: code }];
  }
  const normalized = lang.toLowerCase().trim();
  if (DIFF_LANGS.has(normalized)) return tokenizeDiff(code);

  const hashComment = HASH_COMMENT_LANGS.has(normalized);
  const sqlComment = SQL_LANGS.has(normalized);
  const isJson = JSON_LANGS.has(normalized);

  const tokens: Token[] = [];
  let plainStart = 0;
  let i = 0;
  const len = code.length;

  const flushPlain = (end: number) => {
    if (end > plainStart) {
      tokens.push({ kind: 'plain', text: code.slice(plainStart, end) });
    }
  };

  while (i < len) {
    const ch = code[i]!;
    const next = i + 1 < len ? code[i + 1] : '';

    // Line comments: //, #, --
    if ((!isJson && ch === '/' && next === '/') || (hashComment && ch === '#') || (sqlComment && ch === '-' && next === '-')) {
      flushPlain(i);
      const start = i;
      while (i < len && code[i] !== '\n') i++;
      tokens.push({ kind: 'comment', text: code.slice(start, i) });
      plainStart = i;
      continue;
    }

    // Block comments: /* ... */
    if (!isJson && ch === '/' && next === '*') {
      flushPlain(i);
      const start = i;
      i += 2;
      while (i < len && !(code[i] === '*' && code[i + 1] === '/')) i++;
      if (i < len) i += 2;
      tokens.push({ kind: 'comment', text: code.slice(start, i) });
      plainStart = i;
      continue;
    }

    // Strings: "...", '...', `...`
    if (ch === '"' || ch === '\'' || ch === '`') {
      flushPlain(i);
      const quote = ch;
      const start = i;
      i++;
      while (i < len) {
        if (code[i] === '\\') { i += 2; continue; }
        if (code[i] === quote) { i++; break; }
        if (quote !== '`' && code[i] === '\n') break;
        i++;
      }
      tokens.push({ kind: 'string', text: code.slice(start, i) });
      plainStart = i;
      continue;
    }

    // Numbers
    if (ch >= '0' && ch <= '9' && (i === 0 || !/[A-Za-z0-9_$]/.test(code[i - 1]!))) {
      flushPlain(i);
      const start = i;
      i++;
      while (i < len && /[0-9a-fA-FxXoObB._eE+-]/.test(code[i]!)) {
        if ((code[i] === '+' || code[i] === '-') && code[i - 1] !== 'e' && code[i - 1] !== 'E') break;
        i++;
      }
      tokens.push({ kind: 'number', text: code.slice(start, i) });
      plainStart = i;
      continue;
    }

    // Identifiers / Keywords / Types / Functions
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$') {
      const start = i;
      i++;
      while (i < len && /[A-Za-z0-9_$]/.test(code[i]!)) i++;
      const word = code.slice(start, i);
      let kind: TokenKind | undefined;
      if (KEYWORDS.has(word)) {
        kind = 'keyword';
      } else if (!isJson && word[0]! >= 'A' && word[0]! <= 'Z' && /[a-z]/.test(word)) {
        kind = 'type';
      } else if (!isJson && i < len && code[i] === '(') {
        kind = 'fn';
      }
      if (kind) {
        flushPlain(start);
        tokens.push({ kind, text: word });
        plainStart = i;
      }
      continue;
    }

    i++;
  }

  flushPlain(len);
  return tokens;
}

export const HighlightedCode = memo(function HighlightedCode({
  code,
  language,
}: {
  code: string;
  language: string;
}): ReactNode {
  const tokens = useMemo(() => tokenizeCode(code, language), [code, language]);
  return (
    <>
      {tokens.map((token, idx) =>
        token.kind === 'plain'
          ? token.text
          : <span key={idx} className={`dsh-tok-${token.kind}`}>{token.text}</span>,
      )}
    </>
  );
});
