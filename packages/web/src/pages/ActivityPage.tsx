/**
 * Activity screen (task 68, DESIGN §4 `ActivityRow`, §5 Activity): the activity / audit log (`GET /activity`), newest
 * first, grouped by day, with type-group chips, a project select and cursor paging ("Load older"). `ActivityFeed` is
 * reusable: the Dashboard embeds a compact feed (no filters, no paging). Live events invalidate `['activity']`.
 */
import { TaskKeyText } from '../ui/TaskRef.js';
import { useInfiniteQuery, type InfiniteData } from '@tanstack/react-query';
import { activityEntityIds, jobFailedItems, type ActivityEntry, type ActivityEvent, type Project } from '@vibem/shared';
import { useMemo } from 'react';
import { api, errorMessage } from '../lib/api.js';
import { actorLabel, clock, dayLabel, fullTime, readableSummary, shortId, splitIds } from '../ui/format.js';
import {
  Card,
  CardHeader,
  Chip,
  EmptyState,
  ErrorLine,
  LoadError,
  Note,
  Pill,
  QueryRefreshError,
  toneVar,
  type Tone,
} from '../ui/kit.js';
import { useGoneProjectName, useProjectMap, useProjects } from '../ui/projects.js';
import { ROW, RowLink, rowProps } from '../ui/rowlink.js';
import { useLiveSearchParams } from '../ui/searchParams.js';
import { HeldItems, useLiveList } from '../ui/liveList.js';
import { EntityLink, actorEntity, type EntityRef } from '../ui/EntityLink.js';
import { INTEGRATION_TABS } from './integrations/model.js';
import { useNodeList } from './nodeModel.js';

// ── Pure helpers (unit tested) ───────────────────────────────────────────────

/** Domain of an activity type, from its dotted prefix; drives colour and the filter groups. */
export type ActivityDomain =
  'task' | 'run' | 'inbox' | 'config' | 'node' | 'limits' | 'job' | 'pipeline' | 'integration' | 'other';

const DOMAIN_OF_PREFIX: Record<string, ActivityDomain> = {
  task: 'task',
  tasks: 'task',
  milestone: 'task',
  run: 'run',
  inbox: 'inbox',
  config: 'config',
  prompt: 'config',
  secret: 'config',
  node: 'node',
  tools: 'node',
  packages: 'node',
  docker: 'node',
  account: 'limits',
  job: 'job',
  // Deploys are pipelines (VM-991); integrations and the git providers they mirror (VM-1239).
  pipeline: 'pipeline',
  integration: 'integration',
  git_provider: 'integration',
};

export function activityDomain(type: string): ActivityDomain {
  return DOMAIN_OF_PREFIX[type.split('.')[0] ?? ''] ?? 'other';
}

const TYPE_WORD: Record<string, string> = {
  tasks: 'task',
  config: 'settings',
  preferences: 'settings',
  auth: 'sign-in',
  doctor: 'self-test',
  tools: 'tool',
  packages: 'package',
  git_provider: 'git',
  chat_request: 'chat',
};

/** An event's type as a word (VM-2748): `preferences.changed` → settings; the raw type is its tooltip. */
export function activityWord(type: string): string {
  const prefix = type.split('.')[0] ?? type;
  return TYPE_WORD[prefix] ?? prefix.replaceAll('_', ' ');
}

/** Whether a row names its actor (VM-2748): the owner and the system go without saying; the time's tooltip has them. */
export const namesActor = (actor: string) => actor !== 'owner' && actor !== 'system';

/** Type-filter chips: label and the type prefixes sent as `?type=` (a comma list of types or prefixes). */
export const ACTIVITY_GROUPS = [
  { id: 'all', label: 'All', types: [] },
  { id: 'task', label: 'Tasks', types: ['task', 'tasks', 'milestone'] },
  { id: 'run', label: 'Runs', types: ['run'] },
  { id: 'inbox', label: 'Inbox', types: ['inbox'] },
  { id: 'limits', label: 'Limits', types: ['account'] },
  { id: 'node', label: 'Nodes', types: ['node', 'tools', 'packages', 'docker'] },
  { id: 'config', label: 'Config & prompts', types: ['config', 'prompt', 'secret'] },
  // DESIGN §5 Activity: deploys are pipelines (VM-991, VM-1239).
  { id: 'pipeline', label: 'Deployments', types: ['pipeline'] },
  { id: 'integration', label: 'Integrations', types: ['integration', 'git_provider'] },
  { id: 'job', label: 'Jobs', types: ['job'] },
  // Task 385: test reports/steps and gate approvals; automation rules and their executions.
  { id: 'tests', label: 'Tests', types: ['test', 'artifact', 'gate'] },
  { id: 'automation', label: 'Automations', types: ['automation'] },
] as const satisfies readonly { id: string; label: string; types: readonly string[] }[];
export type ActivityGroupId = (typeof ACTIVITY_GROUPS)[number]['id'];

/** Config changes that turned on a danger switch are written with a `DANGER` summary prefix. */
export function isDanger(ev: Pick<ActivityEvent, 'type' | 'summary'>): boolean {
  return activityDomain(ev.type) === 'config' && ev.summary.startsWith('DANGER');
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

function isFailedRun(ev: Pick<ActivityEvent, 'type' | 'data'>): boolean {
  if (/^run\.(failed|merge_failed|merge_conflict)$/.test(ev.type)) return true;
  if (ev.type !== 'run.ended') return false;
  const run = ev.data['run'];
  const status =
    str(ev.data['status']) ??
    (run && typeof run === 'object' ? str((run as Record<string, unknown>)['status']) : undefined);
  return status === 'failed' || status === 'killed';
}

/** Status of a job event (`data.job.status`), if any. */
function jobStatus(ev: Pick<ActivityEvent, 'data'>): string | undefined {
  const job = ev.data['job'];
  return job && typeof job === 'object' ? str((job as Record<string, unknown>)['status']) : undefined;
}

/** A job that succeeded but could not handle some of its items (VM-3076). */
function hasFailedItems(ev: Pick<ActivityEvent, 'data'>): boolean {
  const job = ev.data['job'];
  return !!job && typeof job === 'object' && jobFailedItems(job).length > 0;
}

/**
 * Colour of the row square: task blue, run teal (red when failed), inbox orange, config yellow (red for DANGER), jobs
 * and pipelines green when done and red when failed, integrations by their health…
 */
export function activityTone(ev: Pick<ActivityEvent, 'type' | 'summary' | 'data'>): Tone {
  switch (activityDomain(ev.type)) {
    case 'task':
      return 'blue';
    case 'run':
      return isFailedRun(ev) ? 'red' : 'teal';
    case 'inbox':
      return 'ac';
    case 'config':
      return isDanger(ev) ? 'red' : 'yellow';
    case 'limits':
      return 'tx2';
    case 'job':
      // A failed job is red like every failed state (DESIGN §4 StatusPill, VM-1239), a cancelled one grey.
      if (hasFailedItems(ev)) return 'yellow';
      return jobStatus(ev) === 'failed' ? 'red' : jobStatus(ev) === 'cancelled' ? 'tx3' : 'green';
    case 'pipeline':
      return ev.type === 'pipeline.failed'
        ? 'red'
        : ev.type === 'pipeline.succeeded'
          ? 'green'
          : ev.type === 'pipeline.cancelled' || ev.type === 'pipeline.throttled'
            ? 'tx3'
            : 'tx2';
    case 'integration': {
      if (ev.type !== 'integration.health') return 'tx2';
      const state = str(ev.data['state']);
      return state === 'failing' ? 'red' : state === 'degraded' ? 'yellow' : state === 'ok' ? 'green' : 'tx2';
    }
    default:
      return 'gray';
  }
}

/**
 * Contextual link of a row (DESIGN §5 Activity): inbox items → `/inbox?item=<id>`; config changes → History with
 * "undo" (`/activity/history` for the global config, `?entity=project&project=<slug>` for a project's); jobs →
 * `/activity/jobs?job=<id>`; node events → `/nodes/<id>`; runs → `/projects/<slug>/runs/<run_id>`; tasks →
 * `/projects/<slug>/board?task=<task_id>`; milestones → `/projects/<slug>/milestones?m=<id>`; project events →
 * `/projects/<slug>`; pipeline events → their pipeline run; integration events → the integrations tab of their kind. Project-scoped links need the project slug.
 * No link to what is gone (VM-2546): the entry's `gone` names a deleted task, run or milestone, `nodes` the known nodes.
 */
export function activityLink(
  ev: Pick<ActivityEntry, 'type' | 'data' | 'run_id' | 'task_id' | 'gone'> & {
    node_id?: string | null | undefined;
    project_id?: string | null | undefined;
  },
  slug?: string,
  /** The project is the master's internal one: its runs are the Controller's (task 419). */
  internal = false,
  nodes?: ReadonlySet<string>,
): { href: string; label: string } | null {
  const domain = activityDomain(ev.type);
  const prefix = ev.type.split('.')[0];
  if (domain === 'inbox') {
    const id = str(ev.data['id']) ?? str(ev.data['item_id']);
    return id ? { href: `/inbox?item=${encodeURIComponent(id)}`, label: 'open' } : null;
  }
  if (ev.type === 'config.changed') {
    // A project config change names its layer; the global layer (or a reverted global config) has no project.
    const projectLayer = str(ev.data['layer']) === 'project' || (!!slug && !internal);
    if (!projectLayer) return { href: '/activity/history', label: 'undo' };
    return slug && !internal
      ? { href: `/activity/history?entity=project&project=${encodeURIComponent(slug)}`, label: 'undo' }
      : null;
  }
  if (domain === 'job') {
    const job = ev.data['job'];
    const id =
      (job && typeof job === 'object' ? str((job as Record<string, unknown>)['id']) : undefined) ??
      str(ev.data['job_id']);
    return id ? { href: `/activity/jobs?job=${encodeURIComponent(id)}`, label: 'job' } : null;
  }
  if (domain === 'pipeline') {
    // The pipeline run (VM-1239): a project's under its pipelines, a global one under /pipelines.
    const name = str(ev.data['pipeline']);
    const id = str(ev.data['id']);
    if (!name) return null;
    let base = '/pipelines';
    if (ev.project_id) {
      if (!slug || internal) return null;
      base = `/projects/${encodeURIComponent(slug)}/automation/pipelines`;
    }
    const page = `${base}/${encodeURIComponent(name)}`;
    return id
      ? { href: `${page}/runs/${encodeURIComponent(id)}`, label: 'pipeline run' }
      : { href: page, label: 'pipeline' };
  }
  if (domain === 'integration' && ev.type !== 'integration.deleted') {
    const kinds = Array.isArray(ev.data['kinds']) ? (ev.data['kinds'] as unknown[]) : [];
    const tab = prefix === 'git_provider' ? 'git' : INTEGRATION_TABS.find((t) => kinds.includes(t.kind))?.path;
    return tab ? { href: `/integrations/${tab}`, label: 'integration' } : null;
  }
  if (internal && ev.run_id) return { href: '/controller', label: 'controller' };
  if (prefix === 'node' && !ev.run_id) {
    const id = ev.node_id ?? str(ev.data['node_id']);
    if (id && ev.type !== 'node.removed' && (!nodes || nodes.has(id)))
      return { href: `/nodes/${encodeURIComponent(id)}`, label: 'node' };
  }
  if (!slug || internal) return null;
  const base = `/projects/${encodeURIComponent(slug)}`;
  if (prefix === 'build') {
    const id = ev.type === 'build.deleted' ? undefined : str(ev.data['build_id']);
    return { href: `${base}/builds${id ? `?build=${encodeURIComponent(id)}` : ''}`, label: id ? 'build' : 'builds' };
  }
  if (ev.run_id) {
    if (ev.gone?.includes('run')) return null;
    // Controller sessions and chats open where they are talked to (task 435); other runs on their run page.
    const mode = runMode(ev.data);
    if (mode === 'controller') return { href: `${base}/controller`, label: 'controller' };
    if (mode === 'chat') return { href: `${base}/chats/${encodeURIComponent(ev.run_id)}`, label: 'chat' };
    return { href: `${base}/runs/${encodeURIComponent(ev.run_id)}`, label: 'run' };
  }
  const { task: taskId, milestone } = activityEntityIds(ev);
  if (taskId && (ev.type === 'task.deleted' || ev.gone?.includes('task'))) return null;
  if (taskId) return { href: `${base}/board?task=${encodeURIComponent(taskId)}`, label: 'task' };
  if (prefix === 'milestone' && ev.type !== 'milestone.deleted' && !ev.gone?.includes('milestone')) {
    return {
      href: `${base}/board?view=milestones${milestone ? `&m=${encodeURIComponent(milestone)}` : ''}`,
      label: 'milestone',
    };
  }
  if (prefix === 'project' && !/^project\.(deleted|purge|purged)$/.test(ev.type)) {
    return { href: base, label: 'project' };
  }
  return null;
}

/** The run mode an event's data names (`data.run.mode` or `data.mode`), if any. */
function runMode(data: Record<string, unknown>): string | undefined {
  const run = data['run'];
  const fromRun = run && typeof run === 'object' ? str((run as Record<string, unknown>)['mode']) : undefined;
  return fromRun ?? str(data['mode']);
}

/** Consecutive events (newest first) grouped under their day label. */
export function groupByDay<T extends Pick<ActivityEvent, 'ts'>>(
  events: readonly T[],
  now = Date.now(),
): { day: string; items: T[] }[] {
  const groups: { day: string; items: T[] }[] = [];
  for (const ev of events) {
    const day = dayLabel(ev.ts, now);
    const last = groups[groups.length - 1];
    if (last && last.day === day) last.items.push(ev);
    else groups.push({ day, items: [ev] });
  }
  return groups;
}

// ── Query ───────────────────────────────────────────────────────────────────

export interface ActivityFilter {
  projectId?: string | undefined;
  /** Type prefixes (`task`, `run`, …); empty = every type. */
  types?: readonly string[] | undefined;
  /** Type prefixes left out. */
  without?: readonly string[] | undefined;
  /** Job kinds left out, except failed jobs. */
  withoutJobs?: readonly string[] | undefined;
  /** Actor or actor kind (`owner`, `controller`, `run:<id>`, …; task 385). */
  actor?: string | undefined;
  /** Only events at or after this time (ISO). */
  since?: string | undefined;
  limit: number;
}

/** Actor kinds of the Activity filter (task 385): `controller` matches every `controller:*`. */
export const ACTIVITY_ACTORS = [
  { id: '', label: 'Any actor' },
  { id: 'owner', label: 'Owner' },
  { id: 'controller', label: 'Controllers' },
  { id: 'run', label: 'Runs (agents)' },
  { id: 'automation', label: 'Automations' },
  { id: 'node', label: 'Nodes' },
  { id: 'system', label: 'System' },
] as const;

/** Time ranges of the Activity filter: hours back from now (0 = any time). */
export const ACTIVITY_RANGES = [
  { id: '', label: 'Any time', hours: 0 },
  { id: '1h', label: 'Last hour', hours: 1 },
  { id: '24h', label: 'Last 24 hours', hours: 24 },
  { id: '7d', label: 'Last 7 days', hours: 168 },
  { id: '30d', label: 'Last 30 days', hours: 720 },
] as const;
export type ActivityRangeId = (typeof ACTIVITY_RANGES)[number]['id'];

/** `since` of a range, rounded down to the minute so the query key stays stable while the page is open. */
export function rangeSince(id: ActivityRangeId, now = Date.now()): string | undefined {
  const hours = ACTIVITY_RANGES.find((r) => r.id === id)?.hours ?? 0;
  if (!hours) return undefined;
  return new Date(Math.floor((now - hours * 3_600_000) / 60_000) * 60_000).toISOString();
}

/** The page's filters; empty = any. They live in the address (VM-2545), so a reload and Back keep them. */
export interface ActivityFilters {
  type: ActivityGroupId;
  /** Slug (or id) of a project. */
  project: string;
  actor: string;
  range: ActivityRangeId;
}

/** The filters an address names: `?type=task&project=shop&actor=owner&range=7d`; values the page has not are any. */
export function activityFilters(params: URLSearchParams): ActivityFilters {
  const known = <T extends string>(list: readonly { id: T }[], name: string, any: T): T =>
    list.find((x) => x.id === params.get(name))?.id ?? any;
  return {
    type: known(ACTIVITY_GROUPS, 'type', 'all'),
    project: params.get('project') ?? '',
    actor: known(ACTIVITY_ACTORS, 'actor', ''),
    range: known(ACTIVITY_RANGES, 'range', ''),
  };
}

/** Query key of a feed; every key starts with `'activity'` so live events refresh it. */
export function activityKey(f: ActivityFilter) {
  return [
    'activity',
    'feed',
    {
      project: f.projectId ?? null,
      type: f.types?.join(',') ?? '',
      ...(f.without?.length ? { without: f.without.join(',') } : {}),
      ...(f.withoutJobs?.length ? { without_jobs: f.withoutJobs.join(',') } : {}),
      actor: f.actor ?? '',
      since: f.since ?? '',
      limit: f.limit,
    },
  ] as const;
}

type ActivityPage = { items: ActivityEntry[]; next_cursor?: string | null };
export type ActivityPages = InfiniteData<ActivityPage, string | undefined>;

function useActivity(f: ActivityFilter, paged: boolean) {
  return useInfiniteQuery({
    queryKey: activityKey(f),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const query: Record<string, string | number> = { limit: f.limit };
      if (f.projectId) query['project'] = f.projectId;
      if (f.types?.length) query['type'] = f.types.join(',');
      if (f.without?.length) query['without'] = f.without.join(',');
      if (f.withoutJobs?.length) query['without_jobs'] = f.withoutJobs.join(',');
      if (f.actor) query['actor'] = f.actor;
      if (f.since) query['since'] = f.since;
      if (pageParam) query['cursor'] = pageParam;
      return (await api.ops.listActivity({ query: query as never })) as ActivityPage;
    },
    getNextPageParam: (last) => (paged ? (last.next_cursor ?? undefined) : undefined),
  });
}

// ── Components ──────────────────────────────────────────────────────────────

type ProjectRef = Pick<Project, 'id' | 'slug' | 'name'> & { internal?: boolean };

/** An entity of an event and whether it still exists (false: plain text, VM-2161). */
export type EventEntity = { to: EntityRef; exists: boolean };

/**
 * The entities an event's ids stand for (VM-2161): its run, node, task, job, account and project, by id, so an id in
 * its summary links to its page. `nodes` are the known node ids (undefined while unknown: then every node counts).
 * Project-scoped ones need the project's slug; a run of the internal project is the Controller's.
 */
export function eventEntities(
  ev: Pick<ActivityEntry, 'type' | 'data' | 'project_id' | 'run_id' | 'task_id' | 'node_id' | 'gone'>,
  project?: Pick<ProjectRef, 'slug' | 'internal'> | undefined,
  nodes?: ReadonlySet<string> | undefined,
): Map<string, EventEntity> {
  const out = new Map<string, EventEntity>();
  const put = (id: string | null | undefined, to: EntityRef, exists = true) => {
    if (id && !out.has(id)) out.set(id, { to, exists });
  };
  const nested = (key: string) => {
    const v = ev.data[key];
    return v && typeof v === 'object' ? str((v as Record<string, unknown>)['id']) : undefined;
  };
  const slug = project && !project.internal ? project.slug : undefined;
  if (project && ev.run_id) {
    put(
      ev.run_id,
      project.internal
        ? { kind: 'project', slug: project.slug, internal: true }
        : { kind: 'run', project: project.slug, id: ev.run_id, mode: runMode(ev.data) },
      !ev.gone?.includes('run'),
    );
  }
  for (const id of [ev.node_id, str(ev.data['node_id'])]) {
    if (id) put(id, { kind: 'node', id }, ev.type !== 'node.removed' && (!nodes || nodes.has(id)));
  }
  const taskId = ev.task_id ?? str(ev.data['task_id']);
  if (slug && taskId) {
    const exists = ev.type !== 'task.deleted' && !ev.gone?.includes('task');
    put(taskId, { kind: 'task', project: slug, key: taskId }, exists);
  }
  const jobId = (activityDomain(ev.type) === 'job' ? nested('job') : undefined) ?? str(ev.data['job_id']);
  if (jobId) put(jobId, { kind: 'job', id: jobId });
  const accountId = str(ev.data['account_id']);
  if (accountId) put(accountId, { kind: 'account', id: accountId });
  if (project && ev.project_id) {
    put(
      ev.project_id,
      { kind: 'project', slug: project.slug, internal: project.internal },
      !/^project\.(deleted|purge|purged)$/.test(ev.type),
    );
  }
  return out;
}

/**
 * A summary with its task keys linked and its ids short and mono, the full id on hover (VM-1243); an id that names one
 * of the event's entities links to its page (VM-2161).
 */
export function SummaryText({ text, entities }: { text: string; entities?: ReadonlyMap<string, EventEntity> }) {
  return splitIds(text).map((p, i) => {
    if (typeof p === 'string') return <TaskKeyText key={i} text={p} />;
    const e = entities?.get(p.id);
    return e ? (
      <EntityLink key={i} to={e.to} exists={e.exists} className="font-mono text-[0.92em]" title={p.id}>
        {shortId(p.id)}
      </EntityLink>
    ) : (
      <span key={i} className="font-mono text-[0.92em]" title={p.id}>
        {shortId(p.id)}
      </span>
    );
  });
}

/**
 * Event domains simple mode leaves out of the Dashboard's Recent activity (VM-2204, research VM-2180 A): system
 * plumbing — probes, config edits, node status, integration health, self-tests, sign-ins, preferences. Health causes
 * already sit in the status strip.
 */
export const SIMPLE_HIDDEN_DOMAINS = [
  'probe',
  'config',
  'node',
  'integration',
  'doctor',
  'auth',
  'preferences',
] as const;

/**
 * Phones, stacked rows: a summary with a link in it keeps 44 px from the link lines above and below, so that no touch
 * area covers the text of another link (VM-3043). Not when its only link is the task key it starts with: that one stands
 * at the left, the project above it and the link at the end of the row farther right.
 */
const SUMMARY_ABOVE = 'max-md:@max-[560px]:has-[a]:mt-[22px]';
const SUMMARY_BELOW = 'max-md:@max-[560px]:has-[a]:mb-[22px]';

/** Whether the only thing a summary can link is the task key it starts with. */
export function linksOnlyFirstKey(summary: string): boolean {
  const rest = /^[A-Z][A-Z0-9]*-\d+\b([^]*)$/.exec(summary)?.[1];
  return (
    rest !== undefined && !/\b[A-Z][A-Z0-9]*-\d+\b/.test(rest) && splitIds(rest).every((p) => typeof p === 'string')
  );
}

export function ActivityRow({
  ev,
  project,
  goneProject,
  showProject = true,
  fresh = false,
  nodes,
  simple = false,
}: {
  /** Simple mode (VM-2204): no event type chip and no actor; the sentence says it. */
  simple?: boolean;
  ev: ActivityEntry;
  project?: ProjectRef | undefined;
  /** The name of the event's project when it is not listed: in the trash or deleted (VM-2546). */
  goneProject?: string | undefined;
  showProject?: boolean;
  /** Arrived live: fades in (VM-691). */
  fresh?: boolean;
  /** Known node ids (VM-2161): a node not among them is plain text; undefined while unknown. */
  nodes?: ReadonlySet<string> | undefined;
}) {
  const tone = activityTone(ev);
  const danger = isDanger(ev);
  const link = activityLink(ev, project?.slug, project?.internal === true, nodes);
  const entities = eventEntities(ev, project, nodes);
  const actor = actorEntity(ev.actor, project, ev.actor === `run:${ev.run_id}` ? runMode(ev.data) : undefined);
  const actorExists = actor?.kind !== 'node' || !nodes || nodes.has(actor.id);
  const actorShown = !simple && namesActor(ev.actor);
  const summary = readableSummary(ev.summary);
  const keyFirst = linksOnlyFirstKey(summary);
  const above = showProject && project !== undefined && !keyFirst;
  const below = (link !== null && !keyFirst) || (actorShown && actor !== null);
  // One row from a 560 px container (VM-2748: the Dashboard's column has about 600 px). Below 768 px the type is only
  // the square's tooltip there, so the text keeps the room; narrower than 560 px the parts stack;
  // phones pad the rows so that the 44 px of the link at the end and of the next row's project do not overlap (VM-3009).
  return (
    <li
      {...(link ? rowProps() : {})}
      className={`${link ? ROW : ''} ${fresh ? 'vm-fade-in' : ''} flex min-w-0 flex-col gap-1 border-b border-bd px-4 py-2 text-[13px] last:border-b-0 max-md:py-[13px] @min-[560px]:flex-row @min-[560px]:items-baseline @min-[560px]:gap-3`}
      data-type={ev.type}
      data-danger={danger ? 'true' : undefined}
    >
      <div className="flex min-w-0 items-center gap-2 @min-[560px]:shrink-0">
        <time
          dateTime={ev.ts}
          title={simple ? fullTime(ev.ts) : `${fullTime(ev.ts)} · ${actorLabel(ev.actor)}`}
          className="w-11 shrink-0 font-mono text-[12px] text-tx3"
        >
          {clock(ev.ts)}
        </time>
        <span
          role="img"
          aria-label={activityWord(ev.type)}
          title={simple ? activityWord(ev.type) : ev.type}
          className="size-2.5 shrink-0 rounded-[3px]"
          style={{ background: toneVar(tone) }}
        />
        {simple ? null : (
          <span className="flex shrink-0 @min-[560px]:hidden @3xl:flex @3xl:w-[92px]">
            <Pill tone={danger ? 'red' : 'gray'} title={ev.type}>
              {activityWord(ev.type)}
            </Pill>
          </span>
        )}
        {showProject ? (
          project ? (
            <EntityLink
              to={{ kind: 'project', slug: project.slug, internal: project.internal }}
              quiet
              title={project.name}
              className="min-w-0 truncate text-[12px] text-tx2 @min-[560px]:w-24 @min-[560px]:shrink-0 @3xl:w-36"
            >
              {project.name}
            </EntityLink>
          ) : ev.project_id ? (
            <span
              title={goneProject}
              className="min-w-0 truncate text-[12px] text-tx3 @min-[560px]:w-24 @min-[560px]:shrink-0 @3xl:w-36"
            >
              {goneProject}
            </span>
          ) : (
            <span className="text-[12px] text-tx3 @max-[560px]:hidden @min-[560px]:w-24 @min-[560px]:shrink-0 @3xl:w-36">
              global
            </span>
          )
        ) : null}
      </div>
      <p
        className={`min-w-0 flex-1 [overflow-wrap:anywhere] whitespace-pre-wrap ${above ? SUMMARY_ABOVE : ''} ${below ? SUMMARY_BELOW : ''}`}
        style={danger ? { color: toneVar('red') } : undefined}
      >
        <SummaryText text={summary} entities={entities} />
      </p>
      {actorShown || link ? (
        <div className="flex min-w-0 items-center gap-3 text-[12px] @min-[560px]:shrink-0 @min-[560px]:justify-end">
          {actorShown ? (
            <EntityLink
              to={actor}
              exists={actorExists}
              className="truncate font-mono text-tx3 @min-[560px]:max-w-[110px]"
              title={ev.actor}
            >
              {actorLabel(ev.actor)}
            </EntityLink>
          ) : null}
          {link ? (
            <RowLink
              to={link.href}
              className="ml-auto shrink-0 font-semibold text-blue hover:underline @min-[560px]:ml-0"
            >
              {link.label} →
            </RowLink>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

export interface ActivityFeedProps {
  /** Restrict to one project (id or slug); its name is then not repeated on every row. */
  projectId?: string | undefined;
  /** Page size; the compact feed defaults to 8, the page to 100. */
  limit?: number | undefined;
  /**
   * Dashboard variant: no paging, a one-line empty note instead of the page empty state. A failed refresh keeps the
   * rows without a line of its own: the page around it has many queries and says it once.
   */
  compact?: boolean | undefined;
  /** Type prefixes to keep (`task`, `run`, …). */
  types?: readonly string[] | undefined;
  actor?: string | undefined;
  since?: string | undefined;
  /** Set when a filter is active: an empty result then says so and offers this "Clear filters" action (task 401). */
  onClearFilters?: (() => void) | undefined;
  /**
   * Simple mode's Dashboard feed (VM-2204): rows without type chip and actor, system-domain events left out
   * ({@link SIMPLE_HIDDEN_DOMAINS}) by the master, so any number of them in a row never empties the feed (VM-2505).
   */
  simple?: boolean | undefined;
  /** Job kinds the master leaves out, except failed jobs (VM-2817: no backups on the Dashboard). */
  withoutJobs?: readonly string[] | undefined;
}

/** Day-grouped activity rows for a filter; "Load older" follows the cursor unless `compact`. */
export function ActivityFeed({
  projectId,
  limit,
  compact = false,
  types,
  actor,
  since,
  onClearFilters,
  simple = false,
  withoutJobs,
}: ActivityFeedProps) {
  const shown = limit ?? (compact ? 8 : 100);
  const without = simple ? SIMPLE_HIDDEN_DOMAINS : undefined;
  const filter: ActivityFilter = { projectId, types, without, withoutJobs, actor, since, limit: shown };
  const q = useActivity(filter, !compact);
  const projects = useProjectMap();
  const goneProject = useGoneProjectName(
    projects,
    q.data?.pages.flatMap((p) => p.items.map((ev) => ev.project_id)),
  );
  const nodeList = useNodeList();
  const nodes = useMemo(() => (nodeList.data ? new Set(nodeList.data.map((n) => n.id)) : undefined), [nodeList.data]);
  // An event arriving while the pointer is over the feed waits behind "n new" and fades in (VM-691).
  const live = useLiveList(
    q.data?.pages.flatMap((p) => p.items),
    (ev) => ev.id,
    JSON.stringify([projectId, types, actor, since, limit, compact, simple]),
  );

  if (q.isPending) return <Note>Loading activity…</Note>;
  if (!q.data) {
    return <LoadError what="activity" error={q.error} onRetry={() => void q.refetch()} retrying={q.isFetching} />;
  }
  // A failed refresh keeps the rows (VM-2914); a failed "Load older" says so at its button.
  const failed = compact || q.isFetchNextPageError ? null : <QueryRefreshError what="the activity" q={q} />;
  const events = live.items;
  if (events.length === 0) {
    return compact ? (
      <Note>No activity yet.</Note>
    ) : (
      <div className="px-4 pb-6">
        {failed}
        {onClearFilters ? (
          <EmptyState title="No activity matches these filters">
            <button type="button" className="text-blue hover:underline" onClick={onClearFilters}>
              Clear filters
            </button>
          </EmptyState>
        ) : (
          <EmptyState title="No activity yet">
            Task changes, runs, inbox items, config edits and node events appear here as they happen.
          </EmptyState>
        )}
      </div>
    );
  }
  return (
    <div className="relative min-w-0" {...live.hoverProps}>
      {failed}
      <HeldItems count={live.held} onShow={live.release} />
      {groupByDay(events).map((g) => (
        <section key={g.day} aria-label={g.day} className="min-w-0">
          <h3 className="border-b border-bd bg-s2 px-4 py-1 text-[11px] font-semibold tracking-wide text-tx3 uppercase">
            {g.day}
          </h3>
          <ul className="@container min-w-0">
            {g.items.map((ev) => (
              <ActivityRow
                key={ev.id}
                ev={ev}
                project={ev.project_id ? projects.get(ev.project_id) : undefined}
                goneProject={ev.project_id ? goneProject(ev.project_id) : undefined}
                showProject={!projectId}
                fresh={live.fresh(ev.id)}
                nodes={nodes}
                simple={simple}
              />
            ))}
          </ul>
        </section>
      ))}
      {!compact && q.hasNextPage ? (
        <div className="flex flex-col items-center gap-2 border-t border-bd px-4 py-3">
          {q.isFetchNextPageError ? (
            <ErrorLine>{`Could not load older activity: ${errorMessage(q.error)}`}</ErrorLine>
          ) : null}
          <button
            type="button"
            onClick={() => void q.fetchNextPage()}
            disabled={q.isFetchingNextPage}
            className="h-9 rounded-md border border-bd px-4 text-[13px] text-tx2 hover:bg-s2 disabled:opacity-60"
          >
            {q.isFetchingNextPage ? 'Loading…' : q.isFetchNextPageError ? 'Retry' : 'Load older'}
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function ActivityPage() {
  const [params, setParams] = useLiveSearchParams();
  const { type: group, project, actor, range } = activityFilters(params);
  // Replaced, not pushed: Back leaves the page, not one filter after the other (as on Jobs).
  const set = (values: Partial<ActivityFilters>) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const [k, v] of Object.entries(values)) {
          if (v && v !== 'all') next.set(k, v);
          else next.delete(k);
        }
        return next;
      },
      { replace: true },
    );
  const projects = useProjects().data ?? [];
  const picked = projects.find((p) => p.slug === project || p.id === project);
  const types = ACTIVITY_GROUPS.find((g) => g.id === group)?.types ?? [];
  const since = useMemo(() => rangeSince(range), [range]);
  const filtered = Boolean(project || actor || range || group !== 'all');
  const clearFilters = () => set({ type: 'all', project: '', actor: '', range: '' });
  const select = 'h-8 min-w-0 rounded-md border border-bd bg-s1 px-2 text-[13px] text-tx max-md:h-11 max-md:flex-1';

  return (
    <div className="mx-auto flex max-w-[1240px] min-w-0 flex-col gap-3">
      <div className="flex min-w-0 flex-col gap-2 md:flex-row md:items-center">
        <div className="-mx-1 flex min-w-0 flex-1 gap-1.5 overflow-x-auto px-1 py-0.5" role="group" aria-label="Type">
          {ACTIVITY_GROUPS.map((g) => (
            <Chip key={g.id} active={group === g.id} onClick={() => set({ type: g.id })}>
              {g.label}
            </Chip>
          ))}
        </div>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2" role="group" aria-label="Filters">
        <select
          aria-label="Project"
          value={picked?.slug ?? project}
          onChange={(e) => set({ project: e.target.value })}
          className={`${select} max-md:basis-full md:max-w-[220px]`}
        >
          <option value="">All projects</option>
          {/* The address names a project the list has not (yet): the select says which one filters. */}
          {project && !picked ? <option value={project}>{project}</option> : null}
          {projects.map((p) => (
            <option key={p.id} value={p.slug}>
              {p.name}
            </option>
          ))}
        </select>
        <select aria-label="Actor" value={actor} onChange={(e) => set({ actor: e.target.value })} className={select}>
          {ACTIVITY_ACTORS.map((a) => (
            <option key={a.id} value={a.id}>
              {a.label}
            </option>
          ))}
        </select>
        <select
          aria-label="Time range"
          value={range}
          onChange={(e) => set({ range: e.target.value as ActivityRangeId })}
          className={select}
        >
          {ACTIVITY_RANGES.map((r) => (
            <option key={r.id} value={r.id}>
              {r.label}
            </option>
          ))}
        </select>
        {filtered ? (
          <button
            type="button"
            className="h-8 rounded-md px-2 text-[12px] text-blue hover:underline max-md:h-11"
            onClick={clearFilters}
          >
            Clear filters
          </button>
        ) : null}
      </div>
      {/* Clip, not hidden: the refresh line sticks to the page (VM-2914). Phones: with a margin so the 44 px hit areas of
          the edge links stay whole (VM-367). */}
      <Card className="overflow-clip max-md:[overflow-clip-margin:22px]">
        <CardHeader
          title="Activity"
          right={
            // No History link here: the hub's History tab sits right above it (VM-1245).
            <span className="max-md:hidden">newest first</span>
          }
        />
        <ActivityFeed
          projectId={project || undefined}
          types={types}
          actor={actor || undefined}
          since={since}
          onClearFilters={filtered ? clearFilters : undefined}
        />
      </Card>
    </div>
  );
}
