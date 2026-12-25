/**
 * History & undo (task 381, artboard History; SPEC §17.18, API.md "Global" /history): pick an entity (global config,
 * project settings, a task, a milestone, a skill or a pipeline: VM-2541), see every stored version newest first, the field diff of the selected
 * version against the one before it, and revert to that earlier version (applied as a new version). Below: undo by
 * actor and time range — a dry-run preview of `POST /history/undo`, then apply. VM-1129: a sort row over the versions
 * (`?sort=`: time newest first by default, actor, change). VM-2537: older versions load on demand, a linked one
 * (`?v=`) by itself; a version whose predecessor is gone (retention) says so instead of showing every field as added.
 */
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { PageReads } from '../ui/PageReads.js';
import type { Automation, HistoryEntry, HistoryUndoResult, Pipeline, Skill, Task } from '@vibem/shared';
import { useEffect, useId, useState } from 'react';
import { Link } from 'react-router';
import { ApiError, api, errorMessage } from '../lib/api.js';
import { ago, fullTime } from '../ui/format.js';
import {
  Card,
  CardHeader,
  EmptyState,
  ErrorLine,
  Note,
  Pill,
  QueryRefreshError,
  type Tone,
  QueryLoadError,
} from '../ui/kit.js';
import { LoadOlder, nextCursor, pageItems, refreshOf, type ListPage } from '../ui/LoadOlder.js';
import { useProjectByRef, useProjects } from '../ui/projects.js';
import { EntityLink, actorEntity, type EntityRef } from '../ui/EntityLink.js';
import { SortBar, useTableSort, type SortColumns } from '../ui/sort.js';
import { useLiveSearchParams } from '../ui/searchParams.js';
import { boardKey, loadBoard } from './board/model.js';
import { UndoTaskDialog } from './board/TaskDialogs.js';
import { loadMilestones } from './milestones/model.js';
import { Button, Dialog } from './controls.js';
import { BAR_INPUT } from '../ui/fields.js';
import { useFormProblems, type FormProblem } from '../ui/formProblems.js';
import { useKitMode } from '../ui/simple.js';
import { useMe } from '../auth/AuthGate.js';
import { NOT_ALLOWED } from './settings/CheckAction.js';

export type HistoryKind = 'config' | 'project' | 'task' | 'milestone' | 'skill' | 'pipeline';

export const HISTORY_KINDS: { id: HistoryKind; label: string }[] = [
  { id: 'config', label: 'Global config' },
  { id: 'project', label: 'Project settings' },
  { id: 'task', label: 'Tasks' },
  { id: 'milestone', label: 'Milestones' },
  { id: 'skill', label: 'Skills' },
  { id: 'pipeline', label: 'Pipelines' },
];

/** The entity types with an item select. Skills and pipelines are global or a project's: one list, no project select. */
const ITEM_NAMES: Partial<Record<HistoryKind, string>> = {
  task: 'Task',
  milestone: 'Milestone',
  skill: 'Skill',
  pipeline: 'Pipeline',
};

/** The entity type of a link; an unknown one is null — never silently the global config with its Revert (VM-2541). */
export function historyKind(entity: string | null): HistoryKind | null {
  if (!entity) return 'config';
  return HISTORY_KINDS.find((k) => k.id === entity)?.id ?? null;
}

/** Fields that change on every write and say nothing (the API's diff omits them too). */
const BOOKKEEPING = new Set(['version', 'updated_at']);

/** `{a: {b: 1}, c: [1]}` → `a.b` = `1`, `c` = `[1]` (arrays stay one value; empty objects add nothing). */
export function flatten(value: unknown, prefix = '', out = new Map<string, string>()): Map<string, string> {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const entries = Object.entries(value as Record<string, unknown>);
    for (const [k, v] of entries) {
      if (!prefix && BOOKKEEPING.has(k)) continue;
      flatten(v, prefix ? `${prefix}.${k}` : k, out);
    }
  } else if (prefix) {
    out.set(prefix, JSON.stringify(value));
  }
  return out;
}

/**
 * A diff value for display: a JSON string with line breaks shows them as real lines (indented under the path), not
 * as `\n` escapes (VM-380); every other value stays its JSON text.
 */
export function diffValueText(value: string): string {
  if (!value.startsWith('"') || !value.includes('\\n')) return value;
  try {
    const text = JSON.parse(value) as unknown;
    return typeof text === 'string' ? `"${text.replace(/\n/g, '\n    ')}"` : value;
  } catch {
    return value;
  }
}

export interface DiffLine {
  path: string;
  kind: 'add' | 'del';
  value: string;
}

/** Changed leaf paths between two versions' data: removed/old values first, then new ones, sorted by path. */
export function diffLines(before: unknown, after: unknown): DiffLine[] {
  const a = flatten(before ?? {});
  const b = flatten(after ?? {});
  const paths = [...new Set([...a.keys(), ...b.keys()])].sort();
  const lines: DiffLine[] = [];
  for (const path of paths) {
    const x = a.get(path);
    const y = b.get(path);
    if (x === y) continue;
    if (x !== undefined) lines.push({ path, kind: 'del', value: x });
    if (y !== undefined) lines.push({ path, kind: 'add', value: y });
  }
  return lines;
}

/** The compared content of a version: the config document itself for config (no `data.` prefix on every path). */
export function contentOf(entry: HistoryEntry | undefined): unknown {
  if (!entry) return undefined;
  return entry.entity === 'config' ? (entry.data as { data?: unknown }).data : entry.data;
}

/** One-line summary of a version for the list: the changed paths (first three), or the operation. */
export function versionSummary(entry: HistoryEntry, previous: HistoryEntry | undefined): string {
  const list = (paths: readonly string[]) =>
    paths.length > 3 ? `${paths.slice(0, 3).join(', ')} +${paths.length - 3}` : paths.join(', ');
  if (entry.op === 'create') {
    // A config document's first version: name the sections it set (task 401).
    const content = contentOf(entry);
    const keys =
      entry.entity === 'config' && content && typeof content === 'object' && !Array.isArray(content)
        ? Object.keys(content)
        : [];
    return keys.length ? `created · ${list(keys)}` : 'created';
  }
  if (entry.op === 'delete') return 'deleted';
  if (!previous) return 'oldest kept version';
  const paths = [...new Set(diffLines(contentOf(previous), contentOf(entry)).map((l) => l.path))];
  if (paths.length === 0) return 'no field changes';
  return list(paths);
}

/** Display name of an actor: `automation:<id>` reads `automation · <name>` when the rule is known (task 401). */
export function actorLabel(actor: string, automations: readonly Pick<Automation, 'id' | 'name'>[]): string {
  if (!actor.startsWith('automation:')) return actor;
  const a = automations.find((x) => x.id === actor.slice('automation:'.length));
  return a ? `automation · ${a.name}` : actor;
}

/** Undo time ranges (`since` = now − minutes). */
export const UNDO_RANGES = [
  { id: '10m', label: 'Last 10 minutes', minutes: 10 },
  { id: '1h', label: 'Last hour', minutes: 60 },
  { id: '1d', label: 'Last 24 hours', minutes: 1440 },
  { id: '7d', label: 'Last 7 days', minutes: 10_080 },
] as const;
type UndoRange = (typeof UNDO_RANGES)[number]['id'];
/** `from`: a start of its own (expert mode, VM-2846); the times are `datetime-local` values, local time. */
export type UndoSpan = { range: UndoRange | 'from'; from: string; until: string };

/** The span as the API takes it, in UTC; the presets count back from now. */
export function undoTimes({ range, from, until }: UndoSpan, now = Date.now()): { since: string; until?: string } {
  const preset = UNDO_RANGES.find((r) => r.id === range);
  const since = preset ? new Date(now - preset.minutes * 60_000) : new Date(from);
  return { since: since.toISOString(), ...(until ? { until: new Date(until).toISOString() } : {}) };
}

/** What is wrong with the span, by field. */
export function undoSpanProblems(span: UndoSpan, now = Date.now()): FormProblem[] {
  if (span.range === 'from') {
    if (!span.from) return [{ field: 'from', text: 'Pick the start of the range.' }];
    if (new Date(span.from).getTime() > now) return [{ field: 'from', text: 'From is in the future.' }];
  }
  if (!span.until) return [];
  if (new Date(span.until).getTime() > now) return [{ field: 'until', text: 'Until is in the future.' }];
  const { since, until } = undoTimes(span, now);
  return until! <= since ? [{ field: 'until', text: 'Until must be after the start of the range.' }] : [];
}

export const undoActorsKey = (span: UndoSpan) => ['history', 'actors', span.range, span.from, span.until] as const;

/** The actors to choose from (VM-2645): everyone with a change in the range, the owner and the present choice. */
export function undoActors(changed: readonly { actor: string }[], chosen: string): string[] {
  return [...new Set(['owner', ...changed.map((c) => c.actor), chosen])];
}

/** A pickable item of the task / milestone select. */
export type PickItem = { id: string; label: string; /** Another id the link may use (a task's ULID). */ alt?: string };

/** Skills or pipelines as select items: `deploy · Shop`, `deploy · Global`, by name. */
export function scopedItems(
  rows: readonly { id: string; name: string; project_id: string | null }[],
  projects: readonly { id: string; name: string }[],
): PickItem[] {
  return rows
    .map((x) => {
      const scope = x.project_id ? (projects.find((p) => p.id === x.project_id)?.name ?? 'project') : 'Global';
      return { id: x.id, label: `${x.name} · ${scope}` };
    })
    .sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * The item the page shows (VM-698): the linked one (`?id=`, a task key or ULID), else the first. A linked id that is not among the items
 * is `missing` — never silently the first item, whose Revert the owner did not ask for.
 */
export function pickItem(items: readonly PickItem[], ref: string | null): { id: string | null; missing: boolean } {
  if (!ref) return { id: items[0]?.id ?? null, missing: false };
  const hit = items.find((i) => i.id === ref || i.alt === ref);
  return hit ? { id: hit.id, missing: false } : { id: null, missing: true };
}

/** Items whose label holds every word of `q` (case-insensitive); the selected one always stays in the select. */
export function filterItems(items: readonly PickItem[], q: string, keep: string | null): PickItem[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...items];
  return items.filter((i) => i.id === keep || words.every((w) => i.label.toLowerCase().includes(w)));
}

/** Task keys in number order (SHO-2 before SHO-10). */
const byKey = (a: Task, b: Task) =>
  Number(a.key.split('-').pop()) - Number(b.key.split('-').pop()) || a.key.localeCompare(b.key);

const field = BAR_INPUT;

export function HistoryPage() {
  // Live: two filter changes in a row both stay in the URL (VM-1449).
  const [params, setParams] = useLiveSearchParams();
  const kind = historyKind(params.get('entity'));
  const projects = useProjects();
  const projectRef = params.get('project');
  const byProject = kind === 'project' || kind === 'task' || kind === 'milestone';
  const listed = (projects.data ?? []).find((p) => p.slug === projectRef || p.id === projectRef);
  // A linked project the list does not have (VM-2544): in the trash, unknown, or the internal one — never silently the
  // first project, whose Revert the owner did not ask for.
  const unlisted = byProject && !!projectRef && !!projects.data && !listed;
  const linked = useProjectByRef(projectRef ?? '', unlisted);
  const gone = !unlisted
    ? null
    : linked.data === null
      ? 'not found'
      : linked.data?.status === 'deleted'
        ? 'in the trash'
        : null;
  const project = (projectRef ? (listed ?? (unlisted && !gone ? linked.data : null)) : projects.data?.[0]) ?? null;
  const itemRef = params.get('id');
  const set = (patch: Record<string, string | null>) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const [k, v] of Object.entries(patch)) {
          if (v === null || v === '') next.delete(k);
          else next.set(k, v);
        }
        return next;
      },
      { replace: true },
    );

  // Every task of the project (VM-698: the first 200 left the rest unpickable); the board's query, so one cache.
  const tasks = useQuery({
    queryKey: boardKey(project?.id ?? ''),
    queryFn: ({ signal }) => loadBoard(project!.id, undefined, signal),
    enabled: kind === 'task' && !!project,
  });
  const [search, setSearch] = useState('');
  const milestones = useQuery({
    queryKey: ['milestones', 'history-picker', project?.id],
    queryFn: () => loadMilestones(project!.id),
    enabled: kind === 'milestone' && !!project,
  });
  const skills = useQuery({
    queryKey: ['skills', 'list', 'history'],
    queryFn: async () => (await api.ops.listSkills({ query: { limit: 200 } as never })).items as Skill[],
    enabled: kind === 'skill',
  });
  const pipelines = useQuery({
    queryKey: ['pipelines', 'list', 'all'],
    queryFn: async () => (await api.ops.listPipelines({ query: { limit: 200 } as never })).items as Pipeline[],
    enabled: kind === 'pipeline',
  });
  // Built-in skills come with the release: no versions.
  const scoped =
    kind === 'skill'
      ? (skills.data ?? []).filter((s) => s.scope !== 'builtin')
      : kind === 'pipeline'
        ? (pipelines.data ?? [])
        : [];
  const items: PickItem[] =
    kind === 'task'
      ? [...(tasks.data ?? [])].sort(byKey).map((t) => ({ id: t.key, alt: t.id, label: `${t.key} ${t.title}` }))
      : kind === 'milestone'
        ? (milestones.data ?? []).map((m) => ({ id: m.id, label: m.title }))
        : scopedItems(scoped, projects.data ?? []);
  const picked = pickItem(items, itemRef);
  const itemName = kind ? ITEM_NAMES[kind] : undefined;
  const list = { task: tasks, milestone: milestones, skill: skills, pipeline: pipelines }[kind as string];
  const missing = !!list?.isSuccess && picked.missing;
  const entityId = kind === 'config' ? 'global' : kind === 'project' ? (project?.id ?? null) : picked.id;
  const scopedRow = scoped.find((x) => x.id === entityId);
  const scopedProject = (projects.data ?? []).find((p) => p.id === scopedRow?.project_id) ?? null;
  const entityLink = (): EntityRef | null => {
    if (kind === 'skill') return { kind: 'skill' };
    if (kind === 'pipeline')
      return scopedRow ? { kind: 'pipeline', project: scopedProject?.slug, name: scopedRow.name } : null;
    if (!project || !entityId) return null;
    if (kind === 'project') return { kind: 'project', slug: project.slug };
    if (kind === 'task') return { kind: 'task', project: project.slug, key: entityId };
    if (kind === 'milestone') return { kind: 'milestone', project: project.slug, id: entityId };
    return null;
  };
  const shown = kind === 'task' ? filterItems(items, search, entityId) : items;

  return (
    <div className="mx-auto flex max-w-[1240px] min-w-0 flex-col gap-3">
      <header className="flex min-w-0 flex-wrap items-center gap-2.5">
        {/* The top bar carries the title ("History & undo"). */}
        <span className="text-[12px] text-tx3 max-md:w-full">every version is kept · revert creates a new version</span>
        <span className="flex-1 max-md:hidden" />
        <select
          aria-label="Entity type"
          className={`${field} max-md:flex-1`}
          value={kind ?? ''}
          onChange={(e) => {
            setSearch('');
            set({ entity: e.target.value, id: null, v: null });
          }}
        >
          {kind ? null : <option value="">Pick a type</option>}
          {HISTORY_KINDS.map((k) => (
            <option key={k.id} value={k.id}>
              {k.label}
            </option>
          ))}
        </select>
        {byProject ? (
          <select
            aria-label="Project"
            className={`${field} max-w-[220px] max-md:max-w-none max-md:flex-1`}
            value={project?.slug ?? ''}
            onChange={(e) => {
              setSearch('');
              set({ project: e.target.value, id: null, v: null });
            }}
          >
            {gone ? <option value="">{`${linked.data?.name ?? projectRef} (${gone})`}</option> : null}
            {[...(projects.data ?? []), ...(unlisted && project ? [project] : [])].map((p) => (
              <option key={p.id} value={p.slug}>
                {p.name}
              </option>
            ))}
          </select>
        ) : null}
        {kind === 'task' ? (
          <input
            type="search"
            aria-label="Search tasks"
            placeholder="Search tasks…"
            className={`${field} w-[180px] max-md:w-full`}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        ) : null}
        {itemName ? (
          <select
            aria-label={itemName}
            className={`${field} max-w-[480px] max-md:w-full max-md:max-w-none md:min-w-[320px]`}
            title={items.find((i) => i.id === entityId)?.label}
            value={entityId ?? ''}
            onChange={(e) => set({ id: e.target.value, v: null })}
          >
            {items.length === 0 ? <option value="">{`No ${kind}s`}</option> : null}
            {missing ? <option value="">{`${itemRef} (not found)`}</option> : null}
            {items.length > 0 && shown.length === 0 && !missing ? <option value="">No match</option> : null}
            {shown.map((i) => (
              <option key={i.id} value={i.id}>
                {i.label}
              </option>
            ))}
          </select>
        ) : null}
      </header>
      <PageReads what="the history" keys={READS}>
        {list ? <QueryRefreshError what={`the ${kind}s`} q={list} /> : null}
        {!kind ? (
          <EmptyState title={`No history of "${params.get('entity')}"`}>
            The link names a type this page does not know. Pick one above.
          </EmptyState>
        ) : gone ? (
          <EmptyState
            title={`Project ${linked.data?.name ?? projectRef} ${gone === 'in the trash' ? 'is in the trash' : 'not found'}`}
          >
            {gone === 'in the trash' ? (
              <>
                {'Its history is back once you restore it from the '}
                <Link className="text-blue hover:underline" to="/projects?status=trash">
                  trash
                </Link>
                . Or pick another project above.
              </>
            ) : (
              'It was deleted or the link is wrong. Pick another project above.'
            )}
          </EmptyState>
        ) : unlisted && linked.error && !linked.data ? (
          <QueryLoadError what="the project" q={linked} />
        ) : list?.error && !list.data ? (
          <QueryLoadError what={`the ${kind}s`} q={list} />
        ) : missing ? (
          <EmptyState title={`${itemName} ${itemRef} not found`}>
            {`${byProject ? `${project?.name ?? 'This project'} has` : 'There is'} no ${kind} ${itemRef}: it was deleted or the link is wrong. Pick another one above.`}
          </EmptyState>
        ) : entityId ? (
          <Versions
            kind={kind}
            entityId={entityId}
            title={
              kind === 'config'
                ? 'config · global layer'
                : kind === 'project'
                  ? `project · ${project?.name ?? ''}`
                  : `${kind} · ${items.find((i) => i.id === entityId)?.label ?? entityId}`
            }
            task={kind === 'task' ? ((tasks.data ?? []).find((t) => t.key === entityId) ?? null) : null}
            link={entityLink()}
            project={byProject ? project : scopedProject}
            selected={params.get('v')}
            onSelect={(v) => set({ v })}
          />
        ) : projects.isPending || list?.isFetching || (unlisted && linked.isPending) ? (
          <Note>Loading…</Note>
        ) : (
          <EmptyState title="Nothing to show">
            {kind === 'project'
              ? 'No project yet.'
              : byProject
                ? `This project has no ${kind}s yet.`
                : `There are no ${kind === 'skill' ? 'custom skills' : 'pipelines'} yet.`}
          </EmptyState>
        )}
        <UndoCard />
      </PageReads>
    </div>
  );
}

/** The page's own reads (the versions, who changed something): when all fail, the page says so once (VM-2738). */
const READS = [['history']];

/** Sort of the version list (VM-1129); the time is the version number (versions only grow). */
export const VERSION_SORT_COLUMNS: SortColumns<HistoryEntry> = {
  time: { value: (h) => h.version, first: 'desc' },
  actor: { value: (h) => h.actor },
  change: { value: (h) => h.op },
};
const VERSION_SORT_FIELDS = [
  { k: 'time', label: 'Time' },
  { k: 'actor', label: 'Actor' },
  { k: 'change', label: 'Change' },
] as const;

/** The versions of an entity, a page at a time; under the entity's `['history', kind, id]`, which every save refreshes. */
export const versionsKey = (kind: HistoryKind, id: string) => ['history', kind, id, 'pages'] as const;

/**
 * The versions to list, newest first: the oldest loaded one waits for the next page, because its change can only be
 * told against the version before it.
 */
export function listedVersions(loaded: readonly HistoryEntry[], older: boolean): HistoryEntry[] {
  return older && loaded.length > 1 ? loaded.slice(0, -1) : [...loaded];
}

function Versions({
  kind,
  entityId,
  title,
  link,
  project,
  task = null,
  selected,
  onSelect,
}: {
  kind: HistoryKind;
  entityId: string;
  title: string;
  /** The page of the entity whose versions these are (VM-2161); null for the global config. */
  link?: EntityRef | null | undefined;
  /** Its project: a `run:<id>` actor links to that run. */
  project?: { slug: string } | null | undefined;
  /** A live task: its history offers Undo my last change (VM-2826). */
  task?: Task | null;
  selected: string | null;
  onSelect: (v: string | null) => void;
}) {
  const qc = useQueryClient();
  const history = useInfiniteQuery({
    queryKey: versionsKey(kind, entityId),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) =>
      (await api.ops.listHistory({
        query: { entity: kind, id: entityId, limit: 100, ...(pageParam ? { cursor: pageParam } : {}) },
      })) as ListPage<HistoryEntry>,
    getNextPageParam: nextCursor,
  });
  const loaded = pageItems(history.data);
  const list = listedVersions(loaded, history.hasNextPage);
  const linked = selected ? list.find((h) => String(h.version) === selected) : undefined;
  // A linked version older than the loaded ones: load until it is there.
  const { hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = history;
  const seeking = !!selected && !linked && hasNextPage && Number(selected) <= (loaded.at(-1)?.version ?? 0);
  useEffect(() => {
    if (seeking && !isFetching && !isFetchNextPageError) void fetchNextPage();
  }, [seeking, isFetching, isFetchNextPageError, fetchNextPage]);
  const [confirm, setConfirm] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const table = useTableSort(VERSION_SORT_COLUMNS);
  const revert = useMutation({
    mutationFn: (version: number) =>
      api.ops.revertHistory({ body: { entity: kind, id: entityId, version } }) as Promise<HistoryEntry>,
    onSuccess: () => {
      setConfirm(false);
      onSelect(null);
      void qc.invalidateQueries({ queryKey: ['history'] });
      void qc.invalidateQueries({ queryKey: ['config'] });
      void qc.invalidateQueries({ queryKey: ['projects'] });
      void qc.invalidateQueries({ queryKey: ['tasks'] });
      void qc.invalidateQueries({ queryKey: ['skills'] });
      void qc.invalidateQueries({ queryKey: ['pipelines'] });
    },
    // A refused revert closes the dialog too: the reason shows inline under the diff (VM-656: the modal hid it).
    onError: () => setConfirm(false),
  });
  if (history.error && !history.data) return <QueryLoadError what="the history" q={history} />;
  if (!history.data) return <Note>Loading the history…</Note>;
  const failed = <QueryRefreshError what="the history" q={refreshOf(history)} />;
  if (list.length === 0) {
    return (
      <>
        {failed}
        <EmptyState title="No versions yet">Changes appear here once something is saved.</EmptyState>
      </>
    );
  }
  const byVersion = new Map(loaded.map((h) => [h.version, h]));
  // Never another version than the linked one (VM-2537).
  const current = selected ? linked : list[0]!;
  const previous = current && byVersion.get(current.version - 1);
  const latest = list[0]!;
  // The version before the oldest kept one is gone (history retention): nothing to compare with.
  const noBase = !!current && !previous && current.op !== 'create';
  const lines =
    !current || noBase
      ? []
      : diffLines(
          current.op === 'create' ? {} : contentOf(previous),
          current.op === 'delete' ? {} : contentOf(current),
        );
  const canRevert = !!previous && latest.op !== 'delete';
  return (
    <>
      {failed}
      <div className="flex min-w-0 flex-wrap items-start gap-3.5">
        <Card className="flex flex-[0_0_260px] flex-col gap-0.5 p-2 max-md:flex-[1_1_100%]">
          {/* The entity's title as typed, not in the uppercase label style (VM-380). */}
          {/* Two lines before clipping: long task titles stay readable (task 410). */}
          {/* Padding on a wrapper: inside the clamped box it would show part of a third line (task 416). */}
          <span className="block px-1.5 pt-1 pb-1.5">
            <span className="line-clamp-2 text-[13px] font-semibold break-words text-tx2" title={title}>
              <EntityLink to={link} exists={latest.op !== 'delete'}>
                {title}
              </EntityLink>
            </span>
          </span>
          {list.length > 1 ? (
            <SortBar className="px-1.5 pb-1" fields={VERSION_SORT_FIELDS} sort={table.sort} onSort={table.toggle} />
          ) : null}
          <ul aria-label="Versions" className="flex max-h-[520px] flex-col gap-0.5 overflow-y-auto">
            {table.sorted(list).map((h) => {
              const on = h.version === current?.version;
              return (
                <li key={h.seq}>
                  <button
                    type="button"
                    aria-current={on ? 'true' : undefined}
                    onClick={() => onSelect(String(h.version))}
                    className={`flex w-full min-w-0 flex-col gap-0.5 rounded-md border px-2.5 py-2 text-start max-md:min-h-11 ${
                      on ? 'border-bd bg-s2' : 'border-transparent hover:bg-s2'
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="font-mono text-[12px] font-semibold">{`v${h.version}`}</span>
                      <span className="min-w-0 flex-1 truncate text-[13px] text-tx2">
                        {versionSummary(h, byVersion.get(h.version - 1))}
                      </span>
                    </span>
                    <span className="truncate font-mono text-[11px] text-tx3" title={`${h.actor} · ${fullTime(h.at)}`}>
                      {`${h.actor} · ${ago(h.at)}`}
                    </span>
                  </button>
                </li>
              );
            })}
            {hasNextPage ? (
              <li>
                <LoadOlder q={history} shown={list.length} what="versions" className="py-2" />
              </li>
            ) : null}
          </ul>
        </Card>
        {current ? (
          <Card className="min-w-0 flex-[999_1_420px] overflow-hidden">
            <div className="flex flex-wrap items-center gap-2 border-b border-bd px-3 py-2.5">
              {previous ? <span className="font-mono text-[12px]">{`v${previous.version}`}</span> : null}
              {previous ? <span className="text-tx3">→</span> : null}
              <span className="font-mono text-[12px] font-semibold">{`v${current.version}`}</span>
              <Pill tone="gray" title={fullTime(current.at)}>
                <EntityLink to={actorEntity(current.actor, project)} quiet>
                  {current.actor}
                </EntityLink>
                {` · ${ago(current.at)}${current.event_seq ? ` · event #${current.event_seq}` : ''}`}
              </Pill>
              <span className="flex-1" />
              {task ? <Button onClick={() => setUndoing(true)}>Undo my last change…</Button> : null}
              {canRevert ? (
                <Button kind="primary" disabled={revert.isPending} onClick={() => setConfirm(true)}>
                  {`Revert to v${previous.version}`}
                </Button>
              ) : null}
            </div>
            {lines.length === 0 ? (
              <Note>
                {noBase
                  ? 'The version before this one is no longer kept, so its changes cannot be shown.'
                  : current.op === 'create'
                    ? 'Created empty.'
                    : 'No field changes in this version.'}
              </Note>
            ) : (
              <div className="overflow-x-auto py-2 font-mono text-[12px] leading-[1.65]" aria-label="Changes">
                {lines.map((l, i) => (
                  <div
                    key={`${l.path}-${l.kind}-${i}`}
                    className={`px-3 break-words whitespace-pre-wrap ${
                      l.kind === 'del'
                        ? 'bg-[color-mix(in_srgb,var(--red)_10%,transparent)] text-red'
                        : 'bg-[color-mix(in_srgb,var(--green)_10%,transparent)] text-green'
                    }`}
                  >
                    {`${l.kind === 'del' ? '-' : '+'} ${l.path}: ${diffValueText(l.value)}`}
                  </div>
                ))}
              </div>
            )}
            {latest.op === 'delete' ? (
              <p className="border-t border-bd px-3 py-2 text-[12px] text-tx3">Deleted — it cannot be reverted here.</p>
            ) : null}
            {revert.error ? (
              <ErrorLine className="px-3 pb-2 text-[12px]">{errorMessage(revert.error)}</ErrorLine>
            ) : null}
          </Card>
        ) : (
          <Card className="min-w-0 flex-[999_1_420px]">
            <Note>
              {seeking && !isFetchNextPageError
                ? 'Loading older versions…'
                : `Version ${selected} is not in this history.`}
            </Note>
          </Card>
        )}
        {undoing && task ? <UndoTaskDialog task={task} historyHref={null} onClose={() => setUndoing(false)} /> : null}
        {confirm && current && previous ? (
          <Dialog
            title={`Revert to v${previous.version}?`}
            onClose={() => setConfirm(false)}
            actions={
              <>
                <Button onClick={() => setConfirm(false)}>Cancel</Button>
                <Button kind="primary" disabled={revert.isPending} onClick={() => revert.mutate(previous.version)}>
                  Revert
                </Button>
              </>
            }
          >
            {/* What is reverted, by name (VM-2541). */}
            <span className="mb-1.5 block font-semibold break-words text-tx">{title}</span>
            {`The content of v${previous.version} is saved as a new version v${latest.version + 1}`}
            {latest.version > current.version ? `, which also drops the changes after v${current.version}` : ''}
            {'. Nothing is lost: every version stays in the history.'}
          </Dialog>
        ) : null}
      </div>
    </>
  );
}

/**
 * The undone item by name: the plan's own label (VM-2074: from the history, so milestones, skills and deleted tasks
 * are named too); a master without labels: task key + title, project name, config scope (task 401). The raw id as
 * its title.
 */
export function UndoTarget({ entity, id, label }: { entity: string; id: string; label?: string | undefined }) {
  const projects = useProjects();
  const task = useQuery({
    queryKey: ['tasks', 'one', id],
    queryFn: () => api.ops.getTask({ params: { id } }) as Promise<Task>,
    // Also with a label: the task's project makes it a link (VM-2161); a deleted task stays text.
    enabled: entity === 'task',
    retry: false,
    staleTime: 60_000,
  });
  const project = (projects.data ?? []).find((p) => p.id === id);
  const taskProject = task.data && (projects.data ?? []).find((p) => p.id === task.data.project_id);
  let text = id;
  if (label) text = label;
  else if (entity === 'task' && task.data) text = `${task.data.key} · ${task.data.title}`;
  else if ((entity === 'project' || entity === 'config') && project) text = project.name;
  const to: EntityRef | null =
    entity === 'task' && task.data && taskProject
      ? { kind: 'task', project: taskProject.slug, key: task.data.key }
      : (entity === 'project' || entity === 'config') && project
        ? { kind: 'project', slug: project.slug }
        : null;
  return (
    <EntityLink to={to} className={`min-w-0 truncate text-[12px] ${text === id ? 'font-mono' : ''}`} title={id}>
      {text}
    </EntityLink>
  );
}

const ACTION_TONE: Record<string, Tone> = { revert: 'blue', delete: 'red', skip: 'gray' };

/** An undo plan on the page: its range stays the one of the preview (VM-2543). */
export type UndoPlan = HistoryUndoResult & { since: string; until?: string; changed?: boolean };

/** Previews what `actor` changed from `since` to `until` (without it: to now). */
export async function previewUndo(actor: string, since: string, until?: string): Promise<UndoPlan> {
  const range = { since, ...(until ? { until } : {}) };
  const res = (await api.ops.undoHistory({ body: { actor, ...range, dry_run: true } })) as HistoryUndoResult;
  return { ...res, ...range };
}

/** Undoes exactly the previewed plan; when it no longer holds, nothing is undone and the new plan comes back. */
export async function applyUndo(actor: string, { since, until, plan }: UndoPlan): Promise<UndoPlan> {
  const range = { since, ...(until ? { until } : {}) };
  try {
    const res = (await api.ops.undoHistory({ body: { actor, ...range, plan, dry_run: false } })) as HistoryUndoResult;
    return { ...res, ...range };
  } catch (err) {
    const reason = err instanceof ApiError ? (err.details as { reason?: string } | undefined)?.reason : undefined;
    if (reason !== 'plan_changed') throw err;
    return { ...(await previewUndo(actor, since, until)), changed: true };
  }
}

export function UndoCard() {
  const qc = useQueryClient();
  const [actor, setActor] = useState('owner');
  const [span, setSpan] = useState<UndoSpan>({ range: '1h', from: '', until: '' });
  const expert = useKitMode() !== 'simple';
  const me = useMe().data;
  const refused = me && me.scope !== 'owner' ? NOT_ALLOWED : null;
  const problems = undoSpanProblems(span);
  const { shown, form, attempt } = useFormProblems(problems);
  const errId = `${useId()}-err`;
  // Under ['history']: an undo or a revert refreshes it.
  const changed = useQuery({
    queryKey: undoActorsKey(span),
    queryFn: async () => (await api.ops.getHistoryActors({ query: undoTimes(span) })).items,
    enabled: problems.length === 0,
  });
  const actors = undoActors(changed.data ?? [], actor);
  const automations = useQuery({
    queryKey: ['automations', 'list', 'history'],
    queryFn: async () => (await api.ops.listAutomations({ query: { limit: 200 } })).items as Automation[],
    staleTime: 60_000,
    enabled: actors.some((a) => a.startsWith('automation:')),
  });
  const actorName = (a: string) => actorLabel(a, automations.data ?? []);
  const [plan, setPlan] = useState<UndoPlan | null>(null);
  const [confirm, setConfirm] = useState(false);
  const run = useMutation({
    mutationFn: (previewed: UndoPlan | null) => {
      if (previewed) return applyUndo(actor, previewed);
      const { since, until } = undoTimes(span);
      return previewUndo(actor, since, until);
    },
    onSuccess: (res) => {
      setPlan(res);
      setConfirm(false);
      if (!res.dry_run) {
        void qc.invalidateQueries({ queryKey: ['history'] });
        void qc.invalidateQueries({ queryKey: ['config'] });
        void qc.invalidateQueries({ queryKey: ['tasks'] });
        void qc.invalidateQueries({ queryKey: ['projects'] });
        void qc.invalidateQueries({ queryKey: ['skills'] });
        void qc.invalidateQueries({ queryKey: ['pipelines'] });
      }
    },
  });
  const changes = (plan?.items ?? []).filter((i) => i.action !== 'skip');
  const reset = () => {
    setPlan(null);
    run.reset();
  };
  const change = (patch: Partial<UndoSpan>) => {
    setSpan((v) => ({ ...v, ...patch }));
    reset();
  };
  const timeField = (key: 'from' | 'until', label: string) => (
    <label className="flex min-w-0 flex-col gap-1 max-md:w-full">
      <span className="text-[12px] text-tx3">{label}</span>
      <input
        type="datetime-local"
        aria-label={label}
        data-field={key}
        {...(shown?.field === key ? { 'aria-invalid': true, 'aria-describedby': errId } : {})}
        className={`${field} md:w-[200px]`}
        value={span[key]}
        onChange={(e) => change({ [key]: e.target.value })}
      />
    </label>
  );
  return (
    <Card>
      <CardHeader title="Undo by actor / time range" />
      <div {...form} className="flex flex-wrap items-end gap-2.5 px-4 py-3">
        <label className="flex min-w-0 flex-col gap-1 max-md:w-full">
          <span className="text-[12px] text-tx3">Actor</span>
          <select
            aria-label="Actor"
            className={`${field} md:w-[240px]`}
            value={actor}
            onChange={(e) => {
              setActor(e.target.value);
              reset();
            }}
          >
            {actors.map((a) => (
              <option key={a} value={a}>
                {actorName(a)}
              </option>
            ))}
          </select>
        </label>
        <label className="flex min-w-0 flex-col gap-1 max-md:w-full">
          <span className="text-[12px] text-tx3">Range</span>
          <select
            aria-label="Range"
            className={`${field} md:w-[180px]`}
            value={span.range}
            onChange={(e) => {
              const range = e.target.value as UndoSpan['range'];
              change({ range, ...(range === 'from' ? {} : { from: '' }) });
            }}
          >
            {UNDO_RANGES.map((r) => (
              <option key={r.id} value={r.id}>
                {r.label}
              </option>
            ))}
            {expert ? <option value="from">From a time…</option> : null}
          </select>
        </label>
        {expert && span.range === 'from' ? timeField('from', 'From') : null}
        {expert ? timeField('until', 'Until (empty = now)') : null}
        <Button disabled={run.isPending || refused !== null} onClick={() => attempt(() => run.mutate(null))}>
          Preview
        </Button>
      </div>
      {shown ? (
        <ErrorLine id={errId} className="px-4 pb-3 text-[12px]">
          {shown.text}
        </ErrorLine>
      ) : null}
      {refused ? <p className="px-4 pb-3 text-[12px] text-tx2">{refused}</p> : null}
      {span.until ? (
        <p className="px-4 pb-3 text-[12px] text-tx3">
          Only items changed in this range are undone. Each goes back to before its first change there, so what the same
          actor changed on it after the range is undone too.
        </p>
      ) : null}
      {changed.error ? <QueryLoadError what="who changed something in this range" q={changed} /> : null}
      {run.error ? <ErrorLine className="px-4 pb-3 text-[12px]">{errorMessage(run.error)}</ErrorLine> : null}
      {plan ? (
        <div className="border-t border-bd">
          {plan.changed ? (
            <p role="status" className="px-4 pt-3 text-[12px] text-yellow">
              The plan has changed since the preview, so nothing was undone. This is the new plan: check it before you
              undo.
            </p>
          ) : null}
          <p className="px-4 pt-3 pb-1.5 text-[13px] font-semibold">
            {plan.dry_run
              ? `Preview · ${changes.length === 1 ? '1 change' : `${changes.length} changes`} will be reverted`
              : `Done · ${plan.items.filter((i) => i.applied).length} applied`}
          </p>
          {plan.items.length === 0 ? (
            <Note>{`No changes by ${actorName(actor)} in this range.`}</Note>
          ) : (
            <ul className="divide-y divide-bd" aria-label="Undo plan">
              {plan.items.map((i, n) => (
                <li
                  key={`${i.entity}-${i.entity_id}-${n}`}
                  className="flex min-w-0 flex-wrap items-center gap-2 px-4 py-2"
                >
                  <Pill tone={ACTION_TONE[i.action] ?? 'gray'}>{i.action}</Pill>
                  <span className="font-mono text-[12px] text-tx2">{i.entity}</span>
                  <UndoTarget entity={i.entity} id={i.entity_id} label={i.label} />
                  {i.to_version ? <span className="font-mono text-[12px] text-tx3">{`→ v${i.to_version}`}</span> : null}
                  {i.reason ? <span className="w-full text-[12px] text-tx3">{i.reason}</span> : null}
                  {!plan.dry_run && i.applied ? <Pill tone="green">applied</Pill> : null}
                </li>
              ))}
            </ul>
          )}
          {plan.dry_run && changes.length > 0 ? (
            <div className="flex justify-end gap-2 border-t border-bd px-4 py-2.5">
              <Button onClick={reset}>Cancel</Button>
              <Button kind="primary" disabled={run.isPending} onClick={() => setConfirm(true)}>
                {`Undo ${changes.length === 1 ? '1 change' : `${changes.length} changes`}`}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      {confirm ? (
        <Dialog
          title={`Undo ${changes.length === 1 ? '1 change' : `${changes.length} changes`} by ${actorName(actor)}?`}
          onClose={() => setConfirm(false)}
          actions={
            <>
              <Button onClick={() => setConfirm(false)}>Cancel</Button>
              <Button kind="danger" disabled={run.isPending} onClick={() => run.mutate(plan)}>
                Undo
              </Button>
            </>
          }
        >
          Every change is reverted as a new version; things the actor created are deleted. Skipped items stay as they
          are.
        </Dialog>
      ) : null}
    </Card>
  );
}
