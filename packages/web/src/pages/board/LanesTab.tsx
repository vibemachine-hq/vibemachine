/**
 * Lanes on Board › Lanes (task VM-1014, SPEC §17.35; VM-1442 moved them from the Lanes tab): `LanesTab` is the bar on
 * top — the owner-set `workflow.max_dev_runs` with where to change it, + Lane — `ClosedLanes` the folded line under the
 * swimlanes (VM-1458), and
 * `LaneDrawer` holds every lane setting the CLI has: name, owned paths, preferred model and node (Save), strict order
 * with its policy, wait-for-merge, the task order with drag and drop, adding and removing tasks (`LaneOrder`), Close
 * lane…. Each swimlane's Settings opens it (`?lane_settings=<key>`).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { LanePatch, LaneView, MilestoneView, Node, Project, Run, Task } from '@vibem/shared';
import { useEffect, useState, type FormEvent } from 'react';
import { ChevronDown, ChevronRight, X } from 'lucide-react';
import { Link } from 'react-router';
import { ApiError, api, errorField, errorMessage } from '../../lib/api.js';
import { entityHref } from '../../ui/EntityLink.js';
import { ago } from '../../ui/format.js';
import { LoadError, Note, Pill } from '../../ui/kit.js';
import { Button } from '../controls.js';
import { allPages } from '../../lib/allPages.js';
import { LaneOrder } from './LaneOrder.js';
import {
  CloseLaneDialog,
  freeTasks,
  LaneBadge,
  LanesChip,
  lanesChipStyle,
  laneColor,
  lanesKey,
  MAX_LANES_PLACE,
  maxLanesHref,
  OpenLaneDialog,
  PausedLine,
  pausedTaskKey,
  pausedText,
  useLanes,
  useMaxLanesQuery,
  useProjectRuns,
} from './Lanes.js';
import { useBoardTasks, useMilestones } from './BoardPage.js';
import { laneSaved } from './model.js';

const ACTIVE = new Set(['queued', 'starting', 'running']);
const input =
  'h-8 w-full min-w-0 rounded-md border border-bd bg-s1 px-2 text-[13px] text-tx placeholder:text-tx3 hover:border-tx3 max-md:h-11';
const area =
  'w-full min-w-0 rounded-md border border-bd bg-s1 px-2 py-1.5 font-mono text-[12px] text-tx placeholder:text-tx3 hover:border-tx3';

type LaneFields = Pick<LaneView, 'name' | 'owned_paths' | 'model' | 'node'>;
export type LaneForm = { name: string; paths: string; model: string; node: string };

export const laneForm = (lane: LaneFields): LaneForm => ({
  name: lane.name,
  paths: lane.owned_paths.join('\n'),
  model: lane.model ?? '',
  node: lane.node ?? '',
});

/**
 * The form after the lane changed elsewhere (VM-2614): a field the owner did not touch takes the new value, an edited one
 * stays. `newer` = the new values of edited fields that changed too, to show under them.
 */
export function rebaseForm(
  form: LaneForm,
  before: LaneFields,
  now: LaneFields,
): { form: LaneForm; newer: Partial<LaneForm> } {
  const was = laneForm(before);
  const is = laneForm(now);
  const next = { ...is };
  const newer: Partial<LaneForm> = {};
  for (const k of Object.keys(is) as (keyof LaneForm)[]) {
    if (form[k] === was[k]) continue;
    next[k] = form[k];
    if (is[k] !== was[k] && is[k] !== form[k]) newer[k] = is[k];
  }
  return { form: next, newer };
}

/** What changed in the settings form, as a lane patch; null when nothing did. */
export function settingsPatch(lane: LaneFields, form: LaneForm): LanePatch | null {
  const patch: LanePatch = {};
  const name = form.name.trim();
  if (name && name !== lane.name) patch.name = name;
  const paths = form.paths
    .split('\n')
    .map((p) => p.trim())
    .filter(Boolean);
  if (paths.length && paths.join('\n') !== lane.owned_paths.join('\n')) patch.owned_paths = paths;
  const model = form.model.trim() || null;
  if (model !== lane.model) patch.model = model;
  const node = form.node.trim() || null;
  if (node !== lane.node) patch.node = node;
  return Object.keys(patch).length ? patch : null;
}

const useNodeNames = () =>
  useQuery({
    queryKey: ['nodes', 'names'],
    queryFn: async () => (await api.ops.listNodes({ query: { limit: 100 } })).items as Node[],
    staleTime: 60_000,
  });

/**
 * What is wrong with the preferred node, under its field (VM-2539): the master's refusal of the name in the field, or
 * that the saved one names no node (renamed or removed since). `refused` = the node the refused save sent.
 */
export function nodeProblem(
  value: string,
  lane: Pick<LaneView, 'node'>,
  nodes: readonly Pick<Node, 'name'>[],
  refused?: { node: string | null | undefined; message: string } | null,
): { text: string; error: boolean } | null {
  const name = value.trim();
  if (refused && refused.node === name) return { text: refused.message, error: true };
  if (!name || name !== lane.node || !nodes.length || nodes.some((n) => n.name === name)) return null;
  return { text: `No node is named ${name}: runs of this lane start on any node.`, error: false };
}

export function LanesTab({ project }: { project: Project }) {
  const lanes = useLanes(project.id);
  const { q: limit, maxLanes } = useMaxLanesQuery(project.id);
  const tasks = useBoardTasks(project.id);
  const milestones = useMilestones(project.id);
  const [opening, setOpening] = useState(false);
  const open = lanes.data ?? [];
  const allTasks = (tasks.data ?? []) as Task[];
  const ms = [...((milestones.data ?? []) as MilestoneView[])].sort((a, b) => a.order - b.order);
  const full = typeof maxLanes === 'number' && open.length >= maxLanes;
  const chip = lanesChipStyle(maxLanes);
  return (
    <div className="flex min-w-0 flex-col gap-3" aria-label="Lane controls" role="region">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
        <span
          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[12px] ${chip.className}`}
          style={chip.style}
          data-testid="lanes-limit"
        >
          <LanesChip open={open.length} maxLanes={maxLanes} />
        </span>
        <span className="text-[12px] text-tx3">
          <code className="font-mono">workflow.max_dev_runs</code> is set by you in{' '}
          <Link to={maxLanesHref(project)} className="text-blue hover:underline">
            {MAX_LANES_PLACE}
          </Link>
          ; merges are serialized and test sessions run exclusively.
        </span>
        <span className="grow" />
        {/* Lanes off (dev_runs ≤ 1, VM-1259): the master opens none — a link to the setting instead of + Lane. */}
        {/* A limit that is not read says neither (VM-2628): the master refuses a lane too many. */}
        {maxLanes === undefined ? null : maxLanes === null || maxLanes > 1 ? (
          <Button onClick={() => setOpening(true)} disabled={full}>
            {full ? '+ Lane (limit reached)' : '+ Lane'}
          </Button>
        ) : (
          <Link
            to={maxLanesHref(project)}
            className="inline-flex h-8 items-center rounded-md border border-bd bg-s2 px-3 text-[12px] text-tx hover:bg-s3 max-md:h-11"
          >
            Allow lanes…
          </Link>
        )}
      </div>
      {maxLanes === null ? (
        <LoadError
          what="the lane limit"
          error={limit.error}
          retrying={limit.isFetching}
          onRetry={() => void limit.refetch()}
        />
      ) : null}
      {lanes.isPending ? (
        <Note>Loading lanes…</Note>
      ) : open.length === 0 ? (
        <Note>
          No lanes open: the project works in one stream.{' '}
          {maxLanes == null
            ? ''
            : maxLanes > 1
              ? `Its controller (or you) may open up to ${maxLanes} lanes for independent work.`
              : 'Raise workflow.max_dev_runs above 1 in Settings to allow lanes.'}
        </Note>
      ) : null}
      {opening ? (
        <OpenLaneDialog
          project={project}
          lanes={open}
          tasks={allTasks}
          milestones={ms}
          onClose={() => setOpening(false)}
        />
      ) : null}
    </div>
  );
}

/**
 * The closed lanes folded into one line under the swimlanes (VM-1458, design VM-1426 artboard 03): "Closed lanes · 9
 * W, X, Y … newest first"; a click unfolds them with when and why each closed. Nothing when none is closed.
 */
export function ClosedLanes({ project }: { project: Project }) {
  const [open, setOpen] = useState(false);
  const closed = useQuery({
    queryKey: [...lanesKey(project.id), 'closed'],
    // Every one (VM-2537): the API pages lanes by key, so the first page is not the newest closed ones.
    queryFn: () =>
      allPages<LaneView>((page) =>
        api.ops.listLanes({ params: { id: project.id }, query: { 'filter[status]': 'closed', ...page } as never }),
      ),
  });
  const list = [...(closed.data ?? [])].sort((a, b) => (b.closed_at ?? '').localeCompare(a.closed_at ?? ''));
  if (list.length === 0) return null;
  const preview = list.slice(0, 8).map((l) => l.key);
  return (
    <section aria-label="Closed lanes" className="min-w-0 rounded-lg border border-dashed border-bd">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex w-full min-w-0 items-center gap-2 px-3 py-2 text-start text-[12px] text-tx2 hover:bg-s2 max-md:min-h-11"
      >
        {open ? (
          <ChevronDown size={14} className="shrink-0" aria-hidden="true" />
        ) : (
          <ChevronRight size={14} className="shrink-0" aria-hidden="true" />
        )}
        <span className="shrink-0 font-semibold">{`Closed lanes · ${list.length}`}</span>
        <span className="min-w-0 truncate text-tx3">
          {`${preview.join(', ')}${list.length > preview.length ? ' …' : ''} newest first`}
        </span>
      </button>
      {open ? (
        <ul aria-label="Closed lanes list" className="border-t border-bd">
          {list.map((l) => (
            <li
              key={l.id}
              className="flex min-w-0 flex-wrap items-center gap-2 border-b border-s3 px-3 py-2 text-[12px] last:border-0"
            >
              <LaneBadge lane={l} />
              <b className="min-w-0 truncate font-semibold">{l.name}</b>
              <span className="text-tx3">{l.closed_at ? `closed ${ago(l.closed_at)}` : 'closed'}</span>
              {l.closed_reason ? <span className="min-w-0 break-words text-tx2">{l.closed_reason}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

/**
 * Every setting of one lane (VM-1442, design VM-1426 artboard 04): a 420 px side drawer at 1280, a full-screen sheet on
 * phones; Escape or ✕ closes it. An unknown key (a closed lane) says so.
 */
export function LaneDrawer({ project, laneKey, onClose }: { project: Project; laneKey: string; onClose: () => void }) {
  const lanes = useLanes(project.id);
  const runs = useProjectRuns(project.id);
  const tasks = useBoardTasks(project.id);
  const nodes = useNodeNames();
  const [closing, setClosing] = useState<LaneView | null>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('[aria-modal="true"]')) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const open = lanes.data ?? [];
  const lane = open.find((l) => l.key === laneKey);
  const allTasks = (tasks.data ?? []) as Task[];
  const run = lane ? (runs.data ?? []).find((r) => r.lane_id === lane.id && ACTIVE.has(r.status)) : undefined;
  return (
    <div
      role="dialog"
      aria-label={`Lane ${laneKey}`}
      className="fixed inset-y-0 right-0 z-40 flex w-[420px] max-w-full flex-col border-l border-bd bg-s1 shadow-2xl max-md:inset-0 max-md:w-full max-md:border-0"
    >
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-bd px-4">
        <b className="min-w-0 flex-1 truncate text-[14px] font-semibold">{`Lane ${laneKey} settings`}</b>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close the lane settings"
          className="inline-flex size-8 items-center justify-center rounded-md text-tx2 hover:bg-s2 max-md:size-11"
        >
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-3">
        {lanes.isPending ? (
          <Note>Loading lanes…</Note>
        ) : !lane ? (
          <Note>{`Lane ${laneKey} is not open any more.`}</Note>
        ) : (
          <LaneSettings
            project={project}
            lane={lane}
            run={run}
            nodes={nodes.data ?? []}
            addable={freeTasks(allTasks, open)}
            pausedKey={pausedTaskKey(lane, allTasks)}
            onClose={() => setClosing(lane)}
          />
        )}
      </div>
      {closing ? (
        <CloseLaneDialog
          project={project}
          lane={closing}
          onClose={() => {
            setClosing(null);
            // A closed lane leaves the list: the drawer goes with it.
            if (!(lanes.data ?? []).some((l) => l.key === laneKey)) onClose();
          }}
        />
      ) : null}
    </div>
  );
}

const isConflict = (err: unknown) => err instanceof ApiError && err.code === 'version_conflict';

function LaneSettings({
  project,
  lane,
  run,
  nodes,
  addable,
  pausedKey,
  onClose,
}: {
  project: Project;
  lane: LaneView;
  run: Run | undefined;
  nodes: readonly Node[];
  addable: readonly Task[];
  /** The merge task that unpauses the lane, linked in its paused line (VM-1260). */
  pausedKey: string | null;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const [form, setForm] = useState(() => laneForm(lane));
  // A newer lane version (another tab, the controller) fills every field the owner is not editing.
  const [base, setBase] = useState(lane);
  const [newer, setNewer] = useState<Partial<LaneForm>>({});
  if (base.version !== lane.version) {
    const next = rebaseForm(form, base, lane);
    setBase(lane);
    setForm(next.form);
    setNewer((n) => ({ ...n, ...next.newer }));
  }
  const patch = settingsPatch(lane, form);
  const save = useMutation({
    mutationFn: (body: LanePatch) =>
      api.ops.updateLane({ params: { id: project.id, lane: lane.key }, body }, { ifVersion: lane.version }),
    onSuccess: (next) => {
      const v = next as LaneView;
      setForm(laneForm(v));
      setNewer({});
      return laneSaved(client, project.id, v);
    },
    // Changed elsewhere and not loaded here yet: load it, so the form shows what changed and Save works again.
    onError: (err) => (isConflict(err) ? client.invalidateQueries({ queryKey: lanesKey(project.id) }) : undefined),
  });
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (patch && !save.isPending) save.mutate(patch);
  };
  const newerNote = (k: keyof LaneForm) =>
    newer[k] !== undefined && newer[k] !== form[k] ? (
      <span role="status" className="text-[12px] [overflow-wrap:anywhere] whitespace-pre-line text-yellow">
        {`Changed elsewhere to: ${newer[k] || '(empty)'}`}
      </span>
    ) : null;
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));
  const nodeList = `lane-nodes-${lane.key}`;
  const refusedNode = errorField(save.error) === 'node';
  const nodeNote = nodeProblem(
    form.node,
    lane,
    nodes,
    refusedNode ? { node: save.variables?.node, message: `No node is named ${save.variables?.node ?? ''}.` } : null,
  );
  return (
    <article
      aria-label={`Lane ${lane.key} settings`}
      className="flex min-w-0 flex-col gap-2.5 rounded-lg border border-bd bg-s1 px-4 py-3"
      style={{ borderTop: `3px solid ${laneColor(lane)}` }}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <LaneBadge lane={lane} />
        <b className="min-w-0 truncate text-[14px] font-semibold" title={lane.name}>
          {lane.name}
        </b>
        {lane.paused ? (
          <Pill tone={lane.stuck ? 'red' : 'yellow'} title={pausedText(lane)}>
            {lane.stuck ? 'paused · stuck' : 'paused'}
          </Pill>
        ) : run ? (
          <Link
            to={entityHref({ kind: 'run', project: project.slug, id: run.id })}
            className="text-[12px] text-blue hover:underline"
          >
            running
          </Link>
        ) : lane.idle_reason ? (
          <span className="text-[12px] text-tx3" title={lane.idle_reason}>
            idle
          </span>
        ) : null}
        <span className="font-mono text-[11px] text-tx3">{`${lane.progress.done}/${lane.progress.total} done`}</span>
        <span className="grow" />
        <Link
          to={`/projects/${project.slug}/board?view=lanes&lane=${lane.key}`}
          className="text-[12px] text-blue hover:underline max-md:inline-flex max-md:min-h-11 max-md:items-center"
        >
          On the board
        </Link>
        <button
          type="button"
          onClick={onClose}
          className="inline-flex h-7 items-center rounded-md px-2 text-[12px] text-red hover:bg-s2 max-md:h-11"
        >
          Close lane…
        </button>
      </div>
      {lane.paused ? (
        <p className="min-w-0">
          <PausedLine project={project} lane={lane} pausedKey={pausedKey} />
        </p>
      ) : null}
      {!run && !lane.paused && lane.idle_reason ? (
        <p className="text-[12px] break-words text-tx2">{lane.idle_reason}</p>
      ) : null}
      <form onSubmit={submit} className="grid grid-cols-1 gap-y-2">
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx3">Name</span>
          <input className={input} value={form.name} onChange={set('name')} aria-label={`Lane ${lane.key} name`} />
          {newerNote('name')}
        </label>
        <div className="grid grid-cols-2 gap-2">
          <label className="flex min-w-0 flex-col gap-1">
            <span className="text-[12px] text-tx3">Preferred model</span>
            <input
              className={input}
              value={form.model}
              onChange={set('model')}
              placeholder="project default"
              aria-label={`Lane ${lane.key} preferred model`}
            />
            {newerNote('model')}
          </label>
          <label className="flex min-w-0 flex-col gap-1">
            <span className="text-[12px] text-tx3">Preferred node</span>
            <input
              className={input}
              value={form.node}
              onChange={set('node')}
              list={nodeList}
              placeholder="any node"
              aria-label={`Lane ${lane.key} preferred node`}
              aria-invalid={nodeNote?.error || undefined}
            />
            {nodeNote ? (
              <span
                role={nodeNote.error ? 'alert' : 'status'}
                className={`text-[12px] [overflow-wrap:anywhere] ${nodeNote.error ? 'text-red' : 'text-yellow'}`}
              >
                {nodeNote.text}
              </span>
            ) : null}
            {newerNote('node')}
            <datalist id={nodeList}>
              {nodes.map((n) => (
                <option key={n.id} value={n.name} />
              ))}
            </datalist>
          </label>
        </div>
        <label className="col-span-full flex flex-col gap-1">
          <span className="text-[12px] text-tx3">Owned paths (one glob per line; disjoint from the other lanes)</span>
          <textarea
            className={area}
            rows={Math.min(8, Math.max(2, form.paths.split('\n').length))}
            value={form.paths}
            onChange={set('paths')}
            aria-label={`Lane ${lane.key} owned paths`}
          />
          {newerNote('paths')}
        </label>
        <div className="col-span-full flex flex-wrap items-center gap-2">
          <Button kind="primary" onClick={() => submit()} disabled={!patch || save.isPending}>
            {save.isPending ? 'Saving…' : 'Save'}
          </Button>
          {patch ? (
            <Button
              onClick={() => {
                setForm(laneForm(lane));
                setNewer({});
              }}
              disabled={save.isPending}
            >
              Discard
            </Button>
          ) : null}
          {save.error && !refusedNode ? (
            <span role="alert" className="min-w-0 text-[12px] break-words text-red">
              {isConflict(save.error)
                ? 'Not saved: the lane was changed elsewhere. Check the values and save again.'
                : errorMessage(save.error)}
            </span>
          ) : null}
        </div>
        <button type="submit" hidden />
      </form>
      <LaneOrder project={project} lane={lane} addable={addable} />
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="text-[11px] font-semibold tracking-wide text-tx3 uppercase">Why it is independent</span>
        <p className="text-[12px] break-words text-tx2">{lane.justification}</p>
      </div>
    </article>
  );
}
