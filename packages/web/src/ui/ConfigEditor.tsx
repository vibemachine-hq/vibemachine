/**
 * Config editing components (DESIGN §4 `ProvenanceBadge`, `ConfigTable`, `ExplainPanel`, `SettingsSubNav`; task 70,
 * reused by global settings 326). The table shows each key's effective value with its provenance; Override opens an
 * inline editor, Reset removes this layer's override. Edits stay pending until the sticky Save bar sends them as one
 * merge patch.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { ConfigDocument, UiMode } from '@vibem/shared';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { History, Search } from 'lucide-react';
import { Link } from 'react-router';
import { ApiError, errorMessage } from '../lib/api.js';
import { Button } from '../pages/controls.js';
import {
  buildPatch,
  displayValue,
  dangerModeRows,
  countChanges,
  foldModeRows,
  guardExceptionRows,
  verificationExceptionRows,
  inactiveAllowNote,
  keyLabel,
  configFieldErrors,
  configLabel,
  draftFromJson,
  draftToJson,
  invalidEdits,
  invalidEditsMessage,
  rebaseLists,
  rowsOf,
  showValue,
  stageModeDefault,
  undoModeEdit,
  unstageModeDefault,
  type ConfigRow,
  type FoldedDefault,
  type FoldedMode,
  type PendingEdit,
  type StagedEdits,
} from './config.js';
import { dropSavedDraft, dropSavedEdits, registerEditor, withoutSaved } from './configDrafts.js';
import { readTabDraft, useTabDraft } from './drafts.js';
import { Card, CardHeader, SCROLL_FADE } from './kit.js';
import { ProvenanceBadge } from './Provenance.js';
import { SettingField, type SettingContext } from './SettingField.js';
import { useActiveInView } from './scroll.js';
import { useKitMode, usePlain } from './simple.js';
import { useSimple } from './uiMode.js';
import { STICKY_SAVE_BAR } from './phoneBars.js';

/** A 44 px icon beside the phone picker. */
const PHONE_ICON = 'inline-flex size-11 shrink-0 items-center justify-center rounded-md border border-bd hover:bg-s2';

/** `1 override` / `3 overrides` (VM-732). */
export const overrideCount = (n: number) => `${n} override${n === 1 ? '' : 's'}`;

/** A section's count of changed settings for {@link SettingsSubNav}: in words, in the list and in the phone picker. */
export const overrideBadge = (n: number, title: string): { badge?: ReactNode; badgeText?: string } =>
  n
    ? {
        badgeText: overrideCount(n),
        badge: (
          <span className="text-[11px] text-tx2" title={title}>
            {overrideCount(n)}
          </span>
        ),
      }
    : {};

/** 150–200 px vertical list of settings sections; on phones a picker (`phoneSelect`), else a horizontal scroller. */
export function SettingsSubNav<K extends string>({
  items: allItems,
  value,
  onChange,
  history: historyHref,
  phoneSelect = false,
  phoneAction,
  phoneSearch,
  simpleKeys,
}: {
  /** `badgeText`: the badge in words for the phone picker ("1 override"). */
  items: readonly { key: K; label: string; badge?: ReactNode; badgeText?: string }[];
  value: K;
  onChange: (k: K) => void;
  /** Link to this layer's versions on the History page (task 381). */
  history?: string;
  /**
   * Phones get a section picker listing every section instead of the swipe strip (VM-732: 18 sections in a 1500 px
   * strip, five of them visible). Both Settings pages use it (VM-2795).
   */
  phoneSelect?: boolean;
  /** Beside the phone picker, which is the page's title there (VM-2779): the section's primary action. */
  phoneAction?: ReactNode;
  /** The settings search folded into an icon beside the phone picker (VM-2779). */
  phoneSearch?: { open: boolean; onToggle: () => void };
  /**
   * The sections simple mode lists (VM-1779), in `items` order; the section open now stays listed (a link to a hidden
   * one still works). Simple mode also drops the History & undo link. Unset = every section in both modes.
   */
  simpleKeys?: readonly K[];
}) {
  const simple = useSimple();
  const history = simple ? undefined : historyHref;
  const items =
    simple && simpleKeys ? allItems.filter((it) => simpleKeys.includes(it.key) || it.key === value) : allItems;
  const ref = useActiveInView<HTMLElement>(value);
  const picker = phoneSelect ? (
    <div className="flex min-w-0 items-center gap-2 md:hidden">
      <select
        aria-label="Settings section"
        value={value}
        onChange={(e) => onChange(e.target.value as K)}
        className="h-11 min-w-0 flex-1 rounded-md border border-bd bg-s1 px-2.5 text-[14px] font-semibold text-tx"
      >
        {items.map((it) => (
          <option key={it.key} value={it.key}>
            {it.badgeText ? `${it.label} · ${it.badgeText}` : it.label}
          </option>
        ))}
      </select>
      {phoneAction}
      {phoneSearch ? (
        <button
          type="button"
          aria-label="Find a setting"
          aria-expanded={phoneSearch.open}
          onClick={phoneSearch.onToggle}
          className={`${PHONE_ICON} ${phoneSearch.open ? 'bg-s3 text-tx' : 'text-tx2'}`}
        >
          <Search size={16} aria-hidden="true" />
        </button>
      ) : null}
      {history ? (
        <Link to={history} aria-label="History & undo" title="History & undo" className={`${PHONE_ICON} text-tx2`}>
          <History size={16} aria-hidden="true" />
        </Link>
      ) : null}
    </div>
  ) : null;
  return (
    <>
      {picker}
      <nav
        ref={ref}
        aria-label="Settings sections"
        className={`flex w-[180px] shrink-0 flex-col gap-0.5 max-md:w-full max-md:flex-row max-md:overflow-x-auto ${
          phoneSelect ? 'max-md:hidden' : ''
        } ${SCROLL_FADE}`}
      >
        {items.map((it) => (
          <button
            key={it.key}
            type="button"
            aria-current={it.key === value ? 'page' : undefined}
            onClick={() => onChange(it.key)}
            className={`flex h-8 items-center gap-2 rounded-md px-2.5 text-start text-[13px] whitespace-nowrap max-md:h-11 ${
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
            className="flex h-8 items-center rounded-md px-2.5 text-[13px] whitespace-nowrap text-blue hover:bg-s2 max-md:h-11 md:mt-2 md:border-t md:border-bd md:pt-2"
          >
            History &amp; undo
          </Link>
        ) : null}
      </nav>
    </>
  );
}

const json = (v: unknown) => JSON.stringify(v ?? null);

export function ConfigTable({
  rows,
  allRows = rows,
  layer,
  pending,
  selected,
  onSelect,
  onEdit,
  onUndo,
  errors,
  saving = false,
  hints,
  dangerHref,
  inheritHref,
  explainInline = false,
  reveal = null,
}: {
  /** A per-mode row shown even when it equals its group's default (a `?setting=` deep link, VM-1682). */
  reveal?: string | null;
  /** The selected key's explain panel opens under its row (pages without a side panel, VM-405). */
  explainInline?: boolean;
  dangerHref?: string | undefined;
  inheritHref?: ((path: string) => string) | undefined;
  rows: readonly ConfigRow[];
  /** A line under a key's control, by path. */
  hints?: Readonly<Record<string, ReactNode>> | undefined;
  /** Every row of the document (a model picker reads its provider from another section). */
  allRows?: readonly ConfigRow[];
  /** The layer this page edits. */
  layer: 'global' | 'project';
  pending: ReadonlyMap<string, PendingEdit>;
  selected: string | null;
  /** Selects a key (or clears the selection with `null`). */
  onSelect: (path: string | null) => void;
  onEdit: (path: string, edit: PendingEdit) => void;
  onUndo: (path: string) => void;
  errors?: ReadonlyMap<string, string>;
  /** A save is running: the rows' controls are disabled until the refetched document lands (VM-650). */
  saving?: boolean;
}) {
  const uiMode = useKitMode();
  // VM-1756: verification keys show under their level only where a layer sets them, unless the owner asks for all.
  const [allVerification, setAllVerification] = useState(false);
  // VM-2814: danger mode's settings while it is off, the same way.
  const [allDanger, setAllDanger] = useState(false);
  if (rows.length === 0) return <p className="px-4 py-3 text-[13px] text-tx3">No keys in this section.</p>;
  // Settings v2 (VM-1682): a per-mode group shows its default and only the modes that differ; guard numbers show only
  // where a layer sets them (VM-1729: the level stands for the rest).
  const verification = verificationExceptionRows(rows, pending, reveal, allVerification);
  const levelFollowers = verificationExceptionRows(rows, pending, reveal).hidden;
  const dangerHidden = dangerModeRows(rows, pending, reveal).hidden;
  const { rows: shown, folded } = foldModeRows(
    guardExceptionRows(dangerModeRows(verification.rows, pending, reveal, allDanger).rows, pending, reveal),
    pending,
    reveal,
    layer,
  );
  const modeOf = new Map<string, { key: string; folded: FoldedDefault; mode: FoldedMode }>();
  for (const [key, f] of folded) for (const m of f.modes) modeOf.set(m.row.path, { key, folded: f, mode: m });
  const stage = (edits: StagedEdits) => {
    for (const [path, edit] of edits) {
      if (edit) onEdit(path, edit);
      else onUndo(path);
    }
  };
  const editRow = (path: string, edit: PendingEdit) => {
    const f = folded.get(path);
    onEdit(path, edit);
    if (f) stage(stageModeDefault(f, edit, pending, layer));
  };
  const undoRow = (path: string) => {
    const f = folded.get(path);
    const m = modeOf.get(path);
    const defaultEdit = m && pending.get(m.key);
    if (defaultEdit) return stage([[path, undoModeEdit(m.mode, defaultEdit, layer)]]);
    onUndo(path);
    if (f) stage(unstageModeDefault(f, pending));
  };
  /** An exception staged with its saved value beside its default's edit (VM-2530): it stays, so it is no change. */
  const kept = (path: string): boolean => {
    const m = modeOf.get(path);
    const p = pending.get(path);
    return !!m?.mode.exception && pending.has(m.key) && p?.kind === 'set' && json(p.value) === json(m.mode.row.value);
  };
  const editOf = (path: string): PendingEdit | undefined => {
    const p = pending.get(path);
    const m = modeOf.get(path);
    // Beside its default's edit a reset mode shows the value it gets, a kept exception its saved one.
    return kept(path) || (p?.kind === 'reset' && m && pending.has(m.key)) ? undefined : p;
  };
  const current = (path: string) => {
    const m = modeOf.get(path);
    return m ? m.mode.value : ctx.valueOf(path);
  };
  // VM-1738: an allow list that does nothing under the current policy says so.
  const inactiveNote = (r: ConfigRow): ReactNode => {
    const f = folded.get(r.path);
    const modes = f?.modes.filter((m) => json(m.value) === json(f.value)).map((m) => m.mode);
    const note = inactiveAllowNote(r.path, current, modes);
    return note ? (
      <span className="block font-medium text-yellow" data-testid="allow-inactive">
        {note}
      </span>
    ) : null;
  };
  const levelToggle =
    levelFollowers > 0 ? (
      <button
        type="button"
        className="text-[12px] text-blue hover:underline max-md:min-h-11"
        aria-expanded={allVerification}
        data-testid="verification-all"
        onClick={() => setAllVerification((v) => !v)}
      >
        {allVerification
          ? 'Show only the exceptions'
          : `Show all verification settings (${levelFollowers} follow the level)`}
      </button>
    ) : null;
  const dangerToggle =
    dangerHidden > 0 ? (
      <button
        type="button"
        className="text-[12px] text-blue hover:underline max-md:min-h-11"
        aria-expanded={allDanger}
        data-testid="danger-mode-all"
        onClick={() => setAllDanger((v) => !v)}
      >
        {allDanger ? 'Hide its settings while it is off' : `Show its settings (${dangerHidden})`}
      </button>
    ) : null;
  const hintOf = (r: ConfigRow): ReactNode => {
    if (r.path === 'controllers.danger_mode' && dangerToggle) {
      return (
        <>
          {hints?.[r.path]}
          {dangerToggle}
        </>
      );
    }
    if (r.path === 'verification.level' && levelToggle) {
      return (
        <>
          {hints?.[r.path]}
          {levelToggle}
        </>
      );
    }
    const hint = hints?.[r.path] ?? modeHint(r);
    const note = inactiveNote(r);
    return note ? (
      <>
        {note}
        {hint}
      </>
    ) : (
      hint
    );
  };
  const modeHint = (r: ConfigRow): ReactNode => {
    const f = folded.get(r.path);
    if (f) {
      const value = f.value;
      return (
        <AddException folded={f} onAdd={(row) => onEdit(row.path, { kind: 'set', value: structuredClone(value) })} />
      );
    }
    const m = modeOf.get(r.path);
    if (!m) return undefined;
    const value = m.folded.value;
    // A deep-linked mode that follows a staged default has nothing to go back to.
    if (pending.has(m.key) && !pending.has(r.path) && json(m.mode.value) === json(value)) return undefined;
    const useDefault = () => {
      const named = m.mode.row.source === layer;
      // Beside a staged default a mode this layer does not name follows it; else the layer drops its value where the
      // one below is the default already, and names the default's value where it is not.
      if (pending.get(m.key)?.kind === 'set') return stage([[r.path, named ? { kind: 'reset' } : null]]);
      const lower = m.mode.row.overridden.at(-1);
      const drops = named && lower && json(lower.value) === json(value);
      onEdit(r.path, drops ? { kind: 'reset' } : { kind: 'set', value: structuredClone(value) });
    };
    return (
      <>
        {kept(r.path) ? <span data-testid="exception-kept">Stays an exception when you save. </span> : null}
        <button type="button" className="text-[12px] text-blue hover:underline" onClick={useDefault}>
          {`Use the default (${displayValue(r.path, value, uiMode)})`}
        </button>
      </>
    );
  };
  const ctx: SettingContext = {
    valueOf: (path) => {
      const p = pending.get(path);
      const row = allRows.find((r) => r.path === path);
      if (p?.kind === 'set') return p.value;
      if (p?.kind === 'reset') return row?.overridden.at(-1)?.value;
      return row?.value;
    },
  };
  return (
    <ul className="@container divide-y divide-bd" aria-label="Config keys">
      {shown.map((r) => (
        <SettingField
          key={r.path}
          row={r}
          layer={layer}
          edit={editOf(r.path)}
          serverError={pending.has(r.path) ? errors?.get(r.path) : undefined}
          selected={selected === r.path}
          onSelect={() => onSelect(selected === r.path ? null : r.path)}
          onEdit={(edit) => editRow(r.path, edit)}
          onUndo={() => undoRow(r.path)}
          ctx={ctx}
          hint={hintOf(r)}
          {...(dangerHref ? { dangerHref } : {})}
          inheritHref={inheritHref}
          explain={explainInline ? <ExplainPanel row={r} compact /> : undefined}
          saving={saving}
        />
      ))}
    </ul>
  );
}

/** "+ exception for <mode>" under a group's default row (VM-1682): stages the mode with the default value. */
function AddException({ folded, onAdd }: { folded: FoldedDefault; onAdd: (row: ConfigRow) => void }) {
  const plain = usePlain();
  if (folded.hidden.length === 0) return null;
  return (
    <select
      aria-label="Add an exception for a mode"
      className="h-8 rounded-md border border-bd bg-s1 px-2 text-[12px] text-blue max-md:h-11"
      value=""
      onChange={(e) => {
        const m = folded.hidden.find((x) => x.mode === e.target.value);
        if (m) onAdd(m.row);
      }}
    >
      <option value="">+ exception for…</option>
      {folded.hidden.map((m) => (
        <option key={m.mode} value={m.mode}>
          {plain(m.mode).replace(/_/g, ' ')}
        </option>
      ))}
    </select>
  );
}

/** Provenance chain of the selected key: every layer that set it, the winning value in orange. */
export function ExplainPanel({ row, compact = false }: { row: ConfigRow | undefined; compact?: boolean }) {
  const uiMode = useKitMode();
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
                className={`min-w-0 font-mono text-[12px] [overflow-wrap:anywhere] ${last ? 'font-semibold text-ac' : 'text-tx3 line-through'}`}
                title={showValue(c.value)}
              >
                {displayValue(row.path, c.value, uiMode)}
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
  onForce,
  blocked = false,
  saveLabel = 'Save',
}: {
  /** Staged edits are invalid (task VM-282): Save stays disabled, `error` names them. */
  blocked?: boolean;
  count: number;
  saving: boolean;
  error: string | null;
  onDiscard: () => void;
  onSave: () => void;
  /** Offered when the server refused run limits no online node fits (task VM-117): save them anyway. */
  onForce?: (() => void) | undefined;
  /** `Create` for something that does not exist yet (VM-2783). */
  saveLabel?: string;
}) {
  if (count === 0 && !error) return null;
  // Right on the phone tab bar (fixed over #main below 768 px), like the Prompt builder bar (tasks VM-100, VM-407).
  return (
    <div
      data-testid="save-bar"
      className={`${STICKY_SAVE_BAR} flex flex-wrap items-center gap-2 rounded-lg border border-bd bg-s1 px-4 py-2 shadow-lg`}
    >
      <span className="flex-1 text-[13px]">
        {error ? (
          // Announced (VM-2055): a screen reader hears the failed save, not only sees it.
          <span role="alert" className="text-red">
            {error}
          </span>
        ) : (
          <strong className="font-semibold">{`${count} unsaved change${count === 1 ? '' : 's'}`}</strong>
        )}
      </span>
      <Button onClick={onDiscard} disabled={saving}>
        Discard
      </Button>
      {onForce ? (
        <Button kind="danger" onClick={onForce} disabled={saving || blocked || count === 0}>
          Save anyway
        </Button>
      ) : null}
      <Button kind="primary" onClick={onSave} disabled={saving || blocked || count === 0}>
        {saving ? 'Saving…' : saveLabel}
      </Button>
    </div>
  );
}

// ── Section editor (shared by project and global settings) ──────────────────────────────────────────────────────

export interface ConfigEditing {
  pending: Map<string, PendingEdit>;
  /** The settings the owner changed ({@link countChanges}, VM-2983); unset = every pending edit. */
  changes?: number;
  selected: string | null;
  select: (path: string | null) => void;
  edit: (path: string, edit: PendingEdit) => void;
  undo: (path: string) => void;
  discard: () => void;
  submit: () => void;
  /** Set when the last save was refused with `no_node_fits` (task VM-117): repeat it with `?force=1`. */
  submitForce?: (() => void) | undefined;
  saving: boolean;
  error: string | null;
  /** Staged edits the schema refused (task VM-282): saving is blocked while any is left. */
  invalid: boolean;
  /** Server-side errors of the last save by config path (shown on the rows). */
  fieldErrors: ReadonlyMap<string, string>;
}

const NO_FIELD_ERRORS: ReadonlyMap<string, string> = new Map();

function saveError(err: unknown, mode: UiMode): string {
  if (err instanceof ApiError && err.code === 'version_conflict') {
    return 'The config changed meanwhile — reloaded; check your edits and save again.';
  }
  const fields = err instanceof ApiError ? configFieldErrors(err.details) : NO_FIELD_ERRORS;
  if (fields.size === 0) return errorMessage(err);
  // The setting's name and the reason in plain words (VM-2096: "Largest file: at most 24 MB.").
  const [path, message] = [...fields][0]!;
  const more = fields.size > 1 ? ` (+${fields.size - 1} more)` : '';
  return `${configLabel(path, mode)}: ${message.replace(/[.\s]+$/, '')}.${more}`;
}

/**
 * Pending edits of one config layer and their save (one merge patch with If-Match on the document's version).
 * `draftScope` (`global`, `project:<id>`; VM-2073): the edits outlive the page — leaving through a link, Back or a
 * reload keeps them as a draft until Save or Discard (pasted secrets excepted), and closing the tab asks first.
 */
export function useConfigEditing(
  doc: ConfigDocument | undefined,
  patch: (body: Record<string, unknown>, version: number, force?: boolean) => Promise<unknown>,
  draftScope?: 'global' | `project:${string}`,
): ConfigEditing {
  const qc = useQueryClient();
  const uiMode = useKitMode();
  const [staged, setPending] = useState<Map<string, PendingEdit>>(() => draftFromJson(readTabDraft(draftScope)));
  // Lists others write to follow the stored list until the save (VM-2591); everything else is as staged.
  const pending = useMemo(() => rebaseLists(staged, rowsOf(doc)), [staged, doc]);
  const changes = useMemo(
    () => countChanges(pending, rowsOf(doc), draftScope?.startsWith('project:') ? 'project' : 'global'),
    [pending, doc, draftScope],
  );
  useTabDraft(draftScope, draftToJson(staged), staged.size > 0);
  useEffect(
    () => (draftScope ? registerEditor(draftScope, (sent) => setPending((p) => withoutSaved(p, sent))) : undefined),
    [draftScope],
  );
  const [selected, setSelected] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (v: {
      body: Record<string, unknown>;
      version: number;
      force?: boolean;
      sent: ReadonlyMap<string, PendingEdit>;
    }) => patch(v.body, v.version, v.force),
    // The saved edits leave only once the refetched document shows them (VM-650): cleared before, the rows fell back to
    // the old document for a moment (a switch just saved on showed off), and a click then toggled the stale value.
    // Edits made while saving stay pending. The page may be closed by now, or open again with the draft (VM-2647).
    onSuccess: async (_doc, v) => {
      dropSavedDraft(draftScope, v.sent);
      await qc.invalidateQueries({ queryKey: ['config'] });
      if (draftScope) dropSavedEdits(draftScope, v.sent);
      else setPending((p) => withoutSaved(p, v.sent));
    },
    onSettled: () => {
      // A secret pasted into a setting created or rotated a vault secret, and `used_by` changes with the config.
      void qc.invalidateQueries({ queryKey: ['secrets'] });
    },
    onError: () => void qc.invalidateQueries({ queryKey: ['config'] }),
  });
  const invalid = invalidEdits(pending);
  const blocked = invalid.length > 0;
  return {
    pending,
    changes,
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
    submit: () => {
      if (doc && !blocked) save.mutate({ body: buildPatch(pending), version: doc.version, sent: staged });
    },
    submitForce:
      save.error instanceof ApiError && save.error.code === 'no_node_fits' && doc && !blocked
        ? () => save.mutate({ body: buildPatch(pending), version: doc.version, force: true, sent: staged })
        : undefined,
    saving: save.isPending,
    error: invalidEditsMessage(invalid, uiMode) ?? (save.error ? saveError(save.error, uiMode) : null),
    invalid: blocked,
    fieldErrors: save.error instanceof ApiError ? configFieldErrors(save.error.details) : NO_FIELD_ERRORS,
  };
}

/** A config section: one card over the full width with a row per key; its label opens Explain under the row. */
export function ConfigSectionPanel({
  title,
  rows,
  allRows,
  layer,
  editing,
}: {
  title: string;
  rows: readonly ConfigRow[];
  allRows: readonly ConfigRow[];
  layer: 'global' | 'project';
  editing: ConfigEditing;
}) {
  return (
    <Card>
      <CardHeader title={title} />
      <ConfigTable
        rows={rows}
        allRows={allRows}
        layer={layer}
        pending={editing.pending}
        selected={editing.selected}
        onSelect={editing.select}
        onEdit={editing.edit}
        onUndo={editing.undo}
        errors={editing.fieldErrors}
        saving={editing.saving}
        explainInline
      />
    </Card>
  );
}

/** The sticky Save bar of a `ConfigEditing`. */
export function ConfigSaveBar({ editing }: { editing: ConfigEditing }) {
  return (
    <SaveBar
      count={editing.changes ?? editing.pending.size}
      saving={editing.saving}
      error={editing.error}
      onDiscard={editing.discard}
      onSave={editing.submit}
      onForce={editing.submitForce}
      blocked={editing.invalid}
    />
  );
}
