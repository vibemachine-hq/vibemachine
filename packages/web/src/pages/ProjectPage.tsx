/**
 * Project page frame (task 62, DESIGN §4 `ProjectTabs`): header with the name (rename in place), status, Pause /
 * Resume and Run now ▾ (auto, dev, test, merge), then the tabs of SPEC §14. Each tab's screen arrives with its own
 * task (Board: task 63, Milestones: task 64); until then the tab says what will be there.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Project, Repo, Run } from '@vibem/shared';
import { ArrowUpRight, ChevronDown, Pause, Pencil, Pin, Play } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, NavLink, useNavigate, useParams } from 'react-router';
import { ApiError, api, errorMessage } from '../lib/api.js';
import { EmptyState, Note, SCROLL_FADE, StatusPill } from '../ui/kit.js';
import { useActiveInView } from '../ui/scroll.js';
import { PROJECTS_KEY } from '../ui/projects.js';
import { recordRecentProject, usePins } from '../ui/pins.js';
import { useDocumentTitle } from '../shell/Shell.js';
import { BoardPage, useBoardTasks, useMilestones } from './board/BoardPage.js';
import { MilestonesPage } from './milestones/MilestonesPage.js';
import { RunPage } from './runs/RunPage.js';
import { ChatsPage } from './chats/ChatsPage.js';
import { EnvironmentsSection } from './environments/EnvironmentsSection.js';
import { AutomationsPanel } from './automations/AutomationsPanel.js';
import { SchedulesSection } from './automations/SchedulesSection.js';
import { ContainersPanel } from './containers/ContainersPanel.js';
import { MemoryPage } from './memory/MemoryPage.js';
import { ReposPage, reposKey } from './repos/ReposPage.js';
import { RunsPage } from './runs/RunsPage.js';
import { WorkbenchPage } from './workbench/WorkbenchPage.js';
import { ControllerChat, refreshAfter } from './controller/ControllerChat.js';
import { ProjectSettings, useProjectConfig } from './settings/ProjectSettings.js';
import { RunbooksPage } from './workshop/RunbooksPage.js';
import { DormantPill, KindPill, WorkshopSummary } from './workshop/WorkshopSummary.js';
import { Button, Dialog } from './controls.js';
import { ProjectSchedulerLine } from '../ui/scheduler.js';

/** Tabs in DESIGN order; `task` = the backlog task that builds the screen. */
export const PROJECT_TABS = [
  { path: 'controller', label: 'Controller', task: 76, what: 'The pinned chat with the project controller.' },
  { path: 'board', label: 'Board', task: 63, what: 'Tasks by status with filters and the task drawer.' },
  { path: 'milestones', label: 'Milestones', task: 64, what: 'Milestones with progress and acceptance.' },
  { path: 'runs', label: 'Runs', task: 66, what: 'Runs of this project, live, with transcripts.' },
  { path: 'chats', label: 'Chats', task: 80, what: 'Manual chats with Claude or Codex in the project.' },
  { path: 'workbench', label: 'Workbench', task: 168, what: 'Files, browser and terminals of the workspace.' },
  { path: 'containers', label: 'Containers', task: 182, what: 'Containers, images and volumes of this project.' },
  { path: 'memory', label: 'Memory', task: 69, what: 'Decisions, facts, state and run summaries.' },
  { path: 'repos', label: 'Repos', task: 339, what: 'Repositories with their roles and branches.' },
  { path: 'automations', label: 'Automations', task: 357, what: 'Rules that react to events.' },
  { path: 'runbooks', label: 'Runbooks', task: 331, what: 'Saved procedures, run on demand or on a schedule.' },
  { path: 'settings', label: 'Settings', task: 70, what: 'Config overrides, prompts, MCP and the danger zone.' },
] as const;

export type ProjectTab = (typeof PROJECT_TABS)[number];

/**
 * Tabs of a workshop (task 331, DESIGN `Workshop`): chat-first — Chat (default), Files, Runbooks, Memory, then the
 * rest; no Milestones (an optional backlog lives on the Board).
 */
const WORKSHOP_ORDER = [
  'chats',
  'workbench',
  'runbooks',
  'memory',
  'controller',
  'board',
  'runs',
  'repos',
  'automations',
  'containers',
  'settings',
] as const;
const WORKSHOP_LABELS: Partial<Record<ProjectTab['path'], string>> = { chats: 'Chat', workbench: 'Files' };

export function projectTabs(kind: Project['kind']): { tab: ProjectTab; label: string }[] {
  if (kind !== 'workshop') return PROJECT_TABS.map((tab) => ({ tab, label: tab.label }));
  return WORKSHOP_ORDER.map((path) => {
    const tab = PROJECT_TABS.find((t) => t.path === path)!;
    return { tab, label: WORKSHOP_LABELS[path] ?? tab.label };
  });
}

export const RUN_MODES = [
  { mode: null, label: 'Auto', hint: 'merge → due test → dev' },
  { mode: 'dev', label: 'Dev', hint: 'work on the next task' },
  { mode: 'test', label: 'Test', hint: 'verify tasks in review' },
  { mode: 'merge', label: 'Merge', hint: 'resolve a merge task' },
] as const;

export const projectKey = (slug: string) => ['projects', 'one', slug] as const;

const CLOSED_TASK = new Set(['done', 'cancelled']);

/**
 * Header meta and tab counts (task 383): open tasks (Board), live runs (Runs), repos and the current milestone (the
 * first open one by order). Queries share the keys of the pages that show the same data.
 */
export function useProjectStats(project: Project) {
  const tasks = useBoardTasks(project.id);
  const milestones = useMilestones(project.id);
  const repos = useQuery({
    queryKey: reposKey(project.id),
    queryFn: async () =>
      (await api.ops.listRepos({ params: { id: project.id }, query: { limit: 100 } as never })).items as Repo[],
  });
  const live = useQuery({
    queryKey: ['runs', 'live', project.id],
    queryFn: async () =>
      (
        await api.ops.listRuns({
          query: { project: project.id, limit: 50, filter: { status: 'starting,running' } } as never,
        })
      ).items as Run[],
    refetchInterval: 30_000,
  });
  const current = [...(milestones.data ?? [])].sort((a, b) => a.order - b.order).find((m) => m.status === 'open');
  return {
    openTasks: tasks.data ? tasks.data.filter((t) => !CLOSED_TASK.has(t.status)).length : null,
    liveRuns: live.data ? live.data.length : null,
    repos: repos.data ? repos.data.length : null,
    milestone: current ? `${current.key} ${current.title}` : null,
  };
}

export function ProjectPage() {
  const { slug = '', '*': rest = '' } = useParams();
  const q = useQuery({
    queryKey: projectKey(slug),
    queryFn: () => api.ops.getProject({ params: { id: slug } }),
  });
  const tabs = projectTabs(q.data?.kind ?? 'product');
  const current = tabs.find((t) => rest.split('/')[0] === t.tab.path) ?? tabs[0]!;
  const tab = current.tab;
  const runId = tab.path === 'runs' || tab.path === 'chats' ? rest.split('/')[1] : undefined;
  useDocumentTitle(q.data ? `${q.data.name} · ${current.label}` : null);
  // Phones: the tab row scrolls sideways; keep the active tab in view (task 347).
  const navRef = useActiveInView<HTMLElement>(`${tab.path}|${q.data !== undefined}`);
  if (q.error) {
    return (
      <EmptyState title="Project not found">
        {q.error instanceof ApiError && q.error.status === 404
          ? `There is no project “${slug}”.`
          : errorMessage(q.error)}{' '}
        <Link className="text-blue hover:underline" to="/projects">
          All projects
        </Link>
      </EmptyState>
    );
  }
  if (!q.data) return <Note>Loading…</Note>;
  const project = q.data;
  return <ProjectView project={project} tab={tab} rest={rest} runId={runId} navRef={navRef} />;
}

function ProjectView({
  project,
  tab,
  rest,
  runId,
  navRef,
}: {
  project: Project;
  tab: ProjectTab;
  rest: string;
  runId: string | undefined;
  navRef: React.Ref<HTMLElement>;
}) {
  const stats = useProjectStats(project);
  // The sidebar lists recently opened projects first (task 539).
  useEffect(() => recordRecentProject(project.id), [project.id]);
  const count = (path: string): string | null =>
    path === 'board' && stats.openTasks
      ? String(stats.openTasks)
      : path === 'runs' && stats.liveRuns
        ? `${stats.liveRuns} live`
        : null;
  return (
    <div className="mx-auto flex max-w-[1240px] flex-col gap-3">
      <ProjectHeader project={project} stats={stats} />
      <nav
        ref={navRef}
        aria-label="Project sections"
        className={`-mx-6 flex gap-1 overflow-x-auto border-b border-bd px-6 max-md:-mx-3 max-md:px-3 ${SCROLL_FADE}`}
      >
        {projectTabs(project.kind).map(({ tab: t, label }) => (
          <NavLink
            key={t.path}
            to={`/projects/${encodeURIComponent(project.slug)}/${t.path}`}
            aria-current={t === tab ? 'page' : undefined}
            className={`relative shrink-0 px-3 py-2.5 text-[13px] whitespace-nowrap ${
              t === tab ? 'font-semibold text-tx' : 'text-tx2 hover:text-tx'
            }`}
          >
            {label}
            {count(t.path) ? (
              <span
                className={`ml-1.5 font-mono text-[11px] ${t.path === 'runs' ? 'text-green' : 'text-tx3'}`}
                aria-label={t.path === 'runs' ? `(${count(t.path)})` : `(${count(t.path)} open)`}
              >
                {count(t.path)}
              </span>
            ) : null}
            {t === tab && <span className="absolute inset-x-2 -bottom-px h-0.5 rounded bg-ac" aria-hidden="true" />}
          </NavLink>
        ))}
      </nav>
      {tab.path === 'board' ? (
        <BoardPage project={project} />
      ) : tab.path === 'milestones' ? (
        <MilestonesPage project={project} />
      ) : tab.path === 'repos' ? (
        <ReposPage project={project} />
      ) : tab.path === 'memory' ? (
        <MemoryPage project={project} />
      ) : tab.path === 'workbench' ? (
        <WorkbenchPage project={project} sub={rest.split('/')[1]} />
      ) : tab.path === 'containers' ? (
        <ContainersPanel project={project} />
      ) : tab.path === 'settings' ? (
        <ProjectSettings project={project} />
      ) : tab.path === 'automations' ? (
        <div className="flex min-w-0 flex-col gap-6">
          <AutomationsPanel project={project} />
          <SchedulesSection project={project} />
          <EnvironmentsSection project={project} />
        </div>
      ) : tab.path === 'runbooks' ? (
        <RunbooksPage project={project} />
      ) : tab.path === 'chats' ? (
        <div className="flex min-w-0 flex-col gap-3">
          {project.kind === 'workshop' && !runId ? <WorkshopSummary project={project} /> : null}
          <ChatsPage project={project} chatId={runId} />
        </div>
      ) : tab.path === 'runs' ? (
        runId ? (
          <RunPage project={project} runId={runId} />
        ) : (
          <RunsPage project={project} />
        )
      ) : (
        <ProjectControllerChat project={project} />
      )}
    </div>
  );
}

function ProjectHeader({ project, stats }: { project: Project; stats: ReturnType<typeof useProjectStats> }) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const [editing, setEditing] = useState(false);
  const workshop = project.kind === 'workshop';
  const refresh = (p: Project) => {
    client.setQueryData(projectKey(p.slug), p);
    void client.invalidateQueries({ queryKey: PROJECTS_KEY });
  };
  const pause = useMutation({
    mutationFn: () =>
      project.status === 'paused'
        ? api.ops.resumeProject({ params: { id: project.id } })
        : api.ops.pauseProject({ params: { id: project.id } }),
    onSuccess: refresh,
  });
  const run = useMutation({
    mutationFn: (mode: 'dev' | 'test' | 'merge' | null) =>
      api.ops.startRun({ params: { id: project.id }, body: mode ? { mode } : {} }),
    onSuccess: (r) => {
      void client.invalidateQueries({ queryKey: ['runs'] });
      void navigate(`/projects/${encodeURIComponent(project.slug)}/runs/${r.id}`);
    },
  });
  const error = pause.error ?? run.error;
  return (
    <header className="flex flex-col gap-2">
      <div className="flex items-start gap-x-4 gap-y-2 max-md:flex-col">
        <div className="flex min-h-9 min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 max-md:w-full">
          {editing ? (
            <RenameForm project={project} onDone={() => setEditing(false)} onSaved={refresh} />
          ) : (
            <div className="flex min-w-0 items-center gap-1.5">
              <h1 title={project.name} className="line-clamp-2 min-w-0 text-[20px] leading-7 font-[650] break-words">
                {project.name}
              </h1>
              <button
                type="button"
                aria-label="Rename project"
                onClick={() => setEditing(true)}
                className="flex size-8 shrink-0 items-center justify-center rounded-md text-tx3 hover:bg-s2 hover:text-tx"
              >
                <Pencil size={14} />
              </button>
              <PinButton project={project} />
            </div>
          )}
          <StatusPill status={project.status} />
          <KindPill kind={project.kind} />
          <DormantPill project={project} />
          <span className="min-w-0 truncate font-mono text-[12px] text-tx3">
            {[
              project.slug,
              workshop ? null : `prio ${project.priority}`,
              workshop ? null : stats.milestone,
              stats.repos === null ? null : `${stats.repos} repo${stats.repos === 1 ? '' : 's'}`,
              workshop && project.dormant_since ? 'wakes on your next message' : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2 max-md:w-full">
          {workshop ? (
            <PromoteButton project={project} onDone={refresh} />
          ) : (
            <>
              {(project.status === 'active' || project.status === 'paused') && (
                <button
                  type="button"
                  onClick={() => pause.mutate()}
                  disabled={pause.isPending}
                  className="inline-flex h-9 items-center gap-1.5 rounded-md border border-bd px-3 text-[13px] text-tx hover:bg-s2 disabled:opacity-50 max-md:flex-1 max-md:justify-center"
                >
                  {project.status === 'paused' ? <Play size={14} /> : <Pause size={14} />}
                  {project.status === 'paused' ? 'Resume' : 'Pause'}
                </button>
              )}
              <RunNowButton disabled={project.status !== 'active' || run.isPending} onRun={(m) => run.mutate(m)} />
            </>
          )}
        </div>
      </div>
      {workshop ? null : <ProjectSchedulerLine projectId={project.id} />}
      {error ? <p className="text-[13px] text-red">{errorMessage(error)}</p> : null}
    </header>
  );
}

/** Pin / unpin the project in the sidebar (task 539); archived and trashed projects cannot be pinned. */
function PinButton({ project }: { project: Project }) {
  const pins = usePins();
  if (project.status !== 'active' && project.status !== 'paused' && project.status !== 'done') return null;
  const pinned = pins.isPinned(project.id);
  const label = pinned ? 'Unpin project' : 'Pin project';
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pinned}
      title={pinned ? 'Unpin from the sidebar' : 'Pin to the sidebar'}
      onClick={() => pins.toggle(project.id)}
      className={`flex size-8 shrink-0 items-center justify-center rounded-md hover:bg-s2 hover:text-tx ${
        pinned ? 'text-ac' : 'text-tx3'
      }`}
    >
      <Pin size={14} fill={pinned ? 'currentColor' : 'none'} aria-hidden="true" />
    </button>
  );
}

function RenameForm({
  project,
  onDone,
  onSaved,
}: {
  project: Project;
  onDone: () => void;
  onSaved: (p: Project) => void;
}) {
  const [name, setName] = useState(project.name);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.select(), []);
  const save = useMutation({
    mutationFn: (n: string) =>
      api.ops.updateProject({ params: { id: project.id }, body: { name: n } }, { ifVersion: project.version }),
    onSuccess: (p) => {
      onSaved(p);
      onDone();
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const n = name.trim();
    if (!n || n === project.name) onDone();
    else save.mutate(n);
  };
  return (
    <form onSubmit={submit} className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
      <label htmlFor="rename-project" className="sr-only">
        Project name
      </label>
      <input
        id="rename-project"
        ref={input}
        value={name}
        maxLength={200}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => e.key === 'Escape' && onDone()}
        className="h-9 min-w-0 flex-1 rounded-md border border-bd bg-bg px-3 text-[15px] font-semibold text-tx"
      />
      <button
        type="submit"
        disabled={save.isPending}
        className="h-9 rounded-md bg-ac px-3 text-[13px] font-semibold text-ac-tx hover:bg-ac2 disabled:opacity-50"
      >
        Save
      </button>
      <button type="button" onClick={onDone} className="h-9 rounded-md px-2 text-[13px] text-tx2 hover:bg-s2">
        Cancel
      </button>
      {save.error ? <p className="w-full text-[13px] text-red">{errorMessage(save.error)}</p> : null}
    </form>
  );
}

/** "Promote to product…" (task 331, SPEC §17.34): one way — the project gets the backlog and the autonomous loop. */
function PromoteButton({ project, onDone }: { project: Project; onDone: (p: Project) => void }) {
  const [open, setOpen] = useState(false);
  const promote = useMutation({
    mutationFn: () => api.ops.promoteProject({ params: { id: project.id } }),
    onSuccess: (p) => {
      setOpen(false);
      onDone(p);
    },
  });
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="inline-flex h-9 items-center gap-1.5 rounded-md border border-bd px-3 text-[13px] text-tx hover:bg-s2 max-md:flex-1 max-md:justify-center"
      >
        <ArrowUpRight size={14} aria-hidden="true" /> Promote to product…
      </button>
      {open ? (
        <Dialog
          title={`Promote “${project.name}” to a product?`}
          onClose={() => setOpen(false)}
          actions={
            <>
              <Button onClick={() => setOpen(false)}>Cancel</Button>
              <Button kind="primary" disabled={promote.isPending} onClick={() => promote.mutate()}>
                Promote
              </Button>
            </>
          }
        >
          <p>
            It becomes a product: milestones and the board drive it and the scheduler starts dev and test runs on its
            own. Files, chats, memory and runbooks stay. This cannot be undone.
          </p>
          {promote.error ? <p className="mt-2 text-red">{errorMessage(promote.error)}</p> : null}
        </Dialog>
      ) : null}
    </>
  );
}

/** "Run now ▾" split menu (DESIGN §4 SplitButton). */
function RunNowButton({
  disabled,
  onRun,
}: {
  disabled: boolean;
  onRun: (mode: 'dev' | 'test' | 'merge' | null) => void;
}) {
  const [open, setOpen] = useState(false);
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
  return (
    <div ref={box} className="relative max-md:flex-1">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
        className="inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-md bg-ac px-3 text-[13px] font-semibold text-ac-tx hover:bg-ac2 disabled:opacity-50"
      >
        <Play size={14} /> Run now <ChevronDown size={14} />
      </button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 z-30 mt-1 w-56 rounded-lg border border-bd bg-s1 py-1 shadow-xl max-md:left-0 max-md:w-full"
        >
          {RUN_MODES.map((m) => (
            <button
              key={m.label}
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onRun(m.mode);
              }}
              className="flex w-full flex-col px-3 py-2 text-left hover:bg-s2"
            >
              <span className="text-[13px] font-semibold">{m.label}</span>
              <span className="text-[12px] text-tx3">{m.hint}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Run statuses after which a controller session is over (master `ENDED_RUN_STATUSES`). */
const RUN_ENDED: ReadonlySet<string> = new Set(['succeeded', 'failed', 'stopped', 'lost', 'yielded', 'limited']);

/** The project's pinned controller chat (tasks 76, 406) with its context limit (task 78). */
function ProjectControllerChat({ project }: { project: Project }) {
  const config = useProjectConfig(project.id);
  return (
    <ControllerChat
      queryKey={['projects', project.id, 'controller']}
      load={async () => {
        // A project without a controller session is the normal empty state: ask the run list first, so the browser
        // does not log a failed 404 request for it (task 526).
        const recent = (
          await api.ops.listRuns({ query: { project: project.id, mode: 'controller', limit: 20 } as never })
        ).items as Run[];
        if (!recent.some((r) => !RUN_ENDED.has(r.status))) return null;
        return (await api.ops.getProjectController({ params: { id: project.id } })) as Run;
      }}
      send={async (text, attachments) =>
        (await api.ops.sayProjectController({
          params: { id: project.id },
          body: { text, ...(attachments.length ? { attachments } : {}) },
        })) as Run
      }
      refresh={async () => (await api.ops.refreshProjectController({ params: { id: project.id } })) as Run}
      contextLimit={refreshAfter(config.data)}
      scope={`controller:${project.slug}`}
      confirmActor={`controller:${project.id}`}
      history
      projectId={project.id}
      placeholder="Message the controller"
      intro={
        <>
          <p className="font-[650] text-tx">Project controller</p>
          <p className="mt-1">
            It plans milestones and tasks, keeps the backlog healthy, answers inbox items with you and changes the
            project&apos;s settings — ask it anything about {project.name}. From a terminal:{' '}
            <code className="font-mono text-[12px] text-tx">{`vibem controller say "…" -p ${project.slug}`}</code>.
          </p>
        </>
      }
    />
  );
}
