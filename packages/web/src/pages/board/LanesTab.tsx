/**
 * Lanes on Board › Lanes (task VM-1014, SPEC §17.35; VM-1442 moved them from the Lanes tab): `LanesTab` is the bar on
 * top — one row: the lanes in use of `workflow.max_dev_runs`, Change limit, + Lane (VM-2750) — `ClosedLanes` the folded line under the
 * swimlanes (VM-1458), and
 * `LaneDrawer` holds every lane setting the CLI has: name, owned paths, preferred model and node (Save), strict order
 * with its policy, wait-for-merge, the task order with drag and drop, adding and removing tasks (`LaneOrder`), Close
 * lane…. Each swimlane's Settings opens it (`?lane_settings=<key>`).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { LanePatch, LaneView, MilestoneView, Node, Project, Run, Task } from '@vibem/shared';
import { useEffect, useState, type FormEvent } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Link } from 'react-router';
import { ApiError, api, errorField, errorMessage } from '../../lib/api.js';
import { entityHref } from '../../ui/EntityLink.js';
import { ago } from '../../ui/format.js';
import { EmptyState, LoadError, Note, Pill, QueryLoadError } from '../../ui/kit.js';
import { Button } from '../controls.js';
import { allPages } from '../../lib/allPages.js';
import { LaneOrder } from './LaneOrder.js';
import {
  AddLaneButton,
  CloseLaneDialog,
  freeTasks,
  idleSentence,
  LaneBadge,
  LanesChip,
  lanesKey,
  maxLanesHref,
  OpenLaneDialog,
  PausedLine,
  pausedTaskKey,
  pausedText,
  useLanes,
  useMaxLanesQuery,
  useProjectRuns,
} from './Lanes.js';
import { useMilestones } from './BoardPage.js';
import type { BoardTask } from './boardData.js';
import { useBoardTasks } from './useBoard.js';
import { laneSaved } from './model.js';
import { INPUT, MONO_AREA } from '../../ui/fields.js';
import { DrawerFrame } from '../../ui/frames.js';

const ACTIVE = new Set(['queued', 'starting', 'running']);
const input = INPUT;
const area = MONO_AREA;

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
  const allTasks = tasks.data ?? [];
  const ms = [...((milestones.data ?? []) as MilestoneView[])].sort((a, b) => a.order - b.order);
  // No lane yet (VM-2742): no "0 of 8 lanes in use" row; the message has the button.
  const empty = lanes.data?.length === 0;
  // Lanes off (dev_runs ≤ 1, VM-1259): the master opens none — a link to the setting instead of + Lane. A limit that is
  // not read says neither (VM-2628): the master refuses a lane too many.
  const add =
    maxLanes === undefined ? null : maxLanes === null || maxLanes > 1 ? (
      <AddLaneButton
        open={open.length}
        maxLanes={maxLanes}
        onClick={() => setOpening(true)}
        kind={empty ? 'primary' : 'secondary'}
      />
    ) : (
      <Link
        to={maxLanesHref(project)}
        className="inline-flex h-8 items-center rounded-md border border-bd bg-s2 px-3 text-[12px] text-tx hover:bg-s3 max-md:h-11"
      >
        Allow lanes…
      </Link>
    );
  return (
    <div className="flex min-w-0 flex-col gap-3" aria-label="Lane controls" role="region">
      {empty ? null : (
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
          <span className="text-[13px] text-tx2">
            <span data-testid="lanes-limit">
              <LanesChip open={open.length} maxLanes={maxLanes} hint />
            </span>
            {maxLanes === null || (maxLanes ?? 1) > 1 ? (
              <>
                {' · '}
                <Link
                  to={maxLanesHref(project)}
                  className="text-blue hover:underline max-md:inline-flex max-md:min-h-11 max-md:items-center"
                >
                  Change limit
                </Link>
              </>
            ) : null}
          </span>
          <span className="grow" />
          {add}
        </div>
      )}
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
      ) : lanes.error && !lanes.data ? (
        <QueryLoadError what="the lanes" q={lanes} />
      ) : empty ? (
        <EmptyState title={maxLanes != null && maxLanes <= 1 ? 'Lanes off' : 'No lanes open'} action={add}>
          The project works in one stream.{' '}
          {maxLanes == null ? (
            ''
          ) : maxLanes > 1 ? (
            <>
              Its controller (or you) may open up to{' '}
              <Link
                to={maxLanesHref(project)}
                title="Change limit"
                className="whitespace-nowrap text-blue hover:underline"
              >
                {`${maxLanes} lanes`}
              </Link>{' '}
              for independent work.
            </>
          ) : (
            'Allow more than one dev run at a time in Settings to open lanes.'
          )}
        </EmptyState>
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
  const allTasks = tasks.data ?? [];
  const run = lane ? (runs.data ?? []).find((r) => r.lane_id === lane.id && ACTIVE.has(r.status)) : undefined;
  return (
    <DrawerFrame
      role="dialog"
      aria-label={`Lane ${laneKey}`}
      title={lane ? `Lane ${laneKey} · ${lane.name}` : `Lane ${laneKey}`}
      aside={lane ? <LaneState project={project} lane={lane} run={run} /> : null}
      onClose={onClose}
      closeLabel="Close the lane settings"
    >
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3">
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
    </DrawerFrame>
  );
}

const isConflict = (err: unknown) => err instanceof ApiError && err.code === 'version_conflict';

/** Beside the drawer's title: what the lane does now and how far it is. */
function LaneState({ project, lane, run }: { project: Project; lane: LaneView; run: Run | undefined }) {
  return (
    <span className="flex shrink-0 items-center gap-2 text-[12px]">
      {lane.paused ? (
        <Pill tone={lane.stuck ? 'red' : 'yellow'} title={pausedText(lane)}>
          {lane.stuck ? 'paused · stuck' : 'paused'}
        </Pill>
      ) : run ? (
        <Link
          to={entityHref({ kind: 'run', project: project.slug, id: run.id })}
          className="text-blue hover:underline max-md:inline-flex max-md:min-h-11 max-md:items-center max-md:-my-3"
        >
          running
        </Link>
      ) : lane.idle_reason ? (
        <span className="text-tx3" title={idleSentence(lane.idle_reason)}>
          idle
        </span>
      ) : null}
      <span className="font-mono text-[11px] text-tx3">{`${lane.progress.done}/${lane.progress.total} done`}</span>
    </span>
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
  addable: readonly BoardTask[];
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
    <article aria-label={`Lane ${lane.key} settings`} className="flex min-w-0 flex-col gap-3">
      {lane.paused ? (
        <p className="min-w-0">
          <PausedLine project={project} lane={lane} pausedKey={pausedKey} />
        </p>
      ) : null}
      {!run && !lane.paused && lane.idle_reason ? (
        <p className="text-[12px] break-words text-tx2">{idleSentence(lane.idle_reason)}</p>
      ) : null}
      <form onSubmit={submit} className="grid grid-cols-1 gap-y-2">
        <h3 className="text-[11px] font-semibold tracking-wide text-tx3 uppercase">Lane</h3>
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
      <div className="border-t border-bd pt-3">
        <LaneOrder project={project} lane={lane} addable={addable} />
      </div>
      <div className="flex min-w-0 flex-col gap-0.5 border-t border-bd pt-3">
        <span className="text-[11px] font-semibold tracking-wide text-tx3 uppercase">Why it is independent</span>
        <p className="text-[12px] break-words text-tx2">{lane.justification}</p>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-bd pt-3">
        <Link
          to={`/projects/${project.slug}/board?view=lanes&lane=${lane.key}`}
          className="text-[12px] text-blue hover:underline max-md:inline-flex max-md:min-h-11 max-md:items-center"
        >
          Show only this lane
        </Link>
        <Button kind="danger" onClick={onClose}>
          Close lane…
        </Button>
      </div>
    </article>
  );
}
