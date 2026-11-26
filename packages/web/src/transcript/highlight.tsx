/**
 * Minimal per-line syntax colouring for code blocks and diffs (task 65; DESIGN `CodeViewer`: keywords orange, strings
 * green, functions blue, comments tx3). A regex tokenizer, not a parser: multi-line strings and comments are coloured
 * per line only. Output is React text nodes, so code is never interpreted as markup.
 */

export type TokKind = 'plain' | 'kw' | 'str' | 'com' | 'num' | 'fn';
export interface Tok {
  k: TokKind;
  s: string;
}

const KEYWORDS = new Set(
  (
    'abstract as async await break case catch class const continue debugger def default defer del delete do elif else ' +
    'enum export extends false finally fn for from func function go if impl implements import in instanceof interface ' +
    'let match mod mut new nil none None not null of or and package pass private protected pub public raise readonly ' +
    'return self Self static struct super switch this throw throws true True False try type typeof use var void ' +
    'while with yield lambda local then end fi done esac echo'
  ).split(' '),
);

/** Languages whose comments start with `#`. */
const HASH = new Set(['sh', 'bash', 'zsh', 'shell', 'py', 'python', 'yaml', 'yml', 'toml', 'rb', 'ruby', 'dockerfile']);

/** `src/app.ts` → `ts` (lower-case extension, `Dockerfile` → `dockerfile`). */
export function langOf(path: string): string {
  const name = path.split('/').pop() ?? '';
  if (/^dockerfile$/i.test(name)) return 'dockerfile';
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

const TOKEN =
  /(\/\/.*$|\/\*.*?(?:\*\/|$)|#.*$|"(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?|`(?:[^`\\]|\\.)*`?|\b\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?\b|\b0x[\da-f]+\b|[A-Za-z_$][\w$]*)/gi;

/** Tokens of one line of code in `lang`. */
export function highlightLine(line: string, lang = ''): Tok[] {
  const out: Tok[] = [];
  const hash = HASH.has(lang);
  const plainLang = lang === 'md' || lang === 'markdown' || lang === 'txt' || lang === 'text';
  if (plainLang || line.length > 2000) return [{ k: 'plain', s: line }];
  let last = 0;
  const add = (k: TokKind, s: string) => {
    const prev = out[out.length - 1];
    if (prev && prev.k === k) prev.s += s;
    else out.push({ k, s });
  };
  for (const m of line.matchAll(TOKEN)) {
    const s = m[0];
    const at = m.index;
    if (at > last) add('plain', line.slice(last, at));
    last = at + s.length;
    const c = s[0]!;
    if (s.startsWith('//') || s.startsWith('/*')) {
      if (hash && s.startsWith('//')) {
        // e.g. a URL in a shell line: not a comment
        add('plain', s);
        continue;
      }
      add('com', s);
    } else if (c === '#') {
      if (hash || (lang === '' && (at === 0 || /\s/.test(line[at - 1]!)) && /^#\s/.test(s))) add('com', s);
      else {
        // `#` that does not start a comment here (CSS colours, private fields): colour the rest of the line normally
        add('plain', '#');
        for (const t of highlightLine(s.slice(1), lang)) add(t.k, t.s);
      }
    } else if (c === '"' || c === "'" || c === '`') add('str', s);
    else if (/\d/.test(c)) add('num', s);
    else if (KEYWORDS.has(s)) add('kw', s);
    else if (line[last] === '(') add('fn', s);
    else add('plain', s);
  }
  if (last < line.length) add('plain', line.slice(last));
  return out;
}

const COLOR: Record<TokKind, string | undefined> = {
  plain: undefined,
  kw: 'var(--ac)',
  str: 'var(--green)',
  com: 'var(--tx3)',
  num: 'var(--yellow)',
  fn: 'var(--blue)',
};

/** One highlighted line (no trailing newline). */
export function CodeLine({ line, lang }: { line: string; lang: string }) {
  return (
    <>
      {highlightLine(line, lang).map((t, k) =>
        t.k === 'plain' ? (
          t.s
        ) : (
          <span key={k} style={{ color: COLOR[t.k] }}>
            {t.s}
          </span>
        ),
      )}
    </>
  );
}

/** Highlighted multi-line code (inside a `<pre>`). */
export function CodeLines({ text, lang }: { text: string; lang: string }) {
  const lines = text.split('\n');
  return (
    <>
      {lines.map((l, k) => (
        <span key={k}>
          <CodeLine line={l} lang={lang} />
          {k < lines.length - 1 ? '\n' : null}
        </span>
      ))}
    </>
  );
}
