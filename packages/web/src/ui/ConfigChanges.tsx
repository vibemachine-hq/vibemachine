/**
 * Settings › Recent changes (VM-1751): who changed which key of this layer and when, with a Revert per change, as a
 * panel and as a line under each changed field. A revert is an ordinary config PATCH of that one key (If-Match on the
 * document's version), so it keeps the rights of an edit: owner-only keys stay owner-only.
 */
import { OnDemand, plainSetting, useKitMode } from './simple.js';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  capability,
  DEFAULT_CONFIG,
  PERMISSION_ROLES,
  settingMeta,
  type ConfigDocument,
  type HistoryEntry,
  type PermissionRole,
  type UiMode,
} from '@vibem/shared';
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../lib/api.js';
import { Button, Dialog } from '../pages/controls.js';
import { displayValue, keyLabel } from './config.js';
import {
  changedBy,
  changeOf,
  configChanges,
  historyRef,
  isLatest,
  isOwnerOnly,
  revertChange,
  type ConfigChange,
  type ConfigChangeScope,
} from './configChangesModel.js';
import { ago, fullTime } from './format.js';
import { Card, CardHeader, ErrorLine, Pill } from './kit.js';

export interface ConfigChanges {
  changes: readonly ConfigChange[];
  /** Sets a change's key back to its value before. */
  revert: (change: ConfigChange) => Promise<unknown>;
  /** The History & undo page of this layer. */
  historyHref: string;
  loading: boolean;
  error: unknown;
}

const ChangesContext = createContext<ConfigChanges | null>(null);

/** The changes of a layer and their revert (`patch` = the layer's config PATCH with If-Match). */
export function useConfigChanges(
  scope: ConfigChangeScope,
  doc: ConfigDocument | undefined,
  patch: (body: Record<string, unknown>, version: number) => Promise<unknown>,
  historyHref: string,
): ConfigChanges {
  const qc = useQueryClient();
  const { entity, id } = historyRef(scope);
  const history = useQuery({
    // Also the prefix of History & undo's versions (`versionsKey`): a save refreshes both.
    queryKey: ['history', entity, id],
    queryFn: async () => (await api.ops.listHistory({ query: { entity, id, limit: 100 } })).items as HistoryEntry[],
  });
  // Any save of the layer (the Save bar, another tab, a controller) moves its version: list the new change too.
  const seen = useRef(doc?.version);
  useEffect(() => {
    if (doc?.version === undefined || seen.current === doc.version) return;
    const first = seen.current === undefined;
    seen.current = doc.version;
    if (!first) void qc.invalidateQueries({ queryKey: ['history', entity, id] });
  }, [doc?.version, qc, entity, id]);
  const revert = useMutation({
    mutationFn: (change: ConfigChange) => revertChange(change, doc?.version, patch),
    onSettled: async () => {
      await qc.invalidateQueries({ queryKey: ['config'] });
      await qc.invalidateQueries({ queryKey: ['history', entity, id] });
    },
  });
  return {
    changes: history.data ? configChanges(history.data) : [],
    revert: (change) => revert.mutateAsync(change),
    historyHref,
    loading: history.isLoading,
    error: history.error,
  };
}

export function ConfigChangesProvider({ value, children }: { value: ConfigChanges; children: ReactNode }) {
  return <ChangesContext.Provider value={value}>{children}</ChangesContext.Provider>;
}

/** A key's label: its setting's label, else the words of its path. */
function labelOf(path: string, mode: UiMode): string {
  const meta = settingMeta(path);
  return meta ? plainSetting(path, meta, mode).label : keyLabel(path);
}

/**
 * A value in history. One wording for a key without a value (VM-2075): missing from this layer and `null` both read
 * `not set in this layer`, unless the key gives `null` a meaning of its own (`node max (auto)`, not a plain `not set`).
 */
export function valueText(path: string, v: unknown, mode: UiMode = 'expert'): string {
  const nullLabel = settingMeta(path)?.nullLabel;
  const unset = v === undefined || (v === null && (!nullLabel || nullLabel === 'not set'));
  return unset ? 'not set in this layer' : displayValue(path, v, mode);
}

/** The shipped value of `permissions.<role>.<group>.<action>` (VM-2075: the capability catalogue, not `DEFAULT_CONFIG`). */
function permissionDefault(path: string): string | null {
  const [root, role, group, action, ...rest] = path.split('.');
  if (root !== 'permissions' || !PERMISSION_ROLES.includes(role as PermissionRole) || rest.length) return null;
  const cap = group && action ? capability(`${group}.${action}`) : undefined;
  return cap ? cap.defaults[role as PermissionRole] : null;
}

/** Default value for a config path, used to explain what a global revert inherits when no override exists. */
export function defaultValueText(path: string, mode: UiMode = 'expert'): string {
  const permission = permissionDefault(path);
  if (permission) return `${permission} (default)`;
  let value: unknown = DEFAULT_CONFIG;
  for (const part of path.split('.')) {
    if (!value || typeof value !== 'object' || !(part in value)) return 'the default';
    value = (value as Record<string, unknown>)[part];
  }
  return `${displayValue(path, value, mode)} (default)`;
}

/** Values longer than this are cut in the panel; the full value is the tooltip (long prompts, lists). */
const CLIP = 160;

function ClippedValue({ path, value, className }: { path: string; value: unknown; className: string }) {
  const text = valueText(path, value, useKitMode());
  const long = text.length > CLIP;
  return (
    <span className={className} title={long ? text : undefined}>
      {long ? `${text.slice(0, CLIP)}…` : text}
    </span>
  );
}

/** Confirms and runs a revert; the master's refusal (an owner-only key, a stale version) shows in the dialog. */
function RevertDialog({
  change,
  revert,
  onClose,
}: {
  change: ConfigChange;
  revert: ConfigChanges['revert'];
  onClose: () => void;
}) {
  const mode = useKitMode();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      await revert(change);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      title={`Revert ${labelOf(change.path, mode)}?`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={busy} onClick={() => void run()}>
            {busy ? 'Reverting…' : 'Revert'}
          </Button>
        </>
      }
    >
      <p className="font-mono text-[12px] break-all text-tx3">{change.path}</p>
      <p className="mt-2">
        {change.before === undefined
          ? `Removes the value from this layer; it inherits ${defaultValueText(change.path, mode)} again (now ${valueText(change.path, change.after, mode)}).`
          : `Sets it back to ${valueText(change.path, change.before, mode)} (now ${valueText(change.path, change.after, mode)}).`}{' '}
        The revert is saved as a new version; nothing is lost.
      </p>
      {error ? <ErrorLine className="mt-2 text-[12px]">{error}</ErrorLine> : null}
    </Dialog>
  );
}

/**
 * "Changed 2 h ago by owner · Revert" under a setting changed in this layer (nothing outside a provider). Beside a
 * row's Reset (`hasReset`) a revert that would only take the value out of the layer is left out: Reset does that
 * (VM-2814).
 */
export function FieldChangeLine({ path, hasReset = false }: { path: string; hasReset?: boolean }) {
  const ctx = useContext(ChangesContext);
  const mode = useKitMode();
  const [confirm, setConfirm] = useState(false);
  const change = ctx ? changeOf(ctx.changes, path) : undefined;
  if (!ctx || !change) return null;
  return (
    <>
      <p className="flex flex-wrap items-center gap-x-2 text-[12px] text-tx3" data-testid="field-change">
        <span title={fullTime(change.at)}>{`Changed ${ago(change.at)} by ${changedBy(change.actor)}`}</span>
        {change.reason ? <span>{change.reason}</span> : null}
        {isLatest(ctx.changes, change) && !(hasReset && change.before === undefined) ? (
          <button
            type="button"
            className="text-blue hover:underline max-md:min-h-11"
            aria-label={`Revert ${labelOf(change.path, mode)}`}
            onClick={() => setConfirm(true)}
          >
            Revert
          </button>
        ) : null}
      </p>
      {confirm ? <RevertDialog change={change} revert={ctx.revert} onClose={() => setConfirm(false)} /> : null}
    </>
  );
}

const PAGE = 10;

/** The layer's recent changes, newest first, with a Revert on each key's newest change. */
export function RecentChangesPanel() {
  const ctx = useContext(ChangesContext);
  const [shown, setShown] = useState(PAGE);
  const [confirm, setConfirm] = useState<ConfigChange | null>(null);
  // Simple mode (VM-2206): a change log is on demand, folded under its title.
  const mode = useKitMode();
  const plain = mode === 'simple';
  if (!ctx) return null;
  const { changes } = ctx;
  const panel = (
    <Card>
      <CardHeader
        title="Recent changes"
        right={
          <Link to={ctx.historyHref} className="text-[12px] text-blue hover:underline">
            History &amp; undo
          </Link>
        }
      />
      {ctx.error ? (
        <ErrorLine className="px-4 py-3 text-[13px]">{errorMessage(ctx.error)}</ErrorLine>
      ) : ctx.loading ? (
        <p className="px-4 py-3 text-[13px] text-tx3">Loading…</p>
      ) : changes.length === 0 ? (
        <p className="px-4 py-3 text-[13px] text-tx3">No changes recorded yet.</p>
      ) : (
        <ul className="divide-y divide-bd" aria-label="Recent changes">
          {changes.slice(0, shown).map((c) => (
            <li
              key={`${c.version}-${c.path}`}
              className="flex min-w-0 items-start gap-3 px-4 py-2 max-md:flex-col max-md:gap-1"
            >
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex flex-wrap items-center gap-2 text-[13px] text-tx">
                  {labelOf(c.path, mode)}
                  {isOwnerOnly(c.path) ? <Pill tone="tx3">owner-only</Pill> : null}
                </span>
                <span className="font-mono text-[11px] break-all text-tx3">{c.path}</span>
                <span className="min-w-0 font-mono text-[12px] break-all">
                  <ClippedValue path={c.path} value={c.before} className="text-tx3 line-through" />
                  <span className="text-tx3">{' → '}</span>
                  <ClippedValue path={c.path} value={c.after} className="text-tx" />
                </span>
                {c.reason ? <span className="text-[12px] text-tx2">{c.reason}</span> : null}
              </div>
              <div className="flex shrink-0 items-center gap-3 text-[12px] text-tx3">
                <span title={fullTime(c.at)}>{`${changedBy(c.actor)} · ${ago(c.at)}`}</span>
                {isLatest(changes, c) ? (
                  <Button label={`Revert ${labelOf(c.path, mode)}`} onClick={() => setConfirm(c)}>
                    Revert
                  </Button>
                ) : (
                  <span title="Changed again later: revert the newer change">superseded</span>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {changes.length > shown ? (
        <div className="border-t border-bd px-4 py-2">
          <button
            type="button"
            className="text-[12px] text-blue hover:underline"
            onClick={() => setShown((n) => n + PAGE)}
          >
            {`Show more (${changes.length - shown})`}
          </button>
        </div>
      ) : null}
      {confirm ? <RevertDialog change={confirm} revert={ctx.revert} onClose={() => setConfirm(null)} /> : null}
    </Card>
  );
  return plain ? <OnDemand label="Recent changes">{panel}</OnDemand> : panel;
}
