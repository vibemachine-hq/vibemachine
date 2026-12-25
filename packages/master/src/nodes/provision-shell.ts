/**
 * A small POSIX-shell reader for the provisioning guard (task 520): it splits a script into simple commands and
 * shell words with quotes and escapes resolved, and pulls out command/process substitutions (`$(…)`, backticks,
 * `<(…)`, `>(…)`) as scripts of their own. It is not a full shell parser: on anything it cannot follow (an unclosed
 * quote, `${…$(…)}`, a missing here-document end) it returns null, and the guard then treats the script as a change.
 */

/** A shell word: its value with quotes removed; `dynamic` when part of it is only known at run time (`$x`, `$(…)`). */
export interface ShellWord {
  value: string;
  dynamic: boolean;
  /** Whether any part of the word was quoted or escaped (a quoted here-document delimiter disables expansion). */
  quoted: boolean;
  /** The parts the shell fills in, in order; absent when there are none. */
  expansions?: Expansion[];
}

export interface Expansion {
  /** Where it starts in the word's `value`. */
  at: number;
  /** The variable, for a plain `$x` or `${x}`; null for anything else. */
  name: string | null;
  /** Whether its result stays inside one word (double quotes, arithmetic). */
  quoted: boolean;
}

/** One simple command: its words (redirections removed) and its redirections. */
export interface ShellCommand {
  words: ShellWord[];
  redirects: Redirect[];
  /** Its output goes into the next command. */
  piped?: true;
}

export interface Redirect {
  op: string;
  target: ShellWord;
  /** The text of a here-document, as the command reads it (variables and substitutions as written). */
  body?: string;
}

/** A subshell, brace group, `if`, loop or `case`: its redirections and its pipe hold for everything inside. */
export interface ShellGroup {
  units: ShellUnit[];
  redirects: Redirect[];
  /** Its output goes into the next unit. */
  piped?: true;
}

export type ShellUnit = ShellCommand | ShellGroup;

export interface ShellScript {
  /** The simple commands in order (pipelines, lists and subshells flattened). */
  commands: ShellCommand[];
  /** The same commands nested in their groups; the words that only close a group (`}`, `fi`, `done`) are left out. */
  units: ShellUnit[];
  /** The bodies of command and process substitutions, here-document bodies' substitutions included. */
  substitutions: string[];
}

/** The index of the `)` closing the `(` at `open`, quote-aware; -1 when unbalanced. */
function closingParen(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') i++;
    else if (c === "'") {
      i = src.indexOf("'", i + 1);
      if (i < 0) return -1;
    } else if (c === '"') {
      for (i++; i < src.length && src[i] !== '"'; i++) if (src[i] === '\\') i++;
      if (i >= src.length) return -1;
    } else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  return -1;
}

/** The index of the backtick closing the one at `open`; -1 when missing. */
function closingBacktick(src: string, open: number): number {
  for (let i = open + 1; i < src.length; i++) {
    if (src[i] === '\\') i++;
    else if (src[i] === '`') return i;
  }
  return -1;
}

/**
 * Reads a `$…` expansion at `i` (pointing at `$`). Returns the index after it, or -1 when the guard cannot follow it.
 * Substitutions go to `subs`; `dyn` reports whether the expansion is dynamic.
 */
function dollar(src: string, i: number, subs: string[]): { end: number; dynamic: boolean; text: string } | null {
  const next = src[i + 1];
  if (next === '(') {
    const end = closingParen(src, i + 1);
    if (end < 0) return null;
    // `$((…))` is arithmetic; anything inside it that runs code is a substitution again.
    const inner = src.slice(i + 2, end);
    if (src[i + 2] === '(') {
      if (/\$\(|`/.test(inner)) return null;
    } else subs.push(inner);
    return { end: end + 1, dynamic: true, text: '$(…)' };
  }
  if (next === '{') {
    const end = src.indexOf('}', i);
    if (end < 0) return null;
    if (/\$\(|`|\$\{/.test(src.slice(i + 2, end))) return null;
    return { end: end + 1, dynamic: true, text: src.slice(i, end + 1) };
  }
  if (next === "'" || next === '"') return { end: i + 1, dynamic: true, text: '' };
  const m = /^[A-Za-z_]\w*|^[0-9@*#?$!-]/.exec(src.slice(i + 1));
  if (m) return { end: i + 1 + m[0].length, dynamic: true, text: `$${m[0]}` };
  return { end: i + 1, dynamic: false, text: '$' };
}

/** Substitutions inside an unquoted here-document body (which expands like a double-quoted string). */
function bodySubstitutions(body: string, subs: string[]): boolean {
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '\\') i++;
    else if (c === '$') {
      const d = dollar(body, i, subs);
      if (!d) return false;
      i = d.end - 1;
    } else if (c === '`') {
      const end = closingBacktick(body, i);
      if (end < 0) return false;
      subs.push(body.slice(i + 1, end).replace(/\\`/g, '`'));
      i = end;
    }
  }
  return true;
}

/** The expansion `text` (read at `src[i]`) as part of a word; null when its result can be no option and no more words. */
function expansionOf(src: string, i: number, text: string, at: number, quoted: boolean): Expansion | null {
  // `$'…'`: only escapes other than \n, \r and \t can spell something the guard does not see.
  if (src[i + 1] === "'") return /^\$'[^']*\\[^nrt]/.test(src.slice(i)) ? { at, name: null, quoted: true } : null;
  if (src[i + 1] === '"' || /^\$[#?$!-]$/.test(text)) return null;
  const name = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))$/.exec(text);
  // `"$@"` and `"${a[@]}"` are several words in spite of the quotes.
  return {
    at,
    name: name?.[1] ?? name?.[2] ?? null,
    quoted: (quoted && !text.includes('@')) || src.startsWith('$((', i),
  };
}

const REDIRECT_OPS = ['<<<', '<<-', '<<', '<>', '<&', '>>', '>&', '>|', '<', '>'];

/** Reserved words that begin a group, with the word that ends it. */
const GROUPS: Record<string, string> = {
  '{': '}',
  if: 'fi',
  while: 'done',
  until: 'done',
  for: 'done',
  select: 'done',
  case: 'esac',
};
/** Reserved words another command, and so a group, can follow. */
const BEFORE_COMMAND = /^(?:!|then|else|elif|do|time)$/;
/** Deeper nesting is no script a person wrote: the guard does not follow it. */
const MAX_GROUP_DEPTH = 100;

/** Splits a script into simple commands and words; null when the guard cannot follow it. */
export function parseShell(src: string): ShellScript | null {
  const commands: ShellCommand[] = [];
  const subs: string[] = [];
  let words: ShellWord[] = [];
  let redirects: ShellCommand['redirects'] = [];
  let cur = '';
  let started = false;
  let dyn = false;
  let quoted = false;
  let expansions: Expansion[] = [];
  /** Where an unquoted `{` stands that can begin an option or be part of one (`{-o,x}`, `--{output,x}`). */
  let brace = -1;
  let pending: string | null = null;
  const heredocs: { redirect: Redirect; strip: boolean; expand: boolean }[] = [];

  const endWord = () => {
    if (!started) return;
    if (brace >= 0 && /\{.*(,|\.\.).*\}/s.test(cur) && (cur.includes('-') || expansions.length)) {
      expansions.unshift({ at: brace, name: null, quoted: false });
      dyn = true;
    }
    const w: ShellWord = { value: cur, dynamic: dyn, quoted, ...(expansions.length ? { expansions } : {}) };
    if (pending) {
      const redirect: Redirect = { op: pending, target: w };
      redirects.push(redirect);
      if (pending === '<<' || pending === '<<-') heredocs.push({ redirect, strip: pending === '<<-', expand: !quoted });
      pending = null;
    } else words.push(w);
    cur = '';
    started = dyn = quoted = false;
    expansions = [];
    brace = -1;
  };
  const expand = (at: number, text: string, inQuotes: boolean) => {
    const e = expansionOf(src, at, text, cur.length, inQuotes);
    if (e) expansions.push(e);
  };
  const units: ShellUnit[] = [];
  /** The groups open here, outermost first, each with the word that ends it. */
  const open: { end: string; units: ShellUnit[] }[] = [];
  /** The subshell whose `)` was just read: redirections that follow are its own. */
  let subshell: ShellGroup | null = null;
  /** What the last `endCommand` ended: a following `|` pipes it. */
  let ended: ShellUnit[] = [];
  const addUnit = (unit: ShellUnit) => (open.at(-1)?.units ?? units).push(unit);
  const closeGroup = (): ShellGroup => {
    const group: ShellGroup = { units: open.pop()!.units, redirects: [] };
    addUnit(group);
    return group;
  };
  /** Opens and closes the groups named by a command's leading reserved words; the group it only closes, or null. */
  const reserved = (command: ShellCommand): ShellGroup | null => {
    let closed: ShellGroup | null = null;
    for (let k = 0; k < command.words.length; k++) {
      const { value, quoted: literal } = command.words[k]!;
      if (literal) return null;
      if (open.at(-1)?.end === value) closed = closeGroup();
      else if (Object.hasOwn(GROUPS, value)) {
        open.push({ end: GROUPS[value]!, units: [] });
        closed = null;
        // What follows `for`, `select` and `case` are their own words.
        if (/^(?:for|select|case)$/.test(value)) return null;
      } else if (value === 'function') k++;
      else if (!BEFORE_COMMAND.test(value)) return null;
    }
    return closed;
  };
  const endCommand = (): boolean => {
    endWord();
    if (pending) return false;
    const before = subshell;
    subshell = null;
    ended = before ? [before] : [];
    if (!words.length && !redirects.length) return true;
    const command: ShellCommand = { words, redirects };
    commands.push(command);
    words = [];
    redirects = [];
    const group = before && !command.words.length ? before : reserved(command);
    if (group) group.redirects = command.redirects;
    else addUnit(command);
    ended = group ? [group, command] : [command];
    return open.length <= MAX_GROUP_DEPTH;
  };

  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === '\\') {
      if (src[i + 1] !== '\n') {
        cur += src[i + 1] ?? '';
        started = quoted = true;
      }
      i += 2;
    } else if (c === "'") {
      const end = src.indexOf("'", i + 1);
      if (end < 0) return null;
      cur += src.slice(i + 1, end);
      started = quoted = true;
      i = end + 1;
    } else if (c === '"') {
      started = quoted = true;
      for (i++; i < src.length && src[i] !== '"';) {
        const d = src[i]!;
        if (d === '\\' && /["\\$`\n]/.test(src[i + 1] ?? '')) {
          if (src[i + 1] !== '\n') cur += src[i + 1];
          i += 2;
        } else if (d === '$') {
          const x = dollar(src, i, subs);
          if (!x) return null;
          if (x.dynamic) expand(i, x.text, true);
          cur += x.text;
          dyn ||= x.dynamic;
          i = x.end;
        } else if (d === '`') {
          const end = closingBacktick(src, i);
          if (end < 0) return null;
          subs.push(src.slice(i + 1, end).replace(/\\`/g, '`'));
          expand(i, '$(…)', true);
          cur += '$(…)';
          dyn = true;
          i = end + 1;
        } else {
          cur += d;
          i++;
        }
      }
      if (i >= src.length) return null;
      i++;
    } else if (c === '$') {
      const x = dollar(src, i, subs);
      if (!x) return null;
      if (x.dynamic) expand(i, x.text, false);
      cur += x.text;
      dyn ||= x.dynamic;
      started = true;
      i = x.end;
    } else if (c === '`') {
      const end = closingBacktick(src, i);
      if (end < 0) return null;
      subs.push(src.slice(i + 1, end).replace(/\\`/g, '`'));
      expand(i, '$(…)', false);
      cur += '$(…)';
      started = dyn = true;
      i = end + 1;
    } else if (c === ' ' || c === '\t' || c === '\r') {
      endWord();
      i++;
    } else if (c === '\n') {
      if (!endCommand()) return null;
      i++;
      // Here-document bodies follow the line that opened them.
      for (const h of heredocs.splice(0)) {
        let found = false;
        let body = '';
        while (i < src.length) {
          const nl = src.indexOf('\n', i);
          const line = src.slice(i, nl < 0 ? src.length : nl);
          i = nl < 0 ? src.length : nl + 1;
          const text = h.strip ? line.replace(/^\t+/, '') : line;
          if (text === h.redirect.target.value) {
            found = true;
            break;
          }
          if (h.expand && !bodySubstitutions(line, subs)) return null;
          body += `${text}\n`;
        }
        if (!found) return null;
        h.redirect.body = h.expand ? body.replace(/\\([$`\\\n])/g, (_, ch: string) => (ch === '\n' ? '' : ch)) : body;
      }
    } else if (c === '#' && !started) {
      while (i < src.length && src[i] !== '\n') i++;
    } else if (c === '&' && src[i + 1] === '>') {
      endWord();
      pending = src[i + 2] === '>' ? '>>' : '>';
      i += pending.length + 1;
    } else if (c === ';' || c === '&' || c === '|' || c === '(' || c === ')') {
      if (!endCommand()) return null;
      if (c === '|' && src[i + 1] !== '|') for (const unit of ended) unit.piped = true;
      if (c === '(') open.push({ end: ')', units: [] });
      // The `)` after a `case` pattern closes nothing.
      else if (c === ')' && open.at(-1)?.end === ')') subshell = closeGroup();
      i++;
    } else if ((c === '<' || c === '>') && src[i + 1] === '(') {
      // Process substitution: a file name whose content another command produces.
      const end = closingParen(src, i + 1);
      if (end < 0) return null;
      subs.push(src.slice(i + 2, end));
      cur += '/dev/fd/63';
      started = dyn = true;
      i = end + 1;
    } else if (c === '<' || c === '>') {
      if (started && !quoted && !dyn && /^\d+$/.test(cur)) {
        cur = '';
        started = false;
      } else endWord();
      if (pending) return null;
      const op = REDIRECT_OPS.find((o) => src.startsWith(o, i))!;
      pending = op;
      i += op.length;
    } else {
      if (c === '{' && brace < 0 && (cur === '' || cur.startsWith('-'))) brace = cur.length;
      cur += c;
      started = true;
      i++;
    }
  }
  if (!endCommand() || heredocs.length) return null;
  while (open.length) closeGroup();
  return { commands, units, substitutions: subs };
}

/** Quotes argv words so that the reader sees them as written (argv commands never go through a shell). */
export function quoteArgv(argv: string[]): string {
  return argv.map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(' ');
}
