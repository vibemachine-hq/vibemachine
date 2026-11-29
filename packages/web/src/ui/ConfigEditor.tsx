/**
 * Config editing components (DESIGN §4 `ProvenanceBadge`, `ConfigTable`, `ExplainPanel`, `SettingsSubNav`; task 70,
 * reused by global settings 326). The table shows each key's effective value with its provenance; Override opens an
 * inline editor, Reset removes this layer's override. Edits stay pending until the sticky Save bar sends them as one
 * merge patch.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { ConfigDocument } from '@vibem/shared';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { ApiError, errorMessage } from '../lib/api.js';
import { Button } from '../pages/controls.js';
import {
  buildPatch,
  displayValue,
  editText,
  isReadOnly,
  keyLabel,
  parseValue,
  configFieldErrors,
  showValue,
  type ConfigLayer,
  type ConfigRow,
  type PendingEdit,
} from './config.js';
import { Card, CardHeader, SCROLL_FADE, toneVar, type Tone } from './kit.js';
import { useActiveInView } from './scroll.js';

const LAYER_TONE: Record<ConfigLayer, Tone> = {
  default: 'tx3',
  global: 'tx3',
  project: 'blue',
  mode: 'yellow',
  task: 'teal',
};

/** Outlined micro badge: global/default tx3, project blue, mode yellow, task teal. */
export function ProvenanceBadge({ source }: { source: ConfigLayer }) {
  const c = toneVar(LAYER_TONE[source]);
  return (
    <span
      className="inline-flex h-[16px] shrink-0 items-center rounded-[3px] border px-1 text-[10px] font-bold tracking-[.04em] uppercase"
      style={{ color: c, borderColor: `color-mix(in srgb, ${c} 55%, transparent)` }}
    >
      {source}
    </span>
  );
}

/** 150–200 px vertical list of settings sections; a horizontal scroller on phones. */
export function SettingsSubNav<K extends string>({
  items,
  value,
  onChange,
  history,
}: {
  items: readonly { key: K; label: string; badge?: ReactNode }[];
  value: K;
  onChange: (k: K) => void;
  /** Link to this layer's versions on the History page (task 381). */
  history?: string;
}) {
  const ref = useActiveInView<HTMLElement>(value);
  return (
    <nav
      ref={ref}
      aria-label="Settings sections"
      className={`flex w-[180px] shrink-0 flex-col gap-0.5 max-md:w-full max-md:flex-row max-md:overflow-x-auto ${SCROLL_FADE}`}
    >
      {items.map((it) => (
        <button
          key={it.key}
          type="button"
          aria-current={it.key === value ? 'page' : undefined}
          onClick={() => onChange(it.key)}
          className={`flex h-8 items-center gap-2 rounded-md px-2.5 text-left text-[13px] whitespace-nowrap max-md:h-10 ${
            it.key === value ? 'bg-s3 font-semibold text-tx' : 'text-tx2 hover:bg-s2 hover:text-tx'
          }`}
        >
          <span className="flex-1">{it.label}</span>
          {it.badge}
        </button>
      ))}
      {history ? (
        <Link
          to={history}
          className="flex h-8 items-center rounded-md px-2.5 text-[13px] whitespace-nowrap text-blue hover:bg-s2 max-md:h-10 md:mt-2 md:border-t md:border-bd md:pt-2"
        >
          History &amp; undo
        </Link>
      ) : null}
    </nav>
  );
}

export function ConfigTable({
  rows,
  layer,
  pending,
  selected,
  onSelect,
  onEdit,
  onUndo,
  errors,
}: {
  rows: readonly ConfigRow[];
  /** The layer this page edits. */
  layer: 'global' | 'project';
  pending: ReadonlyMap<string, PendingEdit>;
  selected: string | null;
  /** Selects a key (or clears the selection with `null`). */
  onSelect: (path: string | null) => void;
  onEdit: (path: string, edit: PendingEdit) => void;
  onUndo: (path: string) => void;
  errors?: ReadonlyMap<string, string>;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  if (rows.length === 0) return <p className="px-4 py-3 text-[13px] text-tx3">No keys in this section.</p>;
  return (
    <ul className="divide-y divide-bd" aria-label="Config keys">
      {rows.map((r) => (
        <ConfigRowView
          key={r.path}
          row={r}
          layer={layer}
          edit={pending.get(r.path)}
          error={pending.has(r.path) ? errors?.get(r.path) : undefined}
          selected={selected === r.path}
          editing={editing === r.path}
          onSelect={() => onSelect(selected === r.path ? null : r.path)}
          onStartEdit={() => {
            onSelect(r.path);
            setEditing(r.path);
          }}
          onDone={(edit) => {
            setEditing(null);
            if (edit) onEdit(r.path, edit);
          }}
          onUndo={() => onUndo(r.path)}
        />
      ))}
    </ul>
  );
}

function ConfigRowView({
  row,
  layer,
  edit,
  error,
  selected,
  editing,
  onSelect,
  onStartEdit,
  onDone,
  onUndo,
}: {
  row: ConfigRow;
  layer: 'global' | 'project';
  edit: PendingEdit | undefined;
  error?: string | undefined;
  selected: boolean;
  editing: boolean;
  onSelect: () => void;
  onStartEdit: () => void;
  onDone: (edit: PendingEdit | null) => void;
  onUndo: () => void;
}) {
  const own = row.source === layer;
  const readOnly = isReadOnly(row.path);
  const lower = row.overridden.at(-1);
  const show = (v: unknown) => displayValue(row.path, v);
  return (
    <li
      className={`flex flex-col gap-1.5 px-4 py-2 ${selected ? 'bg-s2' : ''}`}
      style={edit ? { boxShadow: 'inset 3px 0 0 var(--ac)' } : undefined}
    >
      <div className="flex min-w-0 items-center gap-3 max-md:flex-wrap max-md:gap-x-2 max-md:gap-y-1">
        <button
          type="button"
          onClick={onSelect}
          aria-expanded={selected}
          className="group flex min-w-0 flex-1 flex-col text-left max-md:basis-full"
          title={`${row.path} — explain`}
        >
          <span className="truncate text-[13px] text-tx group-hover:underline">{keyLabel(row.path)}</span>
          <span className="truncate font-mono text-[11px] text-tx3">{row.path}</span>
        </button>
        <span className="flex max-w-[60%] min-w-0 items-center justify-end gap-2 max-md:max-w-full max-md:flex-1 max-md:justify-start">
          {edit ? (
            <span className="min-w-0 truncate font-mono text-[12px] text-ac">
              {edit.kind === 'reset' ? `reset → ${show(lower?.value)}` : show(edit.value)}
            </span>
          ) : (
            <>
              <span className="min-w-0 truncate font-mono text-[12px] text-tx" title={showValue(row.value)}>
                {show(row.value)}
              </span>
              {/* An override equal to the lower value strikes nothing out ("always always", task 355). */}
              {own && lower && showValue(lower.value) !== showValue(row.value) ? (
                <span className="min-w-0 shrink-[4] truncate font-mono text-[11px] text-tx3 line-through max-md:hidden">
                  {show(lower.value)}
                </span>
              ) : null}
            </>
          )}
          <ProvenanceBadge source={edit ? (edit.kind === 'set' ? layer : (lower?.source ?? 'default')) : row.source} />
        </span>
        <span className="flex shrink-0 gap-1">
          {edit ? (
            <Button onClick={onUndo}>Undo</Button>
          ) : readOnly ? (
            <span className="px-1 text-[11px] text-tx3">Danger zone</span>
          ) : (
            <>
              <Button onClick={onStartEdit}>Override</Button>
              {own ? <Button onClick={() => onDone({ kind: 'reset' })}>Reset</Button> : null}
            </>
          )}
        </span>
      </div>
      {error ? <p className="text-[12px] text-red">{error}</p> : null}
      {editing ? <ValueEditor row={row} onDone={onDone} /> : null}
      {selected && !editing ? (
        // Below lg the side Explain card is hidden: the provenance shows right under the key (task 349).
        <section className="rounded-md border border-bd bg-s1 lg:hidden" aria-label={`Explain ${row.path}`}>
          <ExplainPanel row={row} compact />
        </section>
      ) : null}
    </li>
  );
}

function ValueEditor({ row, onDone }: { row: ConfigRow; onDone: (edit: PendingEdit | null) => void }) {
  const [text, setText] = useState(editText(row.value));
  const parsed = parseValue(text, row.value);
  const multiline = row.value !== null && typeof row.value === 'object';
  const field =
    'w-full min-w-0 rounded-md border border-bd bg-s1 px-2.5 font-mono text-[12px] text-tx placeholder:text-tx3 hover:border-tx3';
  const apply = () => parsed.ok && onDone({ kind: 'set', value: parsed.value });
  return (
    <form
      className="flex flex-col gap-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        apply();
      }}
    >
      {typeof row.value === 'boolean' ? (
        <select
          aria-label={`Value of ${row.path}`}
          value={text}
          onChange={(e) => setText(e.target.value)}
          className={`${field} h-8 max-md:h-11`}
        >
          <option value="true">true</option>
          <option value="false">false</option>
        </select>
      ) : multiline ? (
        <textarea
          aria-label={`Value of ${row.path}`}
          value={text}
          rows={Math.min(10, Math.max(3, text.split('\n').length))}
          onChange={(e) => setText(e.target.value)}
          className={`${field} py-2`}
        />
      ) : (
        <input
          aria-label={`Value of ${row.path}`}
          value={text}
          onChange={(e) => setText(e.target.value)}
          className={`${field} h-8 max-md:h-11`}
          autoFocus
        />
      )}
      <div className="flex items-center gap-2">
        <span className="flex-1 text-[12px] text-tx3">
          {parsed.ok ? 'Pending until you save.' : <span className="text-red">{`Expected ${parsed.error}.`}</span>}
        </span>
        <Button onClick={() => onDone(null)}>Cancel</Button>
        <Button type="submit" kind="primary" disabled={!parsed.ok}>
          Apply
        </Button>
      </div>
    </form>
  );
}

/** Provenance chain of the selected key: every layer that set it, the winning value in orange. */
export function ExplainPanel({ row, compact = false }: { row: ConfigRow | undefined; compact?: boolean }) {
  if (!row) return <p className="px-4 py-3 text-[13px] text-tx3">Select a key to see where its value comes from.</p>;
  const chain = [...row.overridden, { source: row.source, value: row.value }];
  return (
    <div className={`flex flex-col gap-2 ${compact ? 'px-3 py-2' : 'px-4 py-3'}`}>
      {compact ? (
        <p className="text-[12px] font-semibold text-tx2">Where the value comes from</p>
      ) : (
        <div className="min-w-0">
          <p className="text-[13px] text-tx">{keyLabel(row.path)}</p>
          <p className="font-mono text-[11px] break-all text-tx3">{row.path}</p>
        </div>
      )}
      <ol className="flex flex-col gap-1.5">
        {chain.map((c, i) => {
          const last = i === chain.length - 1;
          return (
            <li key={`${c.source}-${i}`} className="flex min-w-0 items-start gap-2">
              <ProvenanceBadge source={c.source} />
              <span
                className={`min-w-0 font-mono text-[12px] break-all ${last ? 'font-semibold text-ac' : 'text-tx3 line-through'}`}
                title={showValue(c.value)}
              >
                {displayValue(row.path, c.value)}
              </span>
            </li>
          );
        })}
      </ol>
      {row.source === 'default' && !row.env_override ? (
        <p className="text-[12px] text-tx3">Built-in default, not overridden.</p>
      ) : null}
      {row.env_override ? (
        <p className="text-[12px] font-semibold text-yellow">
          {`Overridden by the environment (${row.env_override.name}): ${showValue(row.env_override.value)} — the stored value has no effect.`}
        </p>
      ) : null}
    </div>
  );
}

/** Sticky bar while edits are pending: count, Discard, Save. */
export function SaveBar({
  count,
  saving,
  error,
  onDiscard,
  onSave,
}: {
  count: number;
  saving: boolean;
  error: string | null;
  onDiscard: () => void;
  onSave: () => void;
}) {
  if (count === 0 && !error) return null;
  return (
    <div className="sticky bottom-0 z-10 flex flex-wrap items-center gap-2 rounded-lg border border-bd bg-s1 px-4 py-2 shadow-lg">
      <span className="flex-1 text-[13px]">
        {error ? (
          <span className="text-red">{error}</span>
        ) : (
          <strong className="font-semibold">{`${count} unsaved change${count === 1 ? '' : 's'}`}</strong>
        )}
      </span>
      <Button onClick={onDiscard} disabled={saving}>
        Discard
      </Button>
      <Button kind="primary" onClick={onSave} disabled={saving || count === 0}>
        {saving ? 'Saving…' : 'Save'}
      </Button>
    </div>
  );
}

// ── Section editor (shared by project and global settings) ──────────────────────────────────────────────────────

export interface ConfigEditing {
  pending: Map<string, PendingEdit>;
  selected: string | null;
  select: (path: string | null) => void;
  edit: (path: string, edit: PendingEdit) => void;
  undo: (path: string) => void;
  discard: () => void;
  submit: () => void;
  saving: boolean;
  error: string | null;
  /** Server-side errors of the last save by config path (shown on the rows). */
  fieldErrors: ReadonlyMap<string, string>;
}

const NO_FIELD_ERRORS: ReadonlyMap<string, string> = new Map();

function saveError(err: unknown): string {
  if (err instanceof ApiError && err.code === 'version_conflict') {
    return 'The config changed meanwhile — reloaded; check your edits and save again.';
  }
  const fields = err instanceof ApiError ? configFieldErrors(err.details) : NO_FIELD_ERRORS;
  if (fields.size === 0) return errorMessage(err);
  const [path, message] = [...fields][0]!;
  return `${path}: ${message}${fields.size > 1 ? ` (+${fields.size - 1} more)` : ''}`;
}

/** Pending edits of one config layer and their save (one merge patch with If-Match on the document's version). */
export function useConfigEditing(
  doc: ConfigDocument | undefined,
  patch: (body: Record<string, unknown>, version: number) => Promise<unknown>,
): ConfigEditing {
  const qc = useQueryClient();
  const [pending, setPending] = useState<Map<string, PendingEdit>>(new Map());
  const [selected, setSelected] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (v: { body: Record<string, unknown>; version: number }) => patch(v.body, v.version),
    onSuccess: () => setPending(new Map()),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['config'] }),
  });
  return {
    pending,
    selected,
    select: setSelected,
    edit: (path, e) => {
      save.reset();
      setPending((p) => new Map(p).set(path, e));
    },
    undo: (path) =>
      setPending((p) => {
        const next = new Map(p);
        next.delete(path);
        return next;
      }),
    discard: () => {
      save.reset();
      setPending(new Map());
    },
    submit: () => doc && save.mutate({ body: buildPatch(pending), version: doc.version }),
    saving: save.isPending,
    error: save.error ? saveError(save.error) : null,
    fieldErrors: save.error instanceof ApiError ? configFieldErrors(save.error.details) : NO_FIELD_ERRORS,
  };
}

/** A config section: the table of its keys beside the explain panel. */
export function ConfigSectionPanel({
  title,
  hint,
  rows,
  allRows,
  layer,
  editing,
}: {
  title: string;
  hint?: string;
  rows: readonly ConfigRow[];
  allRows: readonly ConfigRow[];
  layer: 'global' | 'project';
  editing: ConfigEditing;
}) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_280px] items-start gap-3 max-lg:grid-cols-1">
      <Card>
        <CardHeader
          title={title}
          right={hint ? <span className="text-[12px] text-tx3 max-md:hidden">{hint}</span> : undefined}
        />
        <ConfigTable
          rows={rows}
          layer={layer}
          pending={editing.pending}
          selected={editing.selected}
          onSelect={editing.select}
          onEdit={editing.edit}
          onUndo={editing.undo}
          errors={editing.fieldErrors}
        />
      </Card>
      <Card className="sticky top-0 max-lg:hidden">
        <CardHeader title="Explain" />
        <ExplainPanel row={allRows.find((r) => r.path === editing.selected)} />
      </Card>
    </div>
  );
}

/** The sticky Save bar of a `ConfigEditing`. */
export function ConfigSaveBar({ editing }: { editing: ConfigEditing }) {
  return (
    <SaveBar
      count={editing.pending.size}
      saving={editing.saving}
      error={editing.error}
      onDiscard={editing.discard}
      onSave={editing.submit}
    />
  );
}
