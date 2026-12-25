/**
 * Config editing model (task 70, reused by global settings 326): rows of the effective config with provenance
 * (`?explain=1`), grouped into settings sections by key prefix; pending edits (override a value / reset to the lower
 * layer) turned into one JSON Merge Patch of the layer (`null` removes a key, `{"$null": true}`
 * stores null).
 */
import {
  allowListActive,
  settingMeta,
  VERIFICATION_KEYS,
  type ConfigDocument,
  type NetworkPolicy,
  type UiMode,
} from '@vibem/shared';
import {
  configFreeKey,
  configPathKeys,
  EXPLICIT_NULL,
  MODE_DEFAULT_GROUPS,
  MODE_DEFAULT_KEY,
} from '@vibem/shared/light';
import { plainIssue } from '../lib/api.js';
import { intakeText } from './intakeRules.js';
import { plainSetting } from './simple.js';

export type ConfigLayer = 'default' | 'global' | 'project' | 'mode' | 'task';

export interface ConfigRow {
  path: string;
  value: unknown;
  source: ConfigLayer;
  overridden: { source: ConfigLayer; value: unknown }[];
  /** An environment variable overrides the value at runtime (task 530). */
  env_override?: { name: string; value: unknown };
  /** A folded default with a staged value in `value` (`foldModeRows`): what it has once that edit is undone. */
  unedited?: { value: unknown };
}

export interface ConfigSection {
  key: string;
  label: string;
  /** Top-level keys (or dotted prefixes) of the section; `null` = every key no other section claims. */
  prefixes: readonly string[] | null;
}

/** Project settings sections with config rows (DESIGN §5 Project · Settings). */
export const PROJECT_CONFIG_SECTIONS: readonly ConfigSection[] = [
  {
    key: 'models',
    label: 'Modes & models',
    prefixes: ['modes', 'models', 'controller', 'model_policy', 'cycle', 'require_test_verification', 'workflow'],
  },
  { key: 'limits', label: 'Limits & budget', prefixes: ['limits', 'budget', 'stall', 'resources', 'guards'] },
  {
    key: 'placement',
    label: 'Placement',
    prefixes: [
      'placement',
      'run_as',
      'runtime',
      'host_setup',
      'host_root_setup',
      'docker_in_run',
      'network',
      'preview',
      'tools',
      'packages',
    ],
  },
  { key: 'gates', label: 'Gates', prefixes: ['gates', 'gate_hooks', 'inbox'] },
  { key: 'other', label: 'Other', prefixes: null },
];

/** Global settings sections with config rows (DESIGN §5 Settings · General). */
export const GLOBAL_CONFIG_SECTIONS: readonly ConfigSection[] = [
  { key: 'general', label: 'General', prefixes: ['schedule', 'inbox', 'cluster', 'workflow', 'history'] },
  {
    key: 'models',
    label: 'Models & policy',
    prefixes: ['modes', 'models', 'controller', 'model_policy', 'cycle', 'require_test_verification', 'stall'],
  },
  { key: 'limits', label: 'Limits & budgets', prefixes: ['limits', 'budget', 'resources', 'guards'] },
  { key: 'notifications', label: 'Notifications', prefixes: ['notifications'] },
  {
    key: 'security',
    label: 'Network & security',
    prefixes: [
      'network',
      'run_as',
      'runtime',
      'host_setup',
      'host_root_setup',
      'docker_in_run',
      'gates',
      'gate_hooks',
      'packages',
      'tools',
      'preview',
    ],
  },
  { key: 'git', label: 'Git', prefixes: ['git'] },
  { key: 'other', label: 'Other', prefixes: null },
];

/** Keys changed only through the Danger zone (password-confirmed, auto-revert; the presets VM-1929). */
export const READ_ONLY_PREFIXES = ['controllers', 'permissions_presets'] as const;

function under(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}.`);
}

/**
 * `controllers.*` keys that are workspace settings of danger mode, not danger switches (VM-561): the owner edits them
 * in Settings like any owner-only key; the switches themselves stay in the Danger zone.
 */
export const EDITABLE_CONTROLLER_KEYS = [
  'controllers.danger_repos',
  'controllers.danger_companion_remote',
  'controllers.danger_companion_credential',
  'controllers.danger_companion_branch',
] as const;

export function isReadOnly(path: string): boolean {
  if ((EDITABLE_CONTROLLER_KEYS as readonly string[]).includes(path)) return false;
  return READ_ONLY_PREFIXES.some((p) => under(path, p));
}

/** The rows of a section, in config order. */
export function sectionRows(
  rows: readonly ConfigRow[],
  section: ConfigSection,
  all: readonly ConfigSection[],
  /** Prefixes a dedicated editor owns (e.g. the project MCP matrix): never in the catch-all section. */
  elsewhere: readonly string[] = [],
): ConfigRow[] {
  if (section.prefixes) return rows.filter((r) => section.prefixes!.some((p) => under(r.path, p)));
  const claimed = [...all.flatMap((s) => s.prefixes ?? []), ...elsewhere];
  return rows.filter((r) => !claimed.some((p) => under(r.path, p)));
}

export function rowsOf(doc: ConfigDocument | undefined): ConfigRow[] {
  return (doc?.explain ?? []) as ConfigRow[];
}

/** Compact one-line value: strings bare, the rest as JSON; `null` as `null`. */
export function showValue(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v === undefined) return '';
  return JSON.stringify(v);
}

/** Words shown in capitals in key labels. */
const ACRONYMS: Record<string, string> = {
  api: 'API',
  cpu: 'CPU',
  cpus: 'CPUs',
  gb: 'GB',
  id: 'ID',
  ids: 'IDs',
  mb: 'MB',
  mcp: 'MCP',
  pids: 'PIDs',
  ram: 'RAM',
  ssh: 'SSH',
  ttl: 'TTL',
  ui: 'UI',
  url: 'URL',
  usd: 'USD',
};

function words(segment: string): string {
  return segment
    .split(/[_-]+/)
    .filter(Boolean)
    .map((w) => ACRONYMS[w.toLowerCase()] ?? w)
    .join(' ');
}

/**
 * Human label of a config key, derived from its path (the shared schema carries no titles): segments become words
 * joined by `›`, the first capitalised — `inbox.auto_resolve_minutes.question.urgent` →
 * `Inbox › auto resolve minutes › question › urgent` (task 349). A free key (a pinned package, a node name) is one part,
 * as it is written, dots included (VM-2998).
 */
export function keyLabel(path: string): string {
  const free = configFreeKey(path);
  const label = configPathKeys(path)
    .map((key) => (key === free ? key : words(key)))
    .filter(Boolean)
    .join(' › ');
  return label.charAt(0).toUpperCase() + label.slice(1);
}

type Unit = 'minutes' | 'hours' | 'days' | 'seconds' | 'ms' | 'mb' | 'gb' | 'usd' | 'pct';
const UNIT_RE = /(?:^|_)(minutes|hours|days|seconds|ms|mb|gb|usd|pct|percent)$/;

/** The unit a key's name declares (`…_minutes`, `retention_days.task`, `memory_mb`), nearest segment first. */
export function keyUnit(path: string): Unit | null {
  const segs = path.split('.');
  for (let i = segs.length - 1; i >= 0; i--) {
    const m = UNIT_RE.exec(segs[i]!);
    if (m) return m[1] === 'percent' ? 'pct' : (m[1] as Unit);
  }
  return null;
}

function withUnit(n: number, unit: Unit | null): string {
  switch (unit) {
    case 'minutes':
      if (n > 0 && n % 1440 === 0) return `${n / 1440} d`;
      if (n > 0 && n % 60 === 0) return `${n / 60} h`;
      return `${n} min`;
    case 'hours':
      return `${n} h`;
    case 'days':
      return `${n} d`;
    case 'seconds':
      return `${n} s`;
    case 'ms':
      return `${n} ms`;
    case 'mb':
      return `${n} MB`;
    case 'gb':
      return `${n} GB`;
    case 'usd':
      return `$${n}`;
    case 'pct':
      return `${n}%`;
    default:
      return String(n);
  }
}

/**
 * Readable value of a config key (task 349): `null` → `not set`, empty lists/objects → `none`, booleans `on`/`off`,
 * numbers with the unit the key name declares (`1440` minutes → `1 d`), lists of plain values comma-separated;
 * strings bare and other objects as compact JSON. `mode` simple = the catalog's names in simple mode's words (VM-3049).
 */
export function displayValue(path: string, v: unknown, mode: UiMode = 'expert'): string {
  const shownMeta = () => {
    const meta = path ? settingMeta(path) : undefined;
    return meta && plainSetting(path, meta, mode);
  };
  // A nullable key's meaning of null (`node max (auto)`, `same as the limit`), else "not set".
  if (v === null || v === undefined) return shownMeta()?.nullLabel || 'not set';
  // A secret pasted into a secret setting (inline secrets, task VM-67) is never shown, not even while pending.
  if (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 1) {
    if ('value' in v) return '•••••••• (pasted, stored in the vault on save)';
    if ('secret' in v && typeof v.secret === 'string') return v.secret;
  }
  if (typeof v === 'boolean') return v ? 'on' : 'off';
  if (typeof v === 'number') return withUnit(v, keyUnit(path));
  if (typeof v === 'string') {
    if (v === '') return 'empty';
    const control = shownMeta()?.control;
    if (control?.kind === 'select' && control.options.includes(v)) return control.labels?.[v] ?? v;
    // The built-in git integration is exposed by id in config but by this label in pickers.
    if (v === 'builtin') return 'Built-in';
    return v;
  }
  if (Array.isArray(v)) {
    if (v.length === 0) return 'none';
    if (v.every((x) => x === null || typeof x !== 'object')) return v.map((x) => String(x)).join(', ');
    return (settingMeta(path)?.control.kind === 'intake_rules' && intakeText(v)) || JSON.stringify(v);
  }
  if (typeof v === 'object' && Object.keys(v).length === 0) return 'none';
  return JSON.stringify(v);
}

/** Text in the override editor for a value (strings bare, arrays/objects pretty JSON). */
export function editText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v === null || v === undefined) return ''; // an unset key starts empty, not with the literal `null` (task 342)
  if (v !== null && typeof v === 'object') return JSON.stringify(v, null, 2);
  return JSON.stringify(v);
}

export type Parsed = { ok: true; value: unknown } | { ok: false; error: string };

/**
 * Parses editor text by the kind of the current value: booleans `true|false`, numbers, strings verbatim (an empty
 * text or `null` is null when the key is nullable — unknown here, so `null` text means null), arrays/objects JSON.
 * A current `null` accepts JSON or else plain text.
 */
export function parseValue(text: string, current: unknown): Parsed {
  const t = text.trim();
  if (t === 'null') return { ok: true, value: null };
  if (typeof current === 'boolean') {
    if (t === 'true' || t === 'false') return { ok: true, value: t === 'true' };
    return { ok: false, error: 'true or false' };
  }
  if (typeof current === 'number') {
    const n = Number(t);
    return t !== '' && Number.isFinite(n) ? { ok: true, value: n } : { ok: false, error: 'a number' };
  }
  if (typeof current === 'string') return { ok: true, value: text };
  if (current === null) {
    if (t === '') return { ok: false, error: 'a value (or null)' };
    try {
      return { ok: true, value: JSON.parse(t) };
    } catch {
      return { ok: true, value: text };
    }
  }
  try {
    const v: unknown = JSON.parse(t);
    if (Array.isArray(current) !== Array.isArray(v) || typeof v !== 'object' || v === null) {
      return { ok: false, error: Array.isArray(current) ? 'a JSON array' : 'a JSON object' };
    }
    return { ok: true, value: v };
  } catch {
    return { ok: false, error: Array.isArray(current) ? 'a JSON array' : 'a JSON object' };
  }
}

/** A pending edit of one path: a new value of this layer, or removing the layer's override. */
/**
 * A staged edit. `invalid` (task VM-282): the schema refused the value; it stays staged so the control keeps showing
 * the typed text with the message, and the Save bar refuses to save until it is fixed or undone.
 * `base` (VM-2591): the stored list a list edit started from, so {@link rebaseLists} can replay it onto a newer one.
 */
export type PendingEdit =
  { kind: 'set'; value: unknown; invalid?: string; base?: readonly string[] } | { kind: 'reset' };

/**
 * List edits with a `base` against the list stored now (VM-2591): what the edit added and removed is applied to the
 * current list, so an entry added or removed elsewhere meanwhile (an approved agent request) survives the save. The same
 * map comes back when nothing moved.
 */
export function rebaseLists(
  pending: Map<string, PendingEdit>,
  rows: readonly Pick<ConfigRow, 'path' | 'value'>[],
): Map<string, PendingEdit> {
  let out = pending;
  for (const [path, e] of pending) {
    if (e.kind !== 'set' || !e.base || !Array.isArray(e.value)) continue;
    const { base } = e;
    const now = rows.find((r) => r.path === path)?.value;
    if (!Array.isArray(now) || JSON.stringify(now) === JSON.stringify(base)) continue;
    const mine = e.value as string[];
    const kept = (now as string[]).filter((v) => mine.includes(v) || !base.includes(v));
    const added = mine.filter((v) => !base.includes(v) && !kept.includes(v));
    if (out === pending) out = new Map(pending);
    out.set(path, { ...e, value: [...kept, ...added] });
  }
  return out;
}

/** A secret pasted in place (`{"value": …}`, inline secrets VM-67) anywhere in `v`. */
function holdsPastedSecret(v: unknown): boolean {
  if (Array.isArray(v)) return v.some(holdsPastedSecret);
  if (typeof v !== 'object' || v === null) return false;
  const keys = Object.keys(v);
  if (keys.length === 1 && keys[0] === 'value') return true;
  return Object.values(v).some(holdsPastedSecret);
}

/**
 * Unsaved settings edits as a draft (VM-2073): JSON of `[path, edit]` pairs, so leaving the page or reloading keeps
 * them until Save or Discard. Edits holding a pasted secret are left out: secret values never go to browser storage.
 * `null` when nothing is left to keep.
 */
export function draftToJson(pending: ReadonlyMap<string, PendingEdit>): string | null {
  const kept = [...pending].filter(([, e]) => e.kind === 'reset' || !holdsPastedSecret(e.value));
  return kept.length ? JSON.stringify(kept) : null;
}

/** A stored draft back as pending edits; anything unreadable is dropped. */
export function draftFromJson(text: string | null | undefined): Map<string, PendingEdit> {
  const out = new Map<string, PendingEdit>();
  if (!text) return out;
  try {
    const pairs: unknown = JSON.parse(text);
    if (!Array.isArray(pairs)) return out;
    for (const pair of pairs) {
      if (!Array.isArray(pair) || typeof pair[0] !== 'string') continue;
      const e = pair[1] as { kind?: unknown } | null;
      if (e?.kind === 'reset') out.set(pair[0], { kind: 'reset' });
      else if (e?.kind === 'set' && 'value' in e) out.set(pair[0], e as PendingEdit);
    }
  } catch {
    // A broken draft is no draft.
  }
  return out;
}

/** The staged edits the schema refused, as [path, message]. */
export function invalidEdits(pending: ReadonlyMap<string, PendingEdit>): [string, string][] {
  return [...pending].flatMap(([path, e]) =>
    e.kind === 'set' && e.invalid ? [[path, e.invalid] as [string, string]] : [],
  );
}

/** The Save bar's line while staged edits are invalid: the first key by name, its message and how many more. */
export function invalidEditsMessage(invalid: readonly [string, string][], mode: UiMode = 'expert'): string | null {
  if (invalid.length === 0) return null;
  const [path, message] = invalid[0]!;
  const more = invalid.length > 1 ? ` (+${invalid.length - 1} more)` : '';
  const meta = settingMeta(path);
  const label = meta ? plainSetting(path, meta, mode).label : keyLabel(path);
  return `${label} (${path}) is not valid: ${message}${more}. Fix it or undo it to save.`;
}

/**
 * JSON Merge Patch of the pending edits (`reset` → `null`, a set `null` → the explicit-null marker `{"$null": true}`,
 * task 463); dotted paths become nested objects (`configPathKeys`: a free key with dots stays one key).
 */
export function buildPatch(pending: ReadonlyMap<string, PendingEdit>): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const [path, edit] of pending) {
    const parts = configPathKeys(path);
    let node = patch;
    for (const part of parts.slice(0, -1)) {
      const next = node[part];
      if (next === null || typeof next !== 'object' || Array.isArray(next)) node[part] = {};
      node = node[part] as Record<string, unknown>;
    }
    node[parts[parts.length - 1]!] =
      edit.kind === 'reset' ? null : edit.value === null ? { ...EXPLICIT_NULL } : edit.value;
  }
  return patch;
}

/**
 * Field errors of a failed config save, keyed by config path: the master's `validation_failed` details carry
 * `{path: 'body.<config path>', message}` (task 342).
 */
export function configFieldErrors(details: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!Array.isArray(details)) return out;
  for (const d of details as unknown[]) {
    if (!d || typeof d !== 'object') continue;
    const { path, message } = d as { path?: unknown; message?: unknown };
    if (typeof path !== 'string' || typeof message !== 'string') continue;
    const key = path.replace(/^body\.?/, '');
    if (!out.has(key)) out.set(key, configIssueText(key, message));
  }
  return out;
}

/**
 * A config issue in plain words with the setting's unit (VM-2096): "Too big: expected number to be <=24" on
 * `attachments.file_max_mb` → "at most 24 MB".
 */
export function configIssueText(path: string, message: string): string {
  const text = plainIssue(message);
  const unit = settingMeta(path)?.unit;
  return unit && /^(at most|at least|more than|less than) -?[\d.]+$/.test(text) ? `${text} ${unit}` : text;
}

/** A setting's readable name for a message ("Largest file"), else its config path. */
export function configLabel(path: string, mode: UiMode = 'expert'): string {
  const meta = settingMeta(path);
  return meta ? plainSetting(path, meta, mode).label : path;
}

/** The allowed range of a number setting as a hint beside its input (VM-2096): "0.1–24", "at least 1"; null if open. */
export function numberRange(min: number | undefined, max: number | undefined): string | null {
  if (min !== undefined && max !== undefined) return `${min}–${max}`;
  if (max !== undefined) return `at most ${max}`;
  if (min !== undefined && min > 0) return `at least ${min}`;
  return null;
}

/** Guard numbers the level stands for (VM-1729): run guards per mode and the controller's. */
const GUARD_NUMBER = /^guards\.(run\.[^.]+|controller)\.[^.]+$/;

/**
 * Guards show as a level plus exceptions (VM-1729): a run or controller guard number no layer sets follows the level
 * and is left out (the CLI sets one); a number some layer sets, a pending edit or a deep-linked row stays.
 */
export function guardExceptionRows(
  rows: readonly ConfigRow[],
  pending: ReadonlyMap<string, PendingEdit> = new Map(),
  reveal: string | null = null,
): ConfigRow[] {
  return rows.filter(
    (r) => !GUARD_NUMBER.test(r.path) || r.source !== 'default' || pending.has(r.path) || r.path === reveal,
  );
}

const VERIFICATION = new Set<string>(VERIFICATION_KEYS);

/**
 * The verification level and its exceptions (VM-1756): a verification key no layer sets follows the level and is left
 * out unless `all` asks for every one ("Show all verification settings"); one a layer sets, a pending edit or a
 * deep-linked row stays. Only in a list that holds the level's row. Returns the rows and how many it left out.
 */
export function verificationExceptionRows(
  rows: readonly ConfigRow[],
  pending: ReadonlyMap<string, PendingEdit> = new Map(),
  reveal: string | null = null,
  all = false,
): { rows: ConfigRow[]; hidden: number } {
  // Only beside the level's own row: a list without it (a search, another section) shows every key.
  if (!rows.some((r) => r.path === 'verification.level')) return { rows: [...rows], hidden: 0 };
  const kept = rows.filter(
    (r) => all || !VERIFICATION.has(r.path) || r.source !== 'default' || pending.has(r.path) || r.path === reveal,
  );
  return { rows: kept, hidden: rows.length - kept.length };
}

const DANGER_MODE = 'controllers.danger_mode';

/**
 * Danger mode's own settings (its end, host, repos, companion repo, …) show only while it is on, or once `all` asks for
 * them (VM-2814); a pending edit or a deep-linked row stays. Only in a list that holds the switch's row.
 */
export function dangerModeRows(
  rows: readonly ConfigRow[],
  pending: ReadonlyMap<string, PendingEdit> = new Map(),
  reveal: string | null = null,
  all = false,
): { rows: ConfigRow[]; hidden: number } {
  const mode = rows.find((r) => r.path === DANGER_MODE);
  if (!mode || mode.value === true || all) return { rows: [...rows], hidden: 0 };
  const kept = rows.filter(
    (r) => r === mode || !r.path.startsWith('controllers.danger_') || pending.has(r.path) || r.path === reveal,
  );
  return { rows: kept, hidden: rows.length - kept.length };
}

/** One mode of a folded group, with the value it has once the pending edits are saved. */
export interface FoldedMode {
  mode: string;
  /** The saved row. */
  row: ConfigRow;
  /** The value after a save of the pending edits (VM-2530). */
  value: unknown;
  /** The saved value differs from the one most modes have, or did in a layer below and is still that value (VM-2979). */
  exception: boolean;
}

/** A per-mode key folded into its default (VM-1682): the modes that equal it, offered as "+ exception". */
export interface FoldedDefault {
  /** The default's value with the pending edits. */
  value: unknown;
  /** `<group>.<mode>[.<key>]` rows that equal the default and are not shown. */
  hidden: FoldedMode[];
  /** Every mode's row, by mode (for following the default when it changes). */
  modes: FoldedMode[];
}

const json = (v: unknown) => JSON.stringify(v ?? null);

const LAYER_ORDER: readonly ConfigLayer[] = ['default', 'global', 'project', 'mode', 'task'];

/** The value of `r` in the layers up to and including `upTo`. */
function valueUpTo(r: ConfigRow, upTo: ConfigLayer): unknown {
  const max = LAYER_ORDER.indexOf(upTo);
  const chain = [...r.overridden, { source: r.source, value: r.value }];
  return chain.filter((c) => LAYER_ORDER.indexOf(c.source) <= max).at(-1)?.value;
}

/**
 * The mode is an exception in a layer below `layer` and still has that value (VM-2979): with the default set to the
 * same value it does not show as one ("never" for every item kind), but nobody changed the mode itself, so the next
 * edit of the default must not take it along (a proposal's built-in "never").
 */
function exceptionBelow(r: ConfigRow, group: readonly ConfigRow[], layer: 'global' | 'project'): boolean {
  return LAYER_ORDER.slice(0, LAYER_ORDER.indexOf(layer)).some((l) => {
    const below = json(valueUpTo(r, l));
    return (
      below === json(r.value) &&
      below !==
        json(
          valueUpTo(
            mostCommon(group, (x) => valueUpTo(x, l)),
            l,
          ),
        )
    );
  });
}

/**
 * Settings v2 (VM-1682, design `docs/design/settings-v2.md`): each per-mode key of a group in `MODE_DEFAULT_GROUPS`
 * (`run_as.<mode>`, `network.<mode>.allow`, `guards.run.<mode>.api_calls`, …) shows as one `<group>.default[.<key>]`
 * row — the value most modes have — plus a row for each mode that differs or has a pending edit. A key is folded only
 * when every mode of its group has a row. `pending` values count as the mode's value. While the default itself has a
 * pending edit, every mode shows what the save makes of it (VM-2530): a layer's default stands for each mode that layer
 * does not name, so a mode without an edit of its own follows it ({@link stageModeDefault} stages the exceptions).
 * Returns the rows in place of the mode rows and, per default path, the modes it stands for.
 */
export function foldModeRows(
  rows: readonly ConfigRow[],
  pending: ReadonlyMap<string, PendingEdit> = new Map(),
  /** A mode row that stays shown (a `?setting=` deep link to it). */
  reveal: string | null = null,
  /** The layer the pending edits belong to. */
  layer: 'global' | 'project' = 'global',
): { rows: ConfigRow[]; folded: Map<string, FoldedDefault> } {
  const valueOf = (r: ConfigRow) => {
    const p = pending.get(r.path);
    if (p?.kind === 'set') return p.value;
    // `null` is a value too (never, no limit).
    return p?.kind === 'reset' && r.overridden.length > 0 ? r.overridden.at(-1)!.value : r.value;
  };
  const sourceOf = (r: ConfigRow): ConfigLayer =>
    pending.get(r.path)?.kind === 'reset' ? (r.overridden.at(-1)?.source ?? 'default') : r.source;
  // Every mode row of a group, keyed by `<group>.default[.<key>]`.
  const sets = new Map<string, { mode: string; row: ConfigRow }[]>();
  const keyOf = new Map<string, string>();
  for (const r of rows) {
    for (const g of MODE_DEFAULT_GROUPS) {
      if (!r.path.startsWith(`${g.path}.`)) continue;
      const rest = r.path.slice(g.path.length + 1);
      const mode = rest.split('.')[0]!;
      if (!g.modes.includes(mode)) continue;
      // A keyed group (VM-1739: `modes`) folds only its listed keys; the others stay one row per mode.
      if (g.keys && !g.keys.includes(rest.slice(mode.length + 1))) continue;
      const key = `${g.path}.${MODE_DEFAULT_KEY}${rest.slice(mode.length)}`;
      sets.set(key, [...(sets.get(key) ?? []), { mode, row: r }]);
      keyOf.set(r.path, key);
      break;
    }
  }
  const folded = new Map<string, FoldedDefault>();
  const defaults = new Map<string, ConfigRow>();
  /** The mode rows that stay, by path. */
  const shown = new Map<string, ConfigRow>();
  for (const [key, list] of sets) {
    const g = MODE_DEFAULT_GROUPS.find((x) => key.startsWith(`${x.path}.${MODE_DEFAULT_KEY}`))!;
    if (list.length !== g.modes.length) {
      for (const m of list) shown.set(m.row.path, m.row);
      continue;
    }
    const own = pending.get(key);
    const staged = own?.kind === 'set';
    const saved = mostCommon(list, (m) => m.row.value);
    const top = mostCommon(list, (m) => valueOf(m.row));
    const value = staged ? own.value : valueOf(top.row);
    // Undoing the default's edit drops the mode edits that go with it (`unstageModeDefault`); the owner's own stay.
    const afterUndo = (r: ConfigRow) => {
      const p = pending.get(r.path);
      return p?.kind === 'set' ? p.value : r.value;
    };
    // Under a staged default a mode this layer does not name (or no longer names) gets the default's value.
    const follows = (r: ConfigRow) => {
      const p = pending.get(r.path);
      return staged && (p ? p.kind === 'reset' : r.source !== layer);
    };
    const group = list.map((m) => m.row);
    const modes = list.map((m): FoldedMode => ({
      ...m,
      value: follows(m.row) ? value : valueOf(m.row),
      exception: json(m.row.value) !== json(saved.row.value) || exceptionBelow(m.row, group, layer),
    }));
    const sources = new Set(modes.filter((m) => json(m.value) === json(value)).map((m) => sourceOf(m.row)));
    const source = sources.size === 1 ? [...sources][0]! : sourceOf(top.row);
    defaults.set(
      key,
      own?.kind === 'reset'
        ? { path: key, value: saved.row.value, source: layer, overridden: [{ source, value }] }
        : {
            path: key,
            value,
            source,
            overridden: [],
            ...(staged ? { unedited: { value: afterUndo(mostCommon(list, (m) => afterUndo(m.row)).row) } } : {}),
          },
    );
    const hidden = modes.filter((m) => {
      const p = pending.get(m.row.path);
      return json(m.value) === json(value) && (!p || (own && p.kind === 'reset')) && m.row.path !== reveal;
    });
    for (const m of modes) {
      if (hidden.includes(m)) continue;
      const inherits = own && pending.get(m.row.path)?.kind === 'reset';
      shown.set(
        m.row.path,
        // Beside a staged default a row starts from what it has without an edit of its own: the default's value, or
        // the lower layer's where the default is reset. An exception keeps its saved row.
        inherits || follows(m.row)
          ? {
              ...m.row,
              value: m.value,
              source: sourceOf(m.row),
              overridden: inherits ? m.row.overridden.slice(0, -1) : m.row.overridden,
            }
          : staged && !m.exception
            ? { ...m.row, value }
            : m.row,
      );
    }
    folded.set(key, { value, hidden, modes });
  }
  const out: ConfigRow[] = [];
  const placed = new Set<string>();
  for (const r of rows) {
    const key = keyOf.get(r.path);
    if (key && defaults.has(key) && !placed.has(key)) {
      out.push(defaults.get(key)!);
      placed.add(key);
    }
    if (!key) out.push(r);
    else if (shown.has(r.path)) out.push(shown.get(r.path)!);
  }
  return { rows: out, folded };
}

/** The first entry with the value most entries have. */
function mostCommon<T>(list: readonly T[], valueOf: (x: T) => unknown): T {
  const counts = new Map<string, number>();
  for (const x of list) counts.set(json(valueOf(x)), (counts.get(json(valueOf(x))) ?? 0) + 1);
  const count = (x: T) => counts.get(json(valueOf(x))) ?? 0;
  return list.reduce((best, x) => (count(x) > count(best) ? x : best));
}

/** Edits to stage, by path; `null` drops the pending edit. */
export type StagedEdits = [path: string, edit: PendingEdit | null][];

/**
 * The edits that go with an edit of a group's default (VM-2530), so that only the modes shown as following it change:
 * a mode this layer sets to the old default is reset (the layer keeps only the differences), and a listed exception is
 * staged with its value — the layer's default would stand for it otherwise. So is an exception of a lower layer that
 * equals the old default and is not listed (VM-2979).
 */
export function stageModeDefault(
  f: FoldedDefault,
  edit: PendingEdit,
  pending: ReadonlyMap<string, PendingEdit>,
  layer: 'global' | 'project',
): StagedEdits {
  const out: StagedEdits = [];
  for (const { row, value, exception } of f.modes) {
    const p = pending.get(row.path);
    if (p?.kind === 'set') continue;
    const named = row.source === layer && !p;
    const kept = exception && !p && edit.kind === 'set';
    if (json(value) === json(f.value) && !kept) {
      if (named) out.push([row.path, { kind: 'reset' }]);
    } else if (named || edit.kind === 'set') {
      out.push([row.path, { kind: 'set', value: structuredClone(value) }]);
    }
  }
  return out;
}

/** The mode edits that go when the default's edit is undone: those {@link stageModeDefault} staged. */
export function unstageModeDefault(f: FoldedDefault, pending: ReadonlyMap<string, PendingEdit>): StagedEdits {
  return f.modes.flatMap(({ row }): StagedEdits => {
    const p = pending.get(row.path);
    return p && (p.kind === 'reset' || json(p.value) === json(row.value)) ? [[row.path, null]] : [];
  });
}

/**
 * Undo of a mode's edit beside a pending edit of its default: an exception gets its saved value back, any other mode
 * follows the default again.
 */
export function undoModeEdit(m: FoldedMode, defaultEdit: PendingEdit, layer: 'global' | 'project'): PendingEdit | null {
  const named = m.row.source === layer;
  if (m.exception && (named || defaultEdit.kind === 'set')) {
    return { kind: 'set', value: structuredClone(m.row.value) };
  }
  return named ? { kind: 'reset' } : null;
}

/**
 * How many settings the owner changed (VM-2983), for the Save bar: the pending edits without those that only go with an
 * edit of their group's default ({@link stageModeDefault}) — a follower's reset, an exception kept at its saved value.
 * An exception put back to the default beside that edit is a change of its own.
 */
export function countChanges(
  pending: ReadonlyMap<string, PendingEdit>,
  rows: readonly ConfigRow[],
  layer: 'global' | 'project',
): number {
  let count = pending.size;
  for (const [key, f] of foldModeRows(rows, pending, null, layer).folded) {
    const own = pending.get(key);
    if (!own) continue;
    const saved = json(mostCommon(f.modes, (m) => m.row.value).row.value);
    for (const { row, exception } of f.modes) {
      const p = pending.get(row.path);
      if (!p) continue;
      const goesAlong =
        p.kind === 'set'
          ? exception && json(p.value) === json(row.value)
          : !exception || (own.kind === 'reset' && json(row.value) === saved);
      if (goesAlong) count--;
    }
  }
  return count;
}

const ALLOW_ROW = /^network\.([^.]+)\.allow$/;

/**
 * VM-1738: why a `network.<mode>.allow` row (or the folded `network.default.allow`, for the modes that follow it) does
 * nothing, or `null` when the list decides some run's egress. A list is inactive when none of its modes' runs get the
 * allowlist policy (full without the prompt builder's "no network", or none). `valueOf` reads the current value of a
 * key with pending edits.
 */
export function inactiveAllowNote(
  path: string,
  valueOf: (path: string) => unknown,
  /** For the default row: the modes that follow it. */
  modes?: readonly string[],
): string | null {
  const m = ALLOW_ROW.exec(path);
  if (!m) return null;
  const list = m[1] === MODE_DEFAULT_KEY ? (modes ?? []) : [m[1]!];
  if (list.length === 0) return null;
  const policies = new Set<NetworkPolicy>();
  for (const mode of list) {
    const policy = valueOf(`network.${mode}.policy`) as NetworkPolicy | undefined;
    if (policy === undefined) return null;
    const forbid = valueOf(`prompt_builder.${mode}.forbid`);
    if (allowListActive(policy, Array.isArray(forbid) ? (forbid as string[]) : [])) return null;
    policies.add(policy);
  }
  const which = list.length === 1 ? `${list[0]} runs` : 'runs';
  if (policies.size === 1 && policies.has('full'))
    return `Inactive: the network policy is full, so ${which} reach any host and this list does nothing. It takes effect with the policy allowlist.`;
  if (policies.size === 1)
    return `Inactive: the network policy is none, so ${which} reach only the endpoints VibeMachine needs and this list does nothing.`;
  return 'Inactive: no mode it applies to uses the network policy allowlist, so this list does nothing.';
}
