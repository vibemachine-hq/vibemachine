/**
 * What the provisioning guard knows about words only the shell completes (`$x`, `$(…)`, `{a,b}`): whether one can reach
 * a tool as an option, or as more words than the guard sees. Variables the script itself sets to plain values are
 * followed (`for d in sda sdb; do smartctl -a /dev/$d`), everything else may be anything.
 */
import type { ShellCommand, ShellWord } from './provision-shell.js';

/**
 * What a variable can hold: `plain` one word that is no option, `word` one word that may be an option. A variable
 * that is missing or null can hold anything.
 */
type Level = 'plain' | 'word' | null;
export type Vars = ReadonlyMap<string, Level>;

export const NO_VARS: Vars = new Map();

export const ASSIGNMENT = /^([A-Za-z_]\w*)\+?=/;

/** Words that open or close a compound command; the command they guard follows. */
export const KEYWORDS = new Set('{ } ! if then else elif fi do done while until time'.split(' '));

const PLAIN = /^[\w/.][\w/.:@%+*?,~=&-]*$/;
const RANK = { plain: 2, word: 1 } as const;
const rank = (l: Level | undefined) => (l ? RANK[l] : 0);

/** The level of a value: an assigned one, or a word of a `for` list, whose unquoted expansions the shell splits. */
function levelOf(w: ShellWord, vars: Vars, splits: boolean): Level {
  // A backslash: an escape of `$'…'` may be a space.
  if (!w.value || /[\s\\]/.test(w.value)) return null;
  if (!w.expansions?.length) return PLAIN.test(w.value) ? 'plain' : 'word';
  const levels = w.expansions.map((e) => {
    const known = e.name === null ? null : (vars.get(e.name) ?? null);
    return known ?? (splits && !e.quoted ? 'word' : null);
  });
  if (levels.includes(null)) return null;
  // A plain start keeps the whole word from being an option.
  const first = w.expansions[0]!.at === 0 ? levels[0] === 'plain' : /^[\w/.]/.test(w.value);
  return first ? 'plain' : 'word';
}

/** The word without its first `n` characters. */
const tail = (w: ShellWord, n: number): ShellWord => ({
  ...w,
  value: w.value.slice(n),
  expansions: w.expansions?.map((e) => ({ ...e, at: e.at - n })),
});

const DECLARES = new Set(['export', 'local', 'declare', 'typeset', 'readonly', 'read']);

/** The variables a script sets, wherever it does; `outer` are those of the script around a substitution. */
export function scriptVars(commands: ShellCommand[], outer: Vars): Vars {
  const vars = new Map(outer);
  let changed = true;
  // A variable set several times holds the least certain value.
  const bind = (name: string, level: Level) => {
    const had = vars.get(name);
    if (had !== undefined && rank(had) <= rank(level)) return;
    vars.set(name, level);
    changed = true;
  };
  // Repeated until nothing changes: a loop body may use what a later line sets.
  while (changed) {
    changed = false;
    for (const { words } of commands) {
      for (const w of words) for (const m of w.value.matchAll(/\$\{(\w+):?=/g)) bind(m[1]!, null);
      let i = 0;
      while (i < words.length && KEYWORDS.has(words[i]!.value)) i++;
      const head = words[i]?.value;
      if (head === 'for' || head === 'select') {
        const name = words[i + 1]?.value ?? '';
        if (words[i + 2]?.value !== 'in') bind(name, null);
        else for (const w of words.slice(i + 3)) bind(name, levelOf(w, vars, true));
        continue;
      }
      const assign = (w: ShellWord): boolean => {
        const m = ASSIGNMENT.exec(w.value);
        if (m) bind(m[1]!, levelOf(tail(w, m[0].length), vars, false));
        return !!m;
      };
      while (i < words.length && assign(words[i]!)) i++;
      const at = words.findIndex((w, k) => k >= i && DECLARES.has(w.value));
      if (at < 0) continue;
      for (const w of words.slice(at + 1)) if (!assign(w) && words[at]!.value === 'read') bind(w.value, null);
    }
  }
  return vars;
}

/** Whether the shell may turn this word into an option, or into several words, that the guard does not see. */
export function mayHideOption(w: ShellWord, vars: Vars): boolean {
  const name = w.value.startsWith('-') ? (/^--[\w-]+=/.exec(w.value)?.[0].length ?? Infinity) : 0;
  return !!w.expansions?.some((e) => {
    // Part of the option itself (`-$x`, `--out$x`).
    if (e.at < name) return true;
    const level = e.name === null ? null : (vars.get(e.name) ?? null);
    if (level === 'plain') return false;
    return e.at === 0 || (level === null && !e.quoted);
  });
}
