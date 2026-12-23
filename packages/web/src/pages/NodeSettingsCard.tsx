/**
 * Node settings (tasks VM-134, VM-363): every resource, runtime, scheduling and maintenance knob of a node from the
 * shared catalog (`NODE_SETTINGS`), regrouped by meaning (VM-220 design, artboard 05-settings): Capacity & reserve,
 * Per-run limits, Concurrency, Placement, Runtime & isolation, Disk & cleanup, Health & thermal, Maintenance, then
 * Mounts & env. A section index and a search over label, key and description; each row is label + key + description |
 * value | effective value + source (`default` built in, `detected` measured on the machine, `node` set here).
 * Numbers, text, switches and choices are edited in the row and staged: changed rows turn orange and a save bar names
 * them, Save sends one `PATCH /nodes/:id` `settings` (If-Match). Lists keep their dialog (also offered on every other
 * row: range, default, Reset to default); labels, taints and work windows are edited inline as tags. "Reset section"
 * sends null for every key of the section the owner set. Node settings are a ceiling: project values above them are
 * capped for this node's runs, with a note on the run.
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
import { Pencil, Search } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ApiError, api, errorMessage } from '../lib/api.js';
import { SettingsSubNav } from '../ui/ConfigEditor.js';
import { Card, CardHeader, ErrorLine } from '../ui/kit.js';
import { Button, Dialog, Segmented, TagListEditor, Toggle } from './controls.js';
import { NodeMountsPanel } from './NodeMountsPanel.js';
import { STICKY_SAVE_BAR } from '../ui/phoneBars.js';
import { useHoldReload } from '../lib/update.js';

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

/** Unset keys whose default is measured on the machine (the source `detected`). */
const DETECTED = new Set(['reserve.memory_mb', 'allocatable.cpus', 'allocatable.memory_mb', 'allocatable.disk_gb']);

/** Where a row's effective value comes from. */
export function settingSource(
  node: Parameters<typeof isSettingSet>[0],
  meta: NodeSettingMeta,
): 'node' | 'detected' | 'default' {
  if (isSettingSet(node, meta)) return 'node';
  return DETECTED.has(meta.key) ? 'detected' : 'default';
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

/** The dialog's text for a value (lists one per line). */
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
 * The value a dialog's text means for a key, or an error. Empty text is null (the default) for keys whose default is
 * "none"/"no limit"; `enum_list` values come from the checkboxes, booleans and enums from their controls. `original`
 * (the stored value) limits list checks to the items the owner added (see editedListIssue).
 */
export function parseSettingInput(
  meta: NodeSettingMeta,
  text: string,
  original?: unknown,
): { value: unknown } | { error: string } {
  const t = text.trim();
  let value: unknown;
  switch (meta.type) {
    case 'number':
    case 'int':
      if (t === '') {
        if (meta.default !== null) return { error: 'Enter a number, or reset to the default.' };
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

/** The text a row's control starts from (empty = the computed default, shown as placeholder). */
function initialText(n: Node, m: NodeSettingMeta): string {
  const current = n.effective_settings?.[m.key];
  if (m.type === 'boolean' || m.type === 'enum') return String(current ?? m.default);
  return isSettingSet(n, m) || m.default !== null ? settingText(m, current) : '';
}

/** Where to cordon or drain: the header buttons when the page has them, else the CLI (VM-350 audit). */
export function cordonHint(actions: { cordon: boolean; drain: boolean }): string {
  if (actions.cordon && actions.drain) return 'Cordon and Drain are in the header.';
  if (actions.cordon) return 'Cordon is in the header; drain with vibem node drain.';
  return 'Change it with vibem node cordon | drain | uncordon.';
}

export function NodeSettingsCard({
  node: n,
  actions = { cordon: false, drain: false },
}: {
  node: Node;
  /** Which node actions the page header offers (the Cordon / drain row says where to find them). */
  actions?: { cordon: boolean; drain: boolean };
}) {
  const qc = useQueryClient();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState<NodeSettingSection>('capacity');
  const [editing, setEditing] = useState<NodeSettingMeta | null>(null);
  const [resetting, setResetting] = useState<NodeSettingSection | null>(null);
  /** Staged row edits: key → the control's text. */
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const patch = useMutation({
    mutationFn: (body: NodePatch) =>
      api.ops.patchNode({ params: { id: n.id }, body }, { ifVersion: n.version }) as Promise<Node>,
    onSuccess: (updated) => {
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
  const shown = sections
    .map((s) => ({ ...s, rows: s.rows.filter((m) => settingMatches(m, query)) }))
    .filter((s) =>
      s.key === 'mounts'
        ? settingMatches({ label: s.label, key: 'mounts env', description: 'mount env variable' }, query)
        : s.rows.length > 0,
    );
  const changed = NODE_SETTINGS.filter((m) => drafts[m.key] !== undefined);
  useHoldReload(changed.length > 0);
  const parsed = changed.map((m) => ({ meta: m, result: parseSettingInput(m, drafts[m.key]!) }));
  const invalid = parsed.some((p) => 'error' in p.result);
  const applies = [...new Set(changed.map((m) => m.applies))];
  const setDraft = (m: NodeSettingMeta, text: string) =>
    setDrafts((d) => {
      const next = { ...d };
      if (text === initialText(n, m)) delete next[m.key];
      else next[m.key] = text;
      return next;
    });
  const saveDrafts = () => {
    if (invalid || changed.length === 0) return;
    const settings = Object.fromEntries(parsed.map((p) => [p.meta.key, (p.result as { value: unknown }).value]));
    patch.mutate({ settings }, { onSuccess: () => setDrafts({}) });
  };
  // Scroll spy (VM-706): the index marks the section in view, not only the one last clicked. The section whose top
  // passed the upper fifth of the scroller is the current one; at the bottom the last section wins.
  const shownKeys = shown.map((s) => s.key).join(',');
  // A click on the index wins while its smooth scroll runs (a short last section never reaches the top).
  const clickedAt = useRef(0);
  useEffect(() => {
    const keys = shownKeys.split(',').filter(Boolean) as NodeSettingSection[];
    const scroller = document.getElementById('main');
    const target: HTMLElement | Window = scroller ?? window;
    let frame = 0;
    const update = () => {
      frame = 0;
      if (Date.now() - clickedAt.current < 1000) return;
      const top = scroller ? scroller.getBoundingClientRect().top : 0;
      const height = scroller ? scroller.clientHeight : window.innerHeight;
      const atEnd = scroller
        ? scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2
        : window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2;
      let current: NodeSettingSection | null = null;
      for (const k of keys) {
        const el = document.getElementById(`node-settings-${k}`);
        if (el && el.getBoundingClientRect().top - top <= height * 0.2) current = k;
      }
      if (atEnd && keys.length) current = keys[keys.length - 1]!;
      if (current) setActive(current);
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    target.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      target.removeEventListener('scroll', onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [shownKeys]);
  const jump = (key: NodeSettingSection) => {
    clickedAt.current = Date.now();
    setActive(key);
    document.getElementById(`node-settings-${key}`)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  };
  const resetKeys = (key: NodeSettingSection) =>
    sections.find((s) => s.key === key)!.rows.filter((m) => m.type !== 'status' && isSettingSet(n, m));
  const conflict =
    patch.error instanceof ApiError && patch.error.code === 'version_conflict'
      ? 'The node changed meanwhile — reloaded, try again.'
      : patch.error
        ? errorMessage(patch.error)
        : null;
  return (
    <div className="flex min-w-0 gap-5 max-md:flex-col max-md:gap-3" data-testid="node-settings">
      <div className="shrink-0 md:sticky md:top-2 md:self-start max-md:min-w-0">
        <SettingsSubNav
          items={shown.map((s) => ({
            key: s.key,
            label: s.label,
            badge:
              s.key === 'mounts' ? undefined : <span className="font-mono text-[11px] text-tx3">{s.rows.length}</span>,
          }))}
          value={shown.some((s) => s.key === active) ? active : (shown[0]?.key ?? 'capacity')}
          onChange={jump}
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
          A ceiling for this node’s runs: projects ask, the node caps. Source: <b className="text-tx2">default</b> =
          built in, <b className="text-tx2">detected</b> = measured on the machine, <b className="text-tx2">node</b> =
          set here.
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
            <section
              key={s.key}
              id={`node-settings-${s.key}`}
              aria-label={s.label}
              className="scroll-mt-2 md:mt-2 md:border-t md:border-bd md:pt-5"
            >
              <Card>
                <CardHeader title={s.label} />
                <NodeMountsPanel node={n} />
              </Card>
            </section>
          ) : (
            <section key={s.key} id={`node-settings-${s.key}`} aria-label={s.label} className="scroll-mt-2">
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
                        onClick={() => setResetting(s.key)}
                      >
                        Reset section
                      </button>
                    ) : null
                  }
                />
                <div className="grid grid-cols-[minmax(0,1fr)_200px_200px] gap-3 border-b border-bd px-4 py-1.5 text-[11px] font-semibold tracking-[.04em] text-tx3 uppercase max-md:hidden">
                  <span>Setting</span>
                  <span>Value</span>
                  <span>Effective · source</span>
                </div>
                <ul className="divide-y divide-bd">
                  {s.rows.map((m) => (
                    <SettingRow
                      key={m.key}
                      node={n}
                      meta={m}
                      draft={drafts[m.key]}
                      busy={patch.isPending}
                      cordonHint={cordonHint(actions)}
                      onDraft={(text) => setDraft(m, text)}
                      onEdit={() => setEditing(m)}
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
          onClose={() => setEditing(null)}
          save={(value) =>
            patch.mutateAsync({ settings: { [editing.key]: value } }).then(() => {
              setDrafts((d) => {
                const next = { ...d };
                delete next[editing.key];
                return next;
              });
              setEditing(null);
            })
          }
          error={patch.error}
          busy={patch.isPending}
        />
      ) : null}
      {resetting ? (
        <Dialog
          title={`Reset ${NODE_SETTING_SECTIONS.find((s) => s.key === resetting)!.label}?`}
          onClose={() => setResetting(null)}
          actions={
            <>
              <Button onClick={() => setResetting(null)}>Cancel</Button>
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
          {patch.error ? <ErrorLine className="mt-2">{errorMessage(patch.error)}</ErrorLine> : null}
        </Dialog>
      ) : null}
    </div>
  );
}

const SOURCE_TONE = { node: 'blue', detected: 'teal', default: 'tx3', changed: 'ac' } as const;

/** Outlined micro badge of where a value comes from (DESIGN §4 `ProvenanceBadge`: default / detected / node / changed). */
function SourceBadge({ source }: { source: keyof typeof SOURCE_TONE }) {
  const c = `var(--${SOURCE_TONE[source]})`;
  return (
    <span
      className="inline-flex h-[16px] shrink-0 items-center rounded-[3px] border px-1 text-[10px] font-bold tracking-[.04em] uppercase"
      style={{ color: c, borderColor: `color-mix(in srgb, ${c} 55%, transparent)` }}
    >
      {source}
    </span>
  );
}

/** The default as a field placeholder: short ones as they are ("no limit"), else "default". */
function shortDefault(m: NodeSettingMeta): string {
  const t = nodeSettingDefaultText(m);
  return t.length <= 10 ? t : 'default';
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
  draft: string | undefined;
  busy: boolean;
  cordonHint: string;
  onDraft: (text: string) => void;
  onEdit: () => void;
  onSave: (body: NodePatch) => void;
}) {
  const value = m.type === 'status' ? (n.effective_settings?.[m.key] ?? n.status) : n.effective_settings?.[m.key];
  const changed = draft !== undefined;
  const result = changed ? parseSettingInput(m, draft) : null;
  const problem = result && 'error' in result ? result.error : null;
  const label = (
    <div className="min-w-0">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="text-[13px] font-[600] text-tx">{m.label}</span>
        <code className="text-[11px] break-all text-tx3">{m.key}</code>
      </div>
      <p className="mt-0.5 text-[12px] text-tx2">{m.description}</p>
      <p className="mt-0.5 text-[11px] text-tx3">
        default {nodeSettingDefaultText(m)} · applies to {m.applies}
      </p>
    </div>
  );
  const shownValue = formatNodeSetting(m, value);
  const effective = (
    <div className="flex min-w-0 flex-col items-start gap-1 max-md:items-end max-md:text-right">
      <span className="max-w-full font-mono text-[13px] break-words text-tx" title={shownValue}>
        {changed && result && 'value' in result ? (
          <>
            <span className="text-tx3 line-through">{shownValue}</span> →{' '}
            <span className="text-ac">
              {result.value === null ? nodeSettingDefaultText(m) : formatNodeSetting(m, result.value)}
            </span>
          </>
        ) : (
          shownValue
        )}
      </span>
      <SourceBadge source={changed ? 'changed' : settingSource(n, m)} />
    </div>
  );
  const edit = (
    <Button square label={`Edit ${m.label}`} title="Edit" onClick={onEdit}>
      <Pencil size={14} aria-hidden="true" />
    </Button>
  );
  let control: ReactNode;
  if (TAGS.has(m.key)) {
    const items =
      m.key === 'labels'
        ? Object.entries(n.labels).map(([k, v]) => `${k}=${v}`)
        : m.key === 'taints'
          ? n.taints
          : n.work_windows;
    control = (
      <>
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
          <p className="mt-1 text-[12px] text-tx3">No windows: available any time.</p>
        ) : null}
      </>
    );
  } else if (m.type === 'status') {
    control = <p className="text-[12px] text-tx3">{hint}</p>;
  } else if (INLINE.has(m.type)) {
    const text = draft ?? initialText(n, m);
    const field =
      m.type === 'boolean' ? (
        <Toggle on={text === 'true'} label={m.label} disabled={busy} onChange={(on) => onDraft(String(on))} />
      ) : m.type === 'enum' ? (
        <select
          aria-label={m.label}
          value={text}
          disabled={busy}
          onChange={(e) => onDraft(e.target.value)}
          className={`${ROW_INPUT} ${changed ? 'border-ac' : 'border-bd'}`}
        >
          {m.options!.map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </select>
      ) : (
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <input
            aria-label={m.label}
            value={text}
            disabled={busy}
            inputMode={m.type === 'number' || m.type === 'int' ? 'decimal' : undefined}
            // A long computed default ("detected total minus reserve") is in the line under the description.
            placeholder={m.default === null ? shortDefault(m) : (m.patternHint ?? '')}
            onChange={(e) => onDraft(e.target.value)}
            className={`${ROW_INPUT} ${problem ? 'border-red' : changed ? 'border-ac' : 'border-bd'}`}
          />
          {m.unit ? <span className="shrink-0 text-[12px] text-tx3">{m.unit}</span> : null}
        </div>
      );
    control = (
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex min-w-0 items-center gap-1.5">
          {field}
          {m.type === 'boolean' || m.type === 'enum' ? <span className="flex-1" /> : null}
          {edit}
        </div>
        {problem ? <p className="text-[12px] text-red">{problem}</p> : null}
      </div>
    );
  } else {
    control = (
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="min-w-0 flex-1 truncate font-mono text-[13px] text-tx2" title={shownValue}>
          {shownValue}
        </span>
        {edit}
      </div>
    );
  }
  const tint = changed
    ? { boxShadow: 'inset 3px 0 0 var(--ac)', background: 'color-mix(in srgb, var(--ac) 6%, transparent)' }
    : undefined;
  if (TAGS.has(m.key)) {
    // Tags need the width: label | effective on top, the editor below across both columns.
    return (
      <li className="px-4 py-2.5" data-key={m.key} style={tint}>
        <div className="grid grid-cols-[minmax(0,1fr)_200px] gap-3 max-md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          {label}
          {effective}
        </div>
        <div className="mt-1.5">{control}</div>
      </li>
    );
  }
  return (
    <li
      className="grid grid-cols-[minmax(0,1fr)_200px_200px] items-start gap-3 px-4 py-2.5 max-md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] max-md:gap-y-2"
      data-key={m.key}
      data-changed={changed ? '' : undefined}
      style={tint}
    >
      <div className="max-md:col-span-2">{label}</div>
      {/* A select is as wide as its longest value (follow_master, VM-1613): on phones it takes the whole row and the
          effective value goes under it, instead of half a row beside the edit button. */}
      <div className={`min-w-0 ${m.type === 'enum' ? 'max-md:col-span-2' : ''}`}>{control}</div>
      <div className={m.type === 'enum' ? 'min-w-0 max-md:col-span-2' : 'contents'}>{effective}</div>
    </li>
  );
}

const INPUT =
  'h-9 w-full min-w-0 rounded-md border border-bd bg-s1 px-2.5 font-mono text-[13px] text-tx hover:border-tx3 max-md:h-11';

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
  const current = n.effective_settings?.[m.key];
  const set = isSettingSet(n, m);
  // An unset knob with a computed default ("detected total minus reserve") starts empty, its default as placeholder.
  const [text, setText] = useState(() =>
    m.type === 'boolean' ? String(current ?? m.default) : set || m.default !== null ? settingText(m, current) : '',
  );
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
  let control;
  switch (m.type) {
    case 'boolean':
      control = (
        <Segmented
          label={m.label}
          value={text}
          options={['true', 'false']}
          labels={{ true: 'Yes', false: 'No' }}
          onChange={setText}
        />
      );
      break;
    case 'enum':
      control = <Segmented label={m.label} value={text} options={m.options as string[]} onChange={setText} />;
      break;
    case 'enum_list':
      control = (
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
      );
      break;
    case 'string_list':
      control = (
        <textarea
          className={`${INPUT} h-24 py-1.5 max-md:h-28`}
          value={text}
          placeholder={m.patternHint ? `one per line: ${m.patternHint}` : 'one per line'}
          onChange={(e) => setText(e.target.value)}
        />
      );
      break;
    default:
      control = (
        <div className="flex items-center gap-2">
          <input
            className={INPUT}
            value={text}
            autoFocus
            inputMode={m.type === 'number' || m.type === 'int' ? 'decimal' : undefined}
            placeholder={m.default === null ? nodeSettingDefaultText(m) : (m.patternHint ?? '')}
            onChange={(e) => setText(e.target.value)}
          />
          {m.unit ? <span className="shrink-0 text-[12px] text-tx3">{m.unit}</span> : null}
        </div>
      );
  }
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
          {nodeSettingDefaultText(m)}
          {m.min !== undefined && m.max !== undefined ? ` · ${m.min}–${m.max}${m.unit ? ` ${m.unit}` : ''}` : ''}.
          Applies to {m.applies}.
        </p>
        {problem ? <p className="text-[13px] text-red">{problem}</p> : null}
        {!problem && error ? <ErrorLine className="text-[13px]">{errorMessage(error)}</ErrorLine> : null}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}
