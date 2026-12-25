/**
 * Node settings (tasks VM-134, VM-363): every resource, runtime, scheduling and maintenance knob of a node from the
 * shared catalog (`NODE_SETTINGS`), regrouped by meaning (VM-220 design, artboard 05-settings): Capacity & reserve,
 * Per-run limits, Concurrency, Placement, Runtime & isolation, Disk & cleanup, Health & thermal, Maintenance, then
 * Mounts & env. One section at a time, chosen in the menu (`?section=`); a search goes over all of them (VM-2787). A row
 * is one line: name, field, unit. An empty field shows the default in force as its placeholder; what the owner set says
 * `set here` with Reset. The `?` of a row holds its description, default, range, key and what it applies to.
 * Edits are staged: changed rows turn orange and a save bar names them (of every section), Save sends one
 * `PATCH /nodes/:id` `settings` (If-Match). Lists keep a dialog; labels, taints and work windows are edited inline as
 * tags. "Reset section" sends null for every key of the section the owner set. Node settings are a ceiling: project
 * values above them are capped for this node's runs, with a note on the run.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  formatNodeSetting,
  NODE_SETTINGS,
  nodeSettingDefaultText,
  nodeSettingIssue,
  type Node,
  type NodePatch,
  type NodeSettingMeta,
} from '@vibem/shared';
import { CircleHelp, Pencil, Search } from 'lucide-react';
import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { ApiError, api } from '../lib/api.js';
import { SettingsSubNav } from '../ui/ConfigEditor.js';
import { Card, CardHeader, ErrorLine } from '../ui/kit.js';
import { useCatalogText, useErrorText } from '../ui/simple.js';
import { Button, Dialog, TagListEditor, Toggle } from './controls.js';
import { NodeMountsPanel } from './NodeMountsPanel.js';
import { STICKY_SAVE_BAR } from '../ui/phoneBars.js';
import { useLiveSearchParams } from '../ui/searchParams.js';
import { draftsOf, useNodeDrafts } from './node-drafts.js';
import { INPUT as FORM_INPUT } from '../ui/fields.js';

/** The sections of the Settings tab (VM-220), in order; Mounts & env (VM-135) has its own lists. */
export const NODE_SETTING_SECTIONS = [
  { key: 'capacity', label: 'Capacity & reserve' },
  { key: 'per_run', label: 'Per-run limits' },
  { key: 'concurrency', label: 'Concurrency' },
  { key: 'placement', label: 'Placement' },
  { key: 'runtime', label: 'Runtime & isolation' },
  { key: 'disk', label: 'Disk & cleanup' },
  { key: 'health', label: 'Health & thermal' },
  { key: 'maintenance', label: 'Maintenance' },
  { key: 'mounts', label: 'Mounts & env' },
] as const;
export type NodeSettingSection = (typeof NODE_SETTING_SECTIONS)[number]['key'];

/** The section a catalog key belongs to. */
export function nodeSettingSection(key: string): Exclude<NodeSettingSection, 'mounts'> {
  if (key.startsWith('reserve.') || key.startsWith('allocatable.')) return 'capacity';
  if (key.startsWith('per_run_max.') || key.startsWith('per_run_default.') || key.startsWith('runs.')) return 'per_run';
  if (key === 'max_runs' || key.startsWith('max_runs_per_mode.')) return 'concurrency';
  if (['labels', 'taints', 'work_windows', 'status', 'preferred_projects'].includes(key)) return 'placement';
  if (key.startsWith('runtime.')) return 'runtime';
  if (key.startsWith('disk.') || key === 'maintenance.prune_window') return 'disk';
  if (key === 'min_free_ram_mb' || key === 'max_temp_c' || key === 'thermal_policy') return 'health';
  return 'maintenance';
}

/** Whether a search query matches a knob (label, key or description, case-insensitive). */
export function settingMatches(meta: Pick<NodeSettingMeta, 'label' | 'key' | 'description'>, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return `${meta.label}\n${meta.key}\n${meta.description}`.toLowerCase().includes(q);
}

/** Knobs edited in the row (staged for the save bar); the rest keep their dialog or tags. */
const INLINE = new Set(['number', 'int', 'string', 'boolean', 'enum']);
const TAGS = new Set(['labels', 'taints', 'work_windows']);

const CAPACITY_DEFAULTS: Record<string, number> = Object.fromEntries(
  NODE_SETTINGS.filter((m) => m.storage === 'capacity').map((m) => [m.key, m.default as number]),
);

/** Whether the owner set this knob (else it shows its default). */
export function isSettingSet(
  node: Pick<Node, 'settings' | 'resources' | 'capacity' | 'labels' | 'taints' | 'work_windows' | 'status'>,
  meta: NodeSettingMeta,
): boolean {
  const [section, k] = meta.key.split('.') as [string, string];
  switch (meta.storage) {
    case 'settings':
      return node.settings?.[meta.key] !== undefined;
    case 'resource': {
      const s = section === 'per_run_max' ? 'limits_per_run_max' : (section as 'reserve' | 'allocatable');
      return (node.resources[s] as Record<string, unknown> | undefined)?.[k] !== undefined;
    }
    case 'capacity':
      return node.capacity[meta.key as 'max_runs'] !== CAPACITY_DEFAULTS[meta.key];
    default:
      if (meta.key === 'labels') return Object.keys(node.labels).length > 0;
      if (meta.key === 'status') return node.status !== 'ready';
      return node[meta.key as 'taints' | 'work_windows'].length > 0;
  }
}

/** A field's text for a value (lists one per line). */
export function settingText(meta: NodeSettingMeta, value: unknown): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.join('\n');
  return String(value);
}

/**
 * Problems of a list setting the owner edited, judged on the items they added (task VM-342): items already in the
 * stored value are left to the server, so a value this page's option list or pattern does not know (a newer master,
 * e.g. a run mode added after the page loaded) never blocks a save. The item count is checked only when it grew.
 */
export function editedListIssue(meta: NodeSettingMeta, list: readonly string[], original: unknown): string | null {
  const before = Array.isArray(original) ? (original as unknown[]) : [];
  const added = list.filter((v) => !before.includes(v));
  if (meta.maxItems !== undefined && list.length > meta.maxItems && list.length > before.length) {
    return `${meta.key} takes at most ${meta.maxItems} items`;
  }
  return nodeSettingIssue(meta.key, added);
}

/** Items of a stored list value that the page's option list does not know (shown as "unknown to this page"). */
export function unknownOptions(meta: NodeSettingMeta, value: unknown): string[] {
  if (!meta.options || !Array.isArray(value)) return [];
  return (value as unknown[]).filter((v): v is string => typeof v === 'string' && !meta.options!.includes(v));
}

/**
 * The value a field's text means for a key, or an error. An empty number or text is null, back to the default
 * (VM-2787), as is a null `text` (Reset, also of a switch or choice); `enum_list` values come from the checkboxes, booleans and enums from their controls. `original`
 * (the stored value) limits list checks to the items the owner added (see editedListIssue).
 */
export function parseSettingInput(
  meta: NodeSettingMeta,
  text: string | null,
  original?: unknown,
): { value: unknown } | { error: string } {
  if (text === null) return { value: null };
  const t = text.trim();
  let value: unknown;
  switch (meta.type) {
    case 'number':
    case 'int':
      if (t === '') {
        value = null;
      } else {
        value = Number(t);
        if (!Number.isFinite(value)) return { error: `${t} is not a number.` };
      }
      break;
    case 'string':
      value = t === '' ? null : t;
      break;
    case 'string_list':
      value = t
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean);
      break;
    case 'boolean':
      value = t === 'true';
      break;
    default:
      value = t;
  }
  const problem =
    meta.type === 'string_list' && Array.isArray(value)
      ? editedListIssue(meta, value as string[], original)
      : nodeSettingIssue(meta.key, value);
  return problem ? { error: problem } : { value };
}

/** The text a row's control starts from; numbers and texts the owner did not set start empty (VM-2787). */
function initialText(n: Node, m: NodeSettingMeta): string {
  const current = n.effective_settings?.[m.key];
  if (m.type === 'boolean' || m.type === 'enum') return String(current ?? m.default);
  return isSettingSet(n, m) ? settingText(m, current) : '';
}

/** What an empty field shows: the number in force (`806`, measured or built in), else the default's name (`no limit`). */
export function settingPlaceholder(n: Node, m: NodeSettingMeta): string {
  const inForce = isSettingSet(n, m) ? m.default : n.effective_settings?.[m.key];
  if (typeof inForce === 'number') return String(Math.round(inForce * 100) / 100);
  if (typeof inForce === 'string' && inForce) return inForce;
  return m.defaultText && m.defaultText.length <= 20 ? m.defaultText : m.defaultText ? 'default' : 'none';
}

/** The section of `?section=`, the first one when it names none. */
export function settingSectionOf(param: string | null): NodeSettingSection {
  return NODE_SETTING_SECTIONS.find((s) => s.key === param)?.key ?? 'capacity';
}

/** Where to cordon or drain: only the header buttons the page has (VM-350 audit). */
export function cordonHint(actions: { cordon: boolean; drain: boolean }): string {
  if (actions.cordon && actions.drain) return 'Cordon and Drain are in the header.';
  if (actions.cordon) return 'Cordon is in the header.';
  return 'It cannot be changed here.';
}

/**
 * True when a refused save was about nothing but `keys` (VM-2607): the rows, the dialogs and Reset section share one
 * save, and a dialog shows only the error of its own settings.
 */
export function refusedOnly(failed: NodePatch | undefined, keys: readonly string[]): boolean {
  const sent = Object.keys(failed?.settings ?? {});
  return sent.length > 0 && sent.every((k) => keys.includes(k));
}

export function NodeSettingsCard({
  node: n,
  actions = { cordon: false, drain: false },
}: {
  node: Node;
  /** Which node actions the page header offers (the Cordon / drain row says where to find them). */
  actions?: { cordon: boolean; drain: boolean };
}) {
  const errorText = useErrorText();
  const words = useCatalogText();
  const qc = useQueryClient();
  const [query, setQuery] = useState('');
  const [params, setParams] = useLiveSearchParams();
  const active = settingSectionOf(params.get('section'));
  const [editing, setEditing] = useState<NodeSettingMeta | null>(null);
  const [resetting, setResetting] = useState<NodeSettingSection | null>(null);
  /** Staged row edits: key → the control's text, null = back to the default. */
  const [drafts, setDrafts, savedDrafts] = useNodeDrafts(n.id);
  const patch = useMutation({
    mutationFn: (body: NodePatch) =>
      api.ops.patchNode({ params: { id: n.id }, body }, { ifVersion: n.version }) as Promise<Node>,
    onMutate: (body) => draftsOf(drafts, Object.keys(body.settings ?? {})),
    onSuccess: (updated, _body, sent) => {
      savedDrafts(sent);
      qc.setQueryData(['nodes', 'detail', n.id], updated);
      void qc.invalidateQueries({ queryKey: ['nodes'] });
    },
    onError: () => void qc.invalidateQueries({ queryKey: ['nodes'] }),
  });
  const sections = useMemo(
    () =>
      NODE_SETTING_SECTIONS.map((s) => ({
        ...s,
        rows: s.key === 'mounts' ? [] : NODE_SETTINGS.filter((m) => nodeSettingSection(m.key) === s.key),
      })),
    [],
  );
  const searching = query.trim() !== '';
  const found = sections
    .map((s) => ({ ...s, rows: s.rows.filter((m) => settingMatches(m, query)) }))
    .filter((s) =>
      s.key === 'mounts'
        ? settingMatches({ label: s.label, key: 'mounts env', description: 'mount env variable' }, query)
        : s.rows.length > 0,
    );
  const shown = searching ? found : sections.filter((s) => s.key === active);
  const changed = NODE_SETTINGS.filter((m) => drafts[m.key] !== undefined);
  const parsed = changed.map((m) => ({ meta: m, result: parseSettingInput(m, drafts[m.key]!) }));
  const invalid = parsed.some((p) => 'error' in p.result);
  const applies = [...new Set(changed.map((m) => m.applies))];
  const setDraft = (m: NodeSettingMeta, text: string | null) =>
    setDrafts((d) => {
      const next = { ...d };
      if (text === initialText(n, m)) delete next[m.key];
      else next[m.key] = text;
      return next;
    });
  const saveDrafts = () => {
    if (invalid || changed.length === 0) return;
    const settings = Object.fromEntries(parsed.map((p) => [p.meta.key, (p.result as { value: unknown }).value]));
    patch.mutate({ settings });
  };
  // Choosing a section ends the search; each choice is a page of its own for Back, like the global Settings.
  const choose = (key: NodeSettingSection) => {
    setQuery('');
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set('section', key);
      return next;
    });
  };
  const stagedIn = (key: NodeSettingSection) => changed.some((m) => nodeSettingSection(m.key) === key);
  const resetKeys = (key: NodeSettingSection) =>
    sections.find((s) => s.key === key)!.rows.filter((m) => m.type !== 'status' && isSettingSet(n, m));
  const errorAbout = (keys: readonly string[]) =>
    patch.error && refusedOnly(patch.variables, keys) ? patch.error : null;
  // A dialog opens without the error of its last try, and takes its error along when it closes (VM-2607).
  const forget = (keys: readonly string[]) => {
    if (errorAbout(keys)) patch.reset();
  };
  const edit = (m: NodeSettingMeta) => {
    forget([m.key]);
    setEditing(m);
  };
  const sectionKeys = (key: NodeSettingSection) => sections.find((s) => s.key === key)!.rows.map((m) => m.key);
  const askReset = (key: NodeSettingSection) => {
    forget(sectionKeys(key));
    setResetting(key);
  };
  const closeReset = () => {
    if (resetting) forget(sectionKeys(resetting));
    setResetting(null);
  };
  const resetError = resetting ? errorAbout(sectionKeys(resetting)) : null;
  const conflict =
    patch.error instanceof ApiError && patch.error.code === 'version_conflict'
      ? words('The node changed meanwhile — reloaded, try again.')
      : patch.error
        ? errorText(patch.error)
        : null;
  return (
    <div className="flex min-w-0 gap-5 max-md:flex-col max-md:gap-3" data-testid="node-settings">
      <div className="shrink-0 md:sticky md:top-2 md:self-start max-md:min-w-0">
        <SettingsSubNav
          items={(searching ? found : sections).map((s) => ({
            key: s.key,
            label: s.label,
            badge:
              s.key === 'mounts' ? undefined : (
                <span
                  className={`font-mono text-[11px] ${stagedIn(s.key) ? 'font-semibold text-ac' : 'text-tx3'}`}
                  title={stagedIn(s.key) ? 'Has unsaved changes' : undefined}
                >
                  {s.rows.length}
                </span>
              ),
          }))}
          value={active}
          onChange={choose}
        />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-4">
        <label className="relative block">
          <Search
            size={15}
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-tx3"
          />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Find a setting"
            placeholder="Find a setting (name, key or description)…"
            className="h-9 w-full rounded-md border border-bd bg-s1 pr-2.5 pl-8 text-[13px] text-tx placeholder:text-tx3 hover:border-tx3 max-md:h-11"
          />
        </label>
        <p className="-mt-2 text-[12px] text-tx3">
          {words(
            'A ceiling for this node’s runs: projects ask, the node caps. An empty field uses the default it shows.',
          )}
        </p>
        {conflict && !editing && changed.length === 0 ? (
          <ErrorLine className="text-[12px]">{conflict}</ErrorLine>
        ) : null}
        {shown.length === 0 ? (
          <p className="rounded-lg border border-bd bg-s1 px-4 py-3 text-[13px] text-tx3">
            No setting matches “{query.trim()}”.
          </p>
        ) : null}
        {shown.map((s) =>
          s.key === 'mounts' ? (
            <section key={s.key} id={`node-settings-${s.key}`} aria-label={s.label}>
              <Card>
                <CardHeader title={s.label} />
                <NodeMountsPanel node={n} />
              </Card>
            </section>
          ) : (
            <section key={s.key} id={`node-settings-${s.key}`} aria-label={s.label}>
              <Card>
                <CardHeader
                  title={
                    <span className="inline-flex items-center gap-2">
                      {s.label}
                      <span className="font-mono text-[11px] font-normal text-tx3">{s.rows.length}</span>
                    </span>
                  }
                  right={
                    resetKeys(s.key).length > 0 ? (
                      <button
                        type="button"
                        className="text-[12px] text-blue hover:underline"
                        onClick={() => askReset(s.key)}
                      >
                        Reset section
                      </button>
                    ) : null
                  }
                />
                <ul className="@container divide-y divide-bd">
                  {s.rows.map((m) => (
                    <SettingRow
                      key={m.key}
                      node={n}
                      meta={m}
                      draft={drafts[m.key]}
                      busy={patch.isPending}
                      cordonHint={cordonHint(actions)}
                      onDraft={(text) => setDraft(m, text)}
                      onEdit={() => edit(m)}
                      onSave={(body) => patch.mutate(body)}
                    />
                  ))}
                </ul>
              </Card>
            </section>
          ),
        )}
        {changed.length > 0 ? (
          <div
            role="region"
            aria-label="Unsaved changes"
            data-testid="save-bar"
            className={`${STICKY_SAVE_BAR} flex flex-wrap items-center gap-2 rounded-lg border border-bd bg-s1 px-4 py-2 shadow-lg`}
          >
            <span className="min-w-0 flex-1 text-[13px] text-tx2 max-md:basis-full max-md:text-[12px]">
              <b className="text-ac">{`${changed.length} change${changed.length === 1 ? '' : 's'}`}</b>
              {` · ${changed.map((m) => m.label).join(', ')} · ${invalid ? 'fix the marked values first' : `apply to ${applies.join(', ')}`}`}
              {conflict ? <span className="block text-red">{conflict}</span> : null}
            </span>
            <Button onClick={() => setDrafts({})} disabled={patch.isPending}>
              Discard
            </Button>
            <Button kind="primary" onClick={saveDrafts} disabled={patch.isPending || invalid}>
              {patch.isPending ? 'Saving…' : `Save ${changed.length} change${changed.length === 1 ? '' : 's'}`}
            </Button>
          </div>
        ) : null}
      </div>
      {editing ? (
        <SettingDialog
          node={n}
          meta={editing}
          onClose={() => {
            forget([editing.key]);
            setEditing(null);
          }}
          save={(value) =>
            patch
              .mutateAsync({ settings: { [editing.key]: value } })
              // Another setting's dialog, opened meanwhile, stays open.
              .then(() => setEditing((open) => (open?.key === editing.key ? null : open)))
          }
          error={errorAbout([editing.key])}
          busy={patch.isPending}
        />
      ) : null}
      {resetting ? (
        <Dialog
          title={`Reset ${NODE_SETTING_SECTIONS.find((s) => s.key === resetting)!.label}?`}
          onClose={closeReset}
          actions={
            <>
              <Button onClick={closeReset}>Cancel</Button>
              <Button
                kind="primary"
                disabled={patch.isPending}
                onClick={() => {
                  const keys = resetKeys(resetting);
                  patch.mutate(
                    { settings: Object.fromEntries(keys.map((m) => [m.key, null])) },
                    {
                      onSuccess: () => {
                        setDrafts((d) =>
                          Object.fromEntries(Object.entries(d).filter(([k]) => nodeSettingSection(k) !== resetting)),
                        );
                        setResetting(null);
                      },
                    },
                  );
                }}
              >
                Reset to defaults
              </Button>
            </>
          }
        >
          <p>These return to their defaults:</p>
          <ul className="mt-1.5 flex flex-col gap-0.5">
            {resetKeys(resetting).map((m) => (
              <li key={m.key}>
                {m.label} <code className="text-[11px] text-tx3">{m.key}</code> →{' '}
                <span className="font-mono text-tx">{nodeSettingDefaultText(m)}</span>
              </li>
            ))}
          </ul>
          {resetError ? <ErrorLine className="mt-2">{errorText(resetError)}</ErrorLine> : null}
        </Dialog>
      ) : null}
    </div>
  );
}

const ROW_INPUT =
  'h-8 w-full min-w-0 rounded-md border bg-s1 px-2 font-mono text-[13px] text-tx placeholder:text-tx3 hover:border-tx3 max-md:h-11';

function SettingRow({
  node: n,
  meta: m,
  draft,
  busy,
  cordonHint: hint,
  onDraft,
  onEdit,
  onSave,
}: {
  node: Node;
  meta: NodeSettingMeta;
  /** Undefined = nothing staged; null = back to the default. */
  draft: string | null | undefined;
  busy: boolean;
  cordonHint: string;
  onDraft: (text: string | null) => void;
  onEdit: () => void;
  onSave: (body: NodePatch) => void;
}) {
  const [help, setHelp] = useState(false);
  const value = n.effective_settings?.[m.key];
  const changed = draft !== undefined;
  const result = changed ? parseSettingInput(m, draft) : null;
  const problem = result && 'error' in result ? result.error : null;
  const inline = INLINE.has(m.type);
  const set = m.type !== 'status' && isSettingSet(n, m);
  const shownValue = formatNodeSetting(m, value);
  const tags = TAGS.has(m.key);
  const name = (
    <div className={`min-w-0 flex-1 leading-5 ${tags ? '' : 'basis-44'}`}>
      <span className="text-[13px] font-[600] text-tx">{m.label}</span>
      <button
        type="button"
        aria-label={`Help: ${m.label}`}
        aria-expanded={help}
        onClick={() => setHelp((h) => !h)}
        className={`ml-1 inline-flex size-5 shrink-0 items-center justify-center rounded align-middle hover:text-tx max-md:size-7 ${help ? 'text-tx' : 'text-tx3'}`}
      >
        <CircleHelp size={13} aria-hidden="true" />
      </button>
    </div>
  );
  // Only what is not the default says so (VM-2787); a staged row says what it replaces.
  const state = changed ? (
    <>
      <StateBadge tone="ac">changed</StateBadge>
      <span className="min-w-0 truncate font-mono text-[12px] text-tx3" title={`was ${shownValue}`}>
        {`was ${shownValue}`}
      </span>
    </>
  ) : set ? (
    <>
      <StateBadge tone="blue">set here</StateBadge>
      {inline ? (
        <button
          type="button"
          aria-label={`Reset ${m.label} to the default`}
          title={`Default: ${nodeSettingDefaultText(m)}`}
          disabled={busy}
          onClick={() => onDraft(null)}
          className="text-[12px] text-blue hover:underline max-md:min-h-11"
        >
          Reset
        </button>
      ) : null}
    </>
  ) : null;
  const status = state ? <div className="flex min-w-0 items-center gap-2 @max-2xl:basis-full">{state}</div> : null;
  const details = help ? (
    <div className="col-span-full flex basis-full flex-col gap-0.5 text-[12px] text-tx2">
      <p className="max-w-[72ch]">{m.description}</p>
      <p className="text-tx3">
        {`Default: ${nodeSettingDefaultText(m)}`}
        {rangeText(m) ? ` · range ${rangeText(m)}` : ''}
        {m.patternHint ? ` · ${m.patternHint}` : ''}
        {` · applies to ${m.applies}`}
      </p>
      <code className="text-[11px] break-all text-tx3">{m.key}</code>
    </div>
  ) : null;
  const tint = changed
    ? { boxShadow: 'inset 3px 0 0 var(--ac)', background: 'color-mix(in srgb, var(--ac) 6%, transparent)' }
    : undefined;
  if (tags) {
    const items =
      m.key === 'labels'
        ? Object.entries(n.labels).map(([k, v]) => `${k}=${v}`)
        : m.key === 'taints'
          ? n.taints
          : n.work_windows;
    return (
      <li className="flex min-w-0 flex-col gap-1.5 px-4 py-2" data-key={m.key}>
        <div className="flex min-w-0 items-center gap-3">
          {name}
          {status}
        </div>
        {details}
        <TagListEditor
          label={`Add ${m.label.toLowerCase().replace(/s$/, '')}`}
          taint={m.key === 'taints'}
          items={items}
          placeholder={m.patternHint ?? (m.key === 'labels' ? 'e.g. gpu=nvidia' : '')}
          validate={(v, list) => {
            if (list.includes(v)) return 'already there';
            if (m.key === 'labels') return /^[^=\s]+=[^\s]*$/.test(v) ? null : 'expected key=value';
            return nodeSettingIssue(m.key, [v]);
          }}
          busy={busy}
          onSave={(list) =>
            onSave(
              m.key === 'labels'
                ? {
                    labels: Object.fromEntries(
                      list.map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
                    ),
                  }
                : { settings: { [m.key]: list } },
            )
          }
        />
        {m.key === 'work_windows' && n.work_windows.length === 0 ? (
          <p className="text-[12px] text-tx3">No windows: available any time.</p>
        ) : null}
      </li>
    );
  }
  let control: ReactNode;
  if (m.type === 'status') {
    control = (
      <p className="text-[12px] text-tx3">
        <span className="font-mono text-tx2">{formatNodeSetting(m, value ?? n.status)}</span> · {hint}
      </p>
    );
  } else if (inline) {
    // Reset: a number or text empties, a switch or choice shows its default.
    const text = draft === null ? (m.type === 'boolean' || m.type === 'enum' ? String(m.default) : '') : draft;
    const shown = text ?? initialText(n, m);
    const border = problem ? 'border-red' : changed ? 'border-ac' : 'border-bd';
    control =
      m.type === 'boolean' ? (
        <Toggle on={shown === 'true'} label={m.label} disabled={busy} onChange={(on) => onDraft(String(on))} />
      ) : m.type === 'enum' ? (
        <select
          aria-label={m.label}
          value={shown}
          disabled={busy}
          onChange={(e) => onDraft(e.target.value)}
          className={`${ROW_INPUT} ${border}`}
        >
          {m.options!.map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </select>
      ) : (
        <>
          <input
            aria-label={m.label}
            value={shown}
            disabled={busy}
            inputMode={m.type === 'number' || m.type === 'int' ? 'decimal' : undefined}
            placeholder={settingPlaceholder(n, m)}
            title={m.type === 'string' && shown ? shown : undefined}
            onChange={(e) => onDraft(e.target.value)}
            className={`${ROW_INPUT} ${border}`}
          />
          {/* The unit has its own room, so every number field is as wide as the next. */}
          {m.type === 'string' ? null : <span className="w-10 shrink-0 text-[12px] text-tx3">{m.unit ?? ''}</span>}
        </>
      );
  } else {
    control = (
      <>
        <span className="min-w-0 flex-1 truncate font-mono text-[13px] text-tx2" title={shownValue}>
          {shownValue}
        </span>
        <Button square label={`Edit ${m.label}`} title="Edit" onClick={onEdit}>
          <Pencil size={14} aria-hidden="true" />
        </Button>
      </>
    );
  }
  // One line from a 672 px card; narrower ones wrap the field, then the state, below the name.
  return (
    <li
      className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2 @2xl:grid @2xl:grid-cols-[minmax(0,1fr)_13rem_11rem]"
      data-key={m.key}
      data-changed={changed ? '' : undefined}
      style={tint}
    >
      {name}
      <div
        className={`flex min-w-0 items-center gap-1.5 ${m.type === 'boolean' ? '' : m.type === 'status' ? '@2xl:col-span-2' : 'w-52'}`}
      >
        {control}
      </div>
      {status}
      {problem ? <p className="col-span-full basis-full text-[12px] text-red">{problem}</p> : null}
      {details}
    </li>
  );
}

/** Outlined micro badge of a row that is not at its default (DESIGN §4 `ProvenanceBadge`). */
function StateBadge({ tone, children }: { tone: 'ac' | 'blue'; children: string }) {
  const c = `var(--${tone})`;
  return (
    <span
      className="inline-flex h-[16px] shrink-0 items-center rounded-[3px] border px-1 text-[10px] font-bold tracking-[.04em] uppercase"
      style={{ color: c, borderColor: `color-mix(in srgb, ${c} 55%, transparent)` }}
    >
      {children}
    </span>
  );
}

/** `0–1000 MB`; '' for a setting without bounds. */
function rangeText(m: NodeSettingMeta): string {
  if (m.min === undefined || m.max === undefined) return '';
  return `${m.min}–${m.max}${m.unit ? ` ${m.unit}` : ''}`;
}

const INPUT = `${FORM_INPUT} font-mono`;

/** The dialog of a list setting; every other setting is edited in its row (VM-2787). */
function SettingDialog({
  node: n,
  meta: m,
  onClose,
  save,
  error,
  busy,
}: {
  node: Node;
  meta: NodeSettingMeta;
  onClose: () => void;
  save: (value: unknown) => Promise<void>;
  error: unknown;
  busy: boolean;
}) {
  const errorText = useErrorText();
  const current = n.effective_settings?.[m.key];
  const set = isSettingSet(n, m);
  const [text, setText] = useState(() => settingText(m, current));
  const [list, setList] = useState<string[]>(() => (Array.isArray(current) ? (current as string[]) : []));
  // Values of the stored setting this page does not know stay as checkboxes even once unticked (VM-342).
  const [unknownValues] = useState(() => unknownOptions(m, current));
  const [problem, setProblem] = useState<string | null>(null);
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (busy) return;
    if (m.type === 'enum_list') {
      const issue = editedListIssue(m, list, current);
      if (issue) return setProblem(issue);
      setProblem(null);
      void save(list).catch(() => undefined);
      return;
    }
    const parsed = parseSettingInput(m, text, current);
    if ('error' in parsed) return setProblem(parsed.error);
    setProblem(null);
    void save(parsed.value).catch(() => undefined);
  };
  const control =
    m.type === 'enum_list' ? (
      <div className="flex flex-wrap gap-x-4 gap-y-2" role="group" aria-label={m.label}>
        {m.options!.map((o) => (
          <label key={o} className="inline-flex items-center gap-1.5 text-[13px] text-tx max-md:h-11">
            <input
              type="checkbox"
              checked={list.includes(o)}
              onChange={(e) => setList(e.target.checked ? [...list, o] : list.filter((x) => x !== o))}
            />
            {o}
          </label>
        ))}
        {unknownValues.map((o) => (
          <label
            key={o}
            className="inline-flex items-center gap-1.5 text-[13px] text-tx max-md:h-11"
            data-unknown-option=""
          >
            <input
              type="checkbox"
              checked={list.includes(o)}
              onChange={(e) => setList(e.target.checked ? [...list, o] : list.filter((x) => x !== o))}
            />
            {o}
            <span className="text-[11px] text-tx3">unknown to this page</span>
          </label>
        ))}
      </div>
    ) : (
      <textarea
        className={`${INPUT} h-24 py-1.5 max-md:h-28`}
        value={text}
        placeholder={m.patternHint ? `one per line: ${m.patternHint}` : 'one per line'}
        onChange={(e) => setText(e.target.value)}
      />
    );
  return (
    <Dialog
      title={m.label}
      onClose={onClose}
      actions={
        <>
          {set ? (
            <Button disabled={busy} onClick={() => void save(null).catch(() => undefined)}>
              Reset to default
            </Button>
          ) : null}
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={busy} onClick={() => submit()}>
            Save
          </Button>
        </>
      }
    >
      <form className="flex flex-col gap-2.5" onSubmit={submit}>
        <p className="text-[12px] text-tx2">{m.description}</p>
        <code className="text-[11px] break-all text-tx3">{m.key}</code>
        {control}
        <p className="text-[12px] text-tx3">
          Now <span className="font-mono text-tx2">{formatNodeSetting(m, current)}</span> · default{' '}
          {nodeSettingDefaultText(m)}. Applies to {m.applies}.
        </p>
        {problem ? <p className="text-[13px] text-red">{problem}</p> : null}
        {!problem && error ? <ErrorLine className="text-[13px]">{errorText(error)}</ErrorLine> : null}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}
