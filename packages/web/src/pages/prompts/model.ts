/**
 * Prompt builder UI (task 143, SPEC §6.3.1, DESIGN `PromptBuilder`): the structured options per mode, the draft of the
 * edited layer's `prompt_builder` (global or project), the merge patch that saves it, and versions/diffs from history.
 * Pure helpers, tested without a DOM.
 */
import {
  SCHEDULED_MODES,
  type ConfigLayer,
  type HistoryEntry,
  type PromptPreview,
  type ScheduledMode,
} from '@vibem/shared';
import { rebase } from '../../ui/rebase.js';

/**
 * Every unattended mode has a harness: the work modes and the research/design harnesses (VM-262); only the work modes
 * have options of their own (VM-1840).
 */
export type BuilderMode = ScheduledMode;
export const BUILDER_MODES: readonly BuilderMode[] = SCHEDULED_MODES;
/** The research and design harnesses are task types of dev runs (VM-1841), not modes: named as such. */
export const BUILDER_LABELS: Readonly<Record<BuilderMode, string>> = {
  dev: 'dev',
  test: 'test',
  merge: 'merge',
  research: 'research tasks',
  design: 'design tasks',
};

export const FORBIDDABLE = [
  ['system_packages', 'Install system packages'],
  ['sudo', 'Use sudo / root'],
  ['add_dependencies', 'Add dependencies'],
  ['ci_config', 'Change CI / build config'],
  ['docs_spec', 'Edit docs or the spec'],
  ['db_migrations', 'Change DB migrations'],
  ['network', 'Use the network beyond git and registries'],
  ['docker', 'Start Docker containers'],
  ['hardware', 'Touch real hardware'],
  ['real_provider_calls', 'Call real AI providers'],
] as const;

/** Forbid values that also change the run's runtime (only the owner removes them; task 312). */
export const RUNTIME_FORBIDS = new Set(['network', 'sudo', 'system_packages']);

export type OptionDef =
  | { key: string; label: string; kind: 'bool'; hint?: string }
  | { key: string; label: string; kind: 'enum'; choices: readonly (readonly [string, string])[]; hint?: string }
  /** `none`: label of the null choice; without it the option takes a number only. */
  | { key: string; label: string; kind: 'count'; max: number; none?: string; hint?: string }
  | { key: string; label: string; kind: 'forbid'; hint?: string }
  | { key: string; label: string; kind: 'list'; hint?: string };

export interface OptionGroup {
  title: string;
  options: OptionDef[];
}

const FORBID: OptionDef = { key: 'forbid', label: 'Not allowed', kind: 'forbid' };

/** Option groups per mode (DESIGN: Testing, Allowed actions, Session). */
export const OPTION_GROUPS: Record<BuilderMode, OptionGroup[]> = {
  dev: [
    {
      title: 'Testing',
      options: [
        // One level since VM-1602 (proposal VM-1592 §4.6); below `full` the run container refuses e2e.
        {
          key: 'verification',
          label: 'What the run verifies before review',
          kind: 'enum',
          hint:
            'Minimal: typecheck, lint and the tests the task added. Targeted: + the tests covering the change. ' +
            'Full: + the full quality gate with e2e. Below Full, e2e is left to test runs.',
          choices: [
            ['minimal', 'Minimal'],
            ['targeted', 'Targeted'],
            ['full', 'Full (gate + e2e)'],
          ],
        },
        {
          key: 'ui_checks',
          label: 'Browser checks of changed pages',
          kind: 'enum',
          choices: [
            ['changed_pages', 'Changed pages'],
            ['off', 'Off'],
          ],
        },
      ],
    },
    { title: 'Allowed actions', options: [FORBID] },
    {
      title: 'Session',
      options: [{ key: 'subagents', label: 'Parallel subagents', kind: 'count', max: 8, none: 'not mentioned' }],
    },
  ],
  test: [
    {
      title: 'Testing',
      options: [
        {
          key: 'verification',
          label: 'What a test pass runs',
          kind: 'enum',
          hint:
            'Queue only: each task in review, its covering tests and named e2e specs, its changed pages. Full: + the ' +
            'full suites and gate, browser checks of the app and the exploratory focus.',
          choices: [
            ['queue', 'Queue only'],
            ['full', 'Full'],
          ],
        },
        { key: 'may_write_tests', label: 'May add or fix tests (never product code)', kind: 'bool' },
        { key: 'focus', label: 'Exploratory focus', kind: 'list', hint: 'One area per line.' },
      ],
    },
    { title: 'Allowed actions', options: [FORBID] },
  ],
  merge: [
    {
      title: 'Session',
      options: [
        {
          key: 'max_tasks',
          label: 'Merge tasks per run',
          kind: 'count',
          max: 100,
          hint: 'One merge run plans and merges this many pending branches together, oldest first.',
        },
        {
          key: 'ask_owner',
          label: 'Ask the owner about conflicts',
          kind: 'enum',
          choices: [
            ['product_decisions', 'Product decisions only'],
            ['always', 'Every non-trivial conflict'],
            ['never', 'Never'],
          ],
        },
      ],
    },
    { title: 'Allowed actions', options: [FORBID] },
  ],
  // Research and design tasks run in dev runs (VM-1839/1840): no builder options of their own, the dev ones apply;
  // write paths and tasks per run are `task_types.<type>.*` settings, and the preview shows them.
  research: [],
  design: [],
};

/** Whether the mode has builder options of its own (research and design use the dev ones, VM-1840). */
export const hasOwnOptions = (mode: BuilderMode): boolean => OPTION_GROUPS[mode].length > 0;

/** The edited layer's own `prompt_builder` (a partial object). */
export type Draft = Record<string, unknown>;

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Deep copy of a JSON value. */
export function clone<T>(v: T): T {
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}

/** Value of `<mode>.<key>` (or `extra` when mode is null) in a draft; undefined = not set in this layer. */
export function draftValue(d: Draft, mode: BuilderMode | null, key: string): unknown {
  if (mode === null) return d[key];
  const m = d[mode];
  return isObj(m) ? m[key] : undefined;
}

/** A draft with `<mode>.<key>` set, or removed (`undefined`) so the lower layer applies. */
export function withValue(d: Draft, mode: BuilderMode | null, key: string, value: unknown): Draft {
  const next = clone(d);
  if (mode === null) {
    if (value === undefined) delete next[key];
    else next[key] = value;
    return next;
  }
  const m = isObj(next[mode]) ? (next[mode] as Record<string, unknown>) : {};
  if (value === undefined) delete m[key];
  else m[key] = value;
  if (Object.keys(m).length) next[mode] = m;
  else delete next[mode];
  return next;
}

/**
 * The draft after the saved options changed from `prev` to `saved` (VM-2589): any config change gives a new document,
 * so options edited here stay as edited and only the others follow it.
 */
export function rebaseDraft(draft: Draft, prev: Draft, saved: Draft): Draft {
  const next = rebase(draft, prev, saved).next;
  for (const m of new Set([...Object.keys(prev), ...Object.keys(draft), ...Object.keys(saved)])) {
    const layers = [draft[m], prev[m], saved[m]];
    if (!layers.every((v) => v === undefined || isObj(v))) continue;
    const [d, p, s] = layers.map((v) => (v ?? {}) as Draft) as [Draft, Draft, Draft];
    const mode = rebase(d, p, s).next;
    if (Object.keys(mode).length || saved[m] !== undefined) next[m] = mode;
    else delete next[m];
  }
  return clone(next);
}

/** JSON Merge Patch turning `from` into `to` (removed keys → null). */
export function mergePatch(from: unknown, to: unknown): unknown {
  if (!isObj(from) || !isObj(to)) return to === undefined ? null : clone(to);
  const out: Record<string, unknown> = {};
  for (const k of new Set([...Object.keys(from), ...Object.keys(to)])) {
    if (!(k in to)) out[k] = null;
    else if (!(k in from)) out[k] = clone(to[k]);
    else if (JSON.stringify(from[k]) !== JSON.stringify(to[k])) out[k] = mergePatch(from[k], to[k]);
  }
  return out;
}

/** Leaves of a builder object as `path → value` (arrays are leaves). */
export function flatten(v: unknown, prefix = ''): Map<string, unknown> {
  const out = new Map<string, unknown>();
  if (!isObj(v)) {
    if (prefix && v !== undefined) out.set(prefix, v);
    return out;
  }
  for (const [k, x] of Object.entries(v)) {
    for (const [p, y] of flatten(x, prefix ? `${prefix}.${k}` : k)) out.set(p, y);
  }
  return out;
}

export interface Change {
  path: string;
  from: unknown;
  to: unknown;
}

export function diffBuilder(a: unknown, b: unknown): Change[] {
  const fa = flatten(a);
  const fb = flatten(b);
  const out: Change[] = [];
  for (const p of [...new Set([...fa.keys(), ...fb.keys()])].sort()) {
    const x = fa.get(p);
    const y = fb.get(p);
    if (JSON.stringify(x) !== JSON.stringify(y)) out.push({ path: p, from: x, to: y });
  }
  return out;
}

/** The layer's `prompt_builder` in a history entry (global config row, or a project's `config_overrides`). */
export function builderOf(entry: Pick<HistoryEntry, 'data'>, layer: 'global' | 'project'): Draft {
  const data = entry.data as Record<string, unknown>;
  const holder = layer === 'global' ? data['data'] : data['config_overrides'];
  const pb = isObj(holder) ? holder['prompt_builder'] : undefined;
  return isObj(pb) ? (pb as Draft) : {};
}

export interface BuilderVersion {
  version: number;
  actor: string;
  at: string;
  builder: Draft;
  /** What changed against the previous listed version. */
  changes: Change[];
}

/** Versions where the layer's builder changed, newest first (history arrives newest first). */
export function builderVersions(entries: readonly HistoryEntry[], layer: 'global' | 'project'): BuilderVersion[] {
  const asc = [...entries].sort((a, b) => a.seq - b.seq);
  const out: BuilderVersion[] = [];
  let prev: Draft = {};
  for (const e of asc) {
    const b = builderOf(e, layer);
    const changes = diffBuilder(prev, b);
    // The first version stays listed even without builder options: reverting to it means "no overrides".
    if (changes.length || out.length === 0)
      out.push({ version: e.version, actor: e.actor, at: e.at, builder: b, changes });
    prev = b;
  }
  return out.reverse();
}

/** "1 change" / "2 changes". */
export const changeCount = (n: number) => `${n} change${n === 1 ? '' : 's'}`;

/** Display of a value in diffs and badges. */
export function show(v: unknown): string {
  if (v === undefined) return '—';
  if (typeof v === 'string') return v;
  return JSON.stringify(v);
}

/** Tone of a provenance source (same colours as the config table). */
export function sourceOf(
  explain: ReadonlyMap<string, ConfigLayer>,
  mode: BuilderMode | null,
  key: string,
  draft: Draft,
  saved: Draft,
  layer: 'global' | 'project',
): ConfigLayer {
  const inDraft = draftValue(draft, mode, key) !== undefined;
  const inSaved = draftValue(saved, mode, key) !== undefined;
  const path = `prompt_builder.${mode ? `${mode}.` : ''}${key}`;
  if (inDraft) return layer;
  // Removed in the draft: the lower layer shows through (the explain chain is of the saved config).
  if (inSaved) return layer === 'project' ? 'global' : 'default';
  return explain.get(path) ?? 'default';
}

/**
 * The preview's text with hard-wrapped lines joined (VM-733): prompt sources wrap at ~110 characters with indented
 * continuations, which break twice in a narrow column. A line continues the one above unless either is blank, it
 * starts a list item, heading, table row or code fence, or it is inside a code fence.
 */
export function reflow(text: string): string {
  const out: string[] = [];
  let fence = false;
  const starts = (l: string) => /^(\s*([-*+]|\d+[.)])\s|#|\||```|>)/.test(l);
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) {
      fence = !fence;
      out.push(line);
      continue;
    }
    const prev = out.at(-1);
    const joinable =
      !fence &&
      prev !== undefined &&
      prev.trim() !== '' &&
      line.trim() !== '' &&
      !starts(line) &&
      !/^\s*(#|```|\|)/.test(prev);
    if (joinable) out[out.length - 1] = `${prev.trimEnd()} ${line.trim()}`;
    else out.push(line);
  }
  return out.join('\n');
}

/** The layer a preview block comes from: the highest non-default source, else `default` (VM-733). */
export function blockLayer(sources: readonly { source: string }[]): 'default' | 'global' | 'project' {
  const s = new Set(sources.map((x) => x.source));
  return s.has('project') ? 'project' : s.has('global') ? 'global' : 'default';
}

/**
 * The run length and what is derived from it (VM-1601): when a run stops taking tasks and when it hears how much time
 * is left. The run's "Run context" block says the same with the run's own deadline.
 */
export function timingsLine(t: NonNullable<PromptPreview['timings']>): string {
  const last = t.min_minutes_for_new_task
    ? `no new task in the last ${t.min_minutes_for_new_task} min`
    : 'new tasks until the end';
  const warn = t.warn_before_minutes
    ? `a time-left warning ${t.warn_before_minutes} min before`
    : 'no time-left warning';
  return `Run length ${t.max_run_minutes} min: ${last}, ${warn} (derived from the run length).`;
}
