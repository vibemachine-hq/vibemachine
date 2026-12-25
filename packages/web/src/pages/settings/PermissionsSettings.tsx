/**
 * Settings › Permissions (task VM-901, part of VM-864; SPEC §12 "Permissions"): what every run type and controller may
 * do, as a matrix of roles × capabilities with allow / deny / ask. One page for the global layer (`/settings/permissions`)
 * and a project's layer (`?section=permissions` in a project's settings): each cell shows the effective value and the
 * layer that decided it (shipped default, global, this project), marks values that differ from the shipped default
 * and dangerous capabilities. "Changed" lists the diff from the defaults, and the page opens on it when there is one
 * (VM-2881). An unchanged cell is plain text that becomes a select on a click or Enter; a changed one is a select. Edits are pending until Save, which sends one
 * merge patch with If-Match; a dangerous grant answers 409 `dangerous_grant` and asks for the owner's confirmation
 * (with an optional expiry, `permissions_until`). Presets replace a role's document of this layer. The web UI is the
 * owner's session; the master refuses `permissions.*` writes from anyone else.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CAPABILITIES,
  CAPABILITY_GROUPS,
  PERMISSION_PRESETS,
  PERMISSION_ROLES,
  PERMISSION_VALUES,
  PRESET_LABELS,
  presetDoc,
  replaceRoleDocPatch,
  ROLE_LABELS,
  type PermissionPreset,
  type PermissionRole,
  type PermissionRoleDoc,
  type PermissionValue,
} from '@vibem/shared/light';
import type { ConfigDocument, PermissionsView, Project } from '@vibem/shared';
import { AlertTriangle } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { api, ApiError, errorMessage } from '../../lib/api.js';
import { readTabDraft, useTabDraft, writeTabDraft } from '../../ui/drafts.js';
import { fullTime, until as untilText } from '../../ui/format.js';
import { PHONE_QUERY, useMediaQuery } from '../../ui/media.js';
import { Card, CardHeader, ErrorLine, Note, Pill, QueryLoadError } from '../../ui/kit.js';
import { PROVENANCE_WORD } from '../../ui/Provenance.js';
import { ScrollX } from '../../ui/ScrollX.js';
import { Button, Dialog, INPUT, Segmented } from '../controls.js';

type Layer = 'global' | 'project';
type Mode = 'matrix' | 'sources' | 'changed';
type Entry = PermissionsView['roles'][number]['entries'][number];
/** A pending cell: a value, or null = remove this layer's exact key (inherit). */
type Pending = Map<string, PermissionValue | null>;

export const permissionsKey = (projectId: string | null) => ['permissions', projectId ?? 'global'] as const;

/** Short column heads of the matrix. */
export const ROLE_SHORT: Record<PermissionRole, string> = {
  dev: 'Dev',
  test: 'Test',
  parallel_test: 'Par. test',
  merge: 'Merge',
  chat: 'Chat',
  workshop_chat: 'Workshop',
  project_controller: 'Project ctrl.',
  global_controller: 'Global ctrl.',
};

const PRESET_SHORT: Record<PermissionPreset, string> = {
  default: 'Default',
  full: 'Full',
  'read-only': 'Read-only',
  'no-git-push': 'No git push',
};

export const DANGER_WARNING =
  'Dangerous capabilities (secret values, host exec, push to main, danger switches, gates) let an agent act as you: ' +
  'a prompt-injected or misbehaving agent could use them. Grant them for a short, supervised time only.';

const EXPIRY_CHOICES = [
  { label: 'No expiry', hours: 0 },
  { label: '1 hour', hours: 1 },
  { label: '2 hours', hours: 2 },
  { label: '8 hours', hours: 8 },
  { label: '24 hours', hours: 24 },
] as const;

/** The input style without its full width (toolbar fields side by side on desktop). */
const NARROW_INPUT = INPUT.replace('w-full ', '');

const VALUE_COLOR: Record<PermissionValue, string> = { allow: 'text-green', deny: 'text-tx3', ask: 'text-yellow' };

const cellKey = (role: PermissionRole, cap: string) => `${role} ${cap}`;

interface DangerGrant {
  role: PermissionRole;
  capability: string;
  label: string;
  from: PermissionValue;
}

/** The draft scope of a layer's pending cells (VM-2588): they outlive the section, like the other settings edits. */
export const permissionsDraftScope = (projectId: string | null) =>
  `permissions:${projectId ? `project:${projectId}` : 'global'}`;

/** Pending cells as a draft, null when there are none. */
export const pendingToDraft = (pending: Pending): string | null => (pending.size ? JSON.stringify([...pending]) : null);

/** A draft back as pending cells; whatever is no cell of the matrix (a broken draft, a capability gone) is dropped. */
export function pendingFromDraft(text: string | null): Pending {
  const out: Pending = new Map();
  try {
    const pairs: unknown = JSON.parse(text ?? '[]');
    for (const pair of Array.isArray(pairs) ? (pairs as unknown[]) : []) {
      if (!Array.isArray(pair)) continue;
      const [k, value] = pair as [unknown, PermissionValue | null];
      const [role, cap] = String(k).split(' ');
      const known = PERMISSION_ROLES.some((r) => r === role) && CAPABILITIES.some((c) => c.id === cap);
      if (known && (value === null || PERMISSION_VALUES.includes(value))) out.set(String(k), value);
    }
  } catch {
    // A broken draft is no draft.
  }
  return out;
}

/** The cells still pending after a save of `sent` (VM-2597): those added or changed while it ran. */
export function pendingAfterSave(pending: Pending, sent: Pending): Pending {
  return new Map([...pending].filter(([k, value]) => !sent.has(k) || sent.get(k) !== value));
}

/** The merge patch of pending cells (setting a value without an expiry drops an old one; inherit drops both). */
export function pendingPatch(
  pending: Pending,
  until: Map<string, string> = new Map(),
): { permissions: Record<string, unknown>; permissions_until: Record<string, unknown> } {
  const permissions: Record<string, Record<string, Record<string, PermissionValue | null>>> = {};
  const expiry: Record<string, Record<string, string | null>> = {};
  for (const [k, value] of pending) {
    const [role, cap] = k.split(' ') as [PermissionRole, string];
    const [group, action] = cap.split('.') as [string, string];
    ((permissions[role] ??= {})[group] ??= {})[action] = value;
    (expiry[role] ??= {})[cap] = value === null ? null : (until.get(k) ?? null);
  }
  return { permissions, permissions_until: expiry };
}

/** The master's 409 for a dangerous grant without `confirm_danger` (VM-900). */
function isDangerousGrant(err: unknown): err is ApiError {
  return err instanceof ApiError && (err.details as { reason?: string } | undefined)?.reason === 'dangerous_grant';
}

/**
 * What the page opens on (VM-2881): the diff when a permission differs from its shipped default, else every row; also
 * every row with kept unsaved edits, which the diff would not all show.
 */
export function openingMode(view: Pick<PermissionsView, 'roles'>, unsaved: number): Mode {
  return unsaved === 0 && view.roles.some((r) => r.changed > 0) ? 'changed' : 'matrix';
}

/** Whether a cell is set by this layer's exact key (it can be reset to inherit). */
const ownExact = (e: Entry, layer: Layer) => e.source === layer && e.key === e.capability;

function sourceText(e: Entry): string {
  return e.source === 'default' ? PROVENANCE_WORD.default : `${PROVENANCE_WORD[e.source]} · ${e.key}`;
}

/** Danger switches by name, as Settings › Danger zone calls them (VM-1927). */
export const SWITCH_LABEL: Record<NonNullable<Entry['widened_by']>['switch'], string> = {
  allow_approvals: 'allow approvals',
  allow_security_changes: 'allow security changes',
  allow_all: 'allow all',
  danger_mode: 'danger mode',
};

/**
 * The danger preset that set a cell (VM-1928: `set by the danger preset allow all (global), until …`), or danger mode
 * opening it (VM-1927).
 */
function widenedText(e: Entry): string {
  const w = e.widened_by;
  if (!w) return '';
  const by =
    w.switch === 'danger_mode' ? 'opened by danger mode' : `set by the danger preset ${SWITCH_LABEL[w.switch]}`;
  return `${by} (${w.layer})${w.until ? `, until ${fullTime(w.until)}` : ''}`;
}

export function PermissionsSettings({
  project,
  doc,
  configKey,
}: {
  project: Project | null;
  /** The layer's config document (its `data.permissions` and version). */
  doc: ConfigDocument | undefined;
  configKey: readonly unknown[];
}) {
  const layer: Layer = project ? 'project' : 'global';
  const qc = useQueryClient();
  const phone = useMediaQuery(PHONE_QUERY);
  const view = useQuery({
    queryKey: permissionsKey(project?.id ?? null),
    queryFn: () =>
      api.ops.getPermissions({ query: project ? { project: project.id } : {} } as never) as Promise<PermissionsView>,
  });
  // What a project cell inherits: the global layer over the defaults.
  const inherited = useQuery({
    queryKey: permissionsKey(null),
    queryFn: () => api.ops.getPermissions({ query: {} } as never) as Promise<PermissionsView>,
    enabled: !!project,
  });
  const draftScope = permissionsDraftScope(project?.id ?? null);
  // Chosen once, with the first answer: a save that changes the diff does not switch the view under the owner.
  // `?role=dev` (a search result, VM-2595) opens every permission of that role.
  const [params] = useSearchParams();
  const askedRole = PERMISSION_ROLES.find((r) => r === params.get('role'));
  const [mode, setMode] = useState<Mode | undefined>(askedRole ? 'matrix' : undefined);
  const [roleFilter, setRoleFilter] = useState<PermissionRole | 'all'>(askedRole ?? 'all');
  useEffect(() => {
    if (!askedRole) return;
    setMode('matrix');
    setRoleFilter(askedRole);
  }, [askedRole]);
  const [search, setSearch] = useState('');
  const [pending, setPending] = useState<Pending>(() => pendingFromDraft(readTabDraft(draftScope)));
  useTabDraft(draftScope, pendingToDraft(pending));
  const [danger, setDanger] = useState<DangerGrant[] | null>(null);
  const [presetOpen, setPresetOpen] = useState(false);

  if (mode === undefined && view.data) setMode(openingMode(view.data, pending.size));

  // Phones show one role at a time; the diff is short enough for all of them.
  const oneRole = phone && mode !== 'changed';
  const role: PermissionRole | 'all' = oneRole && roleFilter === 'all' ? 'dev' : roleFilter;
  const roles = role === 'all' ? PERMISSION_ROLES : [role];

  const entries = useMemo(() => {
    const m = new Map<string, Entry>();
    for (const r of view.data?.roles ?? []) for (const e of r.entries) m.set(cellKey(r.role, e.capability), e);
    return m;
  }, [view.data]);
  const inheritedValue = (r: PermissionRole, cap: string): PermissionValue | undefined => {
    if (!project) return CAPABILITIES.find((c) => c.id === cap)?.defaults[r];
    return inherited.data?.roles.find((x) => x.role === r)?.entries.find((e) => e.capability === cap)?.value;
  };

  const q = search.trim().toLowerCase();
  const caps = CAPABILITIES.filter((c) => !q || c.id.toLowerCase().includes(q) || c.label.toLowerCase().includes(q));

  const save = useMutation({
    mutationFn: ({ cells, confirm, until }: { cells: Pending; confirm: boolean; until: Map<string, string> }) => {
      const body = pendingPatch(cells, until) as never;
      const query = confirm ? { query: { confirm_danger: true } as never } : {};
      const options = { ifVersion: doc!.version };
      return project
        ? api.ops.patchProjectConfig({ params: { id: project.id }, body, ...query }, options)
        : api.ops.patchConfig({ body, ...query }, options);
    },
    onSuccess: (_doc, { cells }) => {
      // Also when the owner has left the section meanwhile.
      writeTabDraft(draftScope, pendingToDraft(pendingAfterSave(pendingFromDraft(readTabDraft(draftScope)), cells)));
      setPending((p) => pendingAfterSave(p, cells));
      setDanger(null);
    },
    onError: (err) => {
      if (isDangerousGrant(err)) setDanger((err.details as { grants?: DangerGrant[] }).grants ?? []);
    },
    // Awaited: Save waits for the new version, so saving what was added meanwhile never sends the old one.
    onSettled: () =>
      Promise.all([qc.invalidateQueries({ queryKey: ['permissions'] }), qc.invalidateQueries({ queryKey: configKey })]),
  });
  const blockingError = save.error && !danger ? save.error : null;

  const setCell = (r: PermissionRole, e: Entry, next: string) => {
    const k = cellKey(r, e.capability);
    const value = next === 'inherit' ? null : (next as PermissionValue);
    setPending((p) => {
      const out = new Map(p);
      // Back to what is saved: nothing pending. While a save runs that is about to change, so the choice is kept.
      const same = value === null ? !ownExact(e, layer) : ownExact(e, layer) && e.value === value;
      if (same && !save.isPending) out.delete(k);
      else out.set(k, value);
      return out;
    });
  };

  const changedByRole = new Map(view.data?.roles.map((r) => [r.role, r.changed]) ?? []);
  const layerDoc = (doc?.data as { permissions?: Partial<Record<PermissionRole, PermissionRoleDoc>> } | undefined)
    ?.permissions;

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <Card>
        <CardHeader
          title={project ? 'Permissions of this project' : 'Permissions'}
          right={<Pill tone="tx3">owner-only</Pill>}
          wrap
          phone={project ? undefined : 'hidden'}
        />
        <div className="flex flex-col gap-2 px-4 py-3 text-[13px] text-tx2 [&>p]:max-w-[72ch]">
          <p>
            What each run type and controller may do. A value set here wins over{' '}
            {project ? 'the platform settings and ' : ''}the built-in values; ask means the owner approves each call.
            Only you can change permissions — agents never can, not even under a danger switch.
          </p>
          <p className="flex max-w-[72ch] items-start gap-1.5 text-[12px] text-red">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span>{DANGER_WARNING}</span>
          </p>
          <Legend project={!!project} />
        </div>
        <div className="flex flex-wrap items-center gap-2 border-t border-bd px-4 py-2.5">
          <Segmented
            label="Show"
            value={mode}
            options={['matrix', 'sources', 'changed'] as const}
            labels={{ matrix: 'Matrix', sources: 'Sources', changed: 'Changed from default' }}
            onChange={setMode}
          />
          <select
            aria-label="Role"
            className={`${NARROW_INPUT} w-auto max-md:w-full`}
            value={role}
            onChange={(e) => setRoleFilter(e.target.value as PermissionRole | 'all')}
          >
            {oneRole ? null : <option value="all">All roles</option>}
            {PERMISSION_ROLES.map((r) => (
              <option key={r} value={r}>
                {`${ROLE_LABELS[r]}${changedByRole.get(r) ? ` (${changedByRole.get(r)} changed)` : ''}`}
              </option>
            ))}
          </select>
          <input
            type="search"
            aria-label="Filter capabilities"
            placeholder="Filter capabilities"
            className={`${NARROW_INPUT} w-56 max-md:w-full`}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <span className="flex-1" />
          <Button onClick={() => setPresetOpen(true)} disabled={!doc || pending.size > 0}>
            Apply preset…
          </Button>
        </div>
      </Card>

      {view.error ? (
        <QueryLoadError what="the permissions" q={view} />
      ) : !view.data ? (
        <Note>Loading…</Note>
      ) : mode === 'changed' ? (
        <ChangedList
          view={view.data}
          roles={roles}
          caps={caps.map((c) => c.id)}
          filtered={q !== '' || role !== 'all'}
          pending={pending}
          layer={layer}
          inherited={inheritedValue}
          onChange={setCell}
        />
      ) : mode === 'sources' ? (
        <SourcesTable caps={caps} roles={roles} entries={entries} />
      ) : phone || roles.length === 1 ? (
        <RoleList
          role={roles[0]!}
          caps={caps}
          entries={entries}
          pending={pending}
          layer={layer}
          inherited={inheritedValue}
          onChange={setCell}
        />
      ) : (
        <Matrix
          caps={caps}
          entries={entries}
          pending={pending}
          layer={layer}
          inherited={inheritedValue}
          changedByRole={changedByRole}
          onChange={setCell}
        />
      )}

      {pending.size > 0 ? (
        <div className="sticky bottom-0 z-10 flex flex-wrap items-center gap-2 rounded-lg border border-ac bg-s1 px-4 py-2.5 shadow-lg">
          <span className="min-w-0 flex-1 text-[13px]">
            {`${pending.size} unsaved permission change${pending.size === 1 ? '' : 's'}`}
          </span>
          {blockingError ? (
            <span role="alert" className="w-full text-[12px] text-red">
              {errorMessage(blockingError)}
            </span>
          ) : null}
          <Button onClick={() => setPending(new Map())} disabled={save.isPending}>
            Discard
          </Button>
          <Button
            kind="primary"
            onClick={() => save.mutate({ cells: pending, confirm: false, until: new Map() })}
            disabled={save.isPending || !doc}
          >
            Save
          </Button>
        </div>
      ) : null}

      {danger ? (
        <DangerDialog
          grants={danger}
          busy={save.isPending}
          error={save.error && !isDangerousGrant(save.error) ? save.error : null}
          onClose={() => {
            setDanger(null);
            save.reset();
          }}
          onConfirm={(hours) => {
            const until = new Map<string, string>();
            if (hours > 0) {
              const at = new Date(Date.now() + hours * 3_600_000).toISOString();
              // Expire the pending dangerous allows (the cells the warning is about).
              for (const g of danger) {
                const k = cellKey(g.role, g.capability);
                if (pending.get(k) === 'allow') until.set(k, at);
              }
            }
            save.mutate({ cells: pending, confirm: true, until });
          }}
        />
      ) : null}

      {presetOpen && doc ? (
        <PresetDialog
          initialRole={role === 'all' ? 'dev' : role}
          layerDoc={layerDoc}
          project={project}
          version={doc.version}
          onDone={() => {
            setPresetOpen(false);
            void qc.invalidateQueries({ queryKey: ['permissions'] });
            void qc.invalidateQueries({ queryKey: configKey });
          }}
          onClose={() => setPresetOpen(false)}
        />
      ) : null}
    </div>
  );
}

function Legend({ project }: { project: boolean }) {
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-tx3">
      <li>
        <span className="text-green">allow</span> · <span className="text-yellow">ask</span> · deny: click a value to
        change it
      </li>
      <li>
        <span className="font-semibold text-blue">●</span> {PROVENANCE_WORD[project ? 'project' : 'global']}
      </li>
      {project ? (
        <li>
          <span className="font-semibold text-tx2">○</span> {PROVENANCE_WORD.global}
        </li>
      ) : null}
      <li>
        <span className="rounded border border-yellow px-1">changed</span> differs from the built-in value
      </li>
      <li>
        <AlertTriangle size={12} className="inline text-red" aria-label="dangerous" /> dangerous
      </li>
      <li>⏱ expires</li>
      <li>
        <span className="text-red">⚡</span> opened by a danger switch
      </li>
    </ul>
  );
}

interface CellProps {
  role: PermissionRole;
  entry: Entry;
  pending: Pending;
  layer: Layer;
  inherited: (r: PermissionRole, cap: string) => PermissionValue | undefined;
  onChange: (r: PermissionRole, e: Entry, next: string) => void;
  /** Accessible name: role and capability. */
  label: string;
  /** The all-roles matrix: a narrow select, marks in its corners. */
  compact?: boolean;
}

/**
 * One cell: a select of allow / deny / ask (and inherit when this layer sets it), the source mark, the diff ring. A cell
 * that changes nothing is plain text until a click or Enter opens its select (VM-2881); left unchanged, it is text again.
 */
function Cell({ role, entry, pending, layer, inherited, onChange, label, compact = false }: CellProps) {
  const k = cellKey(role, entry.capability);
  const p = pending.get(k);
  const isPending = pending.has(k);
  const inh = inherited(role, entry.capability);
  const value: PermissionValue = isPending ? (p ?? inh ?? entry.default) : entry.value;
  const changed = value !== entry.default;
  const [open, setOpen] = useState(false);
  const select = useRef<HTMLSelectElement>(null);
  const text = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  useEffect(() => {
    if (open) {
      select.current?.focus();
      try {
        select.current?.showPicker?.();
      } catch {
        // No picker from code here: the focused select opens like any other.
      }
    } else if (refocus.current) {
      refocus.current = false;
      text.current?.focus();
    }
  }, [open]);
  const selectValue = isPending && p === null ? 'inherit' : value;
  const setHere = isPending ? p !== null : entry.source === layer;
  // Also a value of this layer that equals the shipped default but not what it would inherit: the owner's change too.
  const plain = !open && !isPending && !changed && !(setHere && inh !== undefined && inh !== value);
  const setGlobal = !isPending && layer === 'project' && entry.source === 'global';
  const mark = setHere ? (
    <span className="font-semibold text-blue" title={`Value from: ${PROVENANCE_WORD[layer]}`}>
      ●
    </span>
  ) : setGlobal ? (
    <span className="font-semibold text-tx2" title={`Value from: ${PROVENANCE_WORD.global}`}>
      ○
    </span>
  ) : null;
  const title = [
    `${ROLE_LABELS[role]} · ${entry.capability}`,
    isPending ? 'unsaved' : `from ${sourceText(entry)}`,
    `built-in: ${entry.default}`,
    entry.until ? `expires ${fullTime(entry.until)}` : '',
    !isPending ? widenedText(entry) : '',
    entry.danger ? 'dangerous' : '',
    entry.owner_only ? 'owner only: no layer or preset changes it' : '',
  ]
    .filter(Boolean)
    .join('\n');
  return (
    <span className={`relative inline-flex items-center ${compact ? '' : 'gap-1'}`} title={title}>
      {compact ? (
        mark ? (
          <span className="pointer-events-none absolute -top-1.5 -left-1 text-[9px] leading-none">{mark}</span>
        ) : null
      ) : (
        (mark ?? <span className="invisible">●</span>)
      )}
      {plain ? (
        <button
          ref={text}
          type="button"
          aria-label={`${label}: ${value}`}
          disabled={entry.owner_only === true}
          onClick={() => setOpen(true)}
          className={`rounded border border-transparent enabled:cursor-pointer enabled:hover:border-bd enabled:hover:bg-s1 max-md:h-11 ${
            compact ? 'h-7 w-[46px] px-0 text-center text-[11px]' : 'h-7 w-28 px-2 text-start text-[12px]'
          } ${VALUE_COLOR[value]}`}
        >
          {value}
        </button>
      ) : (
        <select
          ref={select}
          aria-label={label}
          value={selectValue}
          disabled={entry.owner_only === true}
          onChange={(e) => onChange(role, entry, e.target.value)}
          onBlur={() => setOpen(false)}
          onKeyDown={(e) => {
            if (e.key !== 'Escape' || !open) return;
            refocus.current = true;
            setOpen(false);
          }}
          className={`rounded border bg-s1 max-md:h-11 ${
            compact ? 'h-7 w-[46px] appearance-none px-0 text-center text-[11px]' : 'h-7 w-28 px-1 text-[12px]'
          } ${VALUE_COLOR[value]} ${
            isPending ? 'border-ac font-semibold' : changed ? 'border-yellow font-semibold' : 'border-bd'
          }`}
        >
          {(['allow', 'ask', 'deny'] as const).map((v) => (
            <option key={v} value={v}>
              {v}
            </option>
          ))}
          {ownExact(entry, layer) || (isPending && p === null) ? (
            <option value="inherit">{`inherit (${inh ?? entry.default})`}</option>
          ) : null}
        </select>
      )}
      {entry.widened_by && !isPending ? (
        <span
          className={`text-[10px] text-red ${compact ? 'pointer-events-none absolute -top-1.5 -right-1' : ''}`}
          aria-label={widenedText(entry)}
        >
          ⚡
        </span>
      ) : entry.until ? (
        <span
          className={`text-[10px] text-tx3 ${compact ? 'pointer-events-none absolute -top-1.5 -right-1' : ''}`}
          aria-label={`expires ${fullTime(entry.until)}`}
        >
          ⏱
        </span>
      ) : null}
    </span>
  );
}

function CapLabel({ cap }: { cap: (typeof CAPABILITIES)[number] }) {
  return (
    <span className="flex min-w-0 flex-col">
      <span className="flex items-center gap-1 text-[13px] text-tx">
        {cap.danger ? <AlertTriangle size={12} className="shrink-0 text-red" aria-label="dangerous" /> : null}
        <span className="min-w-0 break-words">{cap.label}</span>
      </span>
      <span className="font-mono text-[11px] break-all text-tx3">{cap.id}</span>
      {cap.unenforced ? (
        // No API check decides it (VM-917): say why instead of implying enforcement.
        <span className="text-[11px] text-tx3" title={cap.unenforced}>
          {`not checked by the API: ${cap.unenforced}`}
        </span>
      ) : null}
    </span>
  );
}

/** A matrix table: with columns cut off (a tablet), a fade at the right and a line above say that more roles follow. */
function RoleTable({ children }: { children: ReactNode }) {
  return (
    <Card>
      <ScrollX hint="Scroll the table sideways for more roles" cue="top">
        {children}
      </ScrollX>
    </Card>
  );
}

function Matrix({
  caps,
  entries,
  changedByRole,
  ...cell
}: {
  caps: typeof CAPABILITIES;
  entries: Map<string, Entry>;
  pending: Pending;
  layer: Layer;
  inherited: CellProps['inherited'];
  changedByRole: Map<PermissionRole, number>;
  onChange: CellProps['onChange'];
}) {
  if (caps.length === 0) return <Note>No capability matches the filter.</Note>;
  return (
    <RoleTable>
      <table className="w-full border-collapse">
        <thead className="sticky top-0 z-[1] bg-s1">
          <tr className="border-b border-bd">
            <th scope="col" className="min-w-[200px] px-3 py-2 text-[12px] font-semibold text-tx2">
              Capability
            </th>
            {PERMISSION_ROLES.map((r) => (
              <th
                key={r}
                scope="col"
                title={ROLE_LABELS[r]}
                className="w-[54px] px-1 py-2 text-center align-bottom text-[11px] font-semibold text-tx2"
              >
                <span className="block leading-tight">{ROLE_SHORT[r]}</span>
                {changedByRole.get(r) ? (
                  <span className="block font-normal text-yellow" title={`${changedByRole.get(r)} changed`}>
                    {`${changedByRole.get(r)} chg.`}
                  </span>
                ) : null}
              </th>
            ))}
          </tr>
        </thead>
        {CAPABILITY_GROUPS.map((g) => {
          const rows = caps.filter((c) => c.group === g);
          if (rows.length === 0) return null;
          return (
            <tbody key={g}>
              <tr className="bg-s2">
                <th
                  colSpan={PERMISSION_ROLES.length + 1}
                  scope="rowgroup"
                  className="px-3 py-1 text-[12px] font-semibold"
                >
                  {g}
                </th>
              </tr>
              {rows.map((c) => (
                <tr key={c.id} className="border-b border-bd last:border-b-0 hover:bg-s2">
                  <th scope="row" className="px-3 py-1.5 font-normal">
                    <CapLabel cap={c} />
                  </th>
                  {PERMISSION_ROLES.map((r) => {
                    const e = entries.get(cellKey(r, c.id));
                    return (
                      <td key={r} className="px-0.5 py-1.5 text-center whitespace-nowrap">
                        {e ? <Cell role={r} entry={e} label={`${ROLE_LABELS[r]}: ${c.id}`} compact {...cell} /> : null}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          );
        })}
      </table>
    </RoleTable>
  );
}

function RoleList({
  role,
  caps,
  entries,
  ...cell
}: {
  role: PermissionRole;
  caps: typeof CAPABILITIES;
  entries: Map<string, Entry>;
  pending: Pending;
  layer: Layer;
  inherited: CellProps['inherited'];
  onChange: CellProps['onChange'];
}) {
  if (caps.length === 0) return <Note>No capability matches the filter.</Note>;
  return (
    <Card>
      <CardHeader title={ROLE_LABELS[role]} />
      {CAPABILITY_GROUPS.map((g) => {
        const rows = caps.filter((c) => c.group === g);
        if (rows.length === 0) return null;
        return (
          <section key={g}>
            <h3 className="bg-s2 px-4 py-1 text-[12px] font-semibold">{g}</h3>
            <ul>
              {rows.map((c) => {
                const e = entries.get(cellKey(role, c.id));
                return (
                  <li key={c.id} className="flex items-center gap-3 border-b border-bd px-4 py-1.5 last:border-b-0">
                    <span className="min-w-0 flex-1">
                      <CapLabel cap={c} />
                      {e && e.source !== 'default' ? (
                        <span className="block text-[11px] text-tx3">{`from ${sourceText(e)}`}</span>
                      ) : null}
                      {e?.widened_by ? <span className="block text-[11px] text-red">{widenedText(e)}</span> : null}
                    </span>
                    {e ? <Cell role={role} entry={e} label={`${ROLE_LABELS[role]}: ${c.id}`} {...cell} /> : null}
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </Card>
  );
}

/** A cell's source in the Sources table: the switch that opens it, else its layer (VM-1927). */
function sourceShort(e: Entry): string {
  if (e.widened_by) return SWITCH_LABEL[e.widened_by.switch];
  return e.source === 'default' || e.key === e.capability ? PROVENANCE_WORD[e.source] : sourceText(e);
}

/**
 * Sources (VM-1927): one read-only table role × capability where each cell says the value in effect now, where it
 * comes from — the shipped default, the global or project layer (with the matching key) or a danger switch / danger mode
 * that opens it for a controller — and when that expires.
 */
export function SourcesTable({
  caps,
  roles,
  entries,
}: {
  caps: typeof CAPABILITIES;
  roles: readonly PermissionRole[];
  entries: Map<string, Entry>;
}) {
  if (caps.length === 0) return <Note>No capability matches the filter.</Note>;
  return (
    <RoleTable>
      <table className="w-full border-collapse">
        <caption className="px-3 py-2 text-start text-[12px] text-tx3">
          The value in effect now, where it comes from and when that expires. Danger switches and danger mode open some
          capabilities to controllers beyond what is set here.
        </caption>
        <thead className="sticky top-0 z-[1] bg-s1">
          <tr className="border-b border-bd">
            <th scope="col" className="min-w-[180px] px-3 py-2 text-[12px] font-semibold text-tx2">
              Capability
            </th>
            {roles.map((r) => (
              <th
                key={r}
                scope="col"
                title={ROLE_LABELS[r]}
                className="min-w-[76px] px-1 py-2 align-bottom text-[11px] font-semibold text-tx2"
              >
                {roles.length === 1 ? ROLE_LABELS[r] : ROLE_SHORT[r]}
              </th>
            ))}
          </tr>
        </thead>
        {CAPABILITY_GROUPS.map((g) => {
          const rows = caps.filter((c) => c.group === g);
          if (rows.length === 0) return null;
          return (
            <tbody key={g}>
              <tr className="bg-s2">
                <th colSpan={roles.length + 1} scope="rowgroup" className="px-3 py-1 text-[12px] font-semibold">
                  {g}
                </th>
              </tr>
              {rows.map((c) => (
                <tr key={c.id} className="border-b border-bd last:border-b-0 hover:bg-s2">
                  <th scope="row" className="px-3 py-1.5 font-normal">
                    <span className="flex items-center gap-1 text-[12px] text-tx">
                      {c.danger ? (
                        <AlertTriangle size={12} className="shrink-0 text-red" aria-label="dangerous" />
                      ) : null}
                      <span className="font-mono break-all" title={c.label}>
                        {c.id}
                      </span>
                    </span>
                  </th>
                  {roles.map((r) => {
                    const e = entries.get(cellKey(r, c.id));
                    if (!e) return <td key={r} />;
                    const value: PermissionValue = e.widened_by ? 'allow' : e.value;
                    const expires = e.widened_by ? e.widened_by.until : (e.until ?? null);
                    return (
                      <td
                        key={r}
                        className="px-1 py-1.5 align-top text-[11px] leading-tight"
                        title={[
                          `${ROLE_LABELS[r]} · ${c.id}`,
                          `from ${sourceText(e)}`,
                          widenedText(e),
                          e.until ? `expires ${fullTime(e.until)}` : '',
                        ]
                          .filter(Boolean)
                          .join('\n')}
                        data-cell={cellKey(r, c.id)}
                      >
                        <span className={`block font-semibold ${e.widened_by ? 'text-red' : VALUE_COLOR[value]}`}>
                          {value}
                        </span>
                        <span
                          className={`block break-words ${
                            e.widened_by ? 'text-red' : e.source === 'default' ? 'text-tx3' : 'text-blue'
                          }`}
                        >
                          {sourceShort(e)}
                        </span>
                        {expires ? (
                          <span className="block text-tx3" title={fullTime(expires)}>
                            {`⏱ ${untilText(expires)}`}
                          </span>
                        ) : null}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          );
        })}
      </table>
    </RoleTable>
  );
}

/** The diff from the shipped defaults: default → value (its cell, so it is edited here too) and where it is set. */
function ChangedList({
  view,
  roles,
  caps,
  filtered,
  ...cell
}: {
  view: PermissionsView;
  roles: readonly PermissionRole[];
  caps: readonly string[];
  /** A role or a text narrows the list: an empty one does not mean that nothing is changed. */
  filtered: boolean;
  pending: Pending;
  layer: Layer;
  inherited: CellProps['inherited'];
  onChange: CellProps['onChange'];
}) {
  const shown = new Set(caps);
  const groups = view.roles
    .filter((r) => roles.includes(r.role))
    .map((r) => ({ ...r, diff: r.entries.filter((e) => e.value !== e.default && shown.has(e.capability)) }))
    .filter((r) => r.diff.length > 0);
  if (groups.length === 0) {
    return (
      <Card>
        <Note>
          {filtered && view.roles.some((r) => r.changed > 0)
            ? 'No changed permission matches the filter.'
            : 'Every role has the shipped defaults.'}
        </Note>
      </Card>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      {groups.map((r) => (
        <Card key={r.role}>
          <CardHeader title={r.label} right={<span>{`${r.diff.length} changed`}</span>} />
          <ul>
            {r.diff.map((e) => (
              <li
                key={e.capability}
                className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-bd px-4 py-1.5 last:border-b-0"
              >
                <span className="min-w-0 flex-1 basis-60">
                  <CapLabel cap={CAPABILITIES.find((c) => c.id === e.capability)!} />
                </span>
                <span className="inline-flex items-center gap-1.5 text-[12px] whitespace-nowrap">
                  <span className={VALUE_COLOR[e.default]}>{e.default}</span>
                  <span className="text-tx3">→</span>
                  <Cell role={r.role} entry={e} label={`${ROLE_LABELS[r.role]}: ${e.capability}`} {...cell} />
                </span>
                <span className="text-[11px] break-words text-tx3 md:w-48">
                  {sourceText(e)}
                  {e.until ? ` · until ${fullTime(e.until)}` : ''}
                </span>
                {e.danger && e.value === 'allow' ? <Pill tone="red">dangerous</Pill> : null}
              </li>
            ))}
          </ul>
        </Card>
      ))}
    </div>
  );
}

function DangerDialog({
  grants,
  busy,
  error,
  onClose,
  onConfirm,
}: {
  grants: DangerGrant[];
  busy: boolean;
  error: unknown;
  onClose: () => void;
  onConfirm: (hours: number) => void;
}) {
  const [hours, setHours] = useState(2);
  return (
    <Dialog
      title="Grant dangerous capabilities?"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="danger" disabled={busy} onClick={() => onConfirm(hours)}>
            Grant
          </Button>
        </>
      }
    >
      <p className="text-red">{DANGER_WARNING}</p>
      <ul className="mt-2 flex flex-col gap-1">
        {grants.map((g) => (
          <li key={`${g.role} ${g.capability}`}>
            <span className="font-semibold text-tx">{ROLE_LABELS[g.role]}</span>
            {`: ${g.label} `}
            <span className="font-mono text-[11px] text-tx3">{`${g.capability} (${g.from} → allow)`}</span>
          </li>
        ))}
      </ul>
      <label className="mt-3 flex flex-col gap-1">
        <span className="text-[12px] text-tx3">Expire the grant after</span>
        <select className={INPUT} value={hours} onChange={(e) => setHours(Number(e.target.value))}>
          {EXPIRY_CHOICES.map((c) => (
            <option key={c.hours} value={c.hours}>
              {c.label}
            </option>
          ))}
        </select>
      </label>
      {error ? <ErrorLine className="mt-2">{errorMessage(error)}</ErrorLine> : null}
    </Dialog>
  );
}

function PresetDialog({
  initialRole,
  layerDoc,
  project,
  version,
  onDone,
  onClose,
}: {
  initialRole: PermissionRole;
  layerDoc: Partial<Record<PermissionRole, PermissionRoleDoc>> | undefined;
  project: Project | null;
  version: number;
  onDone: () => void;
  onClose: () => void;
}) {
  const [role, setRole] = useState<PermissionRole>(initialRole);
  const [preset, setPreset] = useState<PermissionPreset>('default');
  const [hours, setHours] = useState(2);
  const apply = useMutation({
    mutationFn: () => {
      const until = preset === 'full' && hours > 0 ? new Date(Date.now() + hours * 3_600_000).toISOString() : null;
      // A preset replaces the role's document of this layer; its expiries go with it (the full preset's `*` may get one).
      const body = {
        ...replaceRoleDocPatch(layerDoc?.[role], role, presetDoc(preset, role)),
        permissions_until: { [role]: until ? { '*': until } : null },
      } as never;
      const query = preset === 'full' ? { query: { confirm_danger: true } as never } : {};
      const options = version > 0 ? { ifVersion: version } : {};
      return project
        ? api.ops.patchProjectConfig({ params: { id: project.id }, body, ...query }, options)
        : api.ops.patchConfig({ body, ...query }, options);
    },
    onSuccess: onDone,
  });
  return (
    <Dialog
      title="Apply a preset"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            kind={preset === 'full' ? 'danger' : 'primary'}
            disabled={apply.isPending}
            onClick={() => apply.mutate()}
          >
            {`Apply ${PRESET_SHORT[preset]}`}
          </Button>
        </>
      }
    >
      <label className="flex flex-col gap-1">
        <span className="text-[12px] text-tx3">Role</span>
        <select
          aria-label="Preset role"
          className={INPUT}
          value={role}
          onChange={(e) => setRole(e.target.value as PermissionRole)}
        >
          {PERMISSION_ROLES.map((r) => (
            <option key={r} value={r}>
              {ROLE_LABELS[r]}
            </option>
          ))}
        </select>
      </label>
      <fieldset className="mt-3 flex flex-col gap-1.5">
        <legend className="mb-1 text-[12px] text-tx3">Preset</legend>
        {PERMISSION_PRESETS.map((p) => (
          <label key={p} className="flex items-start gap-2">
            <input type="radio" name="preset" className="mt-1" checked={preset === p} onChange={() => setPreset(p)} />
            <span>
              <span className="font-semibold text-tx">{PRESET_SHORT[p]}</span>
              <span className="block text-[12px]">{PRESET_LABELS[p]}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <p className="mt-3 text-[12px]">
        {`It replaces what ${project ? 'this project' : 'the global settings'} set for ${ROLE_LABELS[role]}.`}
      </p>
      {preset === 'full' ? (
        <>
          <p className="mt-2 text-red">{DANGER_WARNING}</p>
          <label className="mt-2 flex flex-col gap-1">
            <span className="text-[12px] text-tx3">Expire after</span>
            <select className={INPUT} value={hours} onChange={(e) => setHours(Number(e.target.value))}>
              {EXPIRY_CHOICES.map((c) => (
                <option key={c.hours} value={c.hours}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
        </>
      ) : null}
      {apply.error ? <ErrorLine className="mt-2">{errorMessage(apply.error)}</ErrorLine> : null}
    </Dialog>
  );
}
