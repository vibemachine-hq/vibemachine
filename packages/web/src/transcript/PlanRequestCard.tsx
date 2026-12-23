// The plan window (task VM-999): a controller or chat session proposes several items — tasks, lanes, config changes,
// memory entries, inbox answers — each with a checkbox and its main fields. The owner unticks what they do not want,
// edits titles and fields inline and presses "Apply selected"; the session applies exactly those and reports a result
// per item, which shows next to the item here.
import {
  PLAN_ITEM_KIND_LABELS,
  type ChatRequest,
  type ChatRequestPlanAnswer,
  type ChatRequestPlanInput,
  type ChatRequestPlanSpec,
  type PlanField,
  type PlanFieldValue,
  type PlanItem,
  type PlanItemResult,
} from '@vibem/shared';
import { CircleAlert, CircleCheck, CircleDashed, ListTodo } from 'lucide-react';
import { useId, useState } from 'react';
import { errorMessage } from '../lib/api.js';
import { AREA, Button, INPUT } from '../pages/controls.js';
import { Pill } from '../ui/kit.js';
import { ChatRequestDone, RequestShell, useRequestActions } from './chatRequestParts.js';
import { Markdown } from './markdown.js';
import { useRequestDraft } from './requestDraft.js';

/** One item's state in the window. */
export interface PlanItemState {
  checked: boolean;
  title: string;
  /** Field values as edited (numbers as text while typing). */
  fields: Record<string, string | boolean | null>;
}

const shown = (v: PlanFieldValue): string | boolean | null => (typeof v === 'number' ? String(v) : v);

/** The window's starting state: the proposed check marks, titles and values. */
export function initialPlan(spec: ChatRequestPlanSpec): Record<string, PlanItemState> {
  return Object.fromEntries(
    spec.items.map((i) => [
      i.id,
      { checked: i.checked, title: i.title, fields: Object.fromEntries(i.fields.map((f) => [f.key, shown(f.value)])) },
    ]),
  );
}

/** A field's edited value in its proposed type; undefined when a number field does not hold a number. */
function typed(f: PlanField, v: string | boolean | null | undefined): PlanFieldValue | undefined {
  if (v === undefined) return f.value;
  if (typeof f.value === 'number') {
    if (typeof v !== 'string' || !v.trim() || !Number.isFinite(Number(v))) return undefined;
    return Number(v);
  }
  return v;
}

/** Items whose edits do not fit (an empty title, a number field without a number). */
export function invalidItems(spec: ChatRequestPlanSpec, state: Record<string, PlanItemState>): string[] {
  return spec.items
    .filter((i) => state[i.id]?.checked)
    .filter(
      (i) => !state[i.id]!.title.trim() || i.fields.some((f) => typed(f, state[i.id]!.fields[f.key]) === undefined),
    )
    .map((i) => i.id);
}

/** The submit: every item approved or not; title and fields only where the owner changed them. */
export function planAnswerBody(spec: ChatRequestPlanSpec, state: Record<string, PlanItemState>): ChatRequestPlanInput {
  return {
    items: spec.items.map((i) => {
      const s = state[i.id]!;
      if (!s.checked) return { id: i.id, approved: false };
      const fields: Record<string, PlanFieldValue> = {};
      for (const f of i.fields) {
        const v = typed(f, s.fields[f.key]);
        if (v !== undefined && v !== f.value && !f.readonly) fields[f.key] = v;
      }
      const title = s.title.trim();
      return {
        id: i.id,
        approved: true,
        ...(title !== i.title ? { title } : {}),
        ...(Object.keys(fields).length ? { fields } : {}),
      };
    }),
  };
}

export function PlanRequestCard({ request }: { request: ChatRequest }) {
  const spec = request.spec as ChatRequestPlanSpec;
  if (request.state !== 'pending') {
    const answer = request.answer as ChatRequestPlanAnswer | null;
    return (
      <ChatRequestDone request={request} title={spec.title}>
        {answer ? <PlanOutcome spec={spec} answer={answer} /> : null}
      </ChatRequestDone>
    );
  }
  return <PendingPlan request={request} spec={spec} />;
}

const RESULT_ICON = {
  applied: <CircleCheck size={12} className="shrink-0 text-green" aria-hidden="true" />,
  failed: <CircleAlert size={12} className="shrink-0 text-red" aria-hidden="true" />,
  skipped: <CircleDashed size={12} className="shrink-0 text-tx3" aria-hidden="true" />,
} as const;

/** After the approval: each approved item with its result once the session reported it, then the declined ones. */
function PlanOutcome({ spec, answer }: { spec: ChatRequestPlanSpec; answer: ChatRequestPlanAnswer }) {
  const results = new Map((answer.results ?? []).map((r) => [r.item, r]));
  const declined = spec.items.filter((i) => answer.declined.includes(i.id));
  return (
    <ul className="mt-0.5 flex flex-col gap-0.5" aria-label="Plan items">
      {answer.approved.map((a) => {
        const r = results.get(a.id);
        return (
          <li key={a.id} className="flex min-w-0 items-start gap-1.5" data-item={a.id}>
            <span className="mt-0.5">{r ? RESULT_ICON[r.status] : RESULT_ICON.skipped}</span>
            <span className="min-w-0 [overflow-wrap:anywhere]">
              <span className="text-tx">{a.title}</span>
              {a.edited.length ? <span className="text-tx3">{` · edited ${a.edited.join(', ')}`}</span> : null}
              <span className={r?.status === 'failed' ? 'text-red' : 'text-tx3'}>{` — ${resultText(r)}`}</span>
            </span>
          </li>
        );
      })}
      {declined.map((i) => (
        <li key={i.id} className="flex min-w-0 items-start gap-1.5 text-tx3 line-through" data-item={i.id}>
          <span className="min-w-0 [overflow-wrap:anywhere]">{i.title}</span>
        </li>
      ))}
    </ul>
  );
}

function resultText(r: PlanItemResult | undefined): string {
  if (!r) return 'waiting for the session';
  const what = r.status === 'applied' ? (r.ref ? `created ${r.ref}` : 'applied') : r.status;
  return r.note ? `${what}: ${r.note}` : what;
}

function PendingPlan({ request, spec }: { request: ChatRequest; spec: ChatRequestPlanSpec }) {
  const { answer, dismiss, busy, error } = useRequestActions(request);
  const [state, setState] = useRequestDraft(request.id, () => initialPlan(spec));
  const selected = spec.items.filter((i) => state[i.id]?.checked).length;
  const invalid = invalidItems(spec, state);
  const set = (id: string, next: PlanItemState) => setState((s) => ({ ...s, [id]: next }));
  const all = selected === spec.items.length;
  return (
    <RequestShell
      request={request}
      title={spec.title}
      icon={<ListTodo size={13} className="shrink-0 text-ac" aria-hidden="true" />}
    >
      {spec.text ? <Markdown text={spec.text} className="mt-1 text-[13px]" /> : null}
      <form
        className="mt-2 flex min-w-0 flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy && selected > 0 && invalid.length === 0) answer.mutate(planAnswerBody(spec, state));
        }}
      >
        <div className="flex items-center gap-2 text-[12px] text-tx3">
          <button
            type="button"
            className="text-ac hover:underline disabled:opacity-60 max-md:min-h-11"
            disabled={busy}
            onClick={() =>
              setState((s) => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, { ...v, checked: !all }])))
            }
          >
            {all ? 'Untick all' : 'Tick all'}
          </button>
          <span aria-live="polite">{`${selected} of ${spec.items.length} selected`}</span>
        </div>
        <ul className="flex min-w-0 flex-col gap-1.5" aria-label="Proposed items">
          {spec.items.map((item) => (
            <PlanItemRow
              key={item.id}
              item={item}
              state={state[item.id]!}
              invalid={invalid.includes(item.id)}
              disabled={busy}
              onChange={(next) => set(item.id, next)}
            />
          ))}
        </ul>
        <div className="flex flex-wrap items-center gap-2">
          <Button kind="primary" type="submit" disabled={busy || selected === 0 || invalid.length > 0}>
            {selected === spec.items.length ? 'Apply all' : `Apply selected (${selected})`}
          </Button>
          <Button
            disabled={busy}
            onClick={() => dismiss.mutate()}
            title="Dismiss: the session is told you did not answer"
          >
            Dismiss
          </Button>
          {error ? (
            <span role="alert" className="min-w-0 text-[12px] text-red [overflow-wrap:anywhere]">
              {errorMessage(error)}
            </span>
          ) : null}
        </div>
      </form>
    </RequestShell>
  );
}

function PlanItemRow({
  item,
  state,
  invalid,
  disabled,
  onChange,
}: {
  item: PlanItem;
  state: PlanItemState;
  invalid: boolean;
  disabled: boolean;
  onChange: (s: PlanItemState) => void;
}) {
  const [editing, setEditing] = useState(false);
  const editable = item.fields.some((f) => !f.readonly);
  const setField = (key: string, v: string | boolean | null) =>
    onChange({ ...state, fields: { ...state.fields, [key]: v } });
  return (
    <li
      data-item={item.id}
      className={`min-w-0 rounded-md border px-2 py-1.5 ${state.checked ? 'border-bd bg-s1' : 'border-dashed border-bd opacity-70'} ${invalid ? 'border-red' : ''}`}
    >
      <div className="flex min-w-0 items-start gap-2">
        <input
          type="checkbox"
          aria-label={`Include: ${item.title}`}
          className="mt-1 shrink-0 accent-[var(--ac)] max-md:size-5"
          checked={state.checked}
          disabled={disabled}
          onChange={(e) => onChange({ ...state, checked: e.target.checked })}
        />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <Pill tone="tx2">{PLAN_ITEM_KIND_LABELS[item.kind]}</Pill>
            {editing ? (
              <input
                aria-label={`Title of ${item.title}`}
                className={`${INPUT} min-w-[12rem] flex-1`}
                maxLength={200}
                value={state.title}
                disabled={disabled}
                onChange={(e) => onChange({ ...state, title: e.target.value })}
              />
            ) : (
              <span className="min-w-0 flex-1 text-[13px] text-tx [overflow-wrap:anywhere]">{state.title}</span>
            )}
            {state.checked ? (
              <button
                type="button"
                className="shrink-0 text-[12px] text-ac hover:underline disabled:opacity-60 max-md:min-h-11"
                aria-expanded={editing}
                aria-label={`${editing ? 'Done editing' : 'Edit'} ${item.title}`}
                disabled={disabled}
                onClick={() => setEditing((e) => !e)}
              >
                {editing ? 'Done' : 'Edit'}
              </button>
            ) : null}
          </div>
          {item.details ? <Markdown text={item.details} className="text-[12px] text-tx2" /> : null}
          {editing && editable ? (
            <div className="grid min-w-0 grid-cols-[repeat(auto-fill,minmax(10rem,1fr))] gap-2">
              {item.fields.map((f) => (
                <FieldEditor
                  key={f.key}
                  field={f}
                  value={state.fields[f.key]}
                  disabled={disabled}
                  onChange={(v) => setField(f.key, v)}
                />
              ))}
            </div>
          ) : item.fields.length ? (
            <p className="flex min-w-0 flex-wrap gap-x-3 gap-y-0.5 text-[12px] text-tx3">
              {item.fields.map((f) => {
                const v = state.fields[f.key];
                return (
                  <span key={f.key} className="min-w-0 [overflow-wrap:anywhere]">
                    {`${f.label ?? f.key}: `}
                    <span className="text-tx2">
                      {v === null || v === undefined || v === ''
                        ? '—'
                        : typeof v === 'boolean'
                          ? v
                            ? 'yes'
                            : 'no'
                          : f.multiline && v.length > 80
                            ? `${v.slice(0, 79)}…`
                            : v}
                    </span>
                  </span>
                );
              })}
            </p>
          ) : null}
        </div>
      </div>
    </li>
  );
}

function FieldEditor({
  field: f,
  value,
  disabled,
  onChange,
}: {
  field: PlanField;
  value: string | boolean | null | undefined;
  disabled: boolean;
  onChange: (v: string | boolean | null) => void;
}) {
  const id = useId();
  const label = f.label ?? f.key;
  const wide = f.multiline ? 'col-span-full' : '';
  let control;
  if (typeof f.value === 'boolean') {
    control = (
      <input
        id={id}
        type="checkbox"
        className="size-4 accent-[var(--ac)]"
        checked={value === true}
        disabled={disabled || f.readonly}
        onChange={(e) => onChange(e.target.checked)}
      />
    );
  } else if (f.options) {
    control = (
      <select
        id={id}
        className={INPUT}
        value={typeof value === 'string' ? value : ''}
        disabled={disabled || f.readonly}
        onChange={(e) => onChange(e.target.value || null)}
      >
        {f.value === null ? <option value="">—</option> : null}
        {f.options.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
    );
  } else if (f.multiline) {
    control = (
      <textarea
        id={id}
        className={AREA}
        rows={3}
        maxLength={4000}
        value={typeof value === 'string' ? value : ''}
        disabled={disabled || f.readonly}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  } else {
    control = (
      <input
        id={id}
        className={INPUT}
        type={typeof f.value === 'number' ? 'number' : 'text'}
        value={typeof value === 'string' ? value : ''}
        disabled={disabled || f.readonly}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }
  return (
    <div className={`flex min-w-0 flex-col gap-0.5 ${wide}`}>
      <label htmlFor={id} className="text-[11px] text-tx3">
        {label}
        {f.readonly ? ' (fixed)' : ''}
      </label>
      {control}
    </div>
  );
}
