import { parseArgs } from 'node:util';
import { deprecationNotice, type Deprecation } from '@vibem/shared/light';
import { closest, didYouMean } from './suggest.js';
import type { CliIO } from './io.js';
import type { Context } from './context.js';

export interface OptionSpec {
  type: 'string' | 'boolean';
  short?: string;
  multiple?: boolean;
  /** Placeholder shown in help (`--limit <n>`). */
  value?: string;
  description: string;
  /** The value may start with `-` (`--arg -y`): the next word is always the value (task 255). */
  dashValue?: boolean;
  /** Accepted but not listed in help. */
  hidden?: boolean;
  /** Deprecated option (task VM-862, docs/COMPATIBILITY.md): a warning on stderr when it is used. */
  deprecated?: Deprecation;
  /** A hidden alias (VM-1768): its value counts as `--<aliasOf>` (`memory add -d` = `-b`, `--search` = `--query`). */
  aliasOf?: string;
  /** Accepted and ignored (VM-1768): this note goes to stderr when it is used (`-p` on a command without projects). */
  ignored?: string;
}

export interface ArgSpec {
  name: string;
  required?: boolean;
  /** Takes every remaining positional. */
  rest?: boolean;
}

export interface Command {
  /** Words that select the command (`['task', 'ls']`). */
  path: readonly string[];
  summary: string;
  args?: readonly ArgSpec[];
  options?: Readonly<Record<string, OptionSpec>>;
  /** Adds the list flags (`--limit --cursor --all --fields --filter`). */
  list?: boolean;
  /**
   * A write: `true` adds `--if-version <n>` (If-Match); 'unversioned' = what it changes has no version to check, or the
   * command checks it itself, so the option is refused as unknown (VM-2948).
   */
  write?: boolean | 'unversioned';
  /**
   * Adds the show flags (`--fields a,b`, `--field <name>`, task VM-808) applied by `ctx.print`; default: commands whose
   * last word is `show` or `get`.
   */
  show?: boolean;
  /** More help lines after the options (e.g. the node settings catalog, task VM-134). */
  details?: () => string[];
  /** A command option that is an alias of `--approval-wait` (task VM-1035: `vibem node exec --wait <s>`). */
  approvalWaitOption?: string;
  /** Deprecated command (task VM-862, docs/COMPATIBILITY.md): a warning on stderr on every use. */
  deprecated?: Deprecation;
  /**
   * The right command for a line with too many arguments (VM-1768: `milestone set VM-1 M2` means `task set VM-1
   * --milestone M2`): appended to the usage error.
   */
  misuse?: (positionals: readonly string[]) => string | undefined;
  run(ctx: Context): Promise<number | void>;
}

/** Wrong usage: exit code 2 with the command's usage line. */
export class UsageError extends Error {
  constructor(
    message: string,
    readonly command?: Command,
  ) {
    super(message);
  }
}

export const GLOBAL_OPTIONS: Record<string, OptionSpec> = {
  json: { type: 'boolean', description: 'machine-readable JSON output' },
  api: { type: 'string', value: '<url>', description: 'master URL (default $VIBEM_API, config file, localhost:3100)' },
  help: { type: 'boolean', short: 'h', description: 'show help' },
  confirm: {
    type: 'string',
    value: '<inbox-id>',
    description: "controllers: the owner's approval of a destructive call (default $VIBEM_CONFIRM)",
  },
  'approval-wait': {
    type: 'string',
    value: '<s>',
    description:
      "a call that needs the owner's approval: wait up to <s> s for it and print the result (controllers: 120 by default, 0 = do not wait; $VIBEM_APPROVAL_WAIT)",
  },
  why: {
    type: 'string',
    value: '<text>',
    description:
      'sessions: why you make an owner-only call, shown on the owner_action card it becomes in your chat (VM-1419)',
  },
};

export const LIST_OPTIONS: Record<string, OptionSpec> = {
  limit: { type: 'string', short: 'n', value: '<n>', description: 'items per page (1-500)' },
  cursor: { type: 'string', value: '<cursor>', description: 'continue after a previous page' },
  all: { type: 'boolean', description: 'follow next_cursor and print every page' },
  fields: { type: 'string', value: '<a,b>', description: 'only these fields, in this order (a,b)' },
  filter: {
    type: 'string',
    multiple: true,
    value: '<field[op]=value>',
    description: 'filter, e.g. status=ready or created_at[gt]=2026-11-01 (repeatable)',
  },
};

/** Field selection on a single entity (task VM-808): the same projection as `--fields` of lists, or one raw value. */
export const SHOW_OPTIONS: Record<string, OptionSpec> = {
  fields: {
    type: 'string',
    value: '<a,b>',
    description: 'only these fields, in this order (a,b; dotted paths reach nested values)',
  },
  field: {
    type: 'string',
    value: '<name>',
    description: 'print one raw value: strings unquoted, objects/arrays as JSON (dotted paths reach nested values)',
  },
};

/** Whether a command takes the show flags (task VM-808). */
export function isShow(cmd: Command): boolean {
  if (cmd.show !== undefined) return cmd.show;
  const last = cmd.path[cmd.path.length - 1];
  return !cmd.list && (last === 'show' || last === 'get');
}

/** A typed number, NaN for a blank value: `Number('')` is 0, so an unset shell variable would count as 0 (VM-2293). */
export function numberOf(raw: string): number {
  return raw.trim() === '' ? NaN : Number(raw);
}

export const WRITE_OPTIONS: Record<string, OptionSpec> = {
  'if-version': { type: 'string', value: '<n>', description: 'fail with a conflict unless the entity is at version n' },
};

export function optionsOf(cmd: Command): Record<string, OptionSpec> {
  const all: Record<string, OptionSpec> = {
    ...GLOBAL_OPTIONS,
    ...(cmd.list ? LIST_OPTIONS : {}),
    ...(isShow(cmd) ? SHOW_OPTIONS : {}),
    ...(cmd.write === true ? WRITE_OPTIONS : {}),
    ...cmd.options,
  };
  const shortFree = (s: string) => !Object.values(all).some((o) => o.short === s);
  const name = `vibem ${cmd.path.join(' ')}`;
  // `-p` is `--project` wherever a command has one (task 363: agents use it everywhere).
  const project = all.project;
  if (project && !project.short && shortFree('p')) {
    all.project = { ...project, short: 'p' };
  }
  // Commands scoped by `--projects` (`secret set`, `account add|set`): `-p/--project <slug>` means the same (task 500 —
  // ignoring it stored a global secret).
  if (!project && all.projects && shortFree('p')) {
    all.project = {
      type: 'string',
      short: 'p',
      multiple: true,
      value: '<slug>',
      description: 'same as --projects <slug>',
      hidden: true,
    };
  } else if (!project && cmd.args?.[0]?.required && shortFree('p')) {
    // Commands addressed by an id (`runbook show <id>`, `schedule run <id>`) take `-p` too and ignore it: the id names
    // the entity and its project (task 465 — agents pass `-p` habitually); runbooks and schedules also take a name
    // with `-p` (task 473).
    all.project = {
      type: 'string',
      short: 'p',
      value: '<slug>',
      description: 'project, when a name is given instead of the id',
      hidden: true,
    };
  } else if (!project && shortFree('p')) {
    // Every other command takes `-p` and says it does not use it (VM-1768: agents passed -p to run scheduler).
    all.project = {
      type: 'string',
      short: 'p',
      value: '<slug>',
      description: 'not used',
      hidden: true,
      ignored: `-p/--project ignored: ${name} is not per project`,
    };
  }
  addForgivingOptions(cmd, all, shortFree, name);
  return all;
}

/** Options that carry a change's reason or note (`-m`). */
const REASON_NAMES = new Set(['reason', 'message', 'note', 'text', 'why']);

/**
 * Hidden aliases for the option names agents guess (VM-1768), added only where the name or letter is free:
 * `--search` = `--query`, `-m`/`--reason`/`--message` = the command's reason or note, `-d`/`--description` = `--body`,
 * `--labels` = `--label` (or `--tag`); `--global` and `-m` on commands without them are accepted with a note.
 */
function addForgivingOptions(
  cmd: Command,
  all: Record<string, OptionSpec>,
  shortFree: (s: string) => boolean,
  name: string,
): void {
  const alias = (from: string, to: string) => {
    const target = all[to];
    if (!target || all[from]) return;
    all[from] = {
      type: target.type,
      ...(target.multiple ? { multiple: true } : {}),
      description: `same as --${to}`,
      hidden: true,
      aliasOf: to,
    };
  };
  const giveShort = (option: string, short: string) => {
    if (all[option] && !all[option].short && shortFree(short)) all[option] = { ...all[option], short };
  };
  alias('search', 'query');
  // A reason: `-m` on the reason (or a lane's `--why`), `--reason`/`--message`/`--note` on the `-m` option.
  giveShort('reason', 'm');
  if (cmd.options?.why) giveShort('why', 'm');
  const m = Object.entries(all).find(([n, o]) => o.short === 'm' && REASON_NAMES.has(n));
  if (m && !m[1].aliasOf) for (const n of ['reason', 'message', 'note']) alias(n, m[0]);
  if (!m && cmd.write && shortFree('m') && !all.reason && !all.message && !all.note) {
    all.reason = {
      type: 'string',
      short: 'm',
      value: '<text>',
      description: 'not used',
      hidden: true,
      ignored: `-m/--reason ignored: ${name} keeps no reason (vibem task note <KEY> "<text>" records one)`,
    };
  }
  // A body: `-d`/`--description` (`memory add -d`), and the other way round `--body` where the text is `--description`.
  if (all.body?.type === 'string') {
    alias('description', 'body');
    if (all.description?.aliasOf === 'body') giveShort('description', 'd');
  }
  alias('labels', 'label');
  alias('tags', 'tag');
  if (!all.label) alias('label', 'tag');
  if (!all.labels) alias('labels', 'tag');
  if (!all.global) {
    all.global = {
      type: 'boolean',
      description: 'not used',
      hidden: true,
      ignored: all.project?.hidden
        ? `--global ignored: ${name} is not per project`
        : `--global ignored: ${name} has no global scope (without -p it uses $VIBEM_PROJECT or, where the command allows, every project)`,
    };
  }
}

export interface Parsed {
  command: Command;
  values: Record<string, string | boolean | string[] | undefined>;
  args: Record<string, string | string[] | undefined>;
  /** Notes on stderr: options accepted and ignored (VM-1768). */
  notes?: string[];
}

/** The command whose path is the longest prefix of the leading words of `argv`. */
export function findCommand(commands: readonly Command[], argv: readonly string[]): Command | undefined {
  let best: Command | undefined;
  for (const c of commands) {
    if (c.path.length <= argv.length && c.path.every((w, i) => argv[i] === w)) {
      if (!best || c.path.length > best.path.length) best = c;
    }
  }
  return best;
}

/** `--name value` → `--name=value` for `dashValue` options, so `parseArgs` takes `-y` as the value (before `--`). */
function joinDashValues(options: Record<string, OptionSpec>, rest: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === '--') {
      out.push(...rest.slice(i));
      break;
    }
    const opt = a.startsWith('--') && !a.includes('=') ? options[a.slice(2)] : undefined;
    if (opt?.dashValue && i + 1 < rest.length) {
      out.push(`${a}=${rest[i + 1]}`);
      i++;
    } else out.push(a);
  }
  return out;
}

export function parseCommand(cmd: Command, rest: readonly string[]): Parsed {
  let parsed;
  try {
    parsed = parseArgs({
      args: joinDashValues(optionsOf(cmd), rest),
      options: Object.fromEntries(
        Object.entries(optionsOf(cmd)).map(([name, o]) => [
          name,
          { type: o.type, ...(o.short ? { short: o.short } : {}), ...(o.multiple ? { multiple: true } : {}) },
        ]),
      ),
      allowPositionals: true,
      strict: true,
      tokens: true,
    });
  } catch (err) {
    // `--help` wins over every other mistake on the line (an agent asks for help to learn the options).
    if (wantsHelp(rest)) return { command: cmd, values: { help: true }, args: {} };
    throw new UsageError(optionHint((err as Error).message.replace(/\. To specify a positional.*$/s, ''), cmd), cmd);
  }
  // Help needs no arguments: `vibem project new --help` shows the help instead of "missing <name>".
  if (parsed.values.help === true) return { command: cmd, values: parsed.values as Parsed['values'], args: {} };
  rejectRepeats(cmd, parsed.tokens ?? []);
  const { values, notes } = applyAliases(cmd, parsed.values as Parsed['values']);
  const positionals = [...parsed.positionals];
  const args: Record<string, string | string[] | undefined> = {};
  for (const spec of cmd.args ?? []) {
    if (spec.rest) {
      args[spec.name] = positionals.splice(0);
      if (spec.required && (args[spec.name] as string[]).length === 0) {
        throw new UsageError(`missing <${spec.name}>`, cmd);
      }
    } else {
      const v = positionals.shift();
      if (v === undefined && spec.required) throw new UsageError(`missing <${spec.name}>`, cmd);
      args[spec.name] = v;
    }
  }
  if (positionals.length > 0) {
    const hint = cmd.misuse?.(parsed.positionals);
    throw new UsageError(`unexpected argument ${positionals[0]}${hint ? ` — ${hint}` : ''}`, cmd);
  }
  return { command: cmd, values, args, ...(notes.length > 0 ? { notes } : {}) };
}

/**
 * Moves alias values to their option and drops ignored options with their note (VM-1768). An alias and its option
 * with different single values is a usage error (one would win silently); repeatable ones add up.
 */
function applyAliases(cmd: Command, given: Parsed['values']): { values: Parsed['values']; notes: string[] } {
  const options = optionsOf(cmd);
  const values = { ...given };
  const notes: string[] = [];
  for (const [n, spec] of Object.entries(options)) {
    const v = values[n];
    if (v === undefined) continue;
    if (spec.ignored) {
      delete values[n];
      notes.push(`note: ${spec.ignored}`);
    } else if (spec.aliasOf) {
      delete values[n];
      const cur = values[spec.aliasOf];
      if (Array.isArray(v) || Array.isArray(cur)) {
        values[spec.aliasOf] = [...toList(cur), ...toList(v)];
      } else if (cur !== undefined && cur !== v) {
        throw new UsageError(`--${n} is --${spec.aliasOf}: give one of them`, cmd);
      } else values[spec.aliasOf] = v;
    }
  }
  return { values, notes };
}

const toList = (v: string | boolean | string[] | undefined): string[] =>
  Array.isArray(v) ? v : typeof v === 'string' ? [v] : [];

/** Warnings for a deprecated command and the deprecated options a parsed call uses (task VM-862). */
export function deprecationWarnings(parsed: Parsed): string[] {
  const cmd = parsed.command;
  const out: string[] = [];
  if (cmd.deprecated) out.push(`warning: ${deprecationNotice(`vibem ${cmd.path.join(' ')}`, cmd.deprecated)}`);
  for (const [name, spec] of Object.entries(optionsOf(cmd))) {
    if (spec.deprecated && parsed.values[name] !== undefined) {
      out.push(`warning: ${deprecationNotice(`--${name}`, spec.deprecated)}`);
    }
  }
  return out;
}

/**
 * A single-value option given twice fails loudly (task VM-854): `parseArgs` keeps the last value, so
 * `task ls --status ready --status backlog` silently listed backlog only. Booleans may repeat (harmless).
 */
function rejectRepeats(cmd: Command, tokens: readonly { kind: string; name?: string; value?: string }[]): void {
  const options = optionsOf(cmd);
  const seen = new Map<string, string>();
  for (const t of tokens) {
    if (t.kind !== 'option' || !t.name) continue;
    const spec = options[t.name];
    if (!spec || spec.type !== 'string' || spec.multiple) continue;
    const prev = seen.get(t.name);
    if (prev !== undefined && prev !== t.value) {
      throw new UsageError(
        `--${t.name} given twice (${prev}, ${t.value ?? ''}): it takes one value; the last one would be used silently`,
        cmd,
      );
    }
    seen.set(t.name, t.value ?? '');
  }
}

/** An unknown option's error names the closest options of the command (task VM-807). */
function optionHint(message: string, cmd: Command): string {
  const m = /^Unknown option '--?([^'=]+)'/.exec(message);
  if (!m) return message;
  const names = Object.entries(optionsOf(cmd))
    .filter(([, o]) => !o.hidden)
    .map(([n]) => n);
  return `${message}${didYouMean(closest(m[1]!, names).map((n) => `--${n}`))}`;
}

/** `-h`/`--help` among the options (before a `--` terminator). */
function wantsHelp(rest: readonly string[]): boolean {
  const end = rest.indexOf('--');
  return (end < 0 ? rest : rest.slice(0, end)).some((a) => a === '--help' || a === '-h');
}

const deprecatedTag = (d: Deprecation) =>
  `deprecated: removed in v${d.removal_version}, ${d.removal_date}; use ${d.use}`;

export function usageOf(cmd: Command): string {
  const args = (cmd.args ?? []).map((a) =>
    a.required ? `<${a.name}${a.rest ? '…' : ''}>` : `[${a.name}${a.rest ? '…' : ''}]`,
  );
  return ['vibem', ...cmd.path, ...args, '[options]'].join(' ');
}

/**
 * Two-column rows: the column fits the longest term up to `max`; a longer term gets its own line with the
 * description below it, so a description never runs into its term.
 */
function columns(rows: [string, string][], min: number, max: number): string[] {
  const width = Math.min(max, Math.max(min, ...rows.map(([t]) => t.length + 2)));
  return rows.flatMap(([term, text]) =>
    term.length + 2 > width ? [`  ${term}`, `  ${' '.repeat(width)}${text}`] : [`  ${term.padEnd(width)}${text}`],
  );
}

export function helpOf(cmd: Command): string[] {
  const rows = Object.entries(optionsOf(cmd))
    .filter(([, o]) => !o.hidden)
    .map(([name, o]): [string, string] => [
      `${o.short ? `-${o.short}, ` : '    '}--${name}${o.value ? ` ${o.value}` : ''}`,
      o.deprecated ? `${o.description} (${deprecatedTag(o.deprecated)})` : o.description,
    ]);
  return [
    `usage: ${usageOf(cmd)}`,
    '',
    cmd.deprecated ? `${cmd.summary} (${deprecatedTag(cmd.deprecated)})` : cmd.summary,
    '',
    'options:',
    ...columns(rows, 24, 40),
    ...(cmd.details ? ['', ...cmd.details()] : []),
  ];
}

/** Top-level help: every command, grouped by its first word. */
export function overview(commands: readonly Command[]): string[] {
  const lines = ['usage: vibem <command> [options]   (vibem <command> --help for details)', ''];
  const sorted = [...commands].sort((a, b) => a.path.join(' ').localeCompare(b.path.join(' ')));
  return [
    ...lines,
    ...columns(
      sorted.map((c): [string, string] => [
        c.path.join(' '),
        c.deprecated ? `${c.summary} (${deprecatedTag(c.deprecated)})` : c.summary,
      ]),
      24,
      32,
    ),
  ];
}

export type { CliIO };
