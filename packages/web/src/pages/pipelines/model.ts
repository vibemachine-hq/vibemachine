/**
 * Pipelines page model (task VM-990, SPEC §17.45.7): the editor's draft, what a save sends, one-line summaries of
 * triggers, targets and runs, and which steps of a run may be rerun. Pure functions, unit-tested in `model.test.ts`.
 */
import type {
  Build,
  Pipeline,
  PipelineGitAction,
  PipelineRun,
  PipelineRunStep,
  PipelineStep,
  PipelineTarget,
  PipelineTrigger,
  RunGroup,
} from '@vibem/shared';
import type { EntityRef } from '../../ui/EntityLink.js';
import { conditionValuesText, parseConditionValues } from '../../ui/conditionValues.js';
import { INTEGRATION_TABS } from '../integrations/model.js';
import { describeCron } from '../../ui/cronText.js';

export const TARGET_KINDS = [
  'node',
  'ssh',
  'docker',
  'portainer',
  'kubernetes',
  'http',
  'git',
  'publish',
  'agent',
] as const;
export type TargetKind = (typeof TARGET_KINDS)[number];
/** Targets whose steps take a shell command (`run`). */
export const COMMAND_KINDS: readonly TargetKind[] = ['node', 'ssh', 'docker', 'publish'];
/** Targets on the project's own repos: none in a global pipeline. */
export const PROJECT_KINDS: readonly TargetKind[] = ['node', 'git', 'publish', 'agent'];

export const TARGET_LABELS: Record<TargetKind, string> = {
  node: 'Node container',
  ssh: 'SSH host',
  docker: 'Docker host',
  portainer: 'Portainer stack',
  kubernetes: 'Kubernetes',
  http: 'HTTP request',
  git: 'Git (merge, tag, CI)',
  publish: 'Publish to another repo',
  agent: 'Agent check',
};

/** What each `git` action does (VM-1359) and the fields it takes. */
export const GIT_ACTION_LABELS: Record<PipelineGitAction, string> = {
  merge: 'merge — a branch into another with a merge commit',
  tag: 'tag — a new tag at a branch or commit',
  check_ci: 'check_ci — every CI check of a commit green',
  run_ci: 'run_ci — start a CI workflow',
  wait_ci: 'wait_ci — wait for a CI workflow',
  read_file: 'read_file — a file (or one JSON field) of a branch as output value',
  check_tag: 'check_tag — fails when a tag exists already',
  set_version: 'set_version — write a version into files',
};
export const GIT_ACTION_FIELDS: Record<PipelineGitAction, readonly string[]> = {
  merge: ['from', 'into', 'message'],
  tag: ['name', 'ref', 'message'],
  check_ci: ['ref'],
  run_ci: ['workflow', 'ref', 'inputs'],
  wait_ci: ['workflow', 'ref', 'run_id', 'sha'],
  read_file: ['ref', 'path', 'field'],
  check_tag: ['name'],
  set_version: ['ref', 'version', 'bump', 'files', 'message'],
};

/**
 * The settings patch that switches a git step to `action`: fields the new action does not take go, also those only the
 * YAML shows (`check`, `expect`), because the save would refuse them.
 */
export function gitActionPatch(t: Record<string, unknown>, action: string): Record<string, unknown> {
  const keep = ['action', 'repo', 'integration', ...(GIT_ACTION_FIELDS[action as PipelineGitAction] ?? [])];
  const drop = Object.keys(t).filter((k) => !keep.includes(k));
  return { ...Object.fromEntries(drop.map((k) => [k, undefined])), action };
}

export const TRIGGER_TYPES = ['manual', 'task', 'milestone_done', 'merge', 'tag', 'schedule', 'webhook', 'ci'] as const;
export type TriggerType = (typeof TRIGGER_TYPES)[number];
export const TRIGGER_LABELS: Record<TriggerType, string> = {
  manual: 'Manual',
  task: 'Task status',
  milestone_done: 'Milestone done',
  merge: 'Merge',
  tag: 'Tag',
  schedule: 'Schedule',
  webhook: 'Webhook',
  ci: 'CI run finished',
};

export const RUN_TERMINAL = ['succeeded', 'failed', 'cancelled', 'rejected', 'skipped'] as const;

/** Why Run and Rerun are greyed out: the master starts no run of a disabled pipeline, by hand neither (VM-2583). */
export const PIPELINE_DISABLED = 'The pipeline is disabled';

/** What the editor holds: the definition fields of a pipeline (no id, version or timestamps). */
export interface Draft {
  name: string;
  description: string;
  enabled: boolean;
  triggers: PipelineTrigger[];
  rules: Pipeline['rules'];
  vars: Record<string, string>;
  secrets: { env: string; secret: string }[];
  /** Recommended builds the runs take (VM-3142). */
  builds: Pipeline['builds'];
  steps: PipelineStep[];
  rollback_steps: PipelineStep[];
  approval: boolean;
  runs_may_run: boolean;
}

/** Defaults of a new step on a target: scripts first (a command step), §17.45 owner principle. */
export function defaultTarget(kind: TargetKind): PipelineTarget {
  switch (kind) {
    case 'node':
      return { node: {} };
    case 'ssh':
      return { ssh: { host: '' } } as PipelineTarget;
    case 'docker':
      return { docker: { url: '' } };
    case 'portainer':
      return { portainer: { integration: '', endpoint: '', stack: '' } } as PipelineTarget;
    case 'kubernetes':
      return { kubernetes: { integration: '', namespace: 'default' } };
    case 'http':
      return { http: { method: 'GET', url: '' } };
    case 'agent':
      // A cap is required (VM-1191: a step without one is skipped); 200k tokens is a modest check.
      return { agent: { mode: 'test', instruction: '', token_cap: DEFAULT_AGENT_TOKEN_CAP } };
    case 'git':
      return { git: { action: 'merge' } } as PipelineTarget;
    case 'publish':
      return { publish: { to: '', author: { name: '', email: '' } } };
  }
}

/** The token cap a new agent step starts with (VM-1192). */
export const DEFAULT_AGENT_TOKEN_CAP = 200_000;

export function targetKind(t: PipelineTarget | undefined): TargetKind {
  if (!t) return 'node';
  return TARGET_KINDS.find((k) => (t as Record<string, unknown>)[k] !== undefined) ?? 'node';
}

/** The target's settings object (`t.ssh` for an ssh target). */
export function targetSettings(t: PipelineTarget): Record<string, unknown> {
  return ((t as Record<string, unknown>)[targetKind(t)] ?? {}) as Record<string, unknown>;
}

/** A step moved to another target kind: the command stays when both take one. */
export function withTargetKind(step: PipelineStep, kind: TargetKind): PipelineStep {
  if (targetKind(step.target) === kind) return step;
  const next: PipelineStep = { ...step, target: defaultTarget(kind) };
  if (!COMMAND_KINDS.includes(kind)) delete next.run;
  return next;
}

/** A free step name (`step-3`) for a new step. */
export function freeStepName(steps: readonly PipelineStep[], base = 'step'): string {
  const taken = new Set(steps.map((s) => s.name));
  for (let i = steps.length + 1; ; i++) {
    const name = `${base}-${i}`;
    if (!taken.has(name)) return name;
  }
}

export function newStep(steps: readonly PipelineStep[], global: boolean): PipelineStep {
  // A global pipeline has no repos, so no node steps (§17.45.2): an SSH command is the script-first default there.
  const kind: TargetKind = global ? 'ssh' : 'node';
  return { name: freeStepName(steps), target: defaultTarget(kind), run: '' };
}

export function blankDraft(global: boolean): Draft {
  return {
    name: '',
    description: '',
    enabled: true,
    triggers: [{ type: 'manual' }],
    rules: {},
    vars: {},
    secrets: [],
    builds: [],
    steps: [{ ...newStep([], global), name: global ? 'deploy' : 'build' }],
    rollback_steps: [],
    approval: false,
    runs_may_run: false,
  };
}

export function draftOf(p: Pipeline): Draft {
  return {
    name: p.name,
    description: p.description,
    enabled: p.enabled,
    triggers: p.triggers,
    rules: p.rules,
    vars: p.vars,
    secrets: p.secrets,
    builds: p.builds,
    steps: p.steps,
    rollback_steps: p.rollback_steps,
    approval: p.approval,
    runs_may_run: p.runs_may_run,
  };
}

/**
 * A parsed YAML document as a draft: missing keys take the defaults (so a key removed in the YAML view is removed on
 * save); anything else is passed through and checked by the master.
 */
export function draftFromDoc(doc: unknown, global: boolean): Draft {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('the YAML must be a mapping of fields');
  const d = doc as Record<string, unknown>;
  const base = blankDraft(global);
  const known = new Set(Object.keys(base));
  const unknown = Object.keys(d).filter((k) => !known.has(k));
  if (unknown.length) throw new Error(`unknown field${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}`);
  const pick = <K extends keyof Draft>(k: K, fallback: Draft[K]): Draft[K] =>
    d[k] === undefined || d[k] === null ? fallback : (d[k] as Draft[K]);
  return {
    name: String(pick('name', '')),
    description: String(pick('description', '')),
    enabled: pick('enabled', true),
    triggers: pick('triggers', []),
    rules: pick('rules', {}),
    vars: pick('vars', {}),
    secrets: pick('secrets', []),
    builds: pick('builds', []),
    steps: pick('steps', []),
    rollback_steps: pick('rollback_steps', []),
    approval: pick('approval', false),
    runs_may_run: pick('runs_may_run', false),
  };
}

/**
 * Fields whose object holds the user's own keys and values: a step's `env`, `headers`, a JSON `body`, a workflow's
 * `inputs`, the conditions `if`. An empty value in them is a value (`DEBUG=` is not a missing DEBUG), never dropped.
 */
const DATA_FIELDS: ReadonlySet<string> = new Set(['env', 'headers', 'body', 'inputs', 'if']);

/**
 * Drops empty strings, undefined, empty arrays and empty objects (recursively) from editor values; what is inside a
 * {@link DATA_FIELDS} object stays as it is (VM-2582).
 */
export function clean<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => clean(v)).filter((v) => !isEmpty(v)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const data = DATA_FIELDS.has(k) && v && typeof v === 'object' && !Array.isArray(v);
      // An empty JSON body is sent as `{}`; the other maps mean nothing when empty.
      if (data && k === 'body') {
        out[k] = v;
        continue;
      }
      const c = data ? v : clean(v);
      if (!isEmpty(c)) out[k] = c;
    }
    return out as T;
  }
  return value;
}

function isEmpty(v: unknown): boolean {
  if (v === undefined || v === '') return true;
  if (Array.isArray(v)) return v.length === 0;
  if (v && typeof v === 'object') return Object.keys(v).length === 0;
  return false;
}

/** A step as sent: empty optional fields left out; a target keeps its (possibly empty) settings object. */
export function cleanStep(s: PipelineStep): PipelineStep {
  const kind = targetKind(s.target);
  const settings = clean(targetSettings(s.target));
  const { target: _target, ...rest } = s;
  const out = { ...clean(rest), target: { [kind]: settings } as PipelineTarget } as PipelineStep;
  if (!COMMAND_KINDS.includes(kind)) delete out.run;
  return out;
}

/** The body of a create or patch: every definition field, so removing something in the editor removes it. */
export function saveBody(d: Draft) {
  return {
    name: d.name.trim(),
    description: d.description,
    enabled: d.enabled,
    triggers: d.triggers.map((t) => clean(t)),
    rules: clean(d.rules ?? {}),
    vars: d.vars,
    secrets: d.secrets.filter((s) => s.env || s.secret),
    builds: d.builds.filter((b) => b.name || b.package),
    steps: d.steps.map(cleanStep),
    rollback_steps: d.rollback_steps.map(cleanStep),
    approval: d.approval,
    runs_may_run: d.runs_may_run,
  };
}

/** The definition as the YAML view and `vibem pipeline add -f` show it (empty fields left out). */
export function yamlDoc(d: Draft): Record<string, unknown> {
  const b = saveBody(d);
  const doc: Record<string, unknown> = { name: b.name };
  if (b.description) doc.description = b.description;
  if (!b.enabled) doc.enabled = false;
  doc.triggers = b.triggers;
  if (Object.keys(b.rules).length) doc.rules = b.rules;
  if (b.approval) doc.approval = true;
  if (b.runs_may_run) doc.runs_may_run = true;
  if (Object.keys(b.vars).length) doc.vars = b.vars;
  if (b.secrets.length) doc.secrets = b.secrets;
  if (b.builds.length) doc.builds = b.builds;
  doc.steps = b.steps;
  if (b.rollback_steps.length) doc.rollback_steps = b.rollback_steps;
  return doc;
}

/** Whether two drafts save the same; one with a line that cannot be read (VM-2580) is an edit of its own. */
export function sameDraft(a: Draft, b: Draft): boolean {
  if (a !== b && (lineProblems(a).length || lineProblems(b).length)) return false;
  return JSON.stringify(saveBody(a)) === JSON.stringify(saveBody(b));
}

/** How many fields of the definition (name, triggers, steps, …) differ from the saved one; 0 when they save the same. */
export function changedCount(draft: Draft, saved: Draft): number {
  if (sameDraft(draft, saved)) return 0;
  const [a, b] = [saveBody(draft), saveBody(saved)];
  const fields = (Object.keys(a) as (keyof typeof a)[]).filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
  // A line that cannot be read saves like the old value but is an edit.
  return Math.max(1, fields.length);
}

/** The fields of the definition as the form names them. */
export const FIELD_LABELS: Record<keyof Draft, string> = {
  name: 'Name',
  description: 'Description',
  enabled: 'Enabled',
  approval: 'Approval',
  runs_may_run: 'Runs may run it',
  triggers: 'Triggers',
  steps: 'Steps',
  rollback_steps: 'Rollback steps',
  vars: 'Variables',
  secrets: 'Secrets',
  builds: 'Input builds',
  rules: 'Rules',
};
export const FIELDS = Object.keys(FIELD_LABELS) as (keyof Draft)[];

/** Whether one field saves the same in both; a line that cannot be read is an edit. */
export const sameField = (k: keyof Draft, a: Draft, b: Draft): boolean =>
  a[k] === b[k] || sameDraft({ ...b, [k]: a[k] }, b);

/** What a change made elsewhere did to a draft with edits (VM-2596). */
export interface Newer {
  /** Fields without an edit: they show the stored value now. */
  taken: (keyof Draft)[];
  /** Fields changed on both sides: they keep the edit, saving replaces the stored value. */
  clash: (keyof Draft)[];
}

/**
 * The draft after the pipeline changed elsewhere from `was` to `is` (VM-2596): a field without an edit takes the stored
 * value, an edited one stays.
 */
export function rebaseDraft(draft: Draft, was: Draft, is: Draft): { draft: Draft; newer: Newer } {
  const next = { ...is };
  const newer: Newer = { taken: [], clash: [] };
  for (const k of FIELDS) {
    const changed = !sameField(k, is, was);
    if (sameField(k, draft, was)) {
      if (changed) newer.taken.push(k);
      continue;
    }
    Object.assign(next, { [k]: draft[k] });
    if (changed && !sameField(k, draft, is)) newer.clash.push(k);
  }
  return { draft: next, newer };
}

/**
 * The draft after a save of `sent` (VM-2597): the stored definition, with what was edited while it saved. The same
 * object when nothing else differs, so the YAML view keeps its text and cursor.
 */
export function draftAfterSave(draft: Draft, sent: Draft, stored: Draft): Draft {
  if (draft === sent) return stored;
  const next = rebaseDraft(draft, sent, stored).draft;
  return sameDraft(next, draft) ? draft : next;
}

/** What several changes elsewhere did together, as it stands for the draft now. */
export function mergeNewer(a: Newer | null, b: Newer): Newer {
  const all = (key: keyof Newer) => FIELDS.filter((k) => a?.[key].includes(k) || b[key].includes(k));
  const clash = all('clash');
  return { clash, taken: all('taken').filter((k) => !clash.includes(k)) };
}

/** The clashes left: an edit that is the stored value by now is none. */
export function openClashes(newer: Newer, draft: Draft, saved: Draft): (keyof Draft)[] {
  return newer.clash.filter((k) => !sameField(k, draft, saved));
}

/** Some fields as the master stores them, for reading (YAML). */
export function storedFields(saved: Draft, fields: readonly (keyof Draft)[]): Record<string, unknown> {
  const body = saveBody(saved);
  return Object.fromEntries(fields.map((k) => [k, body[k]]));
}

/** The rules in one line, as the folded section shows them: `queue, at most 10 per hour, 1 window`. */
export function rulesText(rules: Draft['rules'] | undefined): string {
  const conditions = Object.keys(rules?.if ?? {}).length;
  const windows = rules?.windows?.length ?? 0;
  return [
    rules?.concurrency ?? 'queue',
    `at most ${rules?.max_per_hour ?? 10} per hour`,
    ...(conditions ? [`${conditions} condition${conditions === 1 ? '' : 's'}`] : []),
    ...(windows ? [`${windows} window${windows === 1 ? '' : 's'}`] : []),
  ].join(', ');
}

/** The variables and secrets in one line: `2 variables, 1 secret`, or `none`. */
export function varsText(d: Pick<Draft, 'vars' | 'secrets'>): string {
  const vars = Object.keys(d.vars).length;
  const secrets = d.secrets.length;
  const parts = [
    ...(vars ? [`${vars} variable${vars === 1 ? '' : 's'}`] : []),
    ...(secrets ? [`${secrets} secret${secrets === 1 ? '' : 's'}`] : []),
  ];
  return parts.join(', ') || 'none';
}

/** The input builds in one line: `app, server`, or `none`. */
export function buildsText(builds: Draft['builds']): string {
  return builds.map((b) => b.name || b.package || 'unnamed').join(', ') || 'none';
}

/** The variables steps use most of an input build; of file and image only the one `build` has, both while unknown. */
export function buildVars(name: string, build?: Pick<Build, 'file' | 'image'>): string[] {
  const content = build?.image ? ['IMAGE'] : build?.file ? ['FILE'] : ['FILE', 'IMAGE'];
  return ['VERSION', 'COMMIT', ...content].map((f) => `$VIBEM_BUILD_${name.toUpperCase().replaceAll('-', '_')}_${f}`);
}

/** Moves `steps[from]` to index `to` (clamped); the same list when nothing moves. */
export function moveItem<T>(items: readonly T[], from: number, to: number): T[] {
  const dest = Math.max(0, Math.min(items.length - 1, to));
  if (from === dest || from < 0 || from >= items.length) return [...items];
  const next = [...items];
  const [it] = next.splice(from, 1);
  next.splice(dest, 0, it!);
  return next;
}

// ── key=value text ───────────────────────────────────────────────────────────

/**
 * The text a record was parsed from and its first line that cannot be read (VM-2580). Kept beside the record, so it
 * goes where the draft carries the record (a step that is closed or moved, the Runs tab) and never into the saved body.
 */
const typed = new WeakMap<object, { text: string; problem: string | null }>();

/** Parses each non-blank line with `read`, which stores it or returns what is wrong with it. */
function parseLines<T extends object>(text: string, out: T, read: (line: string, out: T) => string | null): T {
  let problem: string | null = null;
  for (const [i, line] of text.split('\n').entries()) {
    if (!line.trim()) continue;
    const wrong = read(line, out);
    if (wrong) problem ??= `Line ${i + 1}: ${wrong}`;
  }
  typed.set(out, { text, problem });
  return out;
}

/** What is wrong with the text a record was typed as: `Line 1: write KEY=value`; null = every line was read. */
export function linesProblem(rec: object | undefined): string | null {
  return (rec && typed.get(rec)?.problem) ?? null;
}

/** The text of a record as it was typed, else as `format` writes it. */
export function linesText<T extends object>(rec: T | undefined, format: (rec: T | undefined) => string): string {
  return (rec && typed.get(rec)?.text) ?? format(rec);
}

/** A draft as JSON that also holds the lines as they were typed, unreadable ones too (VM-2685). */
export function draftJson(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) => {
    const lines = x && typeof x === 'object' ? typed.get(x) : undefined;
    return lines ? { $lines: lines, $rec: { ...(x as object) } } : x;
  });
}

/** Reads what {@link draftJson} wrote. */
export function parseDraftJson(text: string): unknown {
  return JSON.parse(text, (_k, x: unknown) => {
    if (!x || typeof x !== 'object' || !('$rec' in x) || !('$lines' in x)) return x;
    const { $rec: rec, $lines: lines } = x as { $rec: object; $lines: { text: string; problem: string | null } };
    if (!rec || typeof rec !== 'object' || !lines || typeof lines !== 'object') return x;
    typed.set(rec, lines);
    return rec;
  }) as unknown;
}

/** The workflow inputs of a git step; an agent step's `inputs` are a list of names, not lines. */
function gitInputs(s: PipelineStep): object | undefined {
  return targetKind(s.target) === 'git' ? (targetSettings(s.target).inputs as object | undefined) : undefined;
}

/** Every field of the draft with a line that cannot be read, named as in the form: Save waits for them. */
export function lineProblems(d: Draft): string[] {
  const out: string[] = [];
  const add = (field: string, rec: object | undefined) => {
    const p = linesProblem(rec);
    if (p) out.push(`${field}, ${p.charAt(0).toLowerCase()}${p.slice(1)}`);
  };
  add('Conditions', d.rules?.if);
  add('Variables', d.vars);
  for (const [kind, steps] of [
    ['Step', d.steps],
    ['Rollback step', d.rollback_steps],
  ] as const) {
    for (const [i, s] of steps.entries()) {
      const name = `${kind} ${s.name || i + 1}`;
      add(`${name}: Headers`, targetSettings(s.target).headers as object | undefined);
      add(`${name}: Inputs`, gitInputs(s));
      add(`${name}: Env`, s.env);
    }
  }
  return out;
}

/** The string `text` is the JSON form of (`"a\nb"`), else null. */
function unquoted(text: string): string | null {
  if (!/^".*"$/.test(text)) return null;
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === 'string' ? v : null;
  } catch {
    return null;
  }
}

/**
 * A value that does not fit its line as it is (VM-2617): it has line breaks, or it reads like the quoted form of such a
 * value. Only these are written quoted, with `\n`; any other value, quotes included, is the text after the `=`.
 */
function needsQuotes(value: string): boolean {
  if (/[\r\n]/.test(value)) return true;
  const inner = unquoted(value);
  return inner !== null && needsQuotes(inner);
}

/**
 * `KEY=value` lines → a record (the first `=` splits; a value with line breaks: {@link needsQuotes}); a line without a
 * key and `=` is its {@link linesProblem}.
 */
export function parseKv(text: string): Record<string, string> {
  return parseLines<Record<string, string>>(text, {}, (line, out) => {
    const i = line.indexOf('=');
    const k = line.slice(0, Math.max(0, i)).trim();
    if (!k) return 'write KEY=value';
    const v = line.slice(i + 1);
    const inner = unquoted(v);
    out[k] = inner !== null && needsQuotes(inner) ? inner : v;
    return null;
  });
}

export function kvText(rec: Record<string, string> | undefined): string {
  return Object.entries(rec ?? {})
    .map(([k, v]) => `${k}=${needsQuotes(v) ? JSON.stringify(v) : v}`)
    .join('\n');
}

/** Comma- or newline-separated list → trimmed, non-empty items. */
export function parseList(text: string): string[] {
  return text
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** HTTP headers as `Name: value` lines; `secret:NAME` stands for a vault secret reference. */
export function parseHeaders(text: string): Record<string, string | { secret: string }> {
  return parseLines<Record<string, string | { secret: string }>>(text, {}, (line, out) => {
    const i = line.indexOf(':');
    const k = line.slice(0, Math.max(0, i)).trim();
    const v = line.slice(i + 1).trim();
    if (!k) return 'write Name: value';
    const m = /^secret:([A-Za-z0-9_.-]+)$/.exec(v);
    out[k] = m ? { secret: m[1]! } : v;
    return null;
  });
}

export function headersText(h: Record<string, string | { secret: string }> | undefined): string {
  return Object.entries(h ?? {})
    .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : `secret:${v.secret}`}`)
    .join('\n');
}

/**
 * The body of an HTTP step as typed (VM-2686): a JSON object is stored as one, so the master sends it as
 * `application/json`, and keeps its typed text; anything else is text. So is an object with a number JavaScript cannot
 * hold exactly (a long id), which would be sent changed.
 */
export function parseBody(text: string): string | Record<string, unknown> {
  let exact = true;
  let v: unknown;
  try {
    v = JSON.parse(text, (_k, x: unknown) => {
      if (typeof x === 'number' && Math.abs(x) > Number.MAX_SAFE_INTEGER) exact = false;
      return x;
    });
  } catch {
    return text;
  }
  if (!exact || !v || typeof v !== 'object' || Array.isArray(v)) return text;
  typed.set(v, { text, problem: null });
  return v as Record<string, unknown>;
}

export function bodyText(body: unknown): string {
  if (typeof body === 'string') return body;
  return body && typeof body === 'object' ? linesText(body, (b) => JSON.stringify(b, null, 2)) : '';
}

/** How the master sends the body: the content type is its own only for a JSON object without a Content-Type header. */
export function bodyHelp(body: unknown, headers: object | undefined): string {
  const own = Object.keys(headers ?? {}).some((h) => h.toLowerCase() === 'content-type');
  if (!bodyText(body)) return 'A JSON object is sent as application/json, anything else as text.';
  if (typeof body !== 'string')
    return own ? 'Sent as JSON with your Content-Type header.' : 'Sent as application/json.';
  return own
    ? 'Sent as text with your Content-Type header.'
    : 'Sent as text, not as application/json: that takes a JSON object or a Content-Type header.';
}

/**
 * Conditions (`if`) as `path = value` lines; `a, b` is a list of values; numbers, true/false and null typed. Values as in
 * `ui/conditionValues.ts`.
 */
export function parseConditions(text: string): Record<string, unknown> {
  return parseLines<Record<string, unknown>>(text, {}, (line, out) => {
    const m = /^\s*([^\s=]+)\s*=(.*)$/.exec(line);
    if (!m) return 'write path = value (e.g. data.branch = main)';
    const values = parseConditionValues(m[2]!);
    if (!values) return `${m[1]} needs a value (e.g. ${m[1]} = main)`;
    out[m[1]!] = values.length > 1 ? values : values[0]!;
    return null;
  });
}

export function conditionsText(rec: Record<string, unknown> | undefined): string {
  return Object.entries(rec ?? {})
    .map(([k, v]) => `${k} = ${conditionValuesText(v)}`)
    .join('\n');
}

// ── summaries ────────────────────────────────────────────────────────────────

export function triggerText(t: PipelineTrigger): string {
  switch (t.type) {
    case 'manual':
      return 'manual';
    case 'task':
      return `task ${t.to}${t.milestone ? ` in ${t.milestone}` : ''}${t.labels?.length ? ` [${t.labels.join(', ')}]` : ''}${t.task_type ? ` (${t.task_type})` : ''}`;
    case 'milestone_done':
      return `milestone ${t.milestone ?? 'any'} done`;
    case 'merge':
      return `merge${t.repo ? ` into ${t.repo}` : ''}${t.branch ? `@${t.branch}` : ''}`;
    case 'tag':
      return `tag ${t.pattern ?? '*'}${t.repo ? ` in ${t.repo}` : ''}`;
    case 'schedule':
      // In words where it is a common one, like Automations › Schedules (VM-1252).
      return describeCron(t.cron) ?? `schedule ${t.cron}`;
    case 'webhook':
      return 'webhook';
    case 'ci':
      // A completed CI workflow run (VM-1845): `CI nightly.yml on develop: success`.
      return `CI ${t.workflow}${t.branch ? ` on ${t.branch}` : ''}${t.conclusion ? `: ${t.conclusion}` : ' finished'}`;
  }
}

/** A trigger of the given type with its required fields. */
export function newTrigger(type: TriggerType): PipelineTrigger {
  switch (type) {
    case 'task':
      // Every finished task gets there; `verified` is a stop of tasks with Owner review only (VM-2603).
      return { type, to: 'done' };
    case 'schedule':
      return { type, cron: '0 3 * * *' };
    case 'webhook':
      return { type, secret: '' };
    case 'ci':
      return { type, workflow: '', conclusion: 'success' };
    default:
      return { type } as PipelineTrigger;
  }
}

/** One line: where a step runs and what it does. */
export function stepSummary(s: PipelineStep): string {
  const kind = targetKind(s.target);
  const t = targetSettings(s.target);
  const str = (k: string) => (typeof t[k] === 'string' || typeof t[k] === 'number' ? String(t[k]) : '');
  const cmd = s.run?.trim().split('\n')[0] ?? '';
  switch (kind) {
    case 'node':
      return `${str('node') || 'any node'}${str('docker_target') ? ` → ${str('docker_target')}` : ''}${cmd ? `: ${cmd}` : ''}`;
    case 'ssh':
      return `${str('user') ? `${str('user')}@` : ''}${str('host') || '?'}${cmd ? `: ${cmd}` : ''}`;
    case 'docker':
      return `${str('url') || str('integration') || '?'}${cmd ? `: ${cmd}` : ''}`;
    case 'portainer':
      return `${str('integration') || '?'} · stack ${str('stack') || '?'}`;
    case 'kubernetes':
      return `${str('integration') || '?'} · ${str('namespace') || '?'}`;
    case 'http':
      return `${str('method') || 'GET'} ${str('url') || '?'}`;
    case 'publish': {
      const where = `${str('to') || '?'}${str('branch') ? ` ${str('branch')}` : ''}${str('tag') ? ` as ${str('tag')}` : ''}`;
      return `${cmd || str('dir') || '?'} → ${where}`;
    }
    case 'agent':
      return `${str('mode')} run${t.token_cap ? ` · ≤ ${Number(t.token_cap).toLocaleString('en-US')} tokens` : ''}`;
    case 'git':
      switch (str('action')) {
        case 'merge':
          return `merge ${str('from') || '?'} → ${str('into') || '?'}`;
        case 'tag':
          return `tag ${str('name') || '?'} at ${str('ref') || '?'}`;
        case 'read_file':
          return `read ${str('path') || '?'}${str('field') ? ` ${str('field')}` : ''} of ${str('ref') || '?'}`;
        case 'check_tag':
          return `no tag ${str('name') || '?'} yet`;
        case 'set_version':
          return `version ${str('bump') === 'patch' ? `after ${str('version') || '?'}` : str('version') || '?'} on ${str('ref') || '?'}`;
        case 'run_ci':
          return `start ${str('workflow') || '?'} on ${str('ref') || '?'}`;
        case 'wait_ci':
          return `wait for ${str('workflow') || '?'} ${str('run_id') ? `run ${str('run_id')}` : `on ${str('ref') || '?'}`}`;
        default:
          return `CI of ${str('ref') || '?'}`;
      }
  }
}

/** What a typical run of a mode uses (VM-1192, from `GET /runs/stats`): tokens as the cap counts them. */
export interface TypicalUsage {
  mode: string;
  /** Mean input + output + cache-write tokens per run (cache reads do not count against a cap). */
  tokens: number;
  runs: number;
}

/** The typical usage of a mode's runs from a stats group of that mode; null without ended runs. */
export function typicalUsage(
  mode: string,
  group: Pick<RunGroup, 'runs' | 'active' | 'input' | 'output' | 'cache_write'> | undefined,
): TypicalUsage | null {
  const ended = group ? group.runs - group.active : 0;
  if (!group || ended <= 0) return null;
  return { mode, tokens: Math.round((group.input + group.output + group.cache_write) / ended), runs: ended };
}

const tokens = (n: number) => `${n.toLocaleString('en-US')} tokens`;

/**
 * The expected token cost of an agent step (VM-993, VM-1192: the editor shows it): its cap, and what a typical run of
 * its mode in this project used; a step without a cap is skipped (VM-1191).
 */
export function agentCostText(s: PipelineStep, typical: TypicalUsage | null = null): string | null {
  if (targetKind(s.target) !== 'agent') return null;
  const cap = targetSettings(s.target).token_cap;
  const usual = typical
    ? ` A typical ${typical.mode} run here uses about ${tokens(typical.tokens)} (${typical.runs} run${typical.runs === 1 ? '' : 's'}, last 30 days)${typeof cap === 'number' && typical.tokens > cap ? ': the cap may stop it before it is done' : ''}.`
    : '';
  return typeof cap === 'number'
    ? `Expected cost: up to ${tokens(cap)} (the step's cap).${usual} Skipped when the account has less headroom.`
    : `No token cap: the step is skipped until it has one.${usual} Prefer a script step when one can do the check.`;
}

/**
 * What an agent step's inputs may name (VM-1192): the pipeline's vars, and `<step>.` of the steps before it (their
 * outputs' keys are whatever they write to $VIBEM_OUTPUT).
 */
export function agentInputChoices(vars: Record<string, string>, earlier: readonly PipelineStep[]): string[] {
  return [...Object.keys(vars).sort(), ...earlier.filter((s) => s.name).map((s) => `${s.name}.`)];
}

export function isActiveRun(r: Pick<PipelineRun, 'status'>): boolean {
  return !(RUN_TERMINAL as readonly string[]).includes(r.status);
}

export function runStatusTone(status: string): 'blue' | 'green' | 'red' | 'yellow' | 'tx2' | 'gray' {
  switch (status) {
    case 'running':
      return 'blue';
    case 'succeeded':
      return 'green';
    case 'failed':
    case 'rejected':
      return 'red';
    case 'waiting_approval':
    case 'waiting_window':
      return 'yellow';
    case 'queued':
    case 'pending':
      return 'tx2';
    default:
      return 'gray';
  }
}

export function statusLabel(status: string): string {
  return status.replace(/_/g, ' ');
}

/**
 * Steps "Rerun from here" is offered on (the master's rule, §17.45.5): main steps of an ended run whose earlier main
 * steps all succeeded or were skipped (outputs copied).
 */
export function rerunnableSteps(run: Pick<PipelineRun, 'status' | 'steps'>): Set<string> {
  const out = new Set<string>();
  if (isActiveRun(run)) return out;
  for (const s of run.steps.filter((x) => x.phase === 'main')) {
    out.add(s.name);
    if (s.status !== 'succeeded' && s.status !== 'skipped') break;
  }
  return out;
}

/** The step the plain Rerun starts from: the first main step that did not succeed (null = all succeeded). */
export function defaultRerunStep(run: Pick<PipelineRun, 'steps'>): string | null {
  const s = run.steps.find(
    (x) =>
      x.phase === 'main' && x.status !== 'succeeded' && !(x.status === 'skipped' && x.error?.startsWith('not run')),
  );
  return s?.name ?? null;
}

export function durationText(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '';
  if (ms < 1000) return `${ms} ms`;
  const s = Math.round(ms / 1000);
  if (s < 90) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 90) return `${m} min ${s % 60} s`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** Duration of a step: recorded, or running since `started_at`. */
export function stepDuration(s: PipelineRunStep, now = Date.now()): string {
  if (s.duration_ms !== null) return durationText(s.duration_ms);
  if (s.started_at && s.status === 'running') return durationText(now - Date.parse(s.started_at));
  return '';
}

/** "manual by owner", "merge web@abc1234". */
export function runTriggerText(r: Pick<PipelineRun, 'trigger' | 'created_by'>): string {
  const t = r.trigger;
  if (t.type === 'manual') return `manual by ${r.created_by}`;
  const where = [t.ref, t.sha?.slice(0, 7)].filter(Boolean).join(' @ ');
  return `${t.type.replace(/_/g, ' ')}${where ? ` ${where}` : ''}${t.event_seq ? ` (event ${t.event_seq})` : ''}`;
}

/** The task key a task-triggered run names (`trigger.data.task.key`, VM-2162); null for other triggers. */
export function runTriggerTask(r: Pick<PipelineRun, 'trigger'>): string | null {
  const task = r.trigger.data.task as { key?: unknown } | undefined;
  return task && typeof task.key === 'string' && task.key !== '' ? task.key : null;
}

/** An entity a step's target names, as a link: `exists` false when the picker lists no such node or integration. */
export type TargetEntity = { ref: EntityRef; label: string; exists: boolean };

/**
 * The entity a step's target names (VM-2162): a node target's node; the integration an ssh, docker, Portainer,
 * Kubernetes or git target uses (on its Integrations tab); null when it names none (any ready node, inline ssh, http,
 * …). `nodes` and `integrations` are the editor's pickers (names → ids, kinds). A name they do not list (deleted, or a
 * git target's role like `repo_host`) is plain text.
 */
export function targetEntity(
  t: PipelineTarget | undefined,
  nodes: readonly { id: string; name: string }[],
  integrations: readonly { name: string; kinds: readonly string[] }[],
): TargetEntity | null {
  if (!t) return null;
  const kind = targetKind(t);
  const settings = targetSettings(t);
  if (kind === 'node') {
    const name = typeof settings.node === 'string' ? settings.node : '';
    if (!name) return null;
    const node = nodes.find((n) => n.name === name);
    return { ref: { kind: 'node', id: node?.id ?? name }, label: name, exists: node !== undefined };
  }
  const name = typeof settings.integration === 'string' ? settings.integration : '';
  if (!name) return null;
  const found = integrations.find((i) => i.name === name);
  const tab = INTEGRATION_TABS.find((x) => found?.kinds.includes(x.kind))?.path ?? (kind === 'git' ? 'git' : 'deploy');
  return { ref: { kind: 'integration', tab }, label: name, exists: found !== undefined };
}

/**
 * Path of the pipelines page in a project (`/projects/web/automation/pipelines`: the Automation tab, VM-1440) or the
 * global one (`/pipelines`).
 */
export function pipelinesBase(slug: string | null): string {
  return slug ? `/projects/${slug}/automation/pipelines` : '/pipelines';
}

/** The path segment of a new pipeline: `_new` is no valid pipeline name, so it never shadows one. */
export const NEW_SEGMENT = '_new';

export type PipelinesView =
  | { kind: 'list' }
  | { kind: 'new' }
  | { kind: 'pipeline'; name: string; tab: 'editor' | 'runs' }
  | { kind: 'run'; name: string; runId: string };

/** The view a path below the pipelines page shows (`deploy-web/runs/<id>`). */
export function viewOf(sub: string): PipelinesView {
  const [name, tab, runId] = sub.split('/').filter(Boolean);
  if (!name) return { kind: 'list' };
  if (name === NEW_SEGMENT) return { kind: 'new' };
  if (tab === 'runs' && runId) return { kind: 'run', name, runId };
  return { kind: 'pipeline', name, tab: tab === 'runs' ? 'runs' : 'editor' };
}

/** A missing field: the master's `required (expected string)` (VM-1770), or zod's own "…, received undefined". */
function readable(message: string): string {
  return /received undefined$|^required \(/.test(message) ? 'required' : message;
}

/**
 * The problems of a 400 from the master, one per line: the pipeline checks' `details.problems[]`, or the request
 * schema's `details[] {path, message}` (`steps.0.target.ssh.host: …`); null when it has neither.
 */
export function problemsOf(err: unknown): string[] | null {
  const details = (err as { details?: unknown } | null)?.details;
  if (Array.isArray(details)) {
    const out = details
      .filter(
        (d): d is { path: string; message: string } => typeof d?.path === 'string' && typeof d?.message === 'string',
      )
      .map((d) => `${d.path.replace(/^body\.?/, '') || 'body'}: ${readable(d.message)}`);
    return out.length ? out : null;
  }
  const p = (details as { problems?: unknown } | undefined)?.problems;
  return Array.isArray(p) && p.every((x) => typeof x === 'string') ? (p as string[]) : null;
}

/** A save problem in words, with the field it names (`steps.0.target.ssh.host`; null when none, VM-1820). */
export interface Problem {
  path: string | null;
  text: string;
}

const STEP_PATH = /^(steps|rollback_steps)\.(\d+)(?:\.(.+))?$/;
const words = (seg: string) => seg.replaceAll('_', ' ').replace(/^./, (c) => c.toUpperCase());

/** `target.ssh.host` → `Host`, `inputs.2` → `Inputs 3`: the field a step's sub-path names. */
function fieldLabel(rest: string): string {
  const segs = rest.split('.');
  const last = segs[segs.length - 1]!;
  if (/^\d+$/.test(last) && segs.length > 1) return `${words(segs[segs.length - 2]!)} ${Number(last) + 1}`;
  return words(last);
}

/**
 * Where a problem's path points, in words (VM-1820): `steps.0.target.ssh.host` → `Step 1 "deploy": Host`,
 * `rollback_steps.1` → `Rollback step 2`, `name` → `Name`, `triggers.0.cron` → `Triggers 1 › Cron`.
 */
export function pathLabel(path: string, draft?: Pick<Draft, 'steps' | 'rollback_steps'>): string {
  const m = STEP_PATH.exec(path);
  if (m) {
    const i = Number(m[2]);
    const name = (m[1] === 'steps' ? draft?.steps : draft?.rollback_steps)?.[i]?.name;
    const step = `${m[1] === 'steps' ? 'Step' : 'Rollback step'} ${i + 1}${name ? ` "${name}"` : ''}`;
    return m[3] ? `${step}: ${fieldLabel(m[3])}` : step;
  }
  return path
    .split('.')
    .map((seg) => (/^\d+$/.test(seg) ? String(Number(seg) + 1) : words(seg)))
    .join(' › ')
    .replace(/ › (\d+)/g, ' $1');
}

/**
 * The problems of a 400 in words with the field each names (VM-1820): `Step 1 "deploy": Host is required` instead of
 * `steps.0.target.ssh.host: required`; a problem without a path stays as the master wrote it. Null when it has none.
 */
export function problemList(err: unknown, draft?: Pick<Draft, 'steps' | 'rollback_steps'>): Problem[] | null {
  const raw = problemsOf(err);
  if (!raw) return null;
  return raw.map((line) => {
    // The request schema writes `steps.0.target.ssh.host`, the pipeline checks `steps[0].target…` (one form here).
    const m = /^([A-Za-z_]\w*(?:\.\w+|\[\d+\])*): ([\s\S]+)$/.exec(line);
    if (!m) return { path: null, text: line };
    const path = m[1]!.replace(/\[(\d+)\]/g, '.$1');
    const label = pathLabel(path, draft);
    return { path, text: m[2] === 'required' ? `${label} is required` : `${label}: ${m[2]}` };
  });
}

/**
 * A YAML parse error in parts (VM-1252): where (`line 2, column 9`), the parser's sentence without the position, and
 * its code frame (the line with a caret under the column), which must keep its line breaks.
 */
export function yamlErrorParts(message: string): { where: string | null; message: string; frame: string | null } {
  const m = /^([\s\S]*?) at line (\d+), column (\d+):?\s*\n([\s\S]*)$/.exec(message);
  if (!m) return { where: null, message: message.trim(), frame: null };
  const frame = m[4]!.replace(/^\n+|\s+$/g, '');
  return { where: `line ${m[2]}, column ${m[3]}`, message: m[1]!.trim(), frame: frame || null };
}

/**
 * A run's pipeline is gone (VM-2100): runs outlive their pipeline, so its name answers 404, or names a newer pipeline
 * of the same name (another id). Undecided while the pipeline is still loading.
 */
export function pipelineRemoved(
  run: Pick<PipelineRun, 'pipeline_id'>,
  pipeline: Pick<Pipeline, 'id'> | undefined,
  notFound: boolean,
): boolean {
  if (notFound) return true;
  return pipeline !== undefined && pipeline.id !== run.pipeline_id;
}
