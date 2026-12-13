// Lint for `vibem …` commands quoted in prompts, skills and docs (VM-1766): every backticked `vibem <command> …` span
// is parsed against the CLI definition, so a prompt never teaches a command or option the CLI rejects (20 runs failed
// on `--priority high` before `--priority` took words).
import { optionsOf, type Command, type OptionSpec } from './command.js';
import { groupOf, resolveCommand } from './resolve.js';

export interface LintProblem {
  /** The quoted command as written (whitespace collapsed). */
  command: string;
  /** 1-based line of the span's start in the text. */
  line: number;
  message: string;
}

/** Tokens that end a command line (a shell pipe, a list, a redirect). */
const END = new Set(['&&', '||', ';', '>', '>>', '2>&1', '2>/dev/null', '<<']);
/** Words that only stand for "more of the same" in a quoted example. */
const FILLER = new Set(['…', '...', '|', '[options]', '[…]', '[...]']);

/**
 * Shell-like words: double/single quotes group (kept unquoted), whitespace splits except inside a `<placeholder with
 * spaces>`.
 */
function words(line: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|((?:<[^>]*>|[^\s<]|<)+)/g;
  for (const m of line.matchAll(re)) out.push(m[1] ?? m[2] ?? m[3]!);
  return out;
}

/**
 * The values an option takes when its placeholder is a closed list (`<dev|test|any>`, `<0-3|urgent|high>`,
 * `<feature|bug,…>`); undefined for free values (`<KEY>`, `<n>`).
 */
function allowedValues(spec: OptionSpec): { words: Set<string>; range?: [number, number]; list: boolean } | undefined {
  const m = /^<([^<>\s]+)>$/.exec(spec.value ?? '');
  if (!m) return undefined;
  const list = m[1]!.endsWith(',…');
  const alts = m[1]!.replace(/,…$/, '').split('|');
  if (alts.length < 2 && !/^\d+-\d+$/.test(alts[0]!)) return undefined;
  // `<path|->`, `<text|-|@file>`: a free value or stdin/a file.
  if (alts.some((a) => a === '-' || a.startsWith('@'))) return undefined;
  const range = alts.map((a) => /^(\d+)-(\d+)$/.exec(a)).find(Boolean);
  const words = alts.filter((a) => /^[\w-]+$/.test(a) && !/^\d+-\d+$/.test(a));
  // A placeholder word (`<S|M|L>` is a list, `<node|id>` names what to give): only lower-case literal lists count.
  if (words.some((w) => /^[A-Z]/.test(w) && w.length > 1)) return undefined;
  return {
    words: new Set(words.map((w) => w.toLowerCase())),
    ...(range ? { range: [Number(range[1]), Number(range[2])] } : {}),
    list,
  };
}

/** Problem with a literal value of a closed-list option, undefined when it is allowed or a placeholder. */
function valueProblem(name: string, spec: OptionSpec, value: string): string | undefined {
  const allowed = allowedValues(spec);
  if (!allowed || /[<[{$…*]/.test(value) || value === '-' || value.startsWith('@')) return undefined;
  // `a|b` in a quoted example: each alternative must be allowed.
  const values = value.split('|').flatMap((v) => (allowed.list ? v.split(',') : [v]));
  const bad = values.find((v) => {
    const n = /^\d+$/.test(v) ? Number(v) : undefined;
    if (n !== undefined && allowed.range) return n < allowed.range[0] || n > allowed.range[1];
    return !allowed.words.has(v.toLowerCase());
  });
  return bad === undefined ? undefined : `--${name} ${bad}: not one of ${spec.value}`;
}

/** Brackets and parens of optional/alternative syntax around a word (`[--all]`, `(--a|--b)`). */
const bare = (w: string) => w.replace(/^[[(]+/, '').replace(/[\])]+[,.;:]*$/, '');

/** Backticked `vibem …` spans of a text: markdown code spans and escaped ones inside TS template strings. */
export function vibemSpans(text: string): { command: string; line: number }[] {
  const src = text.replace(/\\`/g, '`');
  const out: { command: string; line: number }[] = [];
  for (const m of src.matchAll(/`(vibem\s[^`]*)`/g)) {
    const raw = m[1]!;
    // Interpolated (`${…}`), a string concatenation across lines or code between two template literals: not a
    // literal command.
    if (raw.includes('${') || /['"]\s*\+\s*$/m.test(raw) || /\/\*\*|\*\/|\);\s*$/m.test(raw)) continue;
    const command = raw
      .replace(/\\\|/g, '|')
      .replace(/\\(["'\\])/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();
    out.push({ command, line: src.slice(0, m.index).split('\n').length });
  }
  return out;
}

/**
 * `vibem task ls|show --json` → the command lines it stands for (`task ls --json`, `task show --json`):
 * alternatives among the command words before the first option.
 */
function expand(argv: readonly string[]): string[][] {
  const lead = argv.findIndex((w) => w.startsWith('-'));
  const words = lead < 0 ? argv.length : lead;
  // `clone/fetch` and `get|set` among the command words (not inside a <placeholder>).
  const at = argv.findIndex((w, i) => i < words && /^[a-z][\w-]*([|/][a-z][\w-]*)+$/.test(w));
  if (at < 0) return [[...argv]];
  return argv[at]!.split(/[|/]/).flatMap((alt) => expand([...argv.slice(0, at), alt, ...argv.slice(at + 1)]));
}

/** Problems of one quoted command line (with the leading `vibem`), empty when the CLI would parse it. */
export function lintCommand(commands: readonly Command[], line: string): string[] {
  return [...new Set(expand(words(line).slice(1)).flatMap((argv) => lintArgv(commands, argv)))];
}

function lintArgv(commands: readonly Command[], argv: readonly string[]): string[] {
  // A lone `|` before a plain word is a shell pipe (`vibem project ls | head`), not an alternative.
  const end = argv.findIndex(
    (w, i) => END.has(w) || w === '//' || (w === '|' && argv[i + 1] !== undefined && /^[a-z]/.test(argv[i + 1]!)),
  );
  const tokens = end < 0 ? argv : argv.slice(0, end);
  // A generic mention: `vibem`, `vibem <resource> <action>`, `vibem --help`, `vibem help …`.
  const first = tokens[0];
  if (!first || /^[<[(…*]|^\.\.\./.test(first) || first.startsWith('-') || first === 'help') return [];
  const { command, argv: resolved } = resolveCommand(commands, tokens);
  if (!command) {
    const group = groupOf(commands, resolved);
    // A bare group (`vibem task`, `vibem lane <…>`) names the commands under it.
    if (group && (group.next === undefined || /^[<[(…*]/.test(group.next))) return [];
    return [group ? `unknown subcommand ${group.next} of vibem ${group.words.join(' ')}` : `unknown command ${first}`];
  }
  const options = optionsOf(command);
  const shorts = new Map(Object.entries(options).flatMap(([n, o]) => (o.short ? [[o.short, n] as const] : [])));
  const problems: string[] = [];
  let positionals = 0;
  const rest = resolved.slice(command.path.length);
  for (let i = 0; i < rest.length; i++) {
    const w = bare(rest[i]!);
    if (w === '--') break;
    if (FILLER.has(w) || w === '') continue;
    // `--a|--b` alternatives: each must exist.
    const alts = w.startsWith('-') ? w.split('|') : [w];
    let takesValue = false;
    let isOption = false;
    let valued: [string, OptionSpec] | undefined;
    for (const alt of alts) {
      const long = /^--([A-Za-z][\w-]*)(=.*)?$/.exec(alt);
      const short = /^-([A-Za-z])$/.exec(alt);
      if (long) {
        isOption = true;
        const spec = options[long[1]!];
        // An unknown option may take a value: the next word is not counted as an argument too.
        if (!spec) problems.push(`unknown option --${long[1]} of vibem ${command.path.join(' ')}`);
        else forgiven(`--${long[1]}`, spec, command, problems);
        if ((!spec || spec.type === 'string') && !long[2]) takesValue = true;
        if (spec?.type === 'string') {
          if (long[2]) {
            const problem = valueProblem(long[1]!, spec, long[2].slice(1));
            if (problem) problems.push(problem);
          } else valued = [long[1]!, spec];
        }
      } else if (short) {
        isOption = true;
        const name = shorts.get(short[1]!);
        if (!name) problems.push(`unknown option -${short[1]} of vibem ${command.path.join(' ')}`);
        else forgiven(`-${short[1]}`, options[name]!, command, problems);
        if (!name || options[name]!.type === 'string') takesValue = true;
        if (name && options[name]!.type === 'string') valued = [name, options[name]!];
      } else if (alt.startsWith('-') && !/^-\d/.test(alt) && !/^--?</.test(alt)) {
        isOption = true;
      }
    }
    if (isOption) {
      // The value, unless the next word is an option itself (`[--name] [--priority]` lists options only).
      const next = rest[i + 1] !== undefined ? bare(rest[i + 1]!) : undefined;
      if (takesValue && next !== undefined && !/^-[A-Za-z-]/.test(next)) {
        i++;
        const problem = valued && alts.length === 1 ? valueProblem(valued[0], valued[1], next) : undefined;
        if (problem) problems.push(problem);
      }
      continue;
    }
    positionals++;
  }
  const args = command.args ?? [];
  if (!args.some((a) => a.rest) && positionals > args.length) {
    problems.push(
      `vibem ${command.path.join(' ')} takes ${args.length === 0 ? 'no' : `at most ${args.length}`} argument${args.length === 1 ? '' : 's'} (got ${positionals})`,
    );
  }
  return problems;
}

/** The CLI forgives aliases and ignored options (VM-1768); prompts and docs still teach the real names. */
function forgiven(written: string, spec: OptionSpec, command: Command, problems: string[]): void {
  if (spec.aliasOf) problems.push(`${written} of vibem ${command.path.join(' ')} is an alias: write --${spec.aliasOf}`);
  else if (spec.ignored) problems.push(`${written} of vibem ${command.path.join(' ')} is ignored`);
}

/** Every problem of the quoted `vibem` commands in a text. */
export function lintText(commands: readonly Command[], text: string): LintProblem[] {
  return vibemSpans(text).flatMap(({ command, line }) =>
    lintCommand(commands, command).map((message) => ({ command, line, message })),
  );
}
