/**
 * Guard limits per kind of session (task VM-2824): `guards.run.<mode>.*`, `task_types.<type>.guards.*` and
 * `guards.controller.*` as one table of limits. A number no layer sets follows the guard level (its default); one a
 * layer sets is an exception for that kind.
 */
import { guardLevelTable, guardLevelTypes, DEFAULT_CONFIG, valueAtPath, type UiMode } from '@vibem/shared';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import type { ConfigLayer, ConfigRow } from '../../ui/config.js';
import { plainCatalogText } from '../../ui/simple.js';

export const GUARD_SESSIONS = [
  { id: 'dev', label: 'Dev runs', path: 'guards.run.dev' },
  { id: 'test', label: 'Test runs', path: 'guards.run.test' },
  { id: 'merge', label: 'Merge runs', path: 'guards.run.merge' },
  { id: 'research', label: 'Research tasks', path: 'task_types.research.guards' },
  { id: 'design', label: 'Design tasks', path: 'task_types.design.guards' },
  { id: 'controller', label: 'Controllers and chats', path: 'guards.controller' },
] as const;

export const GUARD_LIMITS = [
  { key: 'api_calls', label: 'API calls' },
  { key: 'tasks_created', label: 'Tasks created' },
  { key: 'inbox_items', label: 'Inbox items' },
  { key: 'prompt_edits', label: 'Prompt edits' },
  { key: 'memory_entries', label: 'Memory entries' },
  {
    key: 'self_raise_max',
    label: 'Own task-limit raise',
    hint: 'A run with more findings than its task limit may raise that limit once, up to this number.',
  },
] as const satisfies readonly { key: string; label: string; hint?: string }[];

const GUARD_LIMIT_KEY = /^(guards\.(run\.[^.]+|controller)|task_types\.[^.]+\.guards)\.[^.]+$/;
/** A key the table edits: its generic row is left out. */
export const isGuardLimitKey = (path: string) => GUARD_LIMIT_KEY.test(path);

export interface GuardCell {
  id: string;
  label: string;
  path: string;
  row: ConfigRow;
  /** What applies without this layer's exception: the layer below's number, else the guard level's. */
  fallback: number | null;
  /** What a new exception starts with: the fallback, for an own raise that is off the kind's task limit. */
  start: number | null;
  /** The value once the staged edits are saved. */
  value: number | null;
  /** `here`: an exception of this layer (saved or staged); `below`: one of the platform; null: follows the level. */
  exception: 'here' | 'below' | null;
  staged: 'set' | 'removed' | null;
}

export interface GuardLimitRow {
  key: string;
  label: string;
  hint?: string;
  cells: GuardCell[];
}

const num = (v: unknown): number | null => (typeof v === 'number' ? v : null);

/** The number the guard level gives a limit that no layer sets. */
export function levelNumber(level: unknown, path: string): number | null {
  if (level === 'strict' || level === 'loose') {
    const tables = {
      guards: { run: guardLevelTable(level) },
      task_types: Object.fromEntries(
        Object.entries(guardLevelTypes(level) ?? {}).map(([type, guards]) => [type, { guards }]),
      ),
    };
    const v = valueAtPath(tables, path);
    if (v !== undefined) return num(v);
  }
  return num(valueAtPath(DEFAULT_CONFIG, path));
}

export function guardLimitRows(
  rows: readonly ConfigRow[],
  editing: Pick<ConfigEditing, 'pending'>,
  layer: ConfigLayer,
  /** The guard level with the staged edits. */
  level: unknown,
  /** The interface mode whose words the kinds of session use (VM-3049). */
  mode: UiMode = 'expert',
): GuardLimitRow[] {
  const by = new Map(rows.map((r) => [r.path, r]));
  return GUARD_LIMITS.map(({ key, label, ...more }) => ({
    key,
    label,
    ...more,
    cells: GUARD_SESSIONS.flatMap((s): GuardCell[] => {
      const path = `${s.path}.${key}`;
      const row = by.get(path);
      if (!row) return [];
      const own = row.source === layer;
      const lower = own ? row.overridden.at(-1) : { source: row.source, value: row.value };
      const below = lower !== undefined && lower.source !== 'default';
      const fallback = below ? num(lower.value) : levelNumber(level, path);
      const edit = editing.pending.get(path);
      const staged = edit ? (edit.kind === 'set' ? 'set' : 'removed') : null;
      const here = staged === 'set' || (own && staged === null);
      return [
        {
          id: s.id,
          label: mode === 'simple' ? plainCatalogText(s.label) : s.label,
          path,
          row,
          fallback,
          start: fallback ?? levelNumber(level, `${s.path}.tasks_created`),
          value: edit?.kind === 'set' ? (edit.value as number | null) : here ? num(row.value) : fallback,
          exception: here ? 'here' : below ? 'below' : null,
          staged,
        },
      ];
    }),
  })).filter((r) => r.cells.length > 0);
}

/**
 * Removes this layer's exception. When the layer sets the limit for all work runs, it may do so with one
 * `guards.run.default`, which would stand for the mode again: the default goes too and the other modes keep their numbers.
 */
export function removeException(
  editing: ConfigEditing,
  limit: Pick<GuardLimitRow, 'key' | 'cells'>,
  cell: GuardCell,
  layer: ConfigLayer,
): void {
  if (cell.row.source !== layer) return editing.undo(cell.path);
  editing.edit(cell.path, { kind: 'reset' });
  const runs = limit.cells.filter((c) => c.path.startsWith('guards.run.'));
  if (!runs.includes(cell) || !runs.every((c) => c.row.source === layer)) return;
  editing.edit(`guards.run.default.${limit.key}`, { kind: 'reset' });
  for (const c of runs) if (c !== cell && !c.staged) editing.edit(c.path, { kind: 'set', value: c.row.value });
}

/** Undoes a staged change of one limit, with what {@link removeException} staged beside it. */
export function undoException(editing: ConfigEditing, limit: Pick<GuardLimitRow, 'key' | 'cells'>, cell: GuardCell) {
  editing.undo(cell.path);
  const shared = `guards.run.default.${limit.key}`;
  if (cell.staged !== 'removed' || !editing.pending.has(shared)) return;
  const others = limit.cells.filter((c) => c !== cell && c.path.startsWith('guards.run.'));
  if (others.some((c) => c.staged === 'removed')) {
    // The default stays removed for the other one: this mode keeps its number by name.
    editing.edit(cell.path, { kind: 'set', value: cell.row.value });
    return;
  }
  editing.undo(shared);
  for (const c of others) if (c.staged === 'set' && c.value === num(c.row.value)) editing.undo(c.path);
}

/** A limit as shown: `3,000`, or `off` for no own raise. */
export const limitText = (v: number | null) => (v === null ? 'off' : v.toLocaleString('en-US'));
