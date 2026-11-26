/**
 * Config editing model (task 70, reused by global settings 326): rows of the effective config with provenance
 * (`?explain=1`), grouped into settings sections by key prefix; pending edits (override a value / reset to the lower
 * layer) turned into one JSON Merge Patch of the layer (`null` removes a key).
 */
import type { ConfigDocument } from '@vibem/shared';

export type ConfigLayer = 'default' | 'global' | 'project' | 'mode' | 'task';

export interface ConfigRow {
  path: string;
  value: unknown;
  source: ConfigLayer;
  overridden: { source: ConfigLayer; value: unknown }[];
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
    prefixes: ['modes', 'controller', 'model_policy', 'alternation', 'require_test_verification'],
  },
  { key: 'limits', label: 'Limits & budget', prefixes: ['limits', 'budget', 'stall', 'resources', 'guards'] },
  {
    key: 'placement',
    label: 'Placement',
    prefixes: ['placement', 'run_as', 'docker_in_run', 'network', 'preview', 'tools', 'packages'],
  },
  { key: 'gates', label: 'Gates', prefixes: ['gates', 'gate_hooks', 'inbox'] },
  { key: 'other', label: 'Other', prefixes: null },
];

/** Global settings sections with config rows (DESIGN §5 Settings · General). */
export const GLOBAL_CONFIG_SECTIONS: readonly ConfigSection[] = [
  { key: 'general', label: 'General', prefixes: ['schedule', 'inbox', 'cluster', 'history'] },
  {
    key: 'models',
    label: 'Models & policy',
    prefixes: ['modes', 'controller', 'model_policy', 'alternation', 'require_test_verification', 'stall'],
  },
  { key: 'limits', label: 'Limits & budgets', prefixes: ['limits', 'budget', 'resources', 'guards'] },
  { key: 'notifications', label: 'Notifications', prefixes: ['notifications'] },
  {
    key: 'security',
    label: 'Network & security',
    prefixes: ['network', 'run_as', 'docker_in_run', 'gates', 'gate_hooks', 'packages', 'tools', 'preview'],
  },
  { key: 'git', label: 'Git', prefixes: ['git'] },
  { key: 'other', label: 'Other', prefixes: null },
];

/** Keys changed only through the Danger zone (password-confirmed, auto-revert). */
export const READ_ONLY_PREFIXES = ['controllers'] as const;

function under(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}.`);
}

export function isReadOnly(path: string): boolean {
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
export type PendingEdit = { kind: 'set'; value: unknown } | { kind: 'reset' };

/** JSON Merge Patch of the pending edits (`reset` → `null`); dotted paths become nested objects. */
export function buildPatch(pending: ReadonlyMap<string, PendingEdit>): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const [path, edit] of pending) {
    const parts = path.split('.');
    let node = patch;
    for (const part of parts.slice(0, -1)) {
      const next = node[part];
      if (next === null || typeof next !== 'object' || Array.isArray(next)) node[part] = {};
      node = node[part] as Record<string, unknown>;
    }
    node[parts[parts.length - 1]!] = edit.kind === 'reset' ? null : edit.value;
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
    if (!out.has(key)) out.set(key, message);
  }
  return out;
}
