/**
 * Projects list (task 62, DESIGN §5 `Projects` / `ProjectsPhone`): status chips, sort, a table on desktop
 * (name + priority, current task, milestone progress, last run, tokens today, actions) and cards on phones; the
 * New project dialog shares the guided setup's new or existing repository form, provider choice and templates.
 */
import { useMutation, useQueries, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import type { MilestoneView, Project, Run, RunStats, Task } from '@vibem/shared';
import { deriveKeyPrefix, KEY_PREFIX_PATTERN, slugify, uniqueKeyPrefix, uniqueSlug } from '@vibem/shared/light';
import { ChevronDown, MoreHorizontal, Pin, Plus } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useDiscardGuard } from './DiscardGuard.js';
import { Link, useNavigate } from 'react-router';
import { api, ApiError, errorField, errorMessage } from '../lib/api.js';
import { ago, tokens } from '../ui/format.js';
import { Card, Chip, EmptyState, LoadError, ModePill, StatusPill } from '../ui/kit.js';
import { Skeleton } from '../ui/Skeleton.js';
import { PROVIDER_KIND, usableHosts, useGitProviders } from '../ui/git.js';
import {
  LATEST_RUNS_KEY,
  PROJECTS_KEY,
  latestRunPerProject,
  reactivateLabel,
  useAllProjects,
  useProjects,
  useTrash,
} from '../ui/projects.js';
import { usePins } from '../ui/pins.js';
import { PHONE_QUERY, useMediaQuery } from '../ui/media.js';
import { Sheet, SHEET_ROW } from '../ui/Sheet.js';
import { useKitMode } from '../ui/simple.js';
import { useSchedulerStatus } from '../ui/scheduler.js';
import { useMenuPlacement } from '../ui/useMenuPlacement.js';
import { ROW, RowLink, rowProps } from '../ui/rowlink.js';
import { TrashList } from './settings/DeleteProject.js';
import { DEFAULT_TEMPLATE_NAME } from './templates/Templates.js';
import { NewWorkshopDialog } from './workshop/NewWorkshop.js';
import { ImportFolderDialog } from './projects/ImportFolder.js';
import { ImportProjectDialog } from './projects/ProjectArchive.js';
import { DormantPill, KindPill } from './workshop/WorkshopSummary.js';
import { useLiveSearchParams } from '../ui/searchParams.js';
import { FirstProjectFields, firstProjectBody, remoteTestBody, type FirstProjectForm } from './FirstProjectFields.js';
import { useRemoteCheck } from './repos/RemoteCheck.js';
import { useBackCloses } from '../ui/backClose.js';
import { INPUT } from '../ui/fields.js';
import { Button } from './controls.js';
import { DialogFrame } from '../ui/frames.js';
import { DrainNotice } from './pause-points/PausePoints.js';
import { milestonesQuery } from './milestones/milestonesQuery.js';
import { startOfToday } from '../lib/startOfToday.js';

export const PROJECT_FILTERS = ['all', 'active', 'paused', 'done', 'archived', 'trash'] as const;
export type ProjectFilter = (typeof PROJECT_FILTERS)[number];
export const PROJECT_SORTS = { priority: 'Priority', name: 'Name', recent: 'Newest' } as const;
export type ProjectSort = keyof typeof PROJECT_SORTS;

export const PROJECTS_PAGE_KEYS = {
  runs: LATEST_RUNS_KEY,
  stats: ['runs', 'stats', 'projects-today'],
} as const;
export const currentTaskKey = (projectId: string) => ['tasks', 'current', projectId] as const;

/** Filter + sort for the list (archived only under their own chip); pinned projects first, in pin order (task 539). */
export function visibleProjects(
  list: Project[],
  filter: ProjectFilter,
  sort: ProjectSort,
  pinned: readonly string[] = [],
): Project[] {
  const shown = list.filter((p) => (filter === 'all' ? p.status !== 'archived' : p.status === filter));
  const by: Record<ProjectSort, (a: Project, b: Project) => number> = {
    priority: (a, b) => b.priority - a.priority || a.name.localeCompare(b.name),
    name: (a, b) => a.name.localeCompare(b.name),
    recent: (a, b) => b.created_at.localeCompare(a.created_at),
  };
  const pin = (p: Project) => {
    const i = pinned.indexOf(p.id);
    return i < 0 ? Number.MAX_SAFE_INTEGER : i;
  };
  const order = by[sort] ?? by.priority;
  return [...shown].sort((a, b) => pin(a) - pin(b) || order(a, b));
}

/**
 * The list's columns: expert mode has six; simple mode (VM-2204) four, plus Milestone when a project has one. The
 * status has no column: only a project that is not active says so, beside its key (VM-2753).
 */
export type ProjectColumn = 'project' | 'task' | 'milestone' | 'run' | 'today' | 'menu';
export function projectColumns(simple: boolean, anyMilestone: boolean): ProjectColumn[] {
  if (!simple) return ['project', 'task', 'milestone', 'run', 'today', 'menu'];
  return anyMilestone ? ['project', 'task', 'milestone', 'run', 'menu'] : ['project', 'task', 'run', 'menu'];
}

/** The desktop grid of a column set (static class names, so Tailwind sees them; phones stack the row). */
export function projectGrid(columns: readonly ProjectColumn[]): string {
  // Last run has the room for mode, result and age on one line (VM-2753).
  if (columns.includes('today')) {
    return 'grid-cols-[minmax(0,1.95fr)_minmax(0,1.85fr)_minmax(0,1.5fr)_minmax(0,1.95fr)_56px_32px]';
  }
  return columns.includes('milestone')
    ? 'grid-cols-[minmax(0,1.8fr)_minmax(0,2.1fr)_minmax(0,1.5fr)_minmax(0,1.5fr)_32px]'
    : 'grid-cols-[minmax(0,1.9fr)_minmax(0,2.4fr)_minmax(0,1.4fr)_32px]';
}

/** The status chips shown: All, the chosen one and those with a project (VM-2204, in both modes since VM-2753). */
export function shownFilters(active: ProjectFilter, count: (f: ProjectFilter) => number | undefined): ProjectFilter[] {
  return PROJECT_FILTERS.filter((f) => f === 'all' || f === active || (count(f) ?? 0) > 0);
}

/** What an empty list says under each chip (VM-2753); the trash has its own list. */
const EMPTY_FILTER: Record<Exclude<ProjectFilter, 'trash'>, { title: string; hint: string }> = {
  all: { title: 'All projects are archived', hint: 'They are under Archived.' },
  active: { title: 'No active projects', hint: 'Paused and done projects are under All.' },
  paused: { title: 'No paused projects', hint: 'Projects you pause appear here.' },
  done: { title: 'No done projects', hint: 'Projects marked as done appear here.' },
  archived: { title: 'No archived projects', hint: 'Projects you archive appear here.' },
};

/** The milestone being worked on: the first one in order that is not done. */
export function currentMilestone(ms: MilestoneView[]): MilestoneView | undefined {
  return [...ms].sort((a, b) => a.order - b.order).find((m) => m.status !== 'done');
}

export { latestRunPerProject, type ListRunItems } from '../ui/projects.js';

function useProjectsPageData(projectIds: readonly string[] | undefined) {
  const runs = useQuery({
    queryKey: PROJECTS_PAGE_KEYS.runs,
    queryFn: () =>
      latestRunPerProject(
        projectIds ?? [],
        async (query) => (await api.ops.listRuns({ query: query as never })).items as Run[],
      ),
    enabled: projectIds !== undefined,
  });
  const stats = useQuery({
    queryKey: PROJECTS_PAGE_KEYS.stats,
    queryFn: async () =>
      (await api.ops.getRunStats({ query: { group_by: 'project_id', since: startOfToday() } as never })) as RunStats,
    refetchInterval: 60_000,
  });
  const lastRun = new Map<string, Run>();
  for (const r of runs.data ?? []) if (!lastRun.has(r.project_id)) lastRun.set(r.project_id, r);
  const today = new Map<string, number>();
  for (const g of stats.data?.groups ?? []) {
    const id = (g.key as Record<string, string | null>).project_id;
    if (id) today.set(id, g.input + g.output);
  }
  return { lastRun, today, runs, stats };
}

export function ProjectsPage() {
  const [params, setParams] = useLiveSearchParams();
  const filter = (PROJECT_FILTERS as readonly string[]).includes(params.get('status') ?? '')
    ? (params.get('status') as ProjectFilter)
    : 'all';
  const sortParam = params.get('sort') ?? 'priority';
  const sort: ProjectSort = sortParam in PROJECT_SORTS ? (sortParam as ProjectSort) : 'priority';
  const [creating, setCreating] = useState<NewKind | null>(() =>
    params.get('new') === '1' ? 'product' : params.get('new') === 'workshop' ? 'workshop' : null,
  );
  // `?new=1` (command palette "New project…", task 385) opens the dialog once; drop the flag from the URL.
  useEffect(() => {
    const kind = params.get('new');
    if (kind !== '1' && kind !== 'workshop') return;
    setCreating(kind === 'workshop' ? 'workshop' : 'product');
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('new');
        return next;
      },
      { replace: true },
    );
  }, [params, setParams]);
  const projects = useProjects();
  const { lastRun, today, runs, stats } = useProjectsPageData(projects.data?.map((p) => p.id));
  const all = projects.data ?? [];
  const pins = usePins();
  const list = visibleProjects(all, filter, sort, pins.pinned);
  // Simple mode (VM-2204, research VM-2180 A): four columns (Milestone only when a project has one), no zero-count
  // chips, Sort behind a button, no key · priority, task key, mode pill or tokens.
  const simple = useKitMode() === 'simple';
  const [sorting, setSorting] = useState(false);
  const anyMilestone = useQueries({
    queries: simple && filter !== 'trash' ? list.map((p) => milestonesQuery(p.id)) : [],
    combine: (rs) => rs.some((r) => currentMilestone(r.data ?? []) !== undefined),
  });
  const columns = projectColumns(simple, anyMilestone);
  const grid = projectGrid(columns);
  const trash = useTrash();
  // Counts only of a loaded list (VM-2087): no zeros while it loads or after a failed read.
  const count = (s: ProjectFilter): number | undefined =>
    s === 'trash'
      ? trash.data?.length
      : !projects.data
        ? undefined
        : s === 'all'
          ? all.filter((p) => p.status !== 'archived').length
          : all.filter((p) => p.status === s).length;
  const set = (key: string, value: string | null) => {
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value === null) next.delete(key);
        else next.set(key, value);
        return next;
      },
      { replace: true },
    );
  };

  return (
    <div className="mx-auto flex max-w-[1240px] flex-col gap-3">
      <div className="flex flex-wrap items-center gap-1.5">
        {shownFilters(filter, count).map((f) => (
          <Chip key={f} active={filter === f} onClick={() => set('status', f === 'all' ? null : f)} count={count(f)}>
            {f === 'all' ? 'All' : f[0]!.toUpperCase() + f.slice(1)}
          </Chip>
        ))}
        <div className="ml-auto flex items-center gap-3">
          {simple && !sorting && sort === 'priority' ? (
            <button
              type="button"
              aria-expanded={false}
              onClick={() => setSorting(true)}
              className="inline-flex h-8 items-center gap-1 rounded-md border border-bd px-2.5 text-[12px] text-tx2 hover:bg-s2 max-md:h-11"
            >
              Sort
            </button>
          ) : (
            <label className="flex items-center gap-1.5 text-[12px] text-tx2">
              Sort
              <select
                value={sort}
                onChange={(e) => set('sort', e.target.value === 'priority' ? null : e.target.value)}
                className="h-8 rounded-md border border-bd bg-s1 px-2 text-[12px] text-tx max-md:h-11"
              >
                {Object.entries(PROJECT_SORTS).map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
          )}
          <NewMenu onPick={setCreating} />
        </div>
      </div>
      {filter === 'trash' ? (
        <TrashList />
      ) : projects.error ? (
        <LoadError
          what="the projects"
          error={projects.error}
          retrying={projects.isFetching}
          onRetry={() => void projects.refetch()}
        />
      ) : projects.isPending ? (
        <Skeleton cards={[6]} />
      ) : list.length === 0 ? (
        all.length === 0 && filter === 'all' ? (
          <EmptyState title="No projects yet">Create one with New, or describe it to the Controller.</EmptyState>
        ) : (
          <EmptyState title={EMPTY_FILTER[filter].title}>{EMPTY_FILTER[filter].hint}</EmptyState>
        )
      ) : (
        <Card>
          <div
            data-testid="projects-head"
            className={`grid ${grid} gap-3 border-b border-bd px-4 py-2 text-[11px] font-semibold tracking-wide text-tx3 uppercase max-lg:hidden`}
          >
            <span>Project</span>
            <span>Current task</span>
            {columns.includes('milestone') ? <span>Milestone</span> : null}
            <span>Last run</span>
            {columns.includes('today') ? <span className="text-right">Today</span> : null}
            {/* The menu's column has no name; the cell keeps header and rows on the same tracks. */}
            <span />
          </div>
          <ul className="divide-y divide-bd">
            {list.map((p) => (
              <ProjectRow
                key={p.id}
                project={p}
                lastRun={lastRun.get(p.id)}
                today={today.get(p.id) ?? 0}
                runs={runs}
                stats={stats}
                pinned={pins.isPinned(p.id)}
                onTogglePin={() => pins.toggle(p.id)}
                columns={columns}
              />
            ))}
          </ul>
        </Card>
      )}
      {creating === 'product' && <NewProjectDialog onClose={() => setCreating(null)} />}
      {creating === 'workshop' && <NewWorkshopDialog onClose={() => setCreating(null)} />}
      {creating === 'folder' && <ImportFolderDialog onClose={() => setCreating(null)} />}
      {creating === 'import' && <ImportProjectDialog onClose={() => setCreating(null)} />}
    </div>
  );
}

type NewKind = 'product' | 'workshop' | 'folder' | 'import';

/**
 * "+ New ▾" (task 331, DESIGN `NewWorkshop`): Project or Workshop, a folder as a workshop (VM-2834), or a project
 * archive from another master (VM-773).
 */
function NewMenu({ onPick }: { onPick: (kind: NewKind) => void }) {
  const [open, setOpen] = useState(false);
  const simple = useKitMode() === 'simple';
  const [more, setMore] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !box.current?.contains(e.target as globalThis.Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);
  useBackCloses(open, () => setOpen(false));
  const item = (kind: NewKind, title: string, hint: string) => (
    <button
      type="button"
      role="menuitem"
      onClick={() => {
        setOpen(false);
        onPick(kind);
      }}
      className="flex w-full flex-col px-3 py-2 text-start hover:bg-s2"
    >
      <span className="text-[13px] font-semibold">{title}</span>
      <span className="text-[12px] text-tx3">{hint}</span>
    </button>
  );
  return (
    <div ref={box} className="relative">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="inline-flex h-9 items-center gap-1.5 rounded-md bg-ac px-3 text-[13px] font-semibold text-ac-tx hover:bg-ac2"
      >
        <Plus size={14} aria-hidden="true" /> New <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open &&
        (simple ? (
          // Simple mode (VM-2204): plain descriptions, the archive import under More options.
          <div role="menu" className="absolute right-0 z-30 mt-1 w-64 rounded-lg border border-bd bg-s1 py-1 shadow-xl">
            {item('product', 'Project', 'Software project: agents plan, build and test it')}
            {item('workshop', 'Workshop', 'Chat workspace: ask an agent for one-off jobs')}
            {item('folder', 'Import a folder', 'Your files become a workshop')}
            {more ? (
              item('import', 'Restore an exported project…', 'a project exported from another install')
            ) : (
              <button
                type="button"
                role="menuitem"
                aria-expanded={false}
                onClick={() => setMore(true)}
                className="flex w-full items-center gap-1 border-t border-bd px-3 py-2 text-start text-[12px] text-tx2 hover:bg-s2"
              >
                <span aria-hidden>›</span> More options
              </button>
            )}
          </div>
        ) : (
          <div role="menu" className="absolute right-0 z-30 mt-1 w-64 rounded-lg border border-bd bg-s1 py-1 shadow-xl">
            {item('product', 'Project', 'repos, backlog, autonomous loop')}
            {item('workshop', 'Workshop', 'chat-first, ad-hoc or rare work')}
            {item('folder', 'Import a folder', 'your files as a workshop')}
            {item('import', 'Import an archive', 'a project exported from a master')}
          </div>
        ))}
    </div>
  );
}

type RowRead = Pick<UseQueryResult, 'data' | 'error'>;

/** In place of a value whose read has no answer (VM-2738): a grey bar while it is out, a dash with the reason once it failed. */
function Unread({ q, bar = 'w-20' }: { q: RowRead; bar?: string }) {
  if (!q.error) {
    return (
      <span data-testid="unread">
        <span
          aria-hidden="true"
          className={`inline-block h-3 max-w-full animate-pulse rounded bg-s3 align-middle ${bar}`}
        />
        <span className="sr-only">Loading…</span>
      </span>
    );
  }
  const why = `Could not load: ${errorMessage(q.error)}`;
  return (
    <span title={why}>
      <span aria-hidden="true">–</span>
      <span className="sr-only">{why}</span>
    </span>
  );
}

function ProjectRow({
  project,
  lastRun,
  today,
  runs,
  stats,
  pinned,
  onTogglePin,
  columns = projectColumns(false, true),
}: {
  project: Project;
  lastRun: Run | undefined;
  today: number;
  /** The reads behind `lastRun` and `today`: without data the row knows neither. */
  runs: RowRead;
  stats: RowRead;
  pinned: boolean;
  onTogglePin: () => void;
  columns?: readonly ProjectColumn[];
}) {
  const simple = !columns.includes('today');
  const task = useQuery({
    queryKey: currentTaskKey(project.id),
    queryFn: async () =>
      (
        (await api.ops.listTasks({
          params: { id: project.id },
          query: { status: 'in_progress', limit: 1 } as never,
        })) as { items: Task[] }
      ).items[0] ?? null,
    staleTime: 30_000,
  });
  const ms = useQuery(milestonesQuery(project.id));
  const m = currentMilestone(ms.data ?? []);
  // Pause after cycle (VM-3195): the row says so, with what it waits for and Cancel drain.
  const entry = useSchedulerStatus().data?.projects.find((p) => p.project_id === project.id);
  const drain = project.status === 'active' ? entry?.pause?.draining : undefined;
  const href = `/projects/${encodeURIComponent(project.slug)}`;
  return (
    <li
      {...rowProps()}
      className={`${ROW} grid ${projectGrid(columns)} items-center gap-3 px-4 py-3 text-[13px] max-lg:grid-cols-[minmax(0,1fr)_auto] max-lg:gap-y-1.5`}
    >
      <div className="min-w-0">
        {/* VM-384: the name has the room (up to two lines), the kind/dormant pills sit on the meta line. */}
        <div className="flex min-w-0 items-start gap-1.5">
          <RowLink to={href} className="min-w-0 font-[650] hover:underline" title={project.name}>
            {/* Clamped inside the link: a clamp on the link itself cuts its 44 px hit area (VM-2708). */}
            <span className="line-clamp-2 [overflow-wrap:anywhere]">{project.name}</span>
          </RowLink>
          {pinned ? (
            <Pin size={12} fill="currentColor" className="mt-1 shrink-0 text-ac" aria-label="pinned" role="img" />
          ) : null}
        </div>
        <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
          {simple ? null : (
            <span className="truncate font-mono text-[11px] text-tx3">
              {project.key_prefix} · P{project.priority}
            </span>
          )}
          {project.status === 'active' ? null : <StatusPill status={project.status} />}
          <KindPill kind={project.kind} />
          <DormantPill project={project} />
        </div>
      </div>
      <div className="line-clamp-2 min-w-0 text-tx2 [overflow-wrap:anywhere] max-lg:col-span-2">
        {task.data ? (
          <>
            {simple ? null : (
              <>
                <span className="font-mono text-tx3">{task.data.key}</span>{' '}
              </>
            )}
            {task.data.title}
          </>
        ) : (
          <span className="text-tx3">
            {task.data === undefined ? <Unread q={task} bar="w-40" /> : 'no task in progress'}
          </span>
        )}
      </div>
      {columns.includes('milestone') ? (
        <div className="min-w-0 max-lg:col-span-2">
          {m ? (
            <MilestoneBar m={m} />
          ) : (
            <span className="text-[12px] text-tx3">{ms.data ? 'no milestone' : <Unread q={ms} />}</span>
          )}
        </div>
      ) : null}
      <div className="min-w-0 text-[12px] text-tx3">
        {lastRun ? (
          <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
            {simple ? null : <ModePill mode={lastRun.mode} />}
            <StatusPill status={lastRun.status} />
            <span className="whitespace-nowrap">
              {ago(lastRun.ended_at ?? lastRun.started_at ?? lastRun.created_at)}
            </span>
          </div>
        ) : runs.data === undefined ? (
          <Unread q={runs} bar="w-32" />
        ) : (
          'no runs yet'
        )}
      </div>
      {columns.includes('today') ? (
        <div className="text-right font-mono text-[12px] text-tx2 max-lg:text-start">
          {stats.data === undefined ? <Unread q={stats} bar="w-9" /> : tokens(today)}
          <span className="text-tx3 lg:hidden"> tok today</span>
        </div>
      ) : null}
      {/* At the row's right end; below lg in the corner beside the name. */}
      <div className="justify-self-end max-lg:col-start-2 max-lg:row-start-1 max-lg:self-start">
        <RowMenu project={project} pinned={pinned} onTogglePin={onTogglePin} />
      </div>
      {drain ? (
        <div className="col-span-full min-w-0" data-row-stop="">
          <DrainNotice projectId={project.id} projectName={project.name} waiting={drain.waiting} compact />
        </div>
      ) : null}
    </li>
  );
}

/** The row's "⋯" menu (task 539): Pin / Unpin, Resume / Unarchive / Reopen (VM-2099), Open board, Settings; a bottom sheet on phones. */
function RowMenu({ project, pinned, onTogglePin }: { project: Project; pinned: boolean; onTogglePin: () => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const phone = useMediaQuery(PHONE_QUERY);
  // The phone's sheet has its own focus, Escape, Back and outside click.
  const listed = open && !phone;
  const { button, menu, style } = useMenuPlacement(listed);
  const placed = listed && style.visibility !== 'hidden';
  useEffect(() => {
    // A hidden entry takes no focus: only once the menu has its place.
    if (placed) menu.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
  }, [placed, menu]);
  useEffect(() => {
    if (!listed) return;
    const close = (e: MouseEvent) => !box.current?.contains(e.target as globalThis.Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', esc);
    };
  }, [listed, button]);
  useBackCloses(listed, () => setOpen(false));
  const qc = useQueryClient();
  const reactivate = project.kind === 'workshop' ? null : reactivateLabel(project.status);
  const resume = useMutation({
    mutationFn: () => api.ops.resumeProject({ params: { id: project.id } }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['projects'] }),
  });
  const href = `/projects/${encodeURIComponent(project.slug)}`;
  const pinnable = project.status === 'active' || project.status === 'paused' || project.status === 'done';
  const items: { label: string; run: () => void }[] = [
    ...(pinnable || pinned ? [{ label: pinned ? 'Unpin project' : 'Pin project', run: onTogglePin }] : []),
    ...(reactivate ? [{ label: `${reactivate} project`, run: () => resume.mutate() }] : []),
    { label: 'Open board', run: () => void navigate(`${href}/board`) },
    { label: 'Settings', run: () => void navigate(`${href}/settings`) },
  ];
  const entries = (className: string, role?: 'menuitem') =>
    items.map((it) => (
      <button
        key={it.label}
        type="button"
        role={role}
        onClick={() => {
          setOpen(false);
          it.run();
        }}
        className={className}
      >
        {it.label}
      </button>
    ));
  return (
    <div ref={box} className="relative shrink-0" data-row-stop="">
      <button
        ref={button}
        type="button"
        aria-haspopup={phone ? 'dialog' : 'menu'}
        aria-expanded={open}
        aria-label={`${project.name} actions`}
        onClick={() => setOpen((o) => !o)}
        className="flex size-8 items-center justify-center rounded-md text-tx3 hover:bg-s3 hover:text-tx"
      >
        <MoreHorizontal size={16} aria-hidden="true" />
      </button>
      {listed ? (
        <div
          ref={menu}
          role="menu"
          style={style}
          className="z-30 w-44 rounded-lg border border-bd bg-s1 py-1 shadow-xl"
        >
          {entries(
            'flex h-9 w-full items-center px-3 text-start text-[13px] text-tx hover:bg-s2 focus:bg-s2 focus:outline-none',
            'menuitem',
          )}
        </div>
      ) : null}
      {open && phone ? (
        <Sheet title={project.name} label={`${project.name} actions`} onClose={() => setOpen(false)}>
          {entries(SHEET_ROW)}
        </Sheet>
      ) : null}
      {resume.isError && !open ? (
        <p
          role="alert"
          className="absolute right-0 z-30 mt-1 w-56 rounded-lg border border-bd bg-s1 px-3 py-2 text-[12px] text-red shadow-xl"
        >
          {`${reactivate ?? 'Resume'} failed: ${errorMessage(resume.error)}`}
        </p>
      ) : null}
    </div>
  );
}

function MilestoneBar({ m }: { m: MilestoneView }) {
  const total = Math.max(0, m.progress.total - m.progress.cancelled);
  const pct = total ? (m.progress.done / total) * 100 : 0;
  return (
    <div className="min-w-0" title={`${m.key} ${m.title}: ${m.progress.done} of ${total} done`}>
      <div className="flex items-center gap-2 text-[12px]">
        <span className="font-mono text-tx3">{m.key}</span>
        <span className="min-w-0 flex-1 truncate text-tx2">{m.title}</span>
        <span className="shrink-0 font-mono text-tx3">{`${m.progress.done}/${total}`}</span>
      </div>
      <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-s3">
        <span className="block h-full rounded-full bg-green" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

/** A short slug stays on one line (no `shop-` / `2` split); a long one may break anywhere rather than overflow. */
const slugWrap = (slug: string) => (slug.length <= 24 ? 'whitespace-nowrap' : 'break-all');

/**
 * The hint under the new project's name: the folder and repos it will really get. A taken slug gets `-2`, `-3`, … on
 * the master (`uniqueSlug`, SPEC §4.2), and a project of the same name is named before Create (VM-2070), for an
 * existing repository too (VM-2553). `projects` includes the trash: a project there keeps its slug.
 */
export function NewProjectNameHint({
  name,
  source,
  projects,
}: {
  name: string;
  source: FirstProjectForm['source'];
  projects: readonly (Pick<Project, 'slug' | 'name'> & Partial<Pick<Project, 'status'>>)[] | undefined;
}) {
  const trimmed = name.trim();
  const attached = <p className="mt-1.5 text-[12px] text-tx3">The repository will be attached to this project.</p>;
  if (!trimmed) {
    if (source === 'existing') return attached;
    return <p className="mt-1.5 text-[12px] text-tx3">Folder and repos are created automatically; rename any time.</p>;
  }
  const slugs = new Set((projects ?? []).map((p) => p.slug));
  const base = slugify(trimmed);
  const slug = uniqueSlug(base, (s) => slugs.has(s));
  const folded = trimmed.toLocaleLowerCase();
  const named = (projects ?? []).filter((p) => p.name.trim().toLocaleLowerCase() === folded);
  // A live project of that name is the one to tell apart; the trash only explains a taken slug.
  const sameName = named.find((p) => p.status !== 'deleted') ?? named[0];
  if (!sameName && slug === base) {
    if (source === 'existing') return attached;
    return (
      <p className="mt-1.5 text-[12px] text-tx3">
        Folder and repos: <span className={`${slugWrap(slug)} font-mono text-tx2`}>{slug}</span> · created automatically
        · rename any time
      </p>
    );
  }
  return (
    <p className="mt-1.5 text-[12px] text-yellow" role="status">
      {sameName ? (
        <>
          A project named “{sameName.name}” {sameName.status === 'deleted' ? 'is in the trash' : 'already exists'} (
          <span className={`${slugWrap(sameName.slug)} font-mono`}>{sameName.slug}</span>).{' '}
        </>
      ) : (
        <>
          <span className={`${slugWrap(base)} font-mono`}>{base}</span> is taken.{' '}
        </>
      )}
      This one gets folder and repos <span className={`${slugWrap(slug)} font-mono`}>{slug}</span>; pick another name to
      tell them apart.
    </p>
  );
}

type Prefixed = Pick<Project, 'slug' | 'name' | 'key_prefix'>;

/** The key prefix the master gives a new project of this name; '' without a name (VM-2819). */
export function suggestedKeyPrefix(name: string, projects: readonly Prefixed[] | undefined): string {
  if (!name.trim()) return '';
  const slugs = new Set((projects ?? []).map((p) => p.slug));
  const slug = uniqueSlug(slugify(name.trim()), (s) => slugs.has(s));
  return uniqueKeyPrefix(deriveKeyPrefix(slug, name.trim()), new Set((projects ?? []).map((p) => p.key_prefix)));
}

/** Why the master would refuse this key prefix, or null. */
export function keyPrefixProblem(prefix: string, projects: readonly Prefixed[] | undefined): string | null {
  if (!KEY_PREFIX_PATTERN.test(prefix)) return 'Use 1 to 10 letters A–Z and digits, starting with a letter.';
  const taken = (projects ?? []).find((p) => p.key_prefix === prefix);
  return taken ? `${prefix} is already used by ${taken.name}.` : null;
}

/** The refusal of `POST /projects` that is about the key prefix, for its field. */
export function keyPrefixError(err: unknown): string | null {
  const taken =
    err instanceof ApiError &&
    err.status === 409 &&
    (err.details as { field?: unknown } | undefined)?.field === 'key_prefix';
  return taken || errorField(err) === 'key_prefix' ? errorMessage(err) : null;
}

/** New project › More options › Key prefix: the suggestion until the owner types another one (VM-2819). */
export function KeyPrefixField({
  value,
  suggested,
  error,
  onChange,
}: {
  /** What the owner typed; null = the suggestion. */
  value: string | null;
  suggested: string;
  error: string | null;
  onChange: (value: string | null) => void;
}) {
  const shown = value ?? suggested;
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor="new-project-prefix" className="text-[12px] text-tx2">
        Key prefix
      </label>
      <input
        id="new-project-prefix"
        value={shown}
        maxLength={10}
        autoComplete="off"
        autoCapitalize="characters"
        spellCheck={false}
        aria-invalid={error ? true : undefined}
        aria-describedby="new-project-prefix-note"
        onChange={(e) => onChange(e.target.value.toUpperCase())}
        // Left empty: back to the suggestion.
        onBlur={() => value === '' && onChange(null)}
        className={`${INPUT} font-mono`}
      />
      <p
        id="new-project-prefix-note"
        role={error ? 'alert' : undefined}
        className={`text-[12px] ${error ? 'text-red' : 'text-tx3'}`}
      >
        {error ??
          (shown ? `Tasks get keys like ${shown}-1. ` : 'Starts every task key. ') + 'It cannot be changed later.'}
      </p>
    </div>
  );
}

export function NewProjectDialog({ onClose }: { onClose: () => void }) {
  const [form, setForm] = useState<FirstProjectForm>({
    source: 'new',
    name: '',
    description: '',
    url: '',
    credential: null,
    template: DEFAULT_TEMPLATE_NAME,
    sample: false,
  });
  // Git provider (decision 59, task 413): offered when there is a choice; the default is preselected.
  const providers = useGitProviders();
  const choices = usableHosts(providers.data ?? []).filter((g) => g.kind !== 'none' || g.is_default);
  // Taken slugs and names (VM-2070): the internal project too, its slug is taken as well.
  const allProjects = useAllProjects();
  // A project in the trash keeps its slug and key prefix until it is purged (VM-2553).
  const trash = useTrash();
  const taken = allProjects.data && [...allProjects.data, ...(trash.data ?? [])];
  const [provider, setProvider] = useState('');
  const simple = useKitMode() === 'simple';
  const [prefix, setPrefix] = useState<string | null>(null);
  const prefixProblem = prefix ? keyPrefixProblem(prefix, taken) : null;
  const navigate = useNavigate();
  const client = useQueryClient();
  const projectBody = firstProjectBody(form);
  // Typed text asks before it goes (VM-2715), as in the other forms.
  const { requestClose, question } = useDiscardGuard({
    dirty: [form.name, form.description, form.url, prefix].some((v) => !!v?.trim()),
    what: 'the new project',
    onClose,
  });
  const create = useMutation({
    mutationFn: () =>
      api.ops.createProject({
        body: {
          ...('body' in projectBody ? projectBody.body : {}),
          ...(provider ? { git_provider: provider } : {}),
          ...(prefix ? { key_prefix: prefix } : {}),
        } as never,
      }),
    onSuccess: () => void client.invalidateQueries({ queryKey: PROJECTS_KEY }),
  });
  // Given to mutate(), not to the mutation: a dialog closed while creating no longer moves the page (VM-2552).
  const openCreated = (p: Pick<Project, 'slug'>) => {
    onClose();
    void navigate(`/projects/${encodeURIComponent(p.slug)}`);
  };
  const prefixRefused = keyPrefixError(create.error);
  // An existing repository is tested first (VM-2185); a failure asks for "Create anyway".
  const remote = useRemoteCheck(remoteTestBody(form), provider || undefined);
  // A refusal at a field may be scrolled out of sight while the button stays in view (VM-2747): bring it back.
  const checkBox = useRef<HTMLDivElement>(null);
  const prefixBox = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (remote.blocked) checkBox.current?.scrollIntoView({ block: 'nearest' });
  }, [remote.blocked]);
  useEffect(() => {
    if (prefixRefused) prefixBox.current?.scrollIntoView({ block: 'nearest' });
  }, [prefixRefused]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if ('problem' in projectBody || prefixProblem || remote.pending || create.isPending) return;
    void remote.gate().then((go) => go && create.mutate(undefined, { onSuccess: openCreated }));
  };
  return (
    <>
      <DialogFrame
        title="New project"
        size="form"
        anchor="top"
        onClose={requestClose}
        onSubmit={submit}
        error={
          create.error && !prefixRefused ? (
            <p id="new-project-err" role="alert" className="shrink-0 border-t border-bd px-4 py-3 text-[13px] text-red">
              {errorMessage(create.error)}
            </p>
          ) : null
        }
        actions={
          <>
            <Button onClick={requestClose}>Cancel</Button>
            <Button
              kind="primary"
              type="submit"
              disabled={'problem' in projectBody || prefixProblem !== null || create.isPending || remote.pending}
            >
              {create.isPending
                ? 'Creating…'
                : remote.pending
                  ? 'Testing access…'
                  : remote.blocked
                    ? 'Create anyway'
                    : 'Create project'}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <FirstProjectFields
            form={form}
            setForm={setForm}
            // The server refused the name (VM-2055): the field is marked and points at the message.
            nameErrorId={errorField(create.error) === 'name' ? 'new-project-err' : undefined}
            problem={'problem' in projectBody ? projectBody.problem : null}
            intro={false}
            showSample={false}
            autoFocusName
            remoteCheck={remote.view ? <div ref={checkBox}>{remote.view}</div> : null}
            nameHint={<NewProjectNameHint name={form.name} source={form.source} projects={taken} />}
          />
        </div>
        {choices.length > 1 ? (
          <label className="mt-3 flex flex-col gap-1 text-[12px] text-tx2">
            Git provider
            <select
              value={provider || (choices.find((g) => g.is_default)?.name ?? '')}
              onChange={(e) => setProvider(e.target.value)}
              className={INPUT}
            >
              {choices.map((g) => (
                <option key={g.name} value={g.name}>
                  {`${g.name} · ${PROVIDER_KIND[g.kind] ?? g.kind}${g.is_default ? ' (default)' : ''}`}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {simple ? null : (
          <details className="group mt-3" open={prefixRefused ? true : undefined}>
            <summary className="inline-flex min-h-8 cursor-pointer items-center gap-1 text-[12px] text-tx2 hover:text-tx max-md:min-h-11">
              <span aria-hidden className="inline-block transition-transform group-open:rotate-90">
                ›
              </span>
              More options
            </summary>
            <div ref={prefixBox} className="mt-1">
              <KeyPrefixField
                value={prefix}
                suggested={suggestedKeyPrefix(form.name, taken)}
                error={prefixProblem ?? prefixRefused}
                onChange={(v) => {
                  setPrefix(v);
                  if (prefixRefused) create.reset();
                }}
              />
            </div>
          </details>
        )}
        <p className="mt-3 text-[12px] text-tx3">
          Or describe what you want to the{' '}
          <Link to="/controller" onClick={onClose} className="text-blue hover:underline">
            Controller
          </Link>{' '}
          and it plans the project and picks a template for you.
        </p>
      </DialogFrame>
      {question}
    </>
  );
}
