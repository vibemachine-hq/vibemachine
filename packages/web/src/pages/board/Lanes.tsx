/**
 * Parallel lanes on the Board (SPEC §17.35, task 476; DESIGN §5 `Lanes`): the owner-set limit (`LaneLimit`), one
 * compact item per open lane with its details on click (VM-481: owned paths, justification, its tasks in order with
 * drag to reorder for ordered lanes (VM-863), Close lane;
 * the panel collapses to its header line), the open-lane dialog,
 * Board › Lanes (VM-1458: one swimlane per open lane with a compact header, the blocker line and ready / in progress /
 * review / done columns with done folded, an ordered lane's numbered list inline; then the main stream) and the runs
 * grouped by lane with test sessions on their own "all" row.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { LanePatch, LaneView, MilestoneView, Node, Project, Run, Task, TaskStatus } from '@vibem/shared';
import { AlertTriangle, ChevronDown, ChevronRight, MoreVertical, Settings, X } from 'lucide-react';
import { createContext, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { entityHref } from '../../ui/EntityLink.js';
import { ago } from '../../ui/format.js';
import { Card, ErrorLine, ModePill, Note, Pill, RunStatusPill } from '../../ui/kit.js';
import { GlossaryTerm } from '../../ui/Glossary.js';
import { Button, Dialog } from '../controls.js';
import { EMPTY_PROFILE, profileBody, type RunProfileForm } from '../../ui/runProfileModel.js';
import { RunProfileBadge, RunProfileDialog, RunProfileFields, useProfileAccounts } from '../../ui/RunProfile.js';
import { shortRun } from '../runs/model.js';
import { PHONE_QUERY, useMediaQuery } from '../../ui/media.js';
import { useMenuPlacement } from '../../ui/useMenuPlacement.js';
import { LaneOrder } from './LaneOrder.js';
import { boardKey, laneSaved, lanesKey, priorityTone, taskFlags, type Flag } from './model.js';
import { useBackCloses } from '../../ui/backClose.js';
import { AREA, INPUT } from '../../ui/fields.js';
import { fetchActiveRuns, type ListRuns, type RunPage } from '../../ui/slots.js';

/**
 * Lane colours from the status-neutral set (DESIGN §5): blue and teal; gray stays the main stream's (VM-424). A third
 * and fourth lane take a deeper tone of the same hues (mixed toward the text colour: darker in light, paler in dark)
 * and an outlined badge, so lane C never looks like the main stream and lane D not like lane A.
 */
const LANE_TONES = [
  { color: 'var(--blue)', outline: false },
  { color: 'var(--teal)', outline: false },
  { color: 'color-mix(in srgb, var(--blue) 55%, var(--tx))', outline: true },
  { color: 'color-mix(in srgb, var(--teal) 55%, var(--tx))', outline: true },
] as const;
export const MAIN_STREAM_COLOR = 'var(--gray)';

export { lanesKey };

function laneTone(lane: Pick<LaneView, 'key'>): (typeof LANE_TONES)[number] {
  let n = 0;
  for (const ch of lane.key) n = n * 26 + (ch.charCodeAt(0) - 64);
  return LANE_TONES[(((n - 1) % LANE_TONES.length) + LANE_TONES.length) % LANE_TONES.length]!;
}

export function laneColor(lane: Pick<LaneView, 'key'>): string {
  return laneTone(lane).color;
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

/** How many lanes may be open: undefined while that is loading, null when it could not be read (VM-2628). */
export type MaxLanes = number | null | undefined;

/** The project's effective `workflow.max_dev_runs` (owner-set, VM-1723; 1 = one stream), with the query behind it. */
export function useMaxLanesQuery(projectId: string) {
  const q = useQuery({
    queryKey: ['config', 'project', projectId, 'effective'],
    queryFn: async () =>
      (
        (await api.ops.getProjectConfig({ params: { id: projectId }, query: { effective: true } as never })) as {
          effective?: { workflow?: { max_dev_runs?: number }; modes?: unknown };
        }
      ).effective ?? null,
    staleTime: 60_000,
  });
  const maxLanes: MaxLanes =
    q.data !== undefined ? (q.data?.workflow?.max_dev_runs ?? 1) : q.isError ? null : undefined;
  return { q, maxLanes };
}

export const useMaxLanes = (projectId: string): MaxLanes => useMaxLanesQuery(projectId).maxLanes;

/**
 * A project's newest 60 runs and every active one, newest first (VM-2735: a long run lost its live mark on the card once
 * 60 newer runs existed).
 */
export async function fetchProjectRuns(projectId: string, list: ListRuns): Promise<Run[]> {
  const [newest, active] = await Promise.all([
    list({ project: projectId, limit: 60 }),
    fetchActiveRuns((query) => list({ ...query, project: projectId })),
  ]);
  const known = new Set(newest.items.map((r) => r.id));
  return [...newest.items, ...active.filter((r) => !known.has(r.id))].sort((a, b) =>
    b.created_at.localeCompare(a.created_at),
  );
}

/** Recent and active runs of a project (lane grouping and live run pills). */
export function useProjectRuns(projectId: string) {
  return useQuery({
    queryKey: ['runs', 'project', projectId, 'lanes'],
    queryFn: () =>
      fetchProjectRuns(projectId, async (query) => (await api.ops.listRuns({ query: query as never })) as RunPage),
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
  /** Its node stopped reporting (VM-683): the live mark turns red, the card loses the accent border. */
  down: Node | null;
}

/** Task id → the active run working on it (newest first wins), for the live marker on cards and list rows (VM-397). */
export function liveRunIndex(
  runs: readonly Run[],
  nodeName: (id: string | null) => string,
  nodeDown: (run: Run) => Node | null = () => null,
): Map<string, LiveRun> {
  const out = new Map<string, LiveRun>();
  for (const r of runs) {
    if (!ACTIVE.has(r.status)) continue;
    for (const id of r.task_ids) {
      if (!out.has(id)) out.set(id, { run: r, node: nodeName(r.node_id), down: nodeDown(r) });
    }
  }
  return out;
}

/** Task id → its live run (empty without one). */
export const LiveRuns = createContext<ReadonlyMap<string, LiveRun>>(new Map());

/** Task id → open lane, for the badges on task cards and list rows (empty without lanes). */
const NO_LANES: ReadonlyMap<string, LaneView> = new Map();
export const LaneContext = createContext(NO_LANES);

/**
 * A lane's badge. `hint` adds the glossary hint (VM-1753), a button of its own: only where the badge stands alone,
 * never inside a button, link or clickable row (VM-1884: a nested button there broke the lane chip).
 */
export function LaneBadge({ lane, hint = false }: { lane: Pick<LaneView, 'key'> | null; hint?: boolean }) {
  const tone = lane ? laneTone(lane) : { color: MAIN_STREAM_COLOR, outline: false };
  const color = tone.color;
  return (
    <span
      data-lane-tone={lane ? (tone.outline ? 'outline' : 'fill') : 'main'}
      className="inline-flex shrink-0 items-center rounded px-1.5 text-[10px] leading-[18px] font-semibold tracking-wide whitespace-nowrap uppercase"
      style={{
        color,
        background: `color-mix(in srgb, ${color} 15%, transparent)`,
        ...(tone.outline ? { boxShadow: `inset 0 0 0 1px ${color}` } : {}),
      }}
    >
      {lane ? hint ? <GlossaryTerm term="lane">{`lane ${lane.key}`}</GlossaryTerm> : `lane ${lane.key}` : 'main stream'}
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

/** Whether the Lanes panel shows its lanes (VM-481), remembered per browser (localStorage `vm-lanes-panel`). */
export const LANES_PANEL_KEY = 'vm-lanes-panel';

/**
 * Stored choice wins; without one the panel is collapsed to its chip (VM-1441: the board's first cards come first;
 * it was open on desktop before).
 */
export function lanesPanelOpen(stored: string | null | undefined): boolean {
  return stored === 'open';
}

function useLanesPanelOpen(): [boolean, (open: boolean) => void] {
  const [stored, setStored] = useState<string | null>(() => {
    try {
      return globalThis.localStorage?.getItem(LANES_PANEL_KEY) ?? null;
    } catch {
      return null;
    }
  });
  const set = (open: boolean) => {
    const v = open ? 'open' : 'closed';
    setStored(v);
    try {
      globalThis.localStorage?.setItem(LANES_PANEL_KEY, v);
    } catch {
      // Storage full or disabled: the choice lasts for this visit.
    }
  };
  return [lanesPanelOpen(stored), set];
}

/** A task key named in a pause reason ("merge conflict: VM-476"), for its link when the pause has no task id. */
const TASK_KEY = /\b[A-Z][A-Z0-9]*-\d+\b/;

/** The task a paused lane waits for (its merge task): by id, else the first key in the reason. */
export function pausedTaskKey(lane: Pick<LaneView, 'paused'>, tasks: readonly Pick<Task, 'id' | 'key'>[]) {
  if (!lane.paused) return null;
  const byId = lane.paused.task_id ? tasks.find((t) => t.id === lane.paused!.task_id)?.key : undefined;
  return byId ?? lane.paused.reason.match(TASK_KEY)?.[0] ?? null;
}

/**
 * The lane counter (VM-1259, VM-2750): `N of M lanes in use`; with `workflow.max_dev_runs` ≤ 1 the master opens no lane
 * at all (`lanes_disabled`), so it reads "lanes off" instead of suggesting one lane is free. A limit that is not known
 * is no "lanes off" (VM-2628). `hint` explains the limit on hover or tap: a button, so never inside a link.
 */
export function LanesChip({ open, maxLanes, hint = false }: { open: number; maxLanes: MaxLanes; hint?: boolean }) {
  if (maxLanes == null) {
    return (
      <>
        <b className="text-tx2">{`${open} open`}</b>{' '}
        <span className="text-tx3">{maxLanes === null ? '(limit unknown)' : '(limit …)'}</span>
      </>
    );
  }
  if (maxLanes <= 1) return <b className="text-tx2">{open > 0 ? `${open} open · lanes off` : 'Lanes off'}</b>;
  return (
    <>
      <b className="text-ac">{`${open} of ${maxLanes}`}</b>{' '}
      <span>{hint ? <GlossaryTerm term="lane limit">lanes in use</GlossaryTerm> : 'lanes in use'}</span>
    </>
  );
}

/** + Lane (VM-2750): off when every lane is in use, and its tooltip says why. */
export function AddLaneButton({ open, maxLanes, onClick }: { open: number; maxLanes: MaxLanes; onClick: () => void }) {
  const full = typeof maxLanes === 'number' && open >= maxLanes;
  return (
    <Button
      onClick={onClick}
      disabled={full}
      title={
        full ? `All ${maxLanes} lanes are in use: close a lane or raise the limit to open another.` : 'Open a new lane'
      }
    >
      + Lane
    </Button>
  );
}

/** The chip's frame: the accent only while lanes are allowed (VM-1259). */
export function lanesChipStyle(maxLanes: MaxLanes): { className: string; style?: { background: string } } {
  return maxLanes == null || maxLanes <= 1
    ? { className: 'border-bd bg-s2' }
    : { className: 'border-ac', style: { background: 'color-mix(in srgb, var(--ac) 10%, transparent)' } };
}

/**
 * Where the owner raises `workflow.max_dev_runs` (VM-2077): the setting itself on the project's Settings › General
 * (`?setting=` scrolls to it and highlights it).
 */
export const maxLanesHref = (project: Pick<Project, 'slug'>) =>
  `/projects/${encodeURIComponent(project.slug)}/settings?setting=workflow.max_dev_runs`;

/**
 * The board's chip row (VM-1441): the lanes as one "Lanes: N open ▾" chip that opens the panel (one compact item per
 * open lane, details of one lane on click, Change max dev runs…, + Lane and the dialogs), the board's active filter
 * `chips`, then the limit ("3 of 4 lanes in use") linked to Board › Lanes. Without lanes (off and none open) only
 * the chips. It was a strip of its own above the toolbar (VM-481).
 */
export function LanesPanel({
  project,
  lanes,
  maxLanes,
  runs,
  tasks,
  milestones,
  chips,
  known = true,
}: {
  project: Project;
  lanes: readonly LaneView[];
  /** The lanes loaded: else the chip names no count (VM-2087). */
  known?: boolean;
  maxLanes: MaxLanes;
  runs: readonly Run[];
  tasks: readonly Task[];
  milestones: readonly MilestoneView[];
  /** The board's active filters (removable chips), in the same row. */
  chips?: ReactNode;
}) {
  const [opening, setOpening] = useState(false);
  const [closing, setClosing] = useState<LaneView | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [open, setOpen] = useLanesPanelOpen();
  const sectionRef = useRef<HTMLElement>(null);
  // An expanded lane collapses on a click anywhere outside the panel (VM-1014); dialogs (open/close lane) and their
  // overlays are not "outside".
  useEffect(() => {
    if (selectedKey === null) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target;
      if (!(target instanceof Element) || sectionRef.current?.contains(target)) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      setSelectedKey(null);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [selectedKey]);
  if (maxLanes !== null && (maxLanes ?? 1) <= 1 && lanes.length === 0) {
    return chips ? <div className="flex flex-wrap items-center gap-2">{chips}</div> : null;
  }
  const chip = lanesChipStyle(maxLanes);
  const live = (lane: LaneView) => runs.find((r) => r.lane_id === lane.id && ACTIVE.has(r.status));
  const selected = lanes.find((l) => l.key === selectedKey) ?? null;
  const pick = (key: string) => {
    setOpen(true);
    setSelectedKey((k) => (k === key ? null : key));
  };
  const paused = lanes.filter((l) => l.paused);
  const stuck = paused.some((l) => l.stuck);
  const limit = (
    <Link
      to={`/projects/${project.slug}/board?view=lanes`}
      title="Manage the lanes in Board › Lanes"
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[12px] text-tx hover:bg-s2 max-md:min-h-9 ${chip.className}`}
      style={chip.style}
    >
      <LanesChip open={lanes.length} maxLanes={maxLanes} />
    </Link>
  );
  return (
    <section ref={sectionRef} aria-label="Lanes" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          aria-expanded={open}
          aria-controls="lanes-panel-body"
          onClick={() => setOpen(!open)}
          title={open ? 'Collapse the lanes' : 'Show the lanes'}
          className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-full border pr-1.5 pl-2.5 text-[12px] font-semibold hover:bg-s2 max-md:h-9 ${
            open ? 'border-tx3 bg-s3 text-tx' : 'border-bd text-tx2'
          }`}
        >
          {known ? `Lanes: ${lanes.length} open` : 'Lanes'}
          {paused.length ? (
            <span
              className={`size-1.5 rounded-full ${stuck ? 'bg-red' : 'bg-yellow'}`}
              aria-label={stuck ? `${paused.length} paused, stuck` : `${paused.length} paused`}
            />
          ) : null}
          {lanes.some((l) => live(l)) ? <span className="size-1.5 rounded-full bg-blue" aria-label="running" /> : null}
          {open ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
        </button>
        {chips}
        <span className="grow max-md:hidden" />
        {/* The limit opens Board › Lanes with every lane setting (VM-1014, VM-1440); phones show it in the open panel. */}
        <span className="max-md:hidden">{limit}</span>
      </div>
      {open ? (
        <div id="lanes-panel-body" className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="md:hidden">{limit}</span>
            <span className="text-[12px] text-tx3 max-md:hidden">
              merges are serialized · test sessions run exclusively
            </span>
            <span className="grow" />
            <Link
              to={maxLanesHref(project)}
              className="inline-flex h-8 items-center rounded-md border border-bd bg-s2 px-3 text-[12px] text-tx hover:bg-s3 max-md:h-11"
            >
              Change max dev runs…
            </Link>
            {/* Lanes off (dev_runs ≤ 1, VM-1259): the master opens none, so no + Lane; Change max dev runs… is the way. */}
            {/* Limit not read (VM-2628): the master refuses a lane too many. */}
            {maxLanes === null || (maxLanes ?? 1) > 1 ? (
              <AddLaneButton open={lanes.length} maxLanes={maxLanes} onClick={() => setOpening(true)} />
            ) : null}
          </div>
          {lanes.length === 0 ? (
            <Note>
              No lanes open: the project works in one stream. Its controller (or you) may open{' '}
              {maxLanes == null ? 'lanes' : `up to ${maxLanes} lanes`} for independent work.
            </Note>
          ) : (
            <ul className="flex flex-wrap gap-1.5" aria-label="Open lanes">
              {lanes.map((lane) => (
                <LaneItem
                  key={lane.id}
                  project={project}
                  lane={lane}
                  run={live(lane)}
                  pausedKey={pausedTaskKey(lane, tasks)}
                  selected={lane.key === selectedKey}
                  onSelect={() => pick(lane.key)}
                />
              ))}
            </ul>
          )}
          {selected ? (
            <LaneDetails
              project={project}
              lane={selected}
              run={live(selected)}
              pausedKey={pausedTaskKey(selected, tasks)}
              addable={freeTasks(tasks, lanes)}
              onHide={() => setSelectedKey(null)}
              onClose={() => setClosing(selected)}
            />
          ) : null}
        </div>
      ) : null}
      {opening ? (
        <OpenLaneDialog
          project={project}
          lanes={lanes}
          tasks={tasks}
          milestones={milestones}
          onClose={() => setOpening(false)}
        />
      ) : null}
      {closing ? (
        // A closed lane leaves the list, and its details with it; Cancel keeps them open.
        <CloseLaneDialog project={project} lane={closing} onClose={() => setClosing(null)} />
      ) : null}
    </section>
  );
}

/** A paused lane's state as text (VM-632): "paused: merge conflict: VM-628 · stuck: its run was lost …". */
export function pausedText(lane: Pick<LaneView, 'paused' | 'stuck'>): string {
  if (!lane.paused) return '';
  return `paused: ${lane.paused.reason}${lane.stuck ? ` · stuck: ${lane.stuck}` : ''}`;
}

/**
 * A paused lane's line in its details and on the Lanes tab (VM-1260: one look in both): "paused: <reason>" with the
 * merge task key as a link, and "(stuck: …)" in red.
 */
export function PausedLine({
  project,
  lane,
  pausedKey,
}: {
  project: Project;
  lane: Pick<LaneView, 'paused' | 'stuck'>;
  pausedKey: string | null;
}) {
  if (!lane.paused) return null;
  return (
    <span className="text-[12px] break-words text-yellow" data-testid="lane-paused">
      <span className="font-semibold">paused: </span>
      <PausedReason project={project} reason={lane.paused.reason} taskKey={pausedKey} />
      <Stuck why={lane.stuck} />
    </span>
  );
}

/** "stuck: …" after a paused reason (VM-632): no run works on the merge task, so the lane stays paused until someone acts. */
function Stuck({ why }: { why: string | undefined }) {
  if (!why) return null;
  return (
    <span className="text-red" data-testid="lane-stuck">
      {' '}
      {/* A separator, not parentheses: the reason often ends in its own "(KEY in review)" (VM-1260). */}·{' '}
      <span className="font-semibold">stuck</span>: {why}
    </span>
  );
}

/** The paused reason, its task key as a link to the task (the merge task that unpauses the lane). */
function PausedReason({ project, reason, taskKey }: { project: Project; reason: string; taskKey: string | null }) {
  const at = taskKey ? reason.indexOf(taskKey) : -1;
  const link = taskKey ? (
    <Link className="text-yellow underline hover:no-underline" to={`/projects/${project.slug}/board?task=${taskKey}`}>
      {taskKey}
    </Link>
  ) : null;
  if (!taskKey) return <>{reason}</>;
  if (at < 0)
    return (
      <>
        {reason} · {link}
      </>
    );
  return (
    <>
      {reason.slice(0, at)}
      {link}
      {reason.slice(at + taskKey.length)}
    </>
  );
}

/** One compact lane: badge and name (a click shows its details), its state and progress (VM-481). */
function LaneItem({
  project,
  lane,
  run,
  pausedKey,
  selected,
  onSelect,
}: {
  project: Project;
  lane: LaneView;
  run: Run | undefined;
  pausedKey: string | null;
  selected: boolean;
  onSelect: () => void;
}) {
  const color = laneColor(lane);
  return (
    <li
      aria-label={`Lane ${lane.key}: ${lane.name}`}
      className={`flex max-w-full min-w-0 items-center gap-2 rounded-md border bg-s1 py-1 pr-2.5 pl-1 text-[12px] ${selected ? 'border-tx3' : 'border-bd'}`}
      style={{ borderLeft: `3px solid ${color}` }}
    >
      <button
        type="button"
        onClick={onSelect}
        aria-expanded={selected}
        aria-controls={selected ? `lane-details-${lane.key}` : undefined}
        className="flex min-w-0 items-center gap-1.5 rounded px-1 py-0.5 text-start hover:bg-s2 max-md:min-h-11"
      >
        <LaneBadge lane={lane} />
        <b className="max-w-[220px] min-w-0 truncate font-semibold max-md:max-w-[160px]" title={lane.name}>
          {lane.name}
        </b>
      </button>
      {lane.paused ? (
        <span className="min-w-0 truncate text-yellow" title={pausedText(lane)}>
          <span className="font-semibold">paused</span>
          {lane.stuck ? <span className="font-semibold text-red"> (stuck)</span> : null}
          {': '}
          <PausedReason project={project} reason={lane.paused.reason} taskKey={pausedKey} />
        </span>
      ) : run ? (
        <Link
          to={entityHref({ kind: 'run', project: project.slug, id: run.id })}
          className="shrink-0 text-blue hover:underline"
        >
          {runLabel(run)}
        </Link>
      ) : lane.idle_reason ? (
        <span className="shrink-0 text-tx3" title={idleSentence(lane.idle_reason)}>
          idle
        </span>
      ) : (
        <span className="shrink-0 text-tx3">open</span>
      )}
      <span
        className="shrink-0 font-mono text-[11px] text-tx3"
        title={`${lane.progress.done} of ${lane.progress.total} tasks done`}
      >{`${lane.progress.done}/${lane.progress.total}`}</span>
    </li>
  );
}

/** Open tasks outside every lane (they may join one); merge tasks are the merge runs', never lane work. */
export function freeTasks(tasks: readonly Task[], lanes: readonly LaneView[]): Task[] {
  const taken = laneIndex(lanes);
  return tasks.filter((t) => !taken.has(t.id) && t.type !== 'merge' && !['done', 'cancelled'].includes(t.status));
}

/** The details of one lane, in place below the strip: owned paths, why, its tasks, Close lane (VM-481). */
export function LaneDetails({
  project,
  lane,
  run,
  pausedKey,
  addable = [],
  onHide,
  onClose,
}: {
  project: Project;
  lane: LaneView;
  run: Run | undefined;
  pausedKey: string | null;
  /** Open tasks outside every lane, for adding to this one (VM-863). */
  addable?: readonly Task[];
  onHide: () => void;
  onClose: () => void;
}) {
  return (
    <article
      id={`lane-details-${lane.key}`}
      aria-label={`Lane ${lane.key} details`}
      className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-bd bg-s1 px-3 py-2.5"
      style={{ borderTop: `3px solid ${laneColor(lane)}` }}
    >
      <div className="flex min-w-0 items-center gap-2">
        <LaneBadge lane={lane} hint />
        <b className="min-w-0 grow truncate font-semibold" title={lane.name}>
          {lane.name}
        </b>
        {lane.run_profile ? <RunProfileBadge profile={lane.run_profile} /> : null}
        <span className="shrink-0 font-mono text-[11px] text-tx3">{`${lane.progress.done}/${lane.progress.total} done`}</span>
        <button
          type="button"
          onClick={onHide}
          aria-label={`Hide lane ${lane.key} details`}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded text-tx3 hover:bg-s3 hover:text-tx max-md:size-11"
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>
      <PausedLine project={project} lane={lane} pausedKey={pausedKey} />
      {run ? (
        <span className="text-[12px]">
          <Link
            to={entityHref({ kind: 'run', project: project.slug, id: run.id })}
            className="text-blue hover:underline"
          >
            {runLabel(run)}
          </Link>
        </span>
      ) : null}
      {!run && lane.idle_reason ? (
        <span className="text-[12px] break-words text-tx2" data-testid="lane-idle-reason">
          {idleSentence(lane.idle_reason)}
        </span>
      ) : null}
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
      <p className="text-[12px] break-words text-tx3">{lane.justification}</p>
      <LaneOrder project={project} lane={lane} addable={addable} />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-0.5">
        <Link
          to={`/projects/${project.slug}/board?view=lanes&lane=${lane.key}`}
          className="inline-flex items-center text-[12px] text-blue hover:underline max-md:min-h-11"
        >
          {`Its ${lane.progress.total} task${lane.progress.total === 1 ? '' : 's'} in the Lanes view`}
        </Link>
        <span className="grow" />
        <button
          type="button"
          onClick={onClose}
          className="inline-flex h-7 items-center rounded-md px-2 text-[12px] text-red hover:bg-s2 max-md:h-11"
        >
          Close lane…
        </button>
      </div>
    </article>
  );
}

const input = INPUT;
const area = AREA;

export function OpenLaneDialog({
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
  const free = freeTasks(tasks, lanes);
  const [name, setName] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [milestone, setMilestone] = useState('');
  const [labels, setLabels] = useState('');
  const [paths, setPaths] = useState('');
  const [why, setWhy] = useState('');
  const [ordered, setOrdered] = useState(false);
  const [profile, setProfile] = useState<RunProfileForm>(EMPTY_PROFILE);
  const accounts = useProfileAccounts();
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
          ...(ordered ? { ordered: true } : {}),
          ...(profileBody(profile) ? { run_profile: profileBody(profile) } : {}),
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
  const ready = name.trim() && paths.trim() && why.trim().length >= 10 && (picked.length || milestone || labels.trim());
  // Enter in a field follows the button's rule (VM-2725).
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (ready && !open.isPending) open.mutate();
  };
  return (
    <Dialog
      title="Open a lane"
      size="wide"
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
          paths may not overlap theirs; the justification is kept in the lane history.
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
                  {ordered ? (
                    <span className="w-5 shrink-0 text-right font-mono text-[11px] text-ac">
                      {picked.includes(t.id) ? `${picked.indexOf(t.id) + 1}.` : ''}
                    </span>
                  ) : null}
                  <span className="shrink-0 font-mono text-[11px] text-tx3">{t.key}</span>
                  <span className="min-w-0 truncate text-tx">{t.title}</span>
                  <span className="ml-auto">
                    <Pill tone={priorityTone(t.priority)} mono>{`P${t.priority}`}</Pill>
                  </span>
                </label>
              ))}
            </div>
          )}
          <label className="mt-1 flex items-start gap-2 text-[12px] text-tx2 max-md:min-h-11">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={ordered}
              onChange={(e) => setOrdered(e.target.checked)}
            />
            <span>
              Strict order: runs take the tasks in the order you tick them (the first unfinished one first) instead of
              by priority. You can reorder them later in the lane&apos;s details.
            </span>
          </label>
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
        <div className="flex min-w-0 flex-col gap-1" data-testid="lane-run-profile">
          <span className="text-tx3">Run profile (optional)</span>
          <RunProfileFields value={profile} onChange={setProfile} accounts={accounts} scope="lane" />
        </div>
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

export function CloseLaneDialog({ project, lane, onClose }: { project: Project; lane: LaneView; onClose: () => void }) {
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
      {close.error ? <ErrorLine className="mt-2 text-[12px]">{errorMessage(close.error)}</ErrorLine> : null}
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
/** How many cards a swimlane column shows before "+ N more" (VM-1458): open columns 4, done (newest first) 2. */
export const SWIM_FOLD = { open: 4, done: 2 } as const;

/** What differs from a plain ordered lane (stop when held, no merge wait), as one tag (VM-2750); null when nothing. */
export function orderTag(lane: Pick<LaneView, 'ordered' | 'order_policy' | 'wait_for_merge'>): string | null {
  if (!lane.ordered) return 'unordered';
  const parts = [lane.order_policy === 'skip' ? 'skips held tasks' : '', lane.wait_for_merge ? 'waits for merge' : ''];
  return parts.filter(Boolean).join(' · ') || null;
}

/** What the tasks of an idle lane wait for, in the master's words; null when the reason names none. */
function idleBlockers(reason: string): string | null {
  // The part before may hold a colon in brackets: "… in this ordered lane (policy stop: the lane waits for it): SM-1 …".
  return /^no actionable \w+ task(?:[^:(]|\([^)]*\))*: (.+)$/s.exec(reason)?.[1] ?? null;
}

const STATUS_WORDS: Partial<Record<string, string>> = { in_progress: 'in progress', backlog: 'in the backlog' };

/** The only blocker when it is a task that has not finished: "SM-1 is in_progress". */
function unfinishedTask(blockers: string | null): { key: string; status: string } | null {
  const m = /^([A-Z][A-Z0-9]*-\d+) is ([a-z_]+)$/.exec(blockers ?? '');
  return m ? { key: m[1]!, status: STATUS_WORDS[m[2]!] ?? m[2]! } : null;
}

/** The task an idle lane waits for, from its idle reason ("VM-1195 waits for VM-1219 (backlog)" → VM-1219). */
export function blockerKey(reason: string | undefined | null): string | null {
  if (!reason) return null;
  return /waits for ([A-Z][A-Z0-9]*-\d+)/.exec(reason)?.[1] ?? unfinishedTask(idleBlockers(reason))?.key ?? null;
}

/**
 * The master's idle reason as a sentence for people (VM-2750): "… (policy stop: the lane waits for it): SM-1 is
 * in_progress" → "Waiting for SM-1, which is in progress."; a reason of another shape keeps its words.
 */
export function idleSentence(reason: string): string {
  const blockers = idleBlockers(reason);
  const task = unfinishedTask(blockers);
  if (task) return `Waiting for ${task.key}, which is ${task.status}.`;
  const text = (blockers ?? reason)
    .replace(/^no ready \w+ task in this ordered lane: /, '')
    .replace(/^no (?:actionable|ready) \w+ task in this lane/, 'nothing is ready in this lane')
    .replaceAll('in_progress', 'in progress');
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? '' : '.'}`;
}

/**
 * An idle reason as the phone lane card's short tail (VM-1641, design VM-1598 06): "no actionable dev task in this lane:
 * VM-1195 waits for VM-1219 (cancelled)" → "waits: VM-1195 needs VM-1219 (cancelled)"; others as their sentence.
 */
export function idleShort(reason: string): string {
  const blockers = idleBlockers(reason);
  const task = unfinishedTask(blockers);
  if (task) return `waits for ${task.key} (${task.status})`;
  if (blockers) return `waits: ${blockers.replace(/ waits for /g, ' needs ').replaceAll('in_progress', 'in progress')}`;
  return /^no actionable \w+ task in this lane$/.test(reason) ? 'nothing ready' : idleSentence(reason);
}

/**
 * Board › Lanes (VM-1458, design VM-1426 artboard 03): one `Swimlane` per open lane — a compact header, the blocker
 * line, per-lane Kanban columns with done folded (an ordered lane: its numbered drag list instead) — then the main
 * stream's swimlane. The columns show the board's own compact card (`renderCard`, VM-2750).
 */
export function SwimlaneBoard({
  project,
  lanes,
  tasks,
  allTasks = tasks,
  runs,
  renderCard,
  only = null,
  allHref,
  settingsHref,
  taskHref = (key) => `/projects/${project.slug}/board?task=${key}`,
}: {
  project: Project;
  lanes: readonly LaneView[];
  /** The tasks shown (the board's filters applied). */
  tasks: readonly Task[];
  /** Every task of the project, for "Add a task…" of an ordered lane; default: `tasks`. */
  allTasks?: readonly Task[];
  runs: readonly Run[];
  /** The board's card of a task; `flags` are its badges here. */
  renderCard: (t: Task, flags: Flag[]) => ReactNode;
  /** Where a lane's Settings link goes (VM-1442: the LaneDrawer, `?lane_settings=<key>`); none: no link. */
  settingsHref?: (lane: LaneView) => string;
  /** Show only this lane (`?lane=<key>`, VM-481: a lane's "its tasks" link); unknown keys show every lane. */
  only?: string | null;
  /** The view without the lane filter. */
  allHref?: string;
  /** Where a task key in a blocker line links to. */
  taskHref?: (key: string) => string;
}) {
  const index = laneIndex(lanes);
  const focus = only ? (lanes.find((l) => l.key === only) ?? null) : null;
  const addable = freeTasks(allTasks, lanes);
  const rows: { lane: LaneView | null; tasks: Task[] }[] = focus
    ? [{ lane: focus, tasks: tasks.filter((t) => index.get(t.id)?.id === focus.id) }]
    : [
        ...lanes.map((l) => ({ lane: l, tasks: tasks.filter((t) => index.get(t.id)?.id === l.id) })),
        { lane: null, tasks: tasks.filter((t) => !index.has(t.id)) },
      ];
  return (
    <section aria-label="Lanes board" className="flex min-w-0 flex-col gap-2.5">
      {focus ? (
        <div className="flex flex-wrap items-center gap-2 text-[12px]" role="status">
          <span className="text-tx2">Only</span>
          <LaneBadge lane={focus} />
          <span className="min-w-0 truncate text-tx2">{focus.name}</span>
          {allHref ? (
            <Link
              to={allHref}
              className="text-blue hover:underline max-md:inline-flex max-md:min-h-11 max-md:items-center"
            >
              Show all lanes
            </Link>
          ) : null}
        </div>
      ) : null}
      {rows.map((row) => (
        <Swimlane
          key={row.lane?.id ?? 'main'}
          project={project}
          lane={row.lane}
          tasks={row.tasks}
          run={row.lane ? runs.find((r) => r.lane_id === row.lane!.id && ACTIVE.has(r.status)) : undefined}
          addable={addable}
          pausedKey={row.lane ? pausedTaskKey(row.lane, allTasks) : null}
          renderCard={renderCard}
          settingsHref={row.lane && settingsHref ? settingsHref(row.lane) : undefined}
          taskHref={taskHref}
        />
      ))}
    </section>
  );
}

/** A lane's state in its header: paused (· stuck), its live run, idle or open. */
function LaneState({ project, lane, run }: { project: Project; lane: LaneView; run: Run | undefined }) {
  if (lane.paused)
    return (
      <Pill tone={lane.stuck ? 'red' : 'yellow'} title={pausedText(lane)}>
        {lane.stuck ? 'paused · stuck' : 'paused'}
      </Pill>
    );
  if (run)
    return (
      <Link to={entityHref({ kind: 'run', project: project.slug, id: run.id })} className="text-blue hover:underline">
        {runLabel(run)}
      </Link>
    );
  return <Pill tone="tx2">{lane.idle_reason ? 'idle' : 'open'}</Pill>;
}

/** One swimlane (VM-1458): header, blocker line, then the Kanban columns or, for an ordered lane, its order. */
function Swimlane({
  project,
  lane,
  tasks,
  run,
  addable,
  pausedKey,
  renderCard,
  settingsHref,
  taskHref,
}: {
  project: Project;
  lane: LaneView | null;
  tasks: readonly Task[];
  run: Run | undefined;
  addable: readonly Task[];
  pausedKey: string | null;
  renderCard: (t: Task, flags: Flag[]) => ReactNode;
  settingsHref?: string | undefined;
  taskHref: (key: string) => string;
}) {
  const color = lane ? laneColor(lane) : MAIN_STREAM_COLOR;
  const tag = lane ? orderTag(lane) : null;
  const pct = lane && lane.progress.total > 0 ? Math.round((lane.progress.done / lane.progress.total) * 100) : 0;
  const blocker = lane && !lane.paused && !run ? blockerKey(lane.idle_reason) : null;
  // Rendered on phones only, not hidden by CSS: the desktop header says the same, and twice would be two matches.
  const phone = useMediaQuery(PHONE_QUERY);
  return (
    <section
      aria-label={lane ? `Lane ${lane.key}: ${lane.name}` : 'Main stream'}
      className="min-w-0 overflow-hidden rounded-lg border border-bd bg-s1"
    >
      {/* Below 1280 px (VM-2744; the open sidebar leaves an 800 px card at 1100) the name takes the free room (120 px at
          least), Settings is an icon and the order note and run profile stand on a second row; wider they share one row,
          where the notes shrink before the name does. On phones a lane's menu button gives the row its height and right
          edge; the main stream has none and keeps the padding (VM-2918). */}
      <header
        className={`flex min-w-0 items-center gap-x-2.5 gap-y-1 border-b border-bd py-1.5 pr-1.5 pl-3 max-xl:flex-wrap max-md:gap-y-0 ${lane ? 'max-md:py-0 max-md:pr-0' : 'max-md:pr-3'}`}
        style={{ borderLeft: `3px solid ${color}` }}
      >
        <LaneBadge lane={lane} />
        <h3
          className="min-w-0 truncate text-[13px] font-semibold max-md:flex-1 md:max-xl:flex-[1_1_120px]"
          title={lane?.name}
        >
          {lane ? lane.name : 'Tasks outside every lane'}
        </h3>
        {lane && phone ? (
          <PhoneLaneLine project={project} lane={lane} run={run} blocker={blocker} taskHref={taskHref} />
        ) : null}
        <span
          className={`flex shrink-0 items-center gap-2.5 text-[12px] whitespace-nowrap text-tx3 ${lane ? 'max-md:hidden' : ''}`}
        >
          {lane ? (
            <>
              <LaneState project={project} lane={lane} run={run} />
              <span
                className="h-1.5 w-20 shrink-0 overflow-hidden rounded-full bg-s3"
                role="progressbar"
                aria-label={`Lane ${lane.key} progress`}
                aria-valuenow={pct}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <span className="block h-full bg-green" style={{ width: `${pct}%` }} />
              </span>
              <span
                className="font-mono text-[11px]"
                title={`${lane.progress.done} of ${lane.progress.total} tasks done`}
              >{`${lane.progress.done}/${lane.progress.total} done`}</span>
            </>
          ) : (
            <span className="font-mono text-[11px]">{`${tasks.length} task${tasks.length === 1 ? '' : 's'}`}</span>
          )}
        </span>
        {lane && (tag || lane.run_profile) ? (
          <span
            className={`flex shrink-[999] items-center gap-2.5 max-md:hidden max-xl:order-last max-xl:w-full ${lane.run_profile ? 'min-w-40' : 'min-w-20'}`}
            data-testid="lane-header-notes"
          >
            {tag ? (
              <span
                className="min-w-0 truncate rounded bg-s3 px-1.5 font-mono text-[11px] leading-[18px] text-tx2"
                title={tag}
              >
                {tag}
              </span>
            ) : null}
            {lane.run_profile ? <RunProfileBadge profile={lane.run_profile} /> : null}
          </span>
        ) : null}
        <span className="grow max-xl:hidden" />
        {lane && settingsHref ? (
          <Link
            to={settingsHref}
            aria-label={`Settings of lane ${lane.key}`}
            title={`Settings of lane ${lane.key}`}
            className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-bd bg-s2 px-2 text-[12px] text-tx hover:bg-s3 max-md:hidden"
          >
            <Settings size={13} aria-hidden="true" />
            <span className="max-xl:hidden">Settings</span>
          </Link>
        ) : null}
        {lane ? <LaneMenu project={project} lane={lane} settingsHref={settingsHref} /> : null}
      </header>
      {lane?.paused ? (
        <BlockerLine warn>
          <PausedLine project={project} lane={lane} pausedKey={pausedKey} />
        </BlockerLine>
      ) : lane && !run && lane.idle_reason ? (
        // Phones carry it in the lane card's second line (VM-1641).
        <BlockerLine className="max-md:hidden">
          <span className="min-w-0 break-words" data-testid="lane-idle-reason">
            {idleSentence(lane.idle_reason)}
          </span>
          {blocker ? (
            <Link to={taskHref(blocker)} className="shrink-0 text-blue hover:underline">
              {`Open ${blocker}`}
            </Link>
          ) : null}
        </BlockerLine>
      ) : null}
      {lane?.ordered ? (
        <div className="px-2 py-1.5">
          <LaneOrder project={project} lane={lane} addable={addable} inline />
        </div>
      ) : (
        <SwimColumns tasks={tasks} renderCard={renderCard} />
      )}
    </section>
  );
}

/**
 * The line under a lane's header that says why it does not move (design VM-1426: "waits for VM-1219 · Open"). `warn`:
 * the yellow sign, only for a paused or stuck lane; waiting for a task is normal (VM-2750).
 */
function BlockerLine({
  children,
  warn = false,
  className = '',
}: {
  children: ReactNode;
  warn?: boolean;
  className?: string;
}) {
  return (
    <div
      className={`flex min-w-0 items-center gap-1.5 border-b border-bd bg-s2 px-3 py-1.5 text-[12px] text-tx2 ${className}`}
    >
      {warn ? <AlertTriangle size={13} className="shrink-0 text-yellow" aria-hidden="true" /> : null}
      {children}
    </div>
  );
}

/**
 * A lane card's second line on phones (VM-1641, design VM-1598 06): state · done/total · the short idle reason and
 * "Open <blocker>", one line under the name (the desktop header shows the progress bar and a blocker row instead).
 * Only rendered on phones (attempt 2: a CSS-hidden copy doubled "paused · stuck" for desktop locators).
 */
export function PhoneLaneLine({
  project,
  lane,
  run,
  blocker,
  taskHref,
}: {
  project: Project;
  lane: LaneView;
  run: Run | undefined;
  blocker: string | null;
  taskHref: (key: string) => string;
}) {
  const reason = !lane.paused && !run && lane.idle_reason ? lane.idle_reason : null;
  return (
    <span
      className="order-3 flex w-full min-w-0 items-center gap-1.5 pr-3 pb-0.5 text-[12px] whitespace-nowrap text-tx3"
      data-testid="lane-phone-line"
    >
      {run ? (
        <Link
          to={entityHref({ kind: 'run', project: project.slug, id: run.id })}
          className="shrink-0 text-blue hover:underline"
        >
          {runLabel(run)}
        </Link>
      ) : (
        <span className={`shrink-0 ${lane.paused ? (lane.stuck ? 'text-red' : 'text-yellow') : 'text-tx2'}`}>
          {lane.paused ? (lane.stuck ? 'paused · stuck' : 'paused') : reason ? 'idle' : 'open'}
        </span>
      )}
      <span aria-hidden="true">·</span>
      <span
        className="shrink-0 font-mono text-[11px]"
        title={`${lane.progress.done} of ${lane.progress.total} tasks done`}
      >{`${lane.progress.done}/${lane.progress.total} done`}</span>
      {lane.run_profile ? (
        <span className="flex min-w-0 shrink">
          <RunProfileBadge profile={lane.run_profile} />
        </span>
      ) : null}
      {reason ? (
        <>
          <span aria-hidden="true">·</span>
          <span className="min-w-0 truncate" title={idleSentence(reason)}>
            {idleShort(reason)}
          </span>
        </>
      ) : null}
      {reason && blocker ? (
        <Link to={taskHref(blocker)} className="shrink-0 text-blue hover:underline">
          {`Open ${blocker}`}
        </Link>
      ) : null}
    </span>
  );
}

/** A lane's ⋮ menu: Run in this order (or back to by priority), Run profile… (VM-1913) and Close lane…. */
function LaneMenu({
  project,
  lane,
  settingsHref,
}: {
  project: Project;
  lane: LaneView;
  /** Phones (VM-1633): the lane's Settings move from the header into this menu. */
  settingsHref?: string | undefined;
}) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [closing, setClosing] = useState(false);
  const [profiling, setProfiling] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  // Fixed and placed from the button (VM-2097): the lane card clips with overflow-hidden, and the last lane's menu
  // ran under the phone tab bar.
  const { button, menu, style } = useMenuPlacement(open);
  const save = useMutation({
    mutationFn: (body: LanePatch) =>
      api.ops.updateLane({ params: { id: project.id, lane: lane.key }, body }, { ifVersion: lane.version }),
    onSuccess: (saved) => laneSaved(client, project.id, saved as LaneView),
  });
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
  const item = 'flex min-h-9 w-full items-center px-3 text-start text-[13px] hover:bg-s2 max-md:min-h-11';
  return (
    <div ref={box} className="relative shrink-0">
      <button
        type="button"
        ref={button}
        aria-label={`Lane ${lane.key} menu`}
        title="Lane menu: run in this order, run profile, close lane"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="inline-flex size-7 items-center justify-center rounded-md text-tx2 hover:bg-s2 hover:text-tx max-md:size-11"
      >
        <MoreVertical size={15} aria-hidden="true" />
      </button>
      {open ? (
        <div
          ref={menu}
          role="menu"
          style={style}
          className="z-30 w-56 rounded-lg border border-bd bg-s1 py-1 shadow-xl"
        >
          {settingsHref ? (
            <Link to={settingsHref} role="menuitem" className={`${item} md:hidden`} onClick={() => setOpen(false)}>
              Lane settings
            </Link>
          ) : null}
          <button
            type="button"
            role="menuitem"
            className={item}
            disabled={save.isPending}
            onClick={() => {
              setOpen(false);
              save.mutate({ ordered: !lane.ordered });
            }}
          >
            {lane.ordered ? 'Any order (by priority)' : 'Run in this order'}
          </button>
          <button
            type="button"
            role="menuitem"
            className={item}
            onClick={() => {
              setOpen(false);
              setProfiling(true);
            }}
          >
            Run profile…
          </button>
          <button
            type="button"
            role="menuitem"
            className={`${item} text-red`}
            onClick={() => {
              setOpen(false);
              setClosing(true);
            }}
          >
            Close lane…
          </button>
        </div>
      ) : null}
      {save.error ? (
        <p role="alert" className="absolute right-0 z-30 mt-1 w-64 rounded-md bg-s1 p-2 text-[12px] text-red shadow-xl">
          {errorMessage(save.error)}
        </p>
      ) : null}
      {closing ? <CloseLaneDialog project={project} lane={lane} onClose={() => setClosing(false)} /> : null}
      {profiling ? (
        <RunProfileDialog
          title={`Run profile of lane ${lane.key}`}
          initial={lane.run_profile}
          scope="lane"
          save={async (run_profile) => {
            const saved = await api.ops.updateLane(
              { params: { id: project.id, lane: lane.key }, body: { run_profile } },
              { ifVersion: lane.version },
            );
            await laneSaved(client, project.id, saved as LaneView);
          }}
          onClose={() => setProfiling(false)}
        />
      ) : null}
    </div>
  );
}

/**
 * A swimlane's Kanban columns (ready / in progress / review / done, VM-395 statuses); each column shows its first cards
 * and "+ N more" unfolds it (VM-1458). Phones stack the columns and hide the empty ones.
 */
function SwimColumns({
  tasks,
  renderCard,
}: {
  tasks: readonly Task[];
  renderCard: (t: Task, flags: Flag[]) => ReactNode;
}) {
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  return (
    // The swimlane names the lane: its cards carry no lane badge.
    <LaneContext.Provider value={NO_LANES}>
      <div className="grid min-w-0 grid-cols-4 max-md:grid-cols-1">
        {SWIM_COLUMNS.map((c) => {
          const cell = tasks
            .filter((t) => (c.statuses as readonly string[]).includes(t.status))
            // Ready before backlog in the first column; then by priority (done: newest first).
            .sort((a, b) =>
              c.status === 'done'
                ? b.updated_at.localeCompare(a.updated_at)
                : Number(a.status === 'backlog') - Number(b.status === 'backlog') || a.priority - b.priority,
            );
          const open = unfolded.has(c.status);
          const max = open ? Infinity : c.status === 'done' ? SWIM_FOLD.done : SWIM_FOLD.open;
          // Phones fold done to its header with "Show" (VM-1641, design VM-1598 06); desktop shows its first cards.
          const phoneFolded = c.status === 'done' && !open && cell.length > 0;
          return (
            <div
              key={c.status}
              role="group"
              aria-label={`${c.label} ${cell.length}`}
              data-swim-col={c.status}
              className={`flex min-w-0 flex-col gap-1.5 border-r border-bd p-2 last:border-r-0 max-md:border-r-0 max-md:border-b max-md:last:border-b-0 ${
                cell.length === 0 ? 'max-md:hidden' : ''
              }`}
            >
              <div className="flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-tx3 uppercase">
                <span className="size-2 rounded-[2px]" style={{ background: c.color }} />
                {c.label}
                <span className="font-mono font-normal">{cell.length}</span>
                {phoneFolded ? (
                  <button
                    type="button"
                    onClick={() => setUnfolded((s) => new Set([...s, c.status]))}
                    aria-label={`Show ${cell.length} done`}
                    className="ml-auto min-h-11 px-2 font-normal tracking-normal text-blue normal-case md:hidden"
                  >
                    Show
                  </button>
                ) : null}
              </div>
              {cell.length === 0 ? <span className="text-[12px] text-tx3">—</span> : null}
              {cell.slice(0, max).map((t) => (
                <div key={t.id} className={`min-w-0 ${phoneFolded ? 'max-md:hidden' : ''}`}>
                  {renderCard(t, swimFlags(t))}
                </div>
              ))}
              {cell.length > max ? (
                <button
                  type="button"
                  onClick={() => setUnfolded((s) => new Set([...s, c.status]))}
                  className={`rounded px-1 py-0.5 text-center text-[12px] text-blue hover:bg-s2 max-md:min-h-11 ${phoneFolded ? 'max-md:hidden' : ''}`}
                >{`+ ${cell.length - max} more`}</button>
              ) : null}
            </div>
          );
        })}
      </div>
    </LaneContext.Provider>
  );
}

/** Runs grouped by lane; test sessions (exclusive) on their own "all" row. */
export function RunsByLane({
  project,
  lanes,
  runs,
  tasks,
}: {
  project: Project;
  lanes: readonly LaneView[];
  runs: readonly Run[];
  tasks: readonly Task[];
}) {
  // Active runs first, then the newest.
  const work = runs
    .filter((r) => ['dev', 'test', 'merge'].includes(r.mode))
    .sort((a, b) => Number(ACTIVE.has(b.status)) - Number(ACTIVE.has(a.status)))
    .slice(0, 30);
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
                  <Link
                    className="font-mono text-[12px] text-blue hover:underline"
                    to={entityHref({ kind: 'run', project: project.slug, id: r.id })}
                  >
                    {shortRun(r.id)}
                  </Link>
                  <ModePill mode={r.mode} />
                </div>
                <span className="line-clamp-2 text-[13px] break-words text-tx2">{runTask(r)}</span>
              </div>
              <RunStatusPill status={r.status} />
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
                    <Link
                      className="font-mono text-[12px] text-blue hover:underline"
                      to={entityHref({ kind: 'run', project: project.slug, id: r.id })}
                    >
                      {shortRun(r.id)}
                    </Link>
                  </td>
                  <td className="px-2 py-1.5">
                    <ModePill mode={r.mode} />
                  </td>
                  <td className="max-w-[320px] truncate px-2 py-1.5 text-tx2">{runTask(r)}</td>
                  <td className="px-2 py-1.5 text-right">
                    <RunStatusPill status={r.status} />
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
