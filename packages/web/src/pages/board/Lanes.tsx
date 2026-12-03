/**
 * Parallel lanes on the Board (SPEC §17.35, task 476; DESIGN §5 `Lanes`): the owner-set limit (`LaneLimit`), one
 * `LaneCard` per open lane (colour, badge, live run, owned paths, justification, Close lane), the open-lane dialog,
 * the swimlane board (rows = lanes + main stream; ready / in progress / review / done) and the runs grouped by lane
 * with test sessions on their own "all" row.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { LaneView, MilestoneView, Project, Run, Task, TaskStatus } from '@vibem/shared';
import { createContext, useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { ago } from '../../ui/format.js';
import { Card, ModePill, Note, Pill, StatusPill } from '../../ui/kit.js';
import { Button, Dialog } from '../controls.js';
import { boardKey, priorityTone, taskFlags, type Flag } from './model.js';

/** Lane colours from the status-neutral set; the main stream is gray (DESIGN §5). */
const LANE_COLORS = ['var(--blue)', 'var(--teal)', 'var(--tx2)'] as const;
export const MAIN_STREAM_COLOR = 'var(--gray)';

export const lanesKey = (projectId: string) => ['lanes', projectId] as const;

export function laneColor(lane: Pick<LaneView, 'key'>): string {
  let n = 0;
  for (const ch of lane.key) n = n * 26 + (ch.charCodeAt(0) - 64);
  return LANE_COLORS[(n - 1) % LANE_COLORS.length]!;
}

/** Open lanes of a project (open first, by key). */
export function useLanes(projectId: string) {
  return useQuery({
    queryKey: lanesKey(projectId),
    queryFn: async () =>
      (
        (await api.ops.listLanes({
          params: { id: projectId },
          query: { 'filter[status]': 'open', limit: 50 } as never,
        })) as { items: LaneView[] }
      ).items,
    staleTime: 15_000,
  });
}

/**
 * Every lane of the project (open and closed) by id: the lane badge of a run (VM-393) also names lanes closed since.
 * Off for a project without lanes (`enabled` false) — no request.
 */
export function useLanesById(projectId: string, enabled = true): ReadonlyMap<string, LaneView> {
  const q = useQuery({
    queryKey: [...lanesKey(projectId), 'all'],
    enabled,
    queryFn: async () =>
      (
        (await api.ops.listLanes({ params: { id: projectId }, query: { limit: 200 } as never })) as {
          items: LaneView[];
        }
      ).items,
    staleTime: 60_000,
  });
  return useMemo(() => new Map((q.data ?? []).map((l) => [l.id, l])), [q.data]);
}

/** The project's effective `parallel.max_lanes` (owner-set; 1 = one stream). */
export function useMaxLanes(projectId: string): number {
  const config = useQuery({
    queryKey: ['config', 'project', projectId, 'effective'],
    queryFn: async () =>
      (
        (await api.ops.getProjectConfig({ params: { id: projectId }, query: { effective: true } as never })) as {
          effective?: { parallel?: { max_lanes?: number }; modes?: unknown };
        }
      ).effective ?? null,
    staleTime: 60_000,
  });
  return (config.data as { parallel?: { max_lanes?: number } } | null)?.parallel?.max_lanes ?? 1;
}

/** Recent runs of a project (lane grouping and live run pills). */
export function useProjectRuns(projectId: string) {
  return useQuery({
    queryKey: ['runs', 'project', projectId, 'lanes'],
    queryFn: async () =>
      (
        (await api.ops.listRuns({ query: { project: projectId, limit: 60 } as never })) as {
          items: Run[];
        }
      ).items,
    refetchInterval: 15_000,
  });
}

/** Task id → its open lane (for badges). */
export function laneIndex(lanes: readonly LaneView[]): Map<string, LaneView> {
  const out = new Map<string, LaneView>();
  for (const l of lanes) for (const t of l.tasks) out.set(t.id, l);
  return out;
}

/** A task's live run and the name of its node (VM-397). */
export interface LiveRun {
  run: Run;
  node: string;
}

/** Task id → the active run working on it (newest first wins), for the live marker on cards and list rows (VM-397). */
export function liveRunIndex(runs: readonly Run[], nodeName: (id: string | null) => string): Map<string, LiveRun> {
  const out = new Map<string, LiveRun>();
  for (const r of runs) {
    if (!ACTIVE.has(r.status)) continue;
    for (const id of r.task_ids) if (!out.has(id)) out.set(id, { run: r, node: nodeName(r.node_id) });
  }
  return out;
}

/** Task id → its live run (empty without one). */
export const LiveRuns = createContext<ReadonlyMap<string, LiveRun>>(new Map());

/** Task id → open lane, for the badges on task cards and list rows (empty without lanes). */
export const LaneContext = createContext<ReadonlyMap<string, LaneView>>(new Map());

export function LaneBadge({ lane }: { lane: Pick<LaneView, 'key'> | null }) {
  const color = lane ? laneColor(lane) : MAIN_STREAM_COLOR;
  return (
    <span
      className="inline-flex shrink-0 items-center rounded px-1.5 text-[10px] leading-[18px] font-semibold tracking-wide whitespace-nowrap uppercase"
      style={{ color, background: `color-mix(in srgb, ${color} 15%, transparent)` }}
    >
      {lane ? `lane ${lane.key}` : 'main stream'}
    </span>
  );
}

/** The "all" badge of exclusive test sessions in the runs list. */
function AllBadge() {
  return (
    <span
      className="inline-flex rounded px-1.5 text-[10px] leading-[18px] font-semibold uppercase"
      style={{ color: MAIN_STREAM_COLOR, background: 'color-mix(in srgb, var(--gray) 15%, transparent)' }}
    >
      all
    </span>
  );
}

const ACTIVE = new Set(['queued', 'starting', 'running']);

function runLabel(run: Run): string {
  return `${run.mode} · ${run.status === 'running' ? `running ${ago(run.started_at).replace(' ago', '')}` : run.status}`;
}

/** Limit chip, lane cards, + Lane and the dialogs; nothing while lanes are off and none is open. */
export function LanesPanel({
  project,
  lanes,
  maxLanes,
  runs,
  tasks,
  milestones,
}: {
  project: Project;
  lanes: readonly LaneView[];
  maxLanes: number;
  runs: readonly Run[];
  tasks: readonly Task[];
  milestones: readonly MilestoneView[];
}) {
  const [opening, setOpening] = useState(false);
  const [closing, setClosing] = useState<LaneView | null>(null);
  if (maxLanes <= 1 && lanes.length === 0) return null;
  const full = lanes.length >= maxLanes;
  const live = (lane: LaneView) => runs.find((r) => r.lane_id === lane.id && ACTIVE.has(r.status));
  return (
    <section aria-label="Lanes" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2.5">
        <span className="text-[11px] font-semibold tracking-wide text-tx3 uppercase">Lanes</span>
        <span
          className="inline-flex items-center gap-1.5 rounded-full border border-ac px-2.5 py-0.5 font-mono text-[12px]"
          style={{ background: 'color-mix(in srgb, var(--ac) 10%, transparent)' }}
        >
          <b className="text-ac">{`${lanes.length} of ${maxLanes}`}</b> parallel lanes{' '}
          <span className="text-tx3">(owner-set)</span>
        </span>
        <span className="text-[12px] text-tx3">merges are serialized · test sessions run exclusively</span>
        <span className="grow" />
        <Link
          to={`/projects/${project.slug}/settings?section=models`}
          className="inline-flex h-8 items-center rounded-md border border-bd bg-s2 px-3 text-[12px] text-tx hover:bg-s3 max-md:h-11"
        >
          Change max lanes…
        </Link>
        <Button
          onClick={() => setOpening(true)}
          disabled={full}
          title={maxLanes <= 1 ? 'Raise parallel.max_lanes in Settings first' : undefined}
        >
          {full ? '+ Lane (limit reached)' : '+ Lane'}
        </Button>
      </div>
      {lanes.length === 0 ? (
        <Note>
          No lanes open: the project works in one stream. Its controller (or you) may open up to {maxLanes} lanes for
          independent work.
        </Note>
      ) : (
        <div className="grid grid-cols-2 gap-3 max-md:grid-cols-1">
          {lanes.map((lane) => (
            <LaneCard key={lane.id} lane={lane} run={live(lane)} onClose={() => setClosing(lane)} />
          ))}
        </div>
      )}
      {opening ? (
        <OpenLaneDialog
          project={project}
          lanes={lanes}
          tasks={tasks}
          milestones={milestones}
          onClose={() => setOpening(false)}
        />
      ) : null}
      {closing ? <CloseLaneDialog project={project} lane={closing} onClose={() => setClosing(null)} /> : null}
    </section>
  );
}

function LaneCard({ lane, run, onClose }: { lane: LaneView; run: Run | undefined; onClose: () => void }) {
  const color = laneColor(lane);
  return (
    <article
      aria-label={`Lane ${lane.key}: ${lane.name}`}
      className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-bd bg-s1 px-3 py-2.5"
      style={{ borderTop: `3px solid ${color}` }}
    >
      {/* Name and Close lane on the first line, the lane's state on the second (task 479). */}
      <div className="flex min-w-0 items-center gap-2">
        <LaneBadge lane={lane} />
        <b className="min-w-0 grow truncate font-semibold" title={lane.name}>
          {lane.name}
        </b>
        <Button onClick={onClose}>Close lane</Button>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {lane.paused ? (
          <Pill tone="yellow" title={lane.paused.reason}>
            paused
          </Pill>
        ) : null}
        {run ? (
          <Link to={`/runs/${run.id}`}>
            <Pill tone="blue">{runLabel(run)}</Pill>
          </Link>
        ) : null}
        {!run && lane.idle_reason ? (
          <Pill tone="gray" title={lane.idle_reason}>
            idle
          </Pill>
        ) : null}
        <Pill tone="gray">{`${lane.progress.done}/${lane.progress.total} done`}</Pill>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-1">
        <span className="text-[11px] font-semibold tracking-wide text-tx3 uppercase">owns</span>
        {lane.owned_paths.map((p) => (
          <span
            key={p}
            className="max-w-full truncate rounded border border-bd px-1.5 font-mono text-[11px] leading-[18px] text-tx2"
            title={p}
          >
            {p}
          </span>
        ))}
      </div>
      {lane.paused ? <span className="text-[12px] text-yellow">{lane.paused.reason}</span> : null}
      {!run && lane.idle_reason ? (
        <span className="text-[12px] break-words text-tx2" data-testid="lane-idle-reason">
          {lane.idle_reason}
        </span>
      ) : null}
      <span className="text-[12px] break-words text-tx3">{lane.justification}</span>
    </article>
  );
}

const input =
  'h-8 w-full min-w-0 rounded-md border border-bd bg-s1 px-2 text-[13px] text-tx placeholder:text-tx3 hover:border-tx3 max-md:h-11';
const area =
  'w-full min-w-0 rounded-md border border-bd bg-s1 px-2 py-1.5 text-[13px] text-tx placeholder:text-tx3 hover:border-tx3';

function OpenLaneDialog({
  project,
  lanes,
  tasks,
  milestones,
  onClose,
}: {
  project: Project;
  lanes: readonly LaneView[];
  tasks: readonly Task[];
  milestones: readonly MilestoneView[];
  onClose: () => void;
}) {
  const client = useQueryClient();
  const taken = laneIndex(lanes);
  const free = tasks.filter((t) => !taken.has(t.id) && !['done', 'cancelled'].includes(t.status));
  const [name, setName] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [milestone, setMilestone] = useState('');
  const [labels, setLabels] = useState('');
  const [paths, setPaths] = useState('');
  const [why, setWhy] = useState('');
  const open = useMutation({
    mutationFn: () => {
      const labelList = labels
        .split(',')
        .map((l) => l.trim())
        .filter(Boolean);
      return api.ops.openLane({
        params: { id: project.id },
        body: {
          name: name.trim(),
          owned_paths: paths
            .split('\n')
            .map((p) => p.trim())
            .filter(Boolean),
          justification: why.trim(),
          ...(picked.length ? { tasks: picked } : {}),
          ...(milestone || labelList.length
            ? { filter: { ...(milestone ? { milestone } : {}), ...(labelList.length ? { labels: labelList } : {}) } }
            : {}),
        },
      });
    },
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: lanesKey(project.id) });
      void client.invalidateQueries({ queryKey: boardKey(project.id) });
      onClose();
    },
  });
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    open.mutate();
  };
  const ready = name.trim() && paths.trim() && why.trim().length >= 10 && (picked.length || milestone || labels.trim());
  return (
    <Dialog
      title="Open a lane"
      wide
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" onClick={() => submit()} disabled={!ready || open.isPending}>
            {open.isPending ? 'Opening…' : 'Open lane'}
          </Button>
        </>
      }
    >
      <form onSubmit={submit} className="flex flex-col gap-3">
        <p className="text-[12px] text-tx3">
          A lane runs its own dev run beside the others. Its tasks may not depend on another lane&apos;s, and its owned
          paths may not overlap theirs; the justification is recorded as a decision.
        </p>
        <label className="flex flex-col gap-1">
          <span className="text-tx3">Name</span>
          <input className={input} value={name} onChange={(e) => setName(e.target.value)} placeholder="Web UI" />
        </label>
        <fieldset className="flex min-w-0 flex-col gap-1">
          <legend className="mb-1 text-tx3">Tasks</legend>
          {free.length === 0 ? (
            <span className="text-[12px] text-tx3">No open task outside the other lanes.</span>
          ) : (
            <div className="max-h-[180px] overflow-y-auto rounded-md border border-bd">
              {free.map((t) => (
                <label
                  key={t.id}
                  className="flex min-w-0 items-center gap-2 border-b border-s3 px-2 py-1.5 last:border-0"
                >
                  <input
                    type="checkbox"
                    checked={picked.includes(t.id)}
                    onChange={(e) => setPicked((l) => (e.target.checked ? [...l, t.id] : l.filter((x) => x !== t.id)))}
                  />
                  <span className="font-mono text-[11px] text-tx3">{t.key}</span>
                  <span className="min-w-0 truncate text-tx">{t.title}</span>
                  <span className="ml-auto">
                    <Pill tone={priorityTone(t.priority)} mono>{`P${t.priority}`}</Pill>
                  </span>
                </label>
              ))}
            </div>
          )}
          <div className="mt-1 grid grid-cols-2 gap-2 max-md:grid-cols-1">
            <label className="flex flex-col gap-1">
              <span className="text-[12px] text-tx3">or all open tasks of milestone</span>
              <select className={input} value={milestone} onChange={(e) => setMilestone(e.target.value)}>
                <option value="">—</option>
                {milestones.map((m) => (
                  <option key={m.id} value={m.key}>{`${m.key} ${m.title}`}</option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[12px] text-tx3">with labels (comma-separated)</span>
              <input className={input} value={labels} onChange={(e) => setLabels(e.target.value)} placeholder="web" />
            </label>
          </div>
        </fieldset>
        <label className="flex flex-col gap-1">
          <span className="text-tx3">Owned paths (one glob per line)</span>
          <textarea
            className={`${area} font-mono text-[12px]`}
            rows={3}
            value={paths}
            onChange={(e) => setPaths(e.target.value)}
            placeholder={'packages/web/**\ndocs/DESIGN.md'}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-tx3">Why is it independent?</span>
          <textarea
            className={area}
            rows={2}
            value={why}
            onChange={(e) => setWhy(e.target.value)}
            placeholder="No dependencies on the other lanes' tasks; disjoint files (repo map)."
          />
        </label>
        {open.error ? (
          <p role="alert" className="text-[12px] break-words text-red">
            {errorMessage(open.error)}
          </p>
        ) : null}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

function CloseLaneDialog({ project, lane, onClose }: { project: Project; lane: LaneView; onClose: () => void }) {
  const client = useQueryClient();
  const close = useMutation({
    mutationFn: () => api.ops.closeLane({ params: { id: project.id, lane: lane.key }, body: {} }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: lanesKey(project.id) });
      onClose();
    },
  });
  return (
    <Dialog
      title={`Close lane ${lane.key}?`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="danger" onClick={() => close.mutate()} disabled={close.isPending}>
            Close lane
          </Button>
        </>
      }
    >
      <p>
        <b className="text-tx">{lane.name}</b>: its {lane.progress.open} open task
        {lane.progress.open === 1 ? '' : 's'} go back to the main stream. A run already working in the lane finishes.
      </p>
      {close.error ? <p className="mt-2 text-[12px] text-red">{errorMessage(close.error)}</p> : null}
    </Dialog>
  );
}

/**
 * Swimlane columns and the statuses each shows (VM-395), as on the Kanban: backlog cards sit in ready, blocked and
 * waiting ones stay in progress and verified ones in review, each with its badge — every open task of a lane is seen.
 */
export const SWIM_COLUMNS = [
  { status: 'ready', label: 'ready', color: 'var(--tx2)', statuses: ['ready', 'backlog'] },
  {
    status: 'in_progress',
    label: 'in progress',
    color: 'var(--blue)',
    statuses: ['in_progress', 'blocked', 'waiting'],
  },
  { status: 'review', label: 'review', color: 'var(--yellow)', statuses: ['review', 'verified'] },
  { status: 'done', label: 'done', color: 'var(--green)', statuses: ['done'] },
] as const satisfies readonly { status: string; label: string; color: string; statuses: readonly TaskStatus[] }[];

/** The badges of a swimlane card: the Kanban flags, plus "backlog" for a backlog task in the ready column. */
function swimFlags(t: Task): Flag[] {
  return t.status === 'backlog' ? [{ label: 'backlog', tone: 'tx2' }, ...taskFlags(t)] : taskFlags(t);
}
const CELL_MAX = 6;

/** Rows = open lanes + main stream; live tasks (a running run's task) get an accent border. */
export function SwimlaneBoard({
  lanes,
  tasks,
  runs,
  onOpen,
}: {
  lanes: readonly LaneView[];
  tasks: readonly Task[];
  runs: readonly Run[];
  onOpen: (t: Task) => void;
}) {
  const index = laneIndex(lanes);
  const live = new Set(runs.filter((r) => ACTIVE.has(r.status)).flatMap((r) => r.task_ids));
  const rows: { lane: LaneView | null; tasks: Task[] }[] = [
    ...lanes.map((l) => ({ lane: l, tasks: tasks.filter((t) => index.get(t.id)?.id === l.id) })),
    { lane: null, tasks: tasks.filter((t) => !index.has(t.id)) },
  ];
  return (
    <Card className="overflow-x-auto">
      <div
        role="table"
        aria-label="Lanes board"
        className="grid min-w-[880px] grid-cols-[110px_repeat(4,minmax(180px,1fr))]"
      >
        <div role="columnheader" className="border-b border-bd px-2.5 py-2" />
        {SWIM_COLUMNS.map((c) => (
          <div key={c.status} role="columnheader" className="flex items-center gap-1.5 border-b border-bd px-2.5 py-2">
            <span className="size-2 rounded-[2px]" style={{ background: c.color }} />
            <b className="font-semibold">{c.label}</b>
          </div>
        ))}
        {rows.map((row) => (
          <SwimRow key={row.lane?.id ?? 'main'} lane={row.lane} tasks={row.tasks} live={live} onOpen={onOpen} />
        ))}
      </div>
    </Card>
  );
}

function SwimRow({
  lane,
  tasks,
  live,
  onOpen,
}: {
  lane: LaneView | null;
  tasks: readonly Task[];
  live: ReadonlySet<string>;
  onOpen: (t: Task) => void;
}) {
  return (
    <>
      <div role="rowheader" className="flex min-w-0 flex-col items-start gap-1 border-b border-s3 bg-s2 p-2.5">
        <LaneBadge lane={lane} />
        {lane ? (
          <span className="line-clamp-2 max-w-full text-[12px] break-words text-tx2" title={lane.name}>
            {lane.name}
          </span>
        ) : null}
        {lane?.paused ? (
          <Pill tone="yellow" title={lane.paused.reason}>
            paused
          </Pill>
        ) : null}
      </div>
      {SWIM_COLUMNS.map((c) => {
        const cell = tasks
          .filter((t) => (c.statuses as readonly string[]).includes(t.status))
          // Ready before backlog in the first column; then by priority (done: newest first).
          .sort((a, b) =>
            c.status === 'done'
              ? b.updated_at.localeCompare(a.updated_at)
              : Number(a.status === 'backlog') - Number(b.status === 'backlog') || a.priority - b.priority,
          );
        return (
          <div key={c.status} role="cell" className="flex min-w-0 flex-col gap-1.5 border-b border-s3 p-2">
            {cell.slice(0, CELL_MAX).map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => onOpen(t)}
                className="flex min-w-0 flex-col items-start gap-0.5 rounded-md border bg-s1 px-2.5 py-1.5 text-left hover:border-tx3"
                style={{ borderColor: live.has(t.id) ? 'var(--ac)' : 'var(--bd)' }}
              >
                <span className="line-clamp-2 max-w-full text-[13px] font-medium break-words">
                  <span className="mr-1.5 font-mono text-[11px] font-normal text-tx3">{t.key}</span>
                  {t.title}
                </span>
                <span className="flex flex-wrap items-center gap-1">
                  <span className="font-mono text-[11px] text-tx3">
                    {live.has(t.id) ? 'live' : c.status === 'done' ? 'done' : `P${t.priority}`}
                  </span>
                  {swimFlags(t).map((f) => (
                    <Pill key={f.label} tone={f.tone}>
                      {f.label}
                    </Pill>
                  ))}
                </span>
              </button>
            ))}
            {cell.length > CELL_MAX ? (
              <span className="px-1 font-mono text-[11px] text-tx3">{`+${cell.length - CELL_MAX} more`}</span>
            ) : null}
          </div>
        );
      })}
    </>
  );
}

/** Runs grouped by lane; test sessions (exclusive) on their own "all" row. */
export function RunsByLane({
  lanes,
  runs,
  tasks,
}: {
  lanes: readonly LaneView[];
  runs: readonly Run[];
  tasks: readonly Task[];
}) {
  // Active runs first, then the newest.
  const work = runs
    .filter((r) => ['dev', 'test', 'merge'].includes(r.mode))
    .slice(0, 30)
    .sort((a, b) => Number(ACTIVE.has(b.status)) - Number(ACTIVE.has(a.status)));
  const key = new Map(tasks.map((t) => [t.id, `${t.key} ${t.title}`]));
  const byLane = new Map(lanes.map((l) => [l.id, l]));
  const groups: { label: LaneView | null | 'all'; runs: Run[] }[] = [
    ...lanes.map((l) => ({ label: l as LaneView | null | 'all', runs: work.filter((r) => r.lane_id === l.id) })),
    { label: null, runs: work.filter((r) => r.mode !== 'test' && (!r.lane_id || !byLane.has(r.lane_id))) },
    { label: 'all' as const, runs: work.filter((r) => r.mode === 'test') },
  ].filter((g) => g.runs.length > 0);
  if (groups.length === 0) return null;
  const runTask = (r: Run) =>
    r.mode === 'test' ? 'exclusive test session' : (r.task_ids.map((id) => key.get(id)).find(Boolean) ?? '—');
  return (
    <Card className="overflow-hidden">
      <div className="border-b border-bd px-3 py-2.5">
        <span className="text-[11px] font-semibold tracking-wide text-tx3 uppercase">Runs by lane</span>
      </div>
      {/* Phones: one stacked row per run (lane + id + mode, then the task, status on the right; task 479). */}
      <ul className="md:hidden" aria-label="Runs by lane">
        {groups.flatMap((g) =>
          g.runs.slice(0, 5).map((r) => (
            <li
              key={r.id}
              className={`flex min-w-0 items-start gap-2 border-b border-s3 px-3 py-2 last:border-0 ${g.label === 'all' ? 'bg-s2' : ''}`}
            >
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  {g.label === 'all' ? <AllBadge /> : <LaneBadge lane={g.label} />}
                  <Link className="font-mono text-[12px] text-blue hover:underline" to={`/runs/${r.id}`}>
                    {r.id.slice(-6)}
                  </Link>
                  <ModePill mode={r.mode} />
                </div>
                <span className="line-clamp-2 text-[13px] break-words text-tx2">{runTask(r)}</span>
              </div>
              <StatusPill status={r.status} />
            </li>
          )),
        )}
      </ul>
      <div className="overflow-x-auto max-md:hidden">
        <table className="w-full min-w-[560px] border-collapse text-[13px]">
          <tbody>
            {groups.flatMap((g) =>
              g.runs.slice(0, 5).map((r, i) => (
                <tr key={r.id} className={`border-b border-s3 last:border-0 ${g.label === 'all' ? 'bg-s2' : ''}`}>
                  <td className="w-[110px] px-3 py-1.5">
                    {i === 0 ? g.label === 'all' ? <AllBadge /> : <LaneBadge lane={g.label} /> : null}
                  </td>
                  <td className="px-2 py-1.5">
                    <Link className="font-mono text-[12px] text-blue hover:underline" to={`/runs/${r.id}`}>
                      {r.id.slice(-6)}
                    </Link>
                  </td>
                  <td className="px-2 py-1.5">
                    <ModePill mode={r.mode} />
                  </td>
                  <td className="max-w-[320px] truncate px-2 py-1.5 text-tx2">{runTask(r)}</td>
                  <td className="px-2 py-1.5 text-right">
                    <StatusPill status={r.status} />
                  </td>
                </tr>
              )),
            )}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
