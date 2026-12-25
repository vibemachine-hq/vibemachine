/**
 * The When and If of a rule as selects (VM-2768): readable events, and per event the values worth a condition. Only
 * what the selects can show exactly becomes a form; every other rule (several events, prefixes, lists of values, other
 * paths) is edited as text.
 */
import { INBOX_TYPES, RUN_MODES, TASK_STATUSES, TASK_TYPES, URGENCIES, type AutomationWhen } from '@vibem/shared';
import type { ConditionValue } from '../../ui/conditionValues.js';

export interface WhenField {
  path: string;
  label: string;
  /** The values to pick from; none = any text. */
  options?: readonly ConditionValue[];
}

export interface WhenEvent {
  type: string;
  label: string;
  fields: readonly WhenField[];
}

const RUN_MODE: WhenField = { path: 'data.run.mode', label: 'Run mode', options: RUN_MODES };
const TASK: readonly WhenField[] = [
  { path: 'data.task.status', label: 'Task status', options: TASK_STATUSES },
  { path: 'data.task.type', label: 'Task type', options: TASK_TYPES },
  { path: 'data.task.priority', label: 'Task priority', options: [0, 1, 2, 3] },
];
const INBOX: readonly WhenField[] = [
  { path: 'data.type', label: 'Item type', options: INBOX_TYPES },
  { path: 'data.urgency', label: 'Urgency', options: URGENCIES },
];

export const WHEN_EVENTS: readonly WhenEvent[] = [
  {
    type: 'run.ended',
    label: 'A run ends',
    fields: [
      {
        path: 'data.run.status',
        label: 'Run result',
        options: ['succeeded', 'failed', 'stopped', 'lost', 'yielded', 'limited'],
      },
      RUN_MODE,
    ],
  },
  { type: 'run.started', label: 'A run starts', fields: [RUN_MODE] },
  { type: 'run.queued', label: 'A run is queued', fields: [RUN_MODE] },
  { type: 'task.updated', label: 'A task changes', fields: TASK },
  { type: 'task.created', label: 'A task is created', fields: TASK },
  { type: 'inbox.created', label: 'An inbox item arrives', fields: INBOX },
  { type: 'inbox.answered', label: 'An inbox item is answered', fields: INBOX },
  {
    type: 'repo.pushed',
    label: 'A branch is pushed',
    fields: [
      { path: 'data.branch', label: 'Branch' },
      { path: 'data.repo', label: 'Repo' },
    ],
  },
  { type: 'schedule.fired', label: 'A schedule fires', fields: [{ path: 'data.schedule.name', label: 'Schedule' }] },
  { type: 'milestone.done', label: 'A milestone is done', fields: [{ path: 'data.key', label: 'Milestone key' }] },
];

export interface WhenRow {
  path: string;
  value: ConditionValue;
}
export interface WhenForm {
  event: string;
  rows: WhenRow[];
}

export const whenEvent = (type: string): WhenEvent | undefined => WHEN_EVENTS.find((e) => e.type === type);

const fits = (event: WhenEvent, row: { path: string; value: unknown }): row is WhenRow => {
  const f = event.fields.find((x) => x.path === row.path);
  if (!f) return false;
  return f.options
    ? f.options.includes(row.value as ConditionValue)
    : typeof row.value === 'string' && !!row.value && row.value === row.value.trim();
};

/** The rule as a form, or null when the selects cannot show all of it. */
export function whenFormOf(when: AutomationWhen): WhenForm | null {
  const event = when.events.length === 1 ? whenEvent(when.events[0]!) : undefined;
  if (!event) return null;
  const rows = Object.entries(when.if ?? {}).map(([path, value]) => ({ path, value }));
  return rows.every((r) => fits(event, r)) ? { event: event.type, rows: rows as WhenRow[] } : null;
}

export function whenOfForm(form: WhenForm): AutomationWhen {
  return {
    events: [form.event],
    ...(form.rows.length
      ? {
          if: Object.fromEntries(
            form.rows.map((r) => [r.path, typeof r.value === 'string' ? r.value.trim() : r.value]),
          ),
        }
      : {}),
  };
}

/** Another event: the conditions it has too stay. */
export function withEvent(rows: readonly { path: string; value: unknown }[], type: string): WhenForm {
  const event = whenEvent(type)!;
  return { event: type, rows: rows.filter((r): r is WhenRow => fits(event, r)) };
}

/** A new row on the field with its first value (an empty text to fill in). */
export function newRow(field: WhenField): WhenRow {
  return { path: field.path, value: field.options?.[0] ?? '' };
}

/** The fields of the event no condition uses yet. */
export function freeFields(form: WhenForm): WhenField[] {
  return (whenEvent(form.event)?.fields ?? []).filter((f) => !form.rows.some((r) => r.path === f.path));
}

/** The first condition without a value, in words. */
export function rowProblem(form: WhenForm): string | null {
  const row = form.rows.find((r) => typeof r.value === 'string' && !r.value.trim());
  if (!row) return null;
  const label = whenEvent(form.event)?.fields.find((f) => f.path === row.path)?.label ?? row.path;
  return `Fill in the condition “${label}”.`;
}
