/**
 * The project's Lanes tab (task VM-1014, SPEC §17.35): every lane setting the CLI has, in one place — name, owned
 * paths, preferred model and node per lane (Save), strict order with its policy, wait-for-merge, the task order with
 * drag and drop, adding and removing tasks (`LaneOrder`), Close lane; the owner-set `parallel.max_lanes` with where to
 * change it, + Lane, and the closed lanes on demand. The Board's lane counter opens it.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { LanePatch, LaneView, MilestoneView, Node, Project, Run, Task } from '@vibem/shared';
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { ago } from '../../ui/format.js';
import { Card, CardHeader, Note, Pill } from '../../ui/kit.js';
import { Button } from '../controls.js';
import { LaneOrder } from './LaneOrder.js';
import {
  CloseLaneDialog,
  freeTasks,
  LaneBadge,
  LanesChip,
  lanesChipStyle,
  laneColor,
  lanesKey,
  maxLanesHref,
  OpenLaneDialog,
  PausedLine,
  pausedTaskKey,
  pausedText,
  useLanes,
  useMaxLanes,
  useProjectRuns,
} from './Lanes.js';
import { useBoardTasks, useMilestones } from './BoardPage.js';
import { laneSaved } from './model.js';

const ACTIVE = new Set(['queued', 'starting', 'running']);
const input =
  'h-8 w-full min-w-0 rounded-md border border-bd bg-s1 px-2 text-[13px] text-tx placeholder:text-tx3 hover:border-tx3 max-md:h-11';
const area =
  'w-full min-w-0 rounded-md border border-bd bg-s1 px-2 py-1.5 font-mono text-[12px] text-tx placeholder:text-tx3 hover:border-tx3';

/** What changed in the settings form, as a lane patch; null when nothing did. */
export function settingsPatch(
  lane: Pick<LaneView, 'name' | 'owned_paths' | 'model' | 'node'>,
  form: { name: string; paths: string; model: string; node: string },
): LanePatch | null {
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

export function LanesTab({ project }: { project: Project }) {
  const lanes = useLanes(project.id);
  const maxLanes = useMaxLanes(project.id);
  const runs = useProjectRuns(project.id);
  const tasks = useBoardTasks(project.id);
  const milestones = useMilestones(project.id);
  const [opening, setOpening] = useState(false);
  const [closing, setClosing] = useState<LaneView | null>(null);
  const [showClosed, setShowClosed] = useState(false);
  const nodes = useQuery({
    queryKey: ['nodes', 'names'],
    queryFn: async () => (await api.ops.listNodes({ query: { limit: 100 } })).items as Node[],
    staleTime: 60_000,
  });
  const closed = useQuery({
    queryKey: [...lanesKey(project.id), 'closed'],
    enabled: showClosed,
    queryFn: async () =>
      (
        (await api.ops.listLanes({
          params: { id: project.id },
          query: { 'filter[status]': 'closed', limit: 50 } as never,
        })) as { items: LaneView[] }
      ).items,
  });
  const open = lanes.data ?? [];
  const allTasks = (tasks.data ?? []) as Task[];
  const ms = [...((milestones.data ?? []) as MilestoneView[])].sort((a, b) => a.order - b.order);
  const full = open.length >= maxLanes;
  const chip = lanesChipStyle(maxLanes);
  const live = (lane: LaneView) => (runs.data ?? []).find((r) => r.lane_id === lane.id && ACTIVE.has(r.status));
  return (
    <div className="flex min-w-0 flex-col gap-3" aria-label="Lanes tab" role="region">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
        <span
          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[12px] ${chip.className}`}
          style={chip.style}
          data-testid="lanes-limit"
        >
          <LanesChip open={open.length} maxLanes={maxLanes} />
        </span>
        <span className="text-[12px] text-tx3">
          <code className="font-mono">parallel.max_lanes</code> is set by you in{' '}
          <Link to={maxLanesHref(project)} className="text-blue hover:underline">
            Settings → Models
          </Link>
          ; merges are serialized and test sessions run exclusively.
        </span>
        <span className="grow" />
        <label className="inline-flex items-center gap-1.5 text-[12px] text-tx2 max-md:min-h-11">
          <input type="checkbox" checked={showClosed} onChange={(e) => setShowClosed(e.target.checked)} />
          Show closed lanes
        </label>
        {/* Lanes off (max_lanes ≤ 1, VM-1259): the master opens none — a link to the setting instead of + Lane. */}
        {maxLanes > 1 ? (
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
      {lanes.isPending ? (
        <Note>Loading lanes…</Note>
      ) : open.length === 0 ? (
        <Note>
          No lanes open: the project works in one stream.{' '}
          {maxLanes > 1
            ? `Its controller (or you) may open up to ${maxLanes} lanes for independent work.`
            : 'Raise parallel.max_lanes above 1 in Settings to allow lanes.'}
        </Note>
      ) : (
        open.map((lane) => (
          <LaneSettings
            key={lane.id}
            project={project}
            lane={lane}
            run={live(lane)}
            nodes={nodes.data ?? []}
            addable={freeTasks(allTasks, open)}
            pausedKey={pausedTaskKey(lane, allTasks)}
            onClose={() => setClosing(lane)}
          />
        ))
      )}
      {showClosed ? (
        <Card>
          <CardHeader title="Closed lanes" />
          {(closed.data ?? []).length === 0 ? (
            <p className="px-4 py-3 text-[12px] text-tx3">{closed.isPending ? 'Loading…' : 'No closed lanes.'}</p>
          ) : (
            <ul aria-label="Closed lanes">
              {(closed.data ?? []).map((l) => (
                <li
                  key={l.id}
                  className="flex min-w-0 flex-wrap items-center gap-2 border-b border-s3 px-4 py-2 text-[12px] last:border-0"
                >
                  <LaneBadge lane={l} />
                  <b className="min-w-0 truncate font-semibold">{l.name}</b>
                  <span className="text-tx3">{l.closed_at ? `closed ${ago(l.closed_at)}` : 'closed'}</span>
                  {l.closed_reason ? <span className="min-w-0 break-words text-tx2">{l.closed_reason}</span> : null}
                </li>
              ))}
            </ul>
          )}
        </Card>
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
      {closing ? <CloseLaneDialog project={project} lane={closing} onClose={() => setClosing(null)} /> : null}
    </div>
  );
}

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
  const initial = () => ({
    name: lane.name,
    paths: lane.owned_paths.join('\n'),
    model: lane.model ?? '',
    node: lane.node ?? '',
  });
  const [form, setForm] = useState(initial);
  // A newer lane version (another tab, the controller) resets the form unless the owner is editing it.
  const [seen, setSeen] = useState(lane.version);
  const patch = settingsPatch(lane, form);
  if (seen !== lane.version) {
    setSeen(lane.version);
    if (!patch) setForm(initial());
  }
  const save = useMutation({
    mutationFn: (body: LanePatch) =>
      api.ops.updateLane({ params: { id: project.id, lane: lane.key }, body }, { ifVersion: lane.version }),
    onSuccess: (next) => {
      const v = next as LaneView;
      setForm({ name: v.name, paths: v.owned_paths.join('\n'), model: v.model ?? '', node: v.node ?? '' });
      return laneSaved(client, project.id, v);
    },
  });
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (patch) save.mutate(patch);
  };
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));
  const nodeList = `lane-nodes-${lane.key}`;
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
          <Link to={`/runs/${run.id}`} className="text-[12px] text-blue hover:underline">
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
      <form onSubmit={submit} className="grid grid-cols-2 gap-x-3 gap-y-2 max-md:grid-cols-1">
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx3">Name</span>
          <input className={input} value={form.name} onChange={set('name')} aria-label={`Lane ${lane.key} name`} />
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
            />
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
        </label>
        <div className="col-span-full flex flex-wrap items-center gap-2">
          <Button kind="primary" onClick={() => submit()} disabled={!patch || save.isPending}>
            {save.isPending ? 'Saving…' : 'Save'}
          </Button>
          {patch ? (
            <Button onClick={() => setForm(initial())} disabled={save.isPending}>
              Discard
            </Button>
          ) : null}
          {save.error ? (
            <span role="alert" className="min-w-0 text-[12px] break-words text-red">
              {errorMessage(save.error)}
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
