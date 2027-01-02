/**
 * A small, safe markdown renderer for agent messages (task 65; no markdown library in the bundle). Text is parsed
 * into blocks and inline tokens and rendered as React elements only — never as HTML — so nothing in a message can
 * inject markup. Supported: paragraphs, headings, lists (nested, `-`/`*`/`+`/`1.`, task boxes), block quotes, rules,
 * fenced code (highlighted), GFM pipe tables, inline code, bold, italic, struck text, links with safe protocols or to a
 * page of this app (`/inbox?item=…`, opened in place, task VM-200), bare and `<…>` URLs, images as links (nothing is
 * loaded from another host), the common entities (`&lt;`), and task keys as links with a preview (task VM-159; not in
 * fenced code or links). Path globs outside code (`src/**`, `*.ts`) keep their stars (task VM-2718).
 */
import type { ReactNode } from 'react';
import { Link, useInRouterContext } from 'react-router';
import { CodeLines } from './highlight.js';
import { TaskKeyText } from '../ui/TaskRef.js';

export type MdBlock =
  | { t: 'p'; text: string }
  | { t: 'h'; level: number; text: string }
  | { t: 'code'; lang: string; text: string }
  | { t: 'list'; ordered: boolean; start: number; items: string[] }
  | { t: 'quote'; blocks: MdBlock[] }
  | { t: 'hr' }
  | { t: 'table'; head: string[]; rows: string[][] };

export type MdInline =
  | { t: 'text'; text: string }
  | { t: 'code'; text: string }
  | { t: 'strong'; children: MdInline[] }
  | { t: 'em'; children: MdInline[] }
  | { t: 'del'; children: MdInline[] }
  | { t: 'link'; href: string; children: MdInline[] };

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+#.-]*)/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const BULLET = /^\s{0,3}[-*+]\s+(.*)$/;
const ORDERED = /^\s{0,3}(\d{1,9})[.)]\s+(.*)$/;
const RULE = /^ {0,3}([-*_])(\s*\1){2,}\s*$/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

/** Splits markdown into blocks. */
export function parseMarkdown(src: string): MdBlock[] {
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  const out: MdBlock[] = [];
  let i = 0;
  let para: string[] = [];
  const flush = () => {
    if (para.length) out.push({ t: 'p', text: para.join('\n') });
    para = [];
  };
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = FENCE.exec(line);
    if (fence) {
      flush();
      const mark = fence[1]!;
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trimStart().startsWith(mark)) body.push(lines[i++]!);
      i++; // closing fence (or end of text)
      out.push({ t: 'code', lang: fence[2] ?? '', text: body.join('\n') });
      continue;
    }
    if (!line.trim()) {
      flush();
      i++;
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      flush();
      out.push({ t: 'h', level: h[1]!.length, text: h[2]! });
      i++;
      continue;
    }
    if (RULE.test(line)) {
      flush();
      out.push({ t: 'hr' });
      i++;
      continue;
    }
    if (/^\s{0,3}>/.test(line)) {
      flush();
      const body: string[] = [];
      while (i < lines.length && /^\s{0,3}>/.test(lines[i]!)) body.push(lines[i++]!.replace(/^\s{0,3}>\s?/, ''));
      out.push({ t: 'quote', blocks: parseMarkdown(body.join('\n')) });
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]!)) {
      flush();
      const head = cells(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.includes('|') && lines[i]!.trim()) rows.push(cells(lines[i++]!));
      out.push({ t: 'table', head, rows });
      continue;
    }
    const bullet = BULLET.exec(line);
    const ordered = bullet ? null : ORDERED.exec(line);
    if (bullet || ordered) {
      flush();
      const isOrdered = !bullet;
      const start = ordered ? Number(ordered[1]) : 1;
      const [items, next] = listItems(lines, i, isOrdered);
      out.push({ t: 'list', ordered: isOrdered, start, items });
      i = next;
      continue;
    }
    para.push(line);
    i++;
  }
  flush();
  return out;
}

const indentOf = (line: string) => /^ */.exec(line.replace(/\t/g, '    '))![0].length;

/** A line that starts a block of its own (ends a lazy continuation of a list item). */
const startsBlock = (line: string) =>
  FENCE.test(line) ||
  HEADING.test(line) ||
  RULE.test(line) ||
  /^\s{0,3}>/.test(line) ||
  BULLET.test(line) ||
  ORDERED.test(line);

/**
 * The items of a list starting at `lines[i]` (task VM-370), each as the markdown source of its content: lines indented
 * at least two columns past the list's markers (nested lists, paragraphs, code after a blank line) and lazy
 * continuation lines belong to the item, dedented by the item's content indent, and are parsed as blocks when rendered.
 * Returns the items and the index after the list.
 */
function listItems(lines: string[], i: number, ordered: boolean): [string[], number] {
  const marker = ordered ? ORDERED : BULLET;
  const base = indentOf(lines[i]!);
  const items: string[][] = [];
  let content = 0;
  let blank = false;
  while (i < lines.length) {
    const l = lines[i]!.replace(/\t/g, '    ');
    const indent = indentOf(l);
    const m = indent < base + 2 ? marker.exec(l) : null;
    if (m) {
      const text = ordered ? m[2]! : m[1]!;
      content = l.length - text.length;
      items.push([text]);
      blank = false;
      i++;
    } else if (!l.trim()) {
      const n = lines[i + 1];
      const goesOn =
        n !== undefined && n.trim() !== '' && (indentOf(n) >= base + 2 || (indentOf(n) < base + 2 && marker.test(n)));
      if (!goesOn) break;
      items[items.length - 1]!.push('');
      blank = true;
      i++;
    } else if (indent >= base + 2) {
      items[items.length - 1]!.push(l.slice(Math.min(indent, content)));
      i++;
    } else if (!blank && !startsBlock(l)) {
      items[items.length - 1]!.push(l.trim()); // lazy continuation of the item's paragraph
      i++;
    } else break;
  }
  return [items.map((it) => it.join('\n')), i];
}

function cells(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
}

/**
 * Links only to http(s), mailto and pages of this app (an absolute path, `/inbox?item=…`; not `//host`); anything else
 * (javascript:, data:, other relative paths) stays text.
 */
export function safeHref(href: string): string | null {
  const h = href.trim();
  return /^(https?:\/\/|mailto:)/i.test(h) || isAppPath(h) ? h : null;
}

/** A path on this origin: `/x`, never `//host` or `/\host` (browsers read both as another host). */
export const isAppPath = (href: string) => /^\/(?![/\\])/.test(href);

const LINK_CLASS = 'text-blue hover:underline';

/** A link to a page of this app: client-side navigation inside the router, in place either way. */
function AppLink({ href, children }: { href: string; children: ReactNode }) {
  return useInRouterContext() ? (
    <Link to={href} className={LINK_CLASS}>
      {children}
    </Link>
  ) : (
    <a href={href} className={LINK_CLASS}>
      {children}
    </a>
  );
}

/** The length of `s` up to its first unmatched `)`: `Foo_(bar)) x` → `Foo_(bar)`. */
function balanced(s: string): number {
  let open = 0;
  for (let k = 0; k < s.length; k++) {
    if (s[k] === '\\' && /[()]/.test(s[k + 1] ?? '')) k++;
    else if (s[k] === '(') open++;
    else if (s[k] === ')' && --open < 0) return k;
  }
  return s.length;
}

/**
 * `[label](target "title")` at the start of `s`; the label may hold images, the target balanced parentheses or stand in
 * `<…>`.
 */
function inlineLink(s: string): { label: string; target: string; length: number } | null {
  const label = /^\[((?:!\[[^[\]\n]*\]\([^()\n]*\)|[^\]\n])*)\]\(/.exec(s);
  if (!label) return null;
  const rest = s.slice(label[0].length);
  // Spaces only: browsers drop a tab inside an address, which could turn a path of this app into another host.
  const angle = /^<((?:[^\s<>]| )+)>/.exec(rest);
  const word = /^\S+/.exec(rest)?.[0] ?? '';
  const raw = angle ? angle[0] : word.slice(0, balanced(word));
  const end = /^(?:\s+"[^"]*")?\)/.exec(rest.slice(raw.length));
  if (!raw || !end) return null;
  const target = angle ? angle[1]!.trim().replace(/ /g, '%20') : raw;
  return {
    label: label[1]!,
    target: target.replace(/\\([()])/g, '$1'),
    length: label[0].length + raw.length + end[0].length,
  };
}

/** A bare address at the start of `s`: without the punctuation of the sentence or the `)` of a bracket around it. */
function bareUrl(s: string): string | null {
  const word = /^https?:\/\/[^\s<>]+/.exec(s)?.[0];
  if (!word) return null;
  const url = word.slice(0, balanced(word)).replace(/[.,;:!?'"*_~]+$/, '');
  return /^https?:\/\/[^/]/.test(url) ? url : null;
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  '#39': "'",
  nbsp: '\u00a0',
};

/** A run of `*`, `_` or `~` that may open or close emphasis, with the characters around it. */
interface Delim {
  ch: string;
  n: number;
  open: boolean;
  close: boolean;
  before: string;
  after: string;
}

/** Text that ends in an opening bracket or quote; a straight quote opens at the start, after a space or a bracket. */
const OPENING = /[\p{Ps}\p{Pi}„‚]$|(?:^|[\s\p{Ps}])["']$/u;

/**
 * The run of `src[i]` and whether it may open or close emphasis. As in CommonMark a run before a space opens nothing and
 * one after a space closes nothing, nor does one between an opening bracket or quote and a word (`(**bold**)`, VM-3008);
 * `_` works only at the edge of a word. More lenient than CommonMark: `**Note:**text` is bold. Stricter, so that globs
 * and products keep their stars: a star after `/` opens nothing (`src/**, docs/**`) and inside a path closes nothing
 * (`src/*.ts`); a star run before a slash and a star, `*.ts` and `2*3` are text.
 */
function delimAt(src: string, i: number): Delim {
  const ch = src[i]!;
  let end = i;
  while (src[end] === ch) end++;
  const n = end - i;
  const before = src[i - 1] ?? '';
  const after = src[end] ?? '';
  const rest = src.slice(end, end + 3);
  let open = /\S/.test(after) && !(/\S/.test(before) && /^(?:[,;:!?)]|\.(?!\w))/.test(rest));
  let close = /\S/.test(before) && !(/[\p{L}\p{N}]/u.test(after) && OPENING.test(src.slice(Math.max(0, i - 2), i)));
  if (ch === '_') {
    open &&= !/[\p{L}\p{N}]/u.test(before);
    close &&= !/[\p{L}\p{N}]/u.test(after);
  } else if (ch === '~') {
    open &&= n === 2;
    close &&= n === 2;
  } else {
    if (before === '/') {
      open = false;
      close &&= !/^(?:\/|\.?[\p{L}\p{N}_{*])/u.test(rest);
    }
    if (rest.startsWith('/*') || (n === 1 && /^\.\w/.test(rest)) || (/\d/.test(before) && /\d/.test(after))) {
      open = close = false;
    }
  }
  return { ch, n, open, close, before, after };
}

/** Whether `close` ends the emphasis `open` began. */
function matches(open: Delim, close: Delim): boolean {
  if (open.ch !== close.ch) return false;
  if (open.ch === '~') return true;
  // Two globs, not bold text: `**/dist and src/**`.
  if (open.ch === '*' && open.after === '/' && close.before === '/') return false;
  // CommonMark's rule of three: `*a**b*` is one italic text.
  const both = (open.open && open.close) || (close.open && close.close);
  return !both || (open.n + close.n) % 3 !== 0 || (open.n % 3 === 0 && close.n % 3 === 0);
}

function pushNode(out: MdInline[], node: MdInline): void {
  const last = out[out.length - 1];
  if (node.t === 'text' && last?.t === 'text') last.text += node.text;
  else if (node.t !== 'text' || node.text) out.push(node);
}

/** Inline tokens of one block's text; `links` is off inside a link's label (a link holds no other link). */
export function parseInline(src: string, links = true): MdInline[] {
  // The open emphasis, innermost last; the first level is the text itself.
  const levels: { delim: Delim | null; nodes: MdInline[] }[] = [{ delim: null, nodes: [] }];
  const push = (node: MdInline) => pushNode(levels[levels.length - 1]!.nodes, node);
  const text = (t: string) => push({ t: 'text', text: t });
  /** Drops the levels above `depth`: their marks were text. */
  const unwind = (depth: number) => {
    while (levels.length > depth) {
      const { delim, nodes } = levels.pop()!;
      if (delim) text(delim.ch.repeat(delim.n));
      nodes.forEach(push);
    }
  };
  const delimiter = (run: Delim) => {
    const d = { ...run };
    while (d.close && d.n > 0) {
      let at = levels.length - 1;
      while (at > 0 && !matches(levels[at]!.delim!, d)) at--;
      if (at === 0) break;
      unwind(at + 1);
      const level = levels[at]!;
      const open = level.delim!;
      const used = Math.min(open.n, d.n, 2);
      const t = d.ch === '~' ? 'del' : used === 2 ? 'strong' : 'em';
      level.nodes = [{ t, children: level.nodes }];
      open.n -= used;
      d.n -= used;
      if (open.n === 0) {
        levels.pop();
        level.nodes.forEach(push);
      }
    }
    if (d.n > 0 && d.open) levels.push({ delim: d, nodes: [] });
    else text(d.ch.repeat(d.n));
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    const rest = src.slice(i);
    if (c === '\\' && i + 1 < src.length && /[\\`*_[\]()#|<>~!&-]/.test(src[i + 1]!)) {
      text(src[i + 1]!);
      i += 2;
      continue;
    }
    if (c === '`') {
      const ticks = /^`+/.exec(rest)![0];
      const end = src.indexOf(ticks, i + ticks.length);
      if (end > 0) {
        push({ t: 'code', text: src.slice(i + ticks.length, end).trim() || src.slice(i + ticks.length, end) });
        i = end + ticks.length;
        continue;
      }
    }
    if (c === '!' && src[i + 1] === '[') {
      const m = inlineLink(rest.slice(1));
      if (m) {
        const href = links ? safeHref(m.target) : null;
        const alt: MdInline = { t: 'text', text: m.label || m.target };
        push(href ? { t: 'link', href, children: [alt] } : alt);
        i += 1 + m.length;
        continue;
      }
    }
    if (c === '[' && links) {
      const m = inlineLink(rest);
      if (m?.label) {
        const href = safeHref(m.target);
        if (href) push({ t: 'link', href, children: parseInline(m.label, false) });
        else text(m.label);
        i += m.length;
        continue;
      }
    }
    if (c === '<' && links) {
      const m = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(rest);
      if (m) {
        push({ t: 'link', href: m[1]!, children: [{ t: 'text', text: m[1]! }] });
        i += m[0].length;
        continue;
      }
    }
    if (c === '&') {
      const m = /^&(#39|[a-z]+);/.exec(rest);
      if (m && Object.hasOwn(ENTITIES, m[1]!)) {
        text(ENTITIES[m[1]!]!);
        i += m[0].length;
        continue;
      }
    }
    if (c === '*' || c === '_' || c === '~') {
      const run = delimAt(src, i);
      delimiter(run);
      i += run.n;
      continue;
    }
    if (c === 'h' && links && (i === 0 || /[\s(*_~]/.test(src[i - 1]!))) {
      const url = bareUrl(rest);
      if (url) {
        push({ t: 'link', href: url, children: [{ t: 'text', text: url }] });
        i += url.length;
        continue;
      }
    }
    text(c);
    i++;
  }
  unwind(1);
  return levels[0]!.nodes;
}

/** Task keys become links in text and inline code (task VM-159); never inside links or fenced code. */
function renderInline(nodes: MdInline[], keys = true): ReactNode[] {
  return nodes.map((n, k) => {
    switch (n.t) {
      case 'text':
        return keys ? <TaskKeyText key={k} text={n.text} /> : n.text;
      case 'code':
        return (
          <code key={k} className="rounded bg-s3 px-1 py-px font-mono text-[12px] break-words">
            {keys ? <TaskKeyText text={n.text} /> : n.text}
          </code>
        );
      case 'strong':
        return (
          <strong key={k} className="font-semibold">
            {renderInline(n.children, keys)}
          </strong>
        );
      case 'em':
        return <em key={k}>{renderInline(n.children, keys)}</em>;
      case 'del':
        return <del key={k}>{renderInline(n.children, keys)}</del>;
      case 'link':
        // A file of the API (a pipeline's diff, VM-3119) is no page of the app.
        if (isAppPath(n.href) && !n.href.startsWith('/api/')) {
          return (
            <AppLink key={k} href={n.href}>
              {renderInline(n.children, false)}
            </AppLink>
          );
        }
        return (
          <a key={k} href={n.href} target="_blank" rel="noreferrer noopener" className={LINK_CLASS}>
            {renderInline(n.children, false)}
          </a>
        );
    }
  });
}

/** Inline markdown of a single line (headings, list items, table cells). */
export function Inline({ text }: { text: string }) {
  return <>{renderInline(parseInline(text))}</>;
}

const HEAD_CLASS = ['', 'text-[16px] font-[650]', 'text-[15px] font-[650]', 'text-[14px] font-semibold'];

/**
 * A paragraph's text for display (task VM-370): soft line breaks join with a space as in markdown, hard ones (two
 * trailing spaces or a backslash) stay; with `breaks` (chat messages, typed by people) every line break stays.
 */
export function paragraphText(text: string, breaks = false): string {
  if (breaks) return text;
  return text
    .split('\n')
    .map((l, k, all) => {
      if (k === all.length - 1) return l.trim();
      const hard = / {2,}$|\\$/.test(l);
      return hard ? `${l.replace(/(?: {2,}|\\)$/, '').trim()}\n` : `${l.trim()} `;
    })
    .join('');
}

/** A paragraph: line breaks it keeps (hard ones, all with `breaks`) show; spaces collapse unless `breaks`. */
function Paragraph({ text, breaks }: { text: string; breaks: boolean }) {
  return <Inline text={paragraphText(text, breaks)} />;
}

function ListItem({ item, breaks }: { item: string; breaks: boolean }) {
  const box = /^\[([ xX])\]\s+/.exec(item);
  const blocks = parseMarkdown(box ? item.slice(box[0].length) : item);
  const first = blocks[0]?.t === 'p' ? blocks[0] : null;
  const rest = first ? blocks.slice(1) : blocks;
  return (
    <li className={breaks ? 'whitespace-pre-wrap' : 'whitespace-pre-line'}>
      {box ? (
        <span className="mr-1 font-mono text-tx3" aria-label={box[1] === ' ' ? 'open' : 'done'}>
          {box[1] === ' ' ? '[ ]' : '[x]'}
        </span>
      ) : null}
      {first ? <Paragraph text={first.text} breaks={breaks} /> : null}
      {rest.length ? (
        <div className="mt-1 flex flex-col gap-1 whitespace-normal">
          <MarkdownBlocks blocks={rest} breaks={breaks} />
        </div>
      ) : null}
    </li>
  );
}

function Block({ block, breaks }: { block: MdBlock; breaks: boolean }) {
  switch (block.t) {
    case 'p':
      return (
        <p className={breaks ? 'whitespace-pre-wrap' : 'whitespace-pre-line'}>
          <Paragraph text={block.text} breaks={breaks} />
        </p>
      );
    case 'h': {
      const cls = HEAD_CLASS[block.level] ?? 'text-[13px] font-semibold';
      return (
        <p role="heading" aria-level={block.level} className={`${cls} mt-1`}>
          <Inline text={block.text} />
        </p>
      );
    }
    case 'code':
      return <CodeBlock lang={block.lang} text={block.text} />;
    case 'list': {
      const items = block.items.map((item, k) => <ListItem key={k} item={item} breaks={breaks} />);
      return block.ordered ? (
        <ol start={block.start} className="list-decimal space-y-0.5 pl-5">
          {items}
        </ol>
      ) : (
        <ul className="list-disc space-y-0.5 pl-5">{items}</ul>
      );
    }
    case 'quote':
      return (
        <blockquote className="border-l-2 border-bd pl-3 text-tx2">
          <MarkdownBlocks blocks={block.blocks} breaks={breaks} />
        </blockquote>
      );
    case 'hr':
      return <hr className="border-bd" />;
    case 'table':
      return (
        <div className="max-w-full overflow-x-auto">
          <table className="border-collapse text-[12px]">
            <thead>
              <tr>
                {block.head.map((c, k) => (
                  <th key={k} className="border border-bd bg-s2 px-2 py-1 font-semibold">
                    <Inline text={c} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((r, k) => (
                <tr key={k}>
                  {r.map((c, j) => (
                    <td key={j} className="border border-bd px-2 py-1 align-top">
                      <Inline text={c} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
  }
}

function MarkdownBlocks({ blocks, breaks }: { blocks: MdBlock[]; breaks: boolean }) {
  return (
    <>
      {blocks.map((b, k) => (
        <Block key={k} block={b} breaks={breaks} />
      ))}
    </>
  );
}

/** Fenced code: mono on s2, highlighted, scrolls sideways inside its own box. */
export function CodeBlock({ lang, text }: { lang: string; text: string }) {
  return (
    <div className="min-w-0 overflow-hidden rounded-md border border-bd bg-s2">
      {lang ? <div className="border-b border-bd px-2 py-0.5 font-mono text-[11px] text-tx3">{lang}</div> : null}
      <pre className="max-h-[480px] overflow-auto px-2.5 py-2 font-mono text-[12px] leading-[18px]">
        <CodeLines text={text} lang={lang} />
      </pre>
    </div>
  );
}

/**
 * Rendered markdown (DESIGN `TranscriptMessage`: 13 px, max 72ch on desktop). Soft line breaks join with a space;
 * `breaks` keeps every line break: text people type line by line (chat messages, task descriptions, inbox items;
 * task VM-370).
 */
export function Markdown({
  text,
  className = '',
  breaks = false,
}: {
  text: string;
  className?: string;
  breaks?: boolean;
}) {
  return (
    <div className={`flex min-w-0 flex-col gap-2 break-words ${className}`}>
      <MarkdownBlocks blocks={parseMarkdown(text)} breaks={breaks} />
    </div>
  );
}
