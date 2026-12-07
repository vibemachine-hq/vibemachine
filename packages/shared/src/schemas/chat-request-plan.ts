// Plans with checkboxes (task VM-999): a chat request kind. A controller or chat session proposes several items at once
// — tasks to create, lanes to open, config changes, memory entries, inbox answers — each with its main fields; the owner
// unticks what they do not want, edits fields inline and presses "Apply selected". The session gets exactly the
// approved items with the edits, applies those and reports a result per item back into the window.
import { z } from 'zod';
import { BodyText, TitleText } from './common.js';
import { ChatItemId } from './chat-request-forms.js';
import { named } from './registry.js';

export const PLAN_ITEM_KINDS = ['task', 'lane', 'config', 'memory', 'inbox_answer', 'other'] as const;
export type PlanItemKind = (typeof PLAN_ITEM_KINDS)[number];
export const PLAN_ITEM_KIND_LABELS: Record<PlanItemKind, string> = {
  task: 'Task',
  lane: 'Lane',
  config: 'Config',
  memory: 'Memory',
  inbox_answer: 'Inbox answer',
  other: 'Change',
};
/** Most items of a plan, fields of an item. */
export const PLAN_ITEMS_MAX = 40;
export const PLAN_FIELDS_MAX = 12;

const FieldValue = z.union([z.string().max(4000), z.number(), z.boolean(), z.null()]);
export type PlanFieldValue = z.infer<typeof FieldValue>;

/** An editable field of an item: its key, label, value and (for a choice) the allowed values. */
export const PlanField = named(
  'PlanField',
  z.strictObject({
    key: ChatItemId,
    /** Shown label (default the key). */
    label: z.string().trim().min(1).max(60).optional(),
    value: FieldValue,
    /** Allowed values: the field is a select. */
    options: z.array(z.string().trim().min(1).max(100)).min(1).max(30).optional(),
    /** A long text (acceptance, a memory body): a multi-line box. */
    multiline: z.boolean().optional(),
    /** Shown, not editable. */
    readonly: z.boolean().optional(),
  }),
);
export type PlanField = z.infer<typeof PlanField>;

export const PlanItem = named(
  'PlanItem',
  z.strictObject({
    id: ChatItemId,
    kind: z.enum(PLAN_ITEM_KINDS),
    /** One line: what the item does ("Create task: Paging for /runs"); editable unless the item is readonly. */
    title: z.string().trim().min(1).max(200),
    /** More context (markdown), not editable. */
    details: z.string().max(4000).optional(),
    fields: z.array(PlanField).max(PLAN_FIELDS_MAX).default([]),
    /** Preselected (default true). */
    checked: z.boolean().default(true),
  }),
);
export type PlanItem = z.infer<typeof PlanItem>;
export type PlanItemInput = z.input<typeof PlanItem>;

/** The spec of a `plan` request (VM-999). */
export const ChatRequestPlanSpec = named(
  'ChatRequestPlanSpec',
  z
    .strictObject({
      title: TitleText,
      text: BodyText.optional(),
      items: z.array(PlanItem).min(1).max(PLAN_ITEMS_MAX),
    })
    .superRefine((spec, ctx) => {
      const ids = new Set<string>();
      spec.items.forEach((item, i) => {
        if (ids.has(item.id))
          ctx.addIssue({ code: 'custom', path: ['items', i, 'id'], message: `duplicate id ${item.id}` });
        ids.add(item.id);
        const keys = new Set<string>();
        item.fields.forEach((f, j) => {
          if (keys.has(f.key)) {
            ctx.addIssue({ code: 'custom', path: ['items', i, 'fields', j, 'key'], message: `duplicate key ${f.key}` });
          }
          keys.add(f.key);
          if (f.options && !(typeof f.value === 'string' && f.options.includes(f.value)) && f.value !== null) {
            ctx.addIssue({
              code: 'custom',
              path: ['items', i, 'fields', j, 'value'],
              message: 'value is not an option',
            });
          }
        });
      });
    }),
);
export type ChatRequestPlanSpec = z.infer<typeof ChatRequestPlanSpec>;

/** The owner's submit: every item approved or not, with edited title and field values. */
export const ChatRequestPlanInput = named(
  'ChatRequestPlanInput',
  z.strictObject({
    items: z
      .array(
        z.strictObject({
          id: ChatItemId,
          approved: z.boolean(),
          title: z.string().trim().min(1).max(200).optional(),
          fields: z.record(ChatItemId, FieldValue).optional(),
        }),
      )
      .max(PLAN_ITEMS_MAX),
  }),
);
export type ChatRequestPlanInput = z.infer<typeof ChatRequestPlanInput>;

/** An approved item as the session gets it: the final title and fields, and which of them the owner changed. */
export const PlanApprovedItem = named(
  'PlanApprovedItem',
  z.strictObject({
    id: z.string(),
    kind: z.enum(PLAN_ITEM_KINDS),
    title: z.string(),
    fields: z.record(z.string(), FieldValue),
    /** Keys the owner edited (`title` for the title). */
    edited: z.array(z.string()),
  }),
);
export type PlanApprovedItem = z.infer<typeof PlanApprovedItem>;

export const PLAN_RESULT_STATUSES = ['applied', 'failed', 'skipped'] as const;
export type PlanResultStatus = (typeof PLAN_RESULT_STATUSES)[number];

/** What became of an approved item, reported by the session (`vibem chat results`). */
export const PlanItemResult = named(
  'PlanItemResult',
  z.strictObject({
    item: ChatItemId,
    status: z.enum(PLAN_RESULT_STATUSES),
    /** What it became, e.g. `VM-123`. */
    ref: z.string().trim().min(1).max(100).optional(),
    /** Why it failed or was skipped, or a short note. */
    note: z.string().trim().min(1).max(500).optional(),
  }),
);
export type PlanItemResult = z.infer<typeof PlanItemResult>;

/** The answer of a `plan` request: the approved items with edits, the declined ids, later the per-item results. */
export const ChatRequestPlanAnswer = named(
  'ChatRequestPlanAnswer',
  z.strictObject({
    approved: z.array(PlanApprovedItem),
    declined: z.array(z.string()),
    results: z.array(PlanItemResult).optional(),
  }),
);
export type ChatRequestPlanAnswer = z.infer<typeof ChatRequestPlanAnswer>;

/** `POST /chat-requests/:id/results`: results of a plan's approved items (merged by item: the newest wins). */
export const ChatRequestResultsBody = named(
  'ChatRequestResultsBody',
  z.object({ results: z.array(PlanItemResult).min(1).max(PLAN_ITEMS_MAX) }),
);
export type ChatRequestResultsBody = z.infer<typeof ChatRequestResultsBody>;

/**
 * The owner's submit against the plan: the approved items with their final values (edits must keep a field's type,
 * a select's options and readonly fields) and the declined ids, or the issues. Items left out count as declined.
 */
export function checkPlanInput(
  spec: ChatRequestPlanSpec,
  input: ChatRequestPlanInput,
): { answer: ChatRequestPlanAnswer; issues: string[] } {
  const issues: string[] = [];
  const byId = new Map(input.items.map((i) => [i.id, i]));
  for (const i of input.items) if (!spec.items.some((s) => s.id === i.id)) issues.push(`${i.id}: no such item`);
  const approved: PlanApprovedItem[] = [];
  const declined: string[] = [];
  for (const item of spec.items) {
    const got = byId.get(item.id);
    if (!got?.approved) {
      declined.push(item.id);
      continue;
    }
    const edited: string[] = [];
    const fields: Record<string, PlanFieldValue> = Object.fromEntries(item.fields.map((f) => [f.key, f.value]));
    for (const [key, value] of Object.entries(got.fields ?? {})) {
      const f = item.fields.find((x) => x.key === key);
      if (!f) {
        issues.push(`${item.id}.${key}: no such field`);
        continue;
      }
      if (value === f.value) continue;
      if (f.readonly) {
        issues.push(`${item.id}.${key}: read-only`);
        continue;
      }
      const type = f.value === null ? null : typeof f.value;
      if (value !== null && type !== null && typeof value !== type) {
        issues.push(`${item.id}.${key}: a ${type} is expected`);
        continue;
      }
      if (f.options && value !== null && !f.options.includes(String(value))) {
        issues.push(`${item.id}.${key}: ${String(value)} is not an option`);
        continue;
      }
      fields[key] = value;
      edited.push(key);
    }
    const title = got.title ?? item.title;
    if (title !== item.title) edited.unshift('title');
    approved.push({ id: item.id, kind: item.kind, title, fields, edited });
  }
  return { answer: { approved, declined }, issues };
}

/** `3 of 5 approved (1 edited)`, then the results once reported: `· 2 applied, 1 failed`. */
export function planSummary(answer: ChatRequestPlanAnswer): string {
  const total = answer.approved.length + answer.declined.length;
  const edited = answer.approved.filter((a) => a.edited.length).length;
  let out = `${answer.approved.length} of ${total} approved${edited ? ` (${edited} edited)` : ''}`;
  if (answer.results?.length) {
    const counts = PLAN_RESULT_STATUSES.map((s) => [s, answer.results!.filter((r) => r.status === s).length] as const)
      .filter(([, n]) => n > 0)
      .map(([s, n]) => `${n} ${s}`);
    out += ` · ${counts.join(', ')}`;
  }
  return out;
}

/** Results merged by item, newest last wins; only approved items. */
export function mergePlanResults(
  answer: ChatRequestPlanAnswer,
  results: readonly PlanItemResult[],
): { answer: ChatRequestPlanAnswer; issues: string[] } {
  const issues: string[] = [];
  const merged = new Map((answer.results ?? []).map((r) => [r.item, r]));
  for (const r of results) {
    if (!answer.approved.some((a) => a.id === r.item)) issues.push(`${r.item}: not an approved item`);
    else merged.set(r.item, r);
  }
  const order = answer.approved.map((a) => a.id);
  const sorted = [...merged.values()].sort((a, b) => order.indexOf(a.item) - order.indexOf(b.item));
  return { answer: { ...answer, results: sorted }, issues };
}
