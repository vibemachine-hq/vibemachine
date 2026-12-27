/**
 * Containers tab (project) and Docker section (node page) — task 182, SPEC §17.28, DESIGN `Containers tab`:
 * summary line, node filter chips, Clean up… (preview job with an age limit and a selection, then apply; VM-1019), containers grouped by kind with state, uptime,
 * ports, created_by, orphan flag and row actions (Logs, Terminal, a menu with the rest; VM-2808), images (current pill, size, use count,
 * delete) and volumes (kind, driver, delete). The node variant adds an "Unmanaged" read-only group (no actions).
 * Terminals into containers come with task 169.
 */
import { EntityLink } from '../../ui/EntityLink.js';
import type { Job, JobAccepted, Node, NodeInventoryView, Project, ProjectContainers, Run } from '@vibem/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { freeDiskHref } from '../NodeFreeDisk.js';
import { Info, MoreHorizontal, Plus, RotateCw, Square, SquareTerminal, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { api } from '../../lib/api.js';
import { ago, fullTime, plural } from '../../ui/format.js';
import { SortTh, statusRank, useTableSort } from '../../ui/sort.js';
import {
  Card,
  CardHeader,
  Chip,
  EmptyState,
  ErrorLine,
  Note,
  Pill,
  QueryRefreshError,
  SCROLL_FADE,
  toneVar,
  QueryLoadError,
} from '../../ui/kit.js';
import { Button, Dialog, Toggle } from '../controls.js';
import { AddNodeDialog } from '../provisions/AddNodeDialog.js';
import {
  bytes,
  containerTitle,
  currentImageIds,
  fromNodeInventory,
  groupContainers,
  imageName,
  INVENTORY_MAX_ITEMS,
  kindLabel,
  nodesOf,
  onNode,
  orphanLabel,
  orphanReason,
  portsLabel,
  pruneFrees,
  shortId,
  shortImage,
  silentNodes,
  stateLine,
  type SilentNode,
  summary,
  type CContainer,
  type CImage,
  type ContainersData,
  type CVolume,
  type PruneItem,
  type PruneResult,
} from './model.js';
import { useBackCloses } from '../../ui/backClose.js';
import { useFollowEnd } from '../../ui/useFollowEnd.js';
import { useMenuPlacement } from '../../ui/useMenuPlacement.js';
import { appendTail, EMPTY_TAIL, tailLines, type LogTail } from './logTail.js';
import { addNodeLabel } from '../../ui/runRefusal.js';
import { plainTerm, useKitMode, useCatalogText, useErrorText } from '../../ui/simple.js';
import { DetailsDialog } from './ContainerDetails.js';
import { runTaskRef } from '../runs/model.js';
import { useProjectTaskNames } from '../runs/taskNames.js';

export const containersKey = (scope: Scope) =>
  scope.project ? ['containers', 'project', scope.project.id] : ['containers', 'node', scope.nodeId];

type Scope = { project: Project; nodeId?: undefined } | { project?: undefined; nodeId: string };

/** Loads the scope's data: the project view across nodes, or one node's inventory (managed + unmanaged). */
function useContainers(scope: Scope) {
  return useQuery({
    queryKey: containersKey(scope),
    queryFn: async (): Promise<
      ContainersData & { receivedAt?: string | null; error?: string | null; truncated?: boolean }
    > => {
      if (scope.project) {
        return (await api.ops.getProjectContainers({ params: { id: scope.project.id } })) as ProjectContainers;
      }
      const v = (await api.ops.getNodeInventory({ params: { id: scope.nodeId } })) as NodeInventoryView;
      return {
        ...fromNodeInventory(v),
        receivedAt: v.received_at,
        error: v.inventory?.error ?? null,
        truncated: v.inventory?.truncated ?? false,
      };
    },
    // Nodes report every 60 s and after every Docker action.
    refetchInterval: 20_000,
  });
}

/** The nodes (project view only, VM-412): which of them cannot report, and whether there is a node at all. */
function useProjectNodes(enabled: boolean) {
  return useQuery({
    // The Nodes page's list key: one cache for both.
    queryKey: ['nodes', 'list'],
    queryFn: async () => (await api.ops.listNodes({ query: { limit: 100 } })).items as Node[],
    refetchInterval: 30_000,
    enabled,
  });
}

/** "pi5-master is unreachable (last seen 7 min ago) — its containers are unknown." (VM-412) */
function silentText(n: SilentNode): string {
  return `${n.name} ${n.reason}${n.lastSeen ? ` (last seen ${ago(n.lastSeen)})` : ''} — its containers are unknown.`;
}

type PanelProps = ({ project: Project } | { nodeId: string }) & {
  /**
   * A card title (the node page's "Docker", VM-705): the summary, Clean up and the empty text sit in a card with this
   * header like the cards around it; the object tables follow as their own cards.
   */
  card?: string;
};

const scopeOf = (props: PanelProps): Scope =>
  'project' in props ? { project: props.project } : { nodeId: props.nodeId };

/** The panel, and above it the line that its last refresh failed (VM-2575). */
export function ContainersPanel(props: PanelProps) {
  const q = useContainers(scopeOf(props));
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <QueryRefreshError what="the containers" q={q} />
      <ContainersView {...props} />
    </div>
  );
}

function ContainersView(props: PanelProps) {
  const words = useCatalogText();
  const scope = scopeOf(props);
  const card = props.card;
  const q = useContainers(scope);
  const nodeList = useProjectNodes(!!scope.project);
  const mode = useKitMode();
  const [addingNode, setAddingNode] = useState(false);
  const [node, setNode] = useState<string | null>(null);
  const [pruning, setPruning] = useState(false);
  const [logs, setLogs] = useState<CContainer | null>(null);
  if (q.error && !q.data) return <QueryLoadError what="the containers" q={q} />;
  if (!q.data || (scope.project && nodeList.isPending)) return <Note>Loading…</Note>;
  const all = q.data;
  const nodes = nodesOf(all);
  const d = onNode(all, scope.project ? node : null);
  const s = summary(d);
  const empty = d.containers.length + d.images.length + d.volumes.length === 0;
  // A list at the node's cap is a lower bound: `500+ volumes` (task 365).
  const truncated = 'truncated' in all && all.truncated === true;
  const capped = (n: number, word: string) =>
    truncated && n >= INVENTORY_MAX_ITEMS ? `${n}+ ${word}s` : plural(n, word);
  // A project prune needs a node when its objects live on several (the API picks the only one otherwise).
  const pruneNode = scope.project ? (node ?? (nodes.length === 1 ? nodes[0]!.id : null)) : scope.nodeId;
  // Docker could not be read and nothing came back (VM-607): only the error and what to do, no zero counts and no
  // "reported no containers" empty state — nothing was read.
  if ('error' in all && all.error && empty) {
    const failed = (
      // The ErrorLine is the alert; the box around it is not one too (VM-2114).
      <div className="flex min-w-0 flex-col items-start gap-2">
        <ErrorLine className="text-[13px] break-words">{`${words('The node cannot read Docker')}: ${all.error}`}</ErrorLine>
        <p className="text-[12px] text-tx2">
          {words(
            mode === 'simple'
              ? 'Start Docker on the machine (or let the user VibeMachine runs as reach its socket); it reports again within a minute.'
              : 'Start Docker on the machine (or let the node user reach its socket); the node reports again within a minute.',
          )}
          {'receivedAt' in all && all.receivedAt ? (
            <span className="text-tx3" title={fullTime(all.receivedAt)}>{` Last report ${ago(all.receivedAt)}.`}</span>
          ) : null}
        </p>
        <Button onClick={() => void q.refetch()} disabled={q.isFetching}>
          Check again
        </Button>
      </div>
    );
    return card ? (
      <Card>
        <CardHeader title={card} />
        <div className="px-4 py-3">{failed}</div>
      </Card>
    ) : (
      failed
    );
  }
  // Project view (VM-412): nodes that cannot report make "no containers" a guess; no node at all means none can exist.
  const known = scope.project ? nodeList.data : undefined;
  const silent = known ? silentNodes(known) : [];
  const emptyText = scope.project
    ? // The body says what will appear, not the title again (VM-412).
      `Runs, test stacks and browser sessions of this project create them on ${silent.length ? words('the reachable nodes') : words('its nodes')}; they show here while they exist.`
    : words('This node reported no containers, images or volumes.');
  const head = (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <p className="min-w-0 flex-1 text-[13px] text-tx2" aria-label="Containers summary">
        {`${s.running} running · ${capped(s.containers, 'container')} · ${capped(s.images, 'image')} (${bytes(s.imageBytes)}) · ${capped(s.volumes, 'volume')}`}
        {s.orphans ? <span className="text-ac">{` · ${s.orphans} orphaned`}</span> : null}
        {'truncated' in all && all.truncated ? (
          <span
            className="text-ac"
            title={`${words('The node')} reports at most ${INVENTORY_MAX_ITEMS} containers, images and volumes each; counts at that number are lower bounds.`}
          >
            {` · lists capped at ${INVENTORY_MAX_ITEMS}`}
          </span>
        ) : null}
        {'receivedAt' in all && all.receivedAt ? (
          <span className="text-tx3" title={fullTime(all.receivedAt)}>{` · reported ${ago(all.receivedAt)}`}</span>
        ) : null}
      </p>
      {/* Nothing reported on any node → nothing to prune (task 73 review). */}
      {nodes.length === 0 ? null : (
        <>
          {pruneNode ? null : <span className="text-[12px] text-tx3">{words('Pick a node below to clean up')}</span>}
          <Button
            onClick={() => setPruning(true)}
            disabled={!pruneNode}
            title={pruneNode ? undefined : words('Pick a node first: the objects live on several nodes')}
          >
            Clean up…
          </Button>
        </>
      )}
    </div>
  );
  const dialogs = (
    <>
      {pruning && pruneNode ? (
        <PruneDialog scope={scope} nodeId={pruneNode} data={all} onClose={() => setPruning(false)} />
      ) : null}
      {logs ? <LogsDialog container={logs} onClose={() => setLogs(null)} /> : null}
    </>
  );
  const tables = (
    <>
      <ContainerTable data={d} scope={scope} onLogs={setLogs} />
      <ImageTable data={d} scope={scope} />
      <VolumeTable data={d} scope={scope} />
    </>
  );
  if (card) {
    return (
      <div className="flex min-w-0 flex-col gap-4">
        <Card>
          <CardHeader title={card} />
          <div className="flex min-w-0 flex-col gap-2 px-4 py-3">
            {head}
            {'error' in all && all.error ? (
              <Note tone="red">{`${words('The node cannot read Docker')}: ${all.error}`}</Note>
            ) : null}
            {empty ? <p className="text-[13px] text-tx3">{emptyText}</p> : null}
          </div>
        </Card>
        {empty ? null : tables}
        {dialogs}
      </div>
    );
  }
  if (scope.project && empty && known && (known.length === 0 || silent.length === known.length)) {
    return known.length === 0 ? (
      <EmptyState title={`No ${plainTerm('node', mode)} yet`}>
        <p>
          {`Runs, test stacks and browser sessions of this project start their containers on a ${plainTerm('node', mode)}; add one to run them.`}
        </p>
        <div className="mt-3 flex justify-center">
          <Button kind="primary" onClick={() => setAddingNode(true)}>
            <Plus size={14} aria-hidden /> {addNodeLabel(mode)}
          </Button>
        </div>
        {addingNode ? <AddNodeDialog onClose={() => setAddingNode(false)} /> : null}
      </EmptyState>
    ) : (
      <EmptyState title="Containers unknown">
        <ul className="flex flex-col gap-1" aria-label={words('Nodes that cannot report')}>
          {silent.map((n) => (
            <li key={n.id}>
              <Link to={`/nodes/${encodeURIComponent(n.id)}`} className="text-blue hover:underline">
                {n.name}
              </Link>
              {silentText(n).slice(n.name.length)}
            </li>
          ))}
        </ul>
        <p className="mt-2 text-tx3">{words('They show here once the node reports again.')}</p>
      </EmptyState>
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {silent.length ? (
        <ul
          role="status"
          aria-label={words('Nodes that cannot report')}
          className="flex flex-col gap-0.5 text-[13px] text-yellow"
        >
          {silent.map((n) => (
            <li key={n.id} className="break-words">
              <Link to={`/nodes/${encodeURIComponent(n.id)}`} className="font-semibold hover:underline">
                {n.name}
              </Link>
              {silentText(n).slice(n.name.length)}
            </li>
          ))}
        </ul>
      ) : null}
      {head}
      {scope.project && nodes.length > 1 ? (
        <div className={`flex gap-1.5 overflow-x-auto pb-0.5 ${SCROLL_FADE}`} aria-label={words('Node filter')}>
          <Chip active={node === null} onClick={() => setNode(null)}>
            {words('All nodes')}
          </Chip>
          {nodes.map((n) => (
            <Chip key={n.id} active={node === n.id} onClick={() => setNode(n.id)}>
              {n.name}
            </Chip>
          ))}
        </div>
      ) : null}
      {'error' in all && all.error ? (
        <Note tone="red">{`${words('The node cannot read Docker')}: ${all.error}`}</Note>
      ) : null}
      {empty ? <EmptyState title="No containers, images or volumes">{emptyText}</EmptyState> : tables}
      {dialogs}
    </div>
  );
}

/**
 * Dashboard counter of one node (SPEC §17.28 "Dashboard: counts of running containers and disk used by
 * images/volumes"): `Docker 3 running · images 4.2 GB · 2 volumes`, from the node's last inventory report.
 */
export function NodeDockerLine({ nodeId, showError = true }: { nodeId: string; showError?: boolean }) {
  const q = useContainers({ nodeId });
  if (!q.data) return null;
  // An inventory error is a problem, not a missing line (VM-608); the caller hides it when the node's problem line
  // already says "Docker unavailable".
  if (q.data.error) {
    return showError ? (
      <p className="mt-2 truncate text-[12px] text-red" aria-label="Docker usage" title={q.data.error}>
        {`Docker unavailable: ${q.data.error}`}
      </p>
    ) : null;
  }
  const s = summary(q.data);
  return (
    <p className="mt-2 truncate text-[12px] text-tx3" aria-label="Docker usage">
      {`Docker ${s.running} running · images ${bytes(s.imageBytes)} · ${
        q.data.truncated && s.volumes >= INVENTORY_MAX_ITEMS ? `${s.volumes}+ volumes` : plural(s.volumes, 'volume')
      }`}
    </p>
  );
}

/** Long lists (a host can have hundreds of volumes) show the first `LIST_LIMIT` rows and a "Show all" button. */
const LIST_LIMIT = 20;

function ShowAll({ total, shown, onClick }: { total: number; shown: number; onClick: () => void }) {
  if (shown >= total) return null;
  return (
    <div className="border-t border-bd px-4 py-2">
      <button type="button" className="text-[12px] font-semibold text-blue hover:underline" onClick={onClick}>
        {`Show all ${total} (${total - shown} more)`}
      </button>
    </div>
  );
}

/** Ports: the first `max` without `/tcp`, then "+n"; the full list on hover. */
function Ports({ ports, max }: { ports: CContainer['ports']; max: number }) {
  const all = portsLabel(ports);
  if (all.length === 0) return <>—</>;
  const head = all
    .slice(0, max)
    .map((p) => p.replace(/\/tcp$/, ''))
    .join(', ');
  return <span title={all.join(', ')}>{all.length > max ? `${head} +${all.length - max}` : head}</span>;
}

/** The task each run container works on, by run id (VM-2808): the containers' runs, then the project's task names. */
type RunTasks = ReadonlyMap<string, { key: string; title: string }>;

function useRunTasks(project: Project | undefined, containers: readonly CContainer[]): RunTasks {
  const ids = [...new Set(containers.flatMap((c) => (c.run_id ? [c.run_id] : [])))].sort().slice(0, 50);
  const runs = useQuery({
    // Under `runs`: run events refresh it (a run takes its next task).
    queryKey: ['runs', 'container-tasks', project?.id, ids.join(',')],
    queryFn: async () =>
      (await api.ops.listRuns({ query: { project: project!.id, 'filter[id]': ids.join(','), limit: 50 } as never }))
        .items as Run[],
    enabled: project !== undefined && ids.length > 0,
    staleTime: 30_000,
  });
  const names = useProjectTaskNames(
    project?.id ?? '',
    project !== undefined && !!runs.data?.some((r) => r.task_ids[0]),
  );
  const out = new Map<string, { key: string; title: string }>();
  for (const r of runs.data ?? []) {
    // The newest task: a run works on them one after the other.
    const task = runTaskRef({ task_ids: [...r.task_ids].reverse() }, names);
    if (task) out.set(r.id, task);
  }
  return out;
}

const COMPACT_TABLE_PX = 760;

/** Tracks whether an element is narrower than `px` (ResizeObserver; never narrow where it is unavailable). */
function useNarrow<T extends HTMLElement>(px: number): [(el: T | null) => void, boolean] {
  const [narrow, setNarrow] = useState(false);
  const ro = useRef<ResizeObserver | null>(null);
  const ref = useCallback(
    (el: T | null) => {
      ro.current?.disconnect();
      ro.current = null;
      if (!el || typeof ResizeObserver === 'undefined') return;
      const update = () => setNarrow(el.getBoundingClientRect().width < px);
      update();
      ro.current = new ResizeObserver(update);
      ro.current.observe(el);
    },
    [px],
  );
  return [ref, narrow];
}

const th = 'px-2 py-1.5 text-[11px] font-semibold text-tx3';
const td = 'px-2 py-2 align-middle';

function ContainerTable({
  data,
  scope,
  onLogs,
}: {
  data: ContainersData;
  scope: Scope;
  onLogs: (c: CContainer) => void;
}) {
  const words = useCatalogText();
  const tasks = useRunTasks(scope.project, data.containers);
  // Sortable headers (VM-1015): within each group; default newest container first.
  const table = useTableSort<CContainer>(
    {
      name: { value: (c) => titleOf(c, tasks).main },
      node: { value: (c) => c.node_name },
      image: { value: (c) => Object.values(shortImage(c.image)).join('') },
      state: { value: (c) => statusRank(c.state) },
      time: { value: (c) => c.created_at, first: 'desc' },
    },
    { param: 'csort' },
  );
  const sortProps = { sort: table.sort, onSort: table.toggle };
  const groups = groupContainers(data.containers).map((g) => ({ ...g, items: table.sorted(g.items) }));
  // Who created it is on the name's hover. A narrow card (node page main column ≈ 630 px at 1280) folds Ports into the Image cell so the Name column
  // keeps ≥ 200 px and its pills stay inside it (task 365).
  const [wrapRef, compact] = useNarrow<HTMLDivElement>(COMPACT_TABLE_PX);
  const cols = scope.project ? 6 : 5;
  // Logs, on a project's page Terminal, and the menu (VM-2808). A compact table keeps Terminal in the menu (task 401).
  const terminals = scope.project !== undefined && !compact;
  const actionsPx = terminals ? 176 : 112;
  return (
    <Card>
      <CardHeader title="Containers" right={<span className="font-mono">{data.containers.length}</span>} />
      {groups.length === 0 ? (
        <p className="px-4 py-3 text-[13px] text-tx3">No containers.</p>
      ) : (
        <>
          {/* Fixed layout (task 354): a narrow card (node page) truncates names/images instead of overflowing. */}
          <div ref={wrapRef} className="max-md:hidden">
            <table className="w-full table-fixed text-[13px]">
              <colgroup>
                <col />
                {scope.project ? <col className="w-[100px]" /> : null}
                <col className={compact ? 'w-[30%]' : 'w-[20%]'} />
                <col className="w-[132px]" />
                {compact ? null : <col className="w-[112px]" />}
                <col style={{ width: actionsPx }} />
              </colgroup>
              <thead>
                <tr className="border-b border-bd">
                  <SortTh className={`${th} pl-4`} label="Name" k="name" {...sortProps} />
                  {scope.project ? <SortTh className={th} label={words('Node')} k="node" {...sortProps} /> : null}
                  <SortTh className={th} label={compact ? 'Image · ports' : 'Image'} k="image" {...sortProps} />
                  <SortTh className={th} label="State" k="state" {...sortProps} />
                  {compact ? null : <th className={th}>Ports</th>}
                  {/* relative: the sr-only span is absolutely positioned; without a positioned ancestor it escaped to
                    the document and made the whole shell scroll (task 390). */}
                  <th className={`${th} relative pr-4 text-right`}>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              {groups.map((g) => (
                <tbody key={g.key}>
                  <tr className="bg-s2">
                    <th colSpan={compact ? cols - 1 : cols} className="px-4 py-1 text-[12px] font-semibold text-tx2">
                      {`${g.label} · ${g.items.length}`}
                    </th>
                  </tr>
                  {g.items.map((c) => (
                    <ContainerRow
                      key={`${c.node_id}|${c.id}`}
                      c={c}
                      scope={scope}
                      tasks={tasks}
                      compact={compact}
                      onLogs={onLogs}
                    />
                  ))}
                </tbody>
              ))}
            </table>
          </div>
          <div className="md:hidden">
            {groups.map((g) => (
              <section key={g.key} aria-label={g.label}>
                <h3 className="bg-s2 px-3 py-1 text-[12px] font-semibold text-tx2">{`${g.label} · ${g.items.length}`}</h3>
                <ul className="divide-y divide-bd">
                  {g.items.map((c) => (
                    <ContainerCard key={`${c.node_id}|${c.id}`} c={c} scope={scope} tasks={tasks} onLogs={onLogs} />
                  ))}
                </ul>
              </section>
            ))}
          </div>
        </>
      )}
    </Card>
  );
}

/** Stop / restart / remove of one container (refreshes the scope's data afterwards). */
function useContainerAction(scope: Scope, c: CContainer) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (action: 'stop' | 'restart' | 'remove') => {
      const params = { id: c.node_id, container: c.id };
      if (action === 'stop') return api.ops.stopContainer({ params });
      if (action === 'restart') return api.ops.restartContainer({ params });
      return api.ops.removeContainer({ params, query: (c.state === 'running' ? { force: 'true' } : {}) as never });
    },
    onSuccess: () => void qc.invalidateQueries({ queryKey: containersKey(scope) }),
  });
}

const titleOf = (c: CContainer, tasks: RunTasks) => containerTitle(c, c.run_id ? (tasks.get(c.run_id) ?? null) : null);

/** The readable name (a run's links to the run), the full container name on hover; what is out of order below it. */
function ContainerName({ c, scope, tasks }: { c: CContainer; scope: Scope; tasks: RunTasks }) {
  const orphan = orphanLabel(c);
  const { main, detail } = titleOf(c, tasks);
  const by = c.labels['vibem.created_by'];
  const hover = [...(detail ? [main] : []), c.name, ...(by ? [`created by ${by}`] : [])].join(' · ');
  const [head, tail] = splitMiddle(main);
  // A task title reads from its start; a generated name differs at its end (tasks 365, 396).
  const text = detail ? (
    <span className="min-w-0 truncate">{main}</span>
  ) : (
    <>
      <span className="min-w-0 truncate">{head}</span>
      {tail ? <span className="shrink-0 whitespace-pre">{tail}</span> : null}
    </>
  );
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      <span className="flex min-w-0 items-baseline whitespace-nowrap" title={hover}>
        {c.run_id && scope.project ? (
          <Link
            className="flex min-w-0 text-tx hover:underline"
            to={`/projects/${encodeURIComponent(scope.project.slug)}/runs/${c.run_id}`}
          >
            {text}
          </Link>
        ) : (
          <span className="flex min-w-0 text-tx">{text}</span>
        )}
        {detail ? <span className="ml-1.5 max-w-[45%] shrink-0 truncate text-[11px] text-tx3">{detail}</span> : null}
      </span>
      {orphan || !c.managed ? (
        <span className="flex min-w-0 flex-wrap items-center gap-1">
          {orphan ? (
            <Pill tone="ac" wrap title={`${orphanReason(c)} since ${fullTime(c.orphan!.since)}`}>
              {orphan}
            </Pill>
          ) : null}
          {!c.managed ? (
            <Pill tone="gray" wrap>
              unmanaged
            </Pill>
          ) : null}
        </span>
      ) : null}
    </span>
  );
}

/** Head + tail of a long name; the head shrinks with an ellipsis, the tail always stays visible. */
export function splitMiddle(text: string, tail = 14): [string, string] {
  if (text.length <= tail + 10) return [text, ''];
  return [text.slice(0, -tail), text.slice(-tail)];
}

/** The image's last part and its tag; a long name gives way before the tag does. The full reference on hover. */
function ImageRef({ image }: { image: string }) {
  const { name, tag } = shortImage(image);
  const least = `${Math.min(4, name.length)}ch`;
  return (
    <span className="flex min-w-0 font-mono text-[12px] whitespace-nowrap text-tx2" title={image}>
      <span className="truncate" style={{ minWidth: least }}>
        {name}
      </span>
      {tag ? (
        <span className="shrink-0 truncate" style={{ maxWidth: `calc(100% - ${least})` }}>
          {tag}
        </span>
      ) : null}
    </span>
  );
}

/** One line (VM-2808): the state's dot and how long; Docker's own words on hover. */
function State({ c }: { c: CContainer }) {
  const { tone, text } = stateLine(c);
  return (
    <span
      className="relative flex min-w-0 items-center gap-1.5 text-[12px] whitespace-nowrap text-tx2"
      title={`${c.state} · ${c.status}`}
    >
      <span aria-hidden="true" className="size-2 shrink-0 rounded-full" style={{ background: toneVar(tone) }} />
      {c.state === 'running' ? <span className="sr-only">running</span> : null}
      <span className={`min-w-0 truncate ${tone === 'red' ? 'text-red' : ''}`}>{text}</span>
    </span>
  );
}

/** Workbench › Terminal with this container (or its run) preselected; null where no terminal applies. */
function terminalLink(c: CContainer, scope: Scope): string | null {
  if (!scope.project || !c.managed || c.state !== 'running') return null;
  const base = `/projects/${encodeURIComponent(scope.project.slug)}/workbench/terminal`;
  const run = c.kind === 'run' ? c.run_id : null;
  return run
    ? `${base}?run=${encodeURIComponent(run)}`
    : `${base}?container=${encodeURIComponent(c.name)}&node=${encodeURIComponent(c.node_id)}`;
}

function rowTint(c: CContainer): string {
  return c.orphan
    ? 'border-l-2 border-l-[var(--ac)] bg-[color-mix(in_srgb,var(--ac)_8%,transparent)]'
    : 'border-l-2 border-l-transparent';
}

function ContainerRow({
  c,
  scope,
  tasks,
  compact,
  onLogs,
}: {
  c: CContainer;
  scope: Scope;
  tasks: RunTasks;
  compact: boolean;
  onLogs: (c: CContainer) => void;
}) {
  return (
    <tr className={`border-b border-bd last:border-0 ${rowTint(c)}`}>
      <td className={`${td} pl-4`}>
        <ContainerName c={c} scope={scope} tasks={tasks} />
      </td>
      {scope.project ? (
        <td className={`${td} truncate text-tx2`}>
          <EntityLink to={{ kind: 'node', id: c.node_id }}>{c.node_name}</EntityLink>
        </td>
      ) : null}
      {compact ? (
        <td className={td}>
          <span className="flex min-w-0 flex-col gap-0.5">
            <ImageRef image={c.image} />
            {c.ports.length ? (
              <span className="truncate font-mono text-[11px] text-tx3">
                <Ports ports={c.ports} max={1} />
              </span>
            ) : null}
          </span>
        </td>
      ) : (
        <td className={td}>
          <ImageRef image={c.image} />
        </td>
      )}
      <td className={td}>
        <State c={c} />
      </td>
      {compact ? null : (
        <td className={`${td} truncate font-mono text-[11px] text-tx2`}>
          <Ports ports={c.ports} max={1} />
        </td>
      )}
      <td className={`${td} pr-4`}>
        <ContainerActions c={c} scope={scope} onLogs={onLogs} compact={compact} />
      </td>
    </tr>
  );
}

function ContainerCard({
  c,
  scope,
  tasks,
  onLogs,
}: {
  c: CContainer;
  scope: Scope;
  tasks: RunTasks;
  onLogs: (c: CContainer) => void;
}) {
  const by = c.labels['vibem.created_by'];
  return (
    <li className={`flex flex-col gap-1.5 px-3 py-2.5 text-[13px] ${rowTint(c)}`}>
      <div className="flex min-w-0 items-start gap-2">
        <span className="min-w-0 flex-1">
          <ContainerName c={c} scope={scope} tasks={tasks} />
        </span>
        <span className="shrink-0">
          <State c={c} />
        </span>
      </div>
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 text-[12px] text-tx2">
        <ImageRef image={c.image} />
        {scope.project ? <EntityLink to={{ kind: 'node', id: c.node_id }}>{c.node_name}</EntityLink> : null}
        {c.ports.length ? (
          <span className="font-mono text-[11px]">
            <Ports ports={c.ports} max={3} />
          </span>
        ) : null}
        {by ? <span>{`by ${by}`}</span> : null}
      </div>
      <ContainerActions c={c} scope={scope} onLogs={onLogs} />
    </li>
  );
}

/** A row's worded buttons are a little narrower than a dialog's; 44 px tall on phones like every button. */
const ROW_BTN = 'md:px-2.5';

function ContainerActions({
  c,
  scope,
  onLogs,
  compact = false,
}: {
  c: CContainer;
  scope: Scope;
  onLogs: (c: CContainer) => void;
  /** A compact table (task 401): Terminal is in the menu too. */
  compact?: boolean;
}) {
  const errorText = useErrorText();
  const act = useContainerAction(scope, c);
  const expert = useKitMode() !== 'simple';
  const [details, setDetails] = useState(false);
  const navigate = useNavigate();
  const terminal = terminalLink(c, scope);
  const [confirming, setConfirming] = useState<ContainerAct | null>(null);
  const running = c.state === 'running';
  const confirm = confirming ? confirmText(confirming, c, running) : null;
  // Starting a stopped container again is harmless; restarting a running one interrupts it.
  const restart = () => (running ? setConfirming('restart') : act.mutate('restart'));
  return (
    <div className="flex flex-col items-start gap-1">
      <div className="flex gap-1 max-md:gap-2">
        <Button label={`Logs of ${c.name}`} className={ROW_BTN} onClick={() => onLogs(c)}>
          Logs
        </Button>
        {c.managed && scope.project && !compact ? (
          <Button
            label={`Terminal in ${c.name}`}
            className={ROW_BTN}
            // Stays in its place on a stopped container, so the menus of all rows stand in one column.
            disabled={!terminal}
            title={terminal ? undefined : 'The container is not running'}
            onClick={() => terminal && void navigate(terminal)}
          >
            Terminal
          </Button>
        ) : null}
        {c.managed || expert ? (
          <MoreMenu
            label={`More actions for ${c.name}`}
            disabled={act.isPending}
            items={[
              ...(expert ? [{ label: 'Details', icon: Info, onSelect: () => setDetails(true) }] : []),
              ...(terminal && compact
                ? [{ label: 'Terminal', icon: SquareTerminal, onSelect: () => void navigate(terminal) }]
                : []),
              // An unmanaged container is read only: Details and Logs.
              ...(c.managed
                ? [
                    { label: running ? 'Restart…' : 'Start again', icon: RotateCw, onSelect: restart },
                    ...(running ? [{ label: 'Stop…', icon: Square, onSelect: () => setConfirming('stop') }] : []),
                    { label: 'Remove…', icon: Trash2, danger: true, onSelect: () => setConfirming('remove') },
                  ]
                : []),
            ]}
          />
        ) : null}
      </div>
      {act.error ? (
        <span role="alert" className="text-[12px] text-red">
          {errorText(act.error)}
        </span>
      ) : null}
      {details ? <DetailsDialog container={c} onClose={() => setDetails(false)} /> : null}
      {confirming && confirm ? (
        <Dialog
          title={confirm.title}
          onClose={() => setConfirming(null)}
          actions={
            <>
              <Button onClick={() => setConfirming(null)}>Cancel</Button>
              <Button
                kind="danger"
                disabled={act.isPending}
                onClick={() => act.mutate(confirming, { onSettled: () => setConfirming(null) })}
              >
                {confirm.button}
              </Button>
            </>
          }
        >
          {confirm.body}
          {c.run_id ? ' A run that still needs it fails.' : ''}
        </Dialog>
      ) : null}
    </div>
  );
}

type ContainerAct = 'stop' | 'restart' | 'remove';

interface MoreItem {
  label: string;
  icon: typeof Square;
  danger?: boolean;
  onSelect: () => void;
}

/** Square "⋯" button with a small menu of less common row actions; closes on outside click and Escape. */
function MoreMenu({ label, items, disabled }: { label: string; items: MoreItem[]; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  // Fixed, placed from the button: the last row's menu stays above the window's edge and the phone tab bar.
  const { button, menu, style } = useMenuPlacement(open);
  useBackCloses(open, () => setOpen(false));
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as globalThis.Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);
  return (
    <div ref={box} className="relative">
      <button
        ref={button}
        type="button"
        aria-label={label}
        title="More actions"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
        className="inline-flex size-8 shrink-0 max-md:size-11 items-center justify-center rounded-md border border-bd bg-s2 text-tx hover:bg-s3 disabled:cursor-not-allowed disabled:opacity-50"
      >
        <MoreHorizontal size={14} aria-hidden="true" />
      </button>
      {open ? (
        <div
          ref={menu}
          role="menu"
          aria-label={label}
          style={style}
          className="z-30 w-40 rounded-lg border border-bd bg-s1 py-1 text-start shadow-xl"
        >
          {items.map((it) => (
            <button
              key={it.label}
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                it.onSelect();
              }}
              className={`flex w-full items-center gap-2 px-3 py-1.5 text-[13px] hover:bg-s2 max-md:min-h-11 ${it.danger ? 'text-red' : 'text-tx'}`}
            >
              <it.icon size={14} aria-hidden="true" />
              {it.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** Confirmation copy for the destructive container actions (DESIGN.md: name the object). */
function confirmText(
  act: ContainerAct,
  c: CContainer,
  running: boolean,
): { title: string; button: string; body: string } {
  if (act === 'stop') {
    return { title: `Stop ${c.name}?`, button: 'Stop', body: 'The running container is stopped; its processes end.' };
  }
  if (act === 'restart') {
    return {
      title: `Restart ${c.name}?`,
      button: 'Restart',
      body: 'The running container is stopped and started again; its processes are interrupted.',
    };
  }
  return {
    title: `Remove ${c.name}?`,
    button: running ? 'Stop and remove' : 'Remove',
    body: running
      ? 'The container is running: it is killed and removed. Its logs are gone afterwards.'
      : 'The stopped container and its logs are removed.',
  };
}

function LogsDialog({ container: c, onClose }: { container: CContainer; onClose: () => void }) {
  const errorText = useErrorText();
  const [follow, setFollow] = useState(false);
  // The followed lines; they stay after the stream ended, until Refresh or Follow. null = the last lines are shown.
  const [streamed, setStreamed] = useState<LogTail | null>(null);
  const [ended, setEnded] = useState(false);
  const [streamError, setStreamError] = useState<string | null>(null);
  // Counts the owner's own switches (Follow, Refresh): each shows the end again.
  const [source, setSource] = useState(0);
  const tail = useQuery({
    queryKey: ['containers', 'logs', c.node_id, c.id],
    queryFn: () =>
      api.ops.getContainerLogs({ params: { id: c.node_id, container: c.id }, query: { tail: 200 } as never }),
    enabled: !follow && !streamed,
  });
  const onFollow = (on: boolean) => {
    setStreamed(on ? EMPTY_TAIL : null);
    setEnded(false);
    setStreamError(null);
    setSource((n) => n + 1);
    setFollow(on);
  };
  const refresh = async () => {
    const res = await tail.refetch();
    if (res.error) return;
    // Follow switched on meanwhile has lines of its own.
    setStreamed((s) => (s === streamed ? null : s));
    setEnded(false);
    setStreamError(null);
    setSource((n) => n + 1);
  };
  useEffect(() => {
    if (!follow) return;
    const ctl = new AbortController();
    void (async () => {
      try {
        const res = await fetch(
          `/api/v1/nodes/${encodeURIComponent(c.node_id)}/containers/${encodeURIComponent(c.id)}/logs?tail=200&follow=true`,
          { credentials: 'same-origin', signal: ctl.signal },
        );
        if (!res.ok || !res.body) {
          const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
          throw new Error(body?.error?.message ?? `HTTP ${res.status}`);
        }
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = dec.decode(value, { stream: true });
          setStreamed((s) => appendTail(s ?? EMPTY_TAIL, chunk));
        }
        if (ctl.signal.aborted) return;
        setEnded(true);
      } catch (err) {
        if (ctl.signal.aborted) return;
        setStreamError(errorText(err));
        // Nothing came: the last lines say more than an empty box.
        setStreamed((s) => (s?.text ? s : null));
      }
      setFollow(false);
    })();
    return () => ctl.abort();
  }, [follow, c.node_id, c.id]);
  const text = streamed ? streamed.text : String((tail.data?.result as { logs?: unknown } | undefined)?.logs ?? '');
  const first = streamed?.first ?? 0;
  const box = useFollowEnd<HTMLPreElement>(text, source);
  return (
    <Dialog
      size="wide"
      title={`Logs · ${c.name}`}
      onClose={onClose}
      actions={
        <>
          <span className="mr-auto flex items-center gap-2 text-[12px] text-tx2">
            <Toggle on={follow} label="Follow" onChange={onFollow} />
            Follow
          </span>
          {!follow ? (
            <Button onClick={() => void refresh()} disabled={tail.isFetching}>
              Refresh
            </Button>
          ) : null}
          <Button onClick={onClose}>Close</Button>
        </>
      }
    >
      {tail.error && !follow ? <ErrorLine className="mb-2">{errorText(tail.error)}</ErrorLine> : null}
      {streamError ? <ErrorLine className="mb-2">{streamError}</ErrorLine> : null}
      {ended ? (
        <p role="status" className="mb-2 text-[13px] text-yellow">
          The log ended: the container stopped.
        </p>
      ) : null}
      <pre
        {...box}
        aria-label="Container log"
        className="max-h-[60vh] min-h-[160px] overflow-auto rounded-md border border-bd bg-bg p-2 font-mono text-[11px] leading-[1.45] [overflow-wrap:anywhere] whitespace-pre-wrap text-tx"
      >
        {text
          ? // A block per line, stable while old lines fall away: the browser keeps the place of a reader who scrolled up.
            tailLines(text).map((l, i) => <div key={first + i}>{`${l}\n`}</div>)
          : tail.isFetching || follow
            ? 'Loading…'
            : 'No output.'}
      </pre>
    </Dialog>
  );
}

function ImageTable({ data, scope }: { data: ContainersData; scope: Scope }) {
  const current = currentImageIds(data.images);
  const [all, setAll] = useState(false);
  const sorted = [...data.images].sort(
    (a, b) => Number(b.managed) - Number(a.managed) || Date.parse(b.created_at) - Date.parse(a.created_at),
  );
  const images = all ? sorted : sorted.slice(0, LIST_LIMIT);
  return (
    <Card>
      <CardHeader title="Images" right={<span className="font-mono">{sorted.length}</span>} />
      {images.length === 0 ? (
        <p className="px-4 py-3 text-[13px] text-tx3">No images.</p>
      ) : (
        <ul className="divide-y divide-bd">
          {images.map((i) => (
            <ImageRow key={`${i.node_id}|${i.id}`} i={i} scope={scope} current={current.has(`${i.node_id}|${i.id}`)} />
          ))}
        </ul>
      )}
      <ShowAll total={sorted.length} shown={images.length} onClick={() => setAll(true)} />
    </Card>
  );
}

function useRemove(scope: Scope, kind: 'image' | 'volume', nodeId: string, ref: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      kind === 'image'
        ? api.ops.removeImage({ params: { id: nodeId, image: ref } })
        : api.ops.removeVolume({ params: { id: nodeId, volume: ref } }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: containersKey(scope) }),
  });
}

function ImageRow({ i, scope, current }: { i: CImage; scope: Scope; current: boolean }) {
  const errorText = useErrorText();
  const words = useCatalogText();
  const rm = useRemove(scope, 'image', i.node_id, i.id);
  const [confirm, setConfirm] = useState(false);
  const name = imageName(i);
  return (
    <li className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-[13px] max-md:px-3">
      <span className="flex min-w-0 flex-1 basis-[240px] flex-col">
        <span className="truncate font-mono text-[12px]" title={i.tags.join(', ') || i.id}>
          {name}
        </span>
        <span className="font-mono text-[11px] text-tx3">{shortId(i.id)}</span>
      </span>
      <span className="flex w-[150px] flex-wrap items-center justify-end gap-1 max-md:w-auto max-md:justify-start">
        {current ? (
          <Pill tone="green" title={words('Newest image of the project on this node: Clean up keeps it')}>
            current
          </Pill>
        ) : null}
        {!i.managed ? <Pill tone="gray">unmanaged</Pill> : i.kind ? <Pill tone="tx3">{kindLabel(i.kind)}</Pill> : null}
      </span>
      {scope.project ? (
        <EntityLink
          to={{ kind: 'node', id: i.node_id }}
          className="inline-block w-[90px] truncate text-[12px] text-tx2 max-md:w-auto"
        >
          {i.node_name}
        </EntityLink>
      ) : null}
      <span className="w-[64px] text-right font-mono text-[12px] text-tx2 max-md:w-auto">{bytes(i.size_bytes)}</span>
      <span className="w-[190px] text-[12px] text-tx3 max-md:w-auto" title={fullTime(i.created_at)}>
        {`${i.containers ? plural(i.containers, 'container') : 'unused'} · built ${ago(i.created_at)}`}
      </span>
      {i.managed ? (
        <Button
          square
          label={`Delete image ${name}`}
          title="Delete image"
          disabled={rm.isPending}
          onClick={() => setConfirm(true)}
        >
          <Trash2 size={14} aria-hidden="true" />
        </Button>
      ) : null}
      {rm.error ? (
        <span role="alert" className="basis-full text-[12px] text-red">
          {errorText(rm.error)}
        </span>
      ) : null}
      {confirm ? (
        <Dialog
          title={`Delete ${name}?`}
          onClose={() => setConfirm(false)}
          actions={
            <>
              <Button onClick={() => setConfirm(false)}>Cancel</Button>
              <Button kind="danger" onClick={() => rm.mutate(undefined, { onSettled: () => setConfirm(false) })}>
                Delete image
              </Button>
            </>
          }
        >
          {i.containers
            ? `${plural(i.containers, 'container')} still use this image; Docker refuses until they are removed.`
            : `Frees ${bytes(i.size_bytes)} on ${i.node_name}.`}
          {current ? ' It is the current project image: the next run rebuilds it.' : ''}
        </Dialog>
      ) : null}
    </li>
  );
}

function VolumeTable({ data, scope }: { data: ContainersData; scope: Scope }) {
  const [all, setAll] = useState(false);
  if (data.volumes.length === 0) return null;
  // Managed first (the ones VibeMachine can act on), then by name.
  const sorted = [...data.volumes].sort(
    (a, b) => Number(b.managed) - Number(a.managed) || a.name.localeCompare(b.name),
  );
  const volumes = all ? sorted : sorted.slice(0, LIST_LIMIT);
  return (
    <Card>
      <CardHeader title="Volumes" right={<span className="font-mono">{sorted.length}</span>} />
      <ul className="divide-y divide-bd">
        {volumes.map((v) => (
          <VolumeRow key={`${v.node_id}|${v.name}`} v={v} scope={scope} />
        ))}
      </ul>
      <ShowAll total={sorted.length} shown={volumes.length} onClick={() => setAll(true)} />
    </Card>
  );
}

function VolumeRow({ v, scope }: { v: CVolume; scope: Scope }) {
  const errorText = useErrorText();
  const rm = useRemove(scope, 'volume', v.node_id, v.name);
  const [confirm, setConfirm] = useState(false);
  return (
    <li className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-[13px] max-md:px-3">
      <span className="min-w-0 flex-1 basis-[240px] truncate font-mono text-[12px]" title={v.name}>
        {v.name}
      </span>
      {!v.managed ? <Pill tone="gray">unmanaged</Pill> : v.kind ? <Pill tone="tx3">{kindLabel(v.kind)}</Pill> : null}
      {scope.project ? (
        <EntityLink to={{ kind: 'node', id: v.node_id }} className="text-[12px] text-tx2">
          {v.node_name}
        </EntityLink>
      ) : null}
      <span className="text-[12px] text-tx3">{v.driver}</span>
      {v.created_at ? (
        <span className="text-[12px] text-tx3" title={fullTime(v.created_at)}>{`created ${ago(v.created_at)}`}</span>
      ) : null}
      {v.managed ? (
        <Button
          square
          title="Delete volume"
          label={`Delete volume ${v.name}`}
          disabled={rm.isPending}
          onClick={() => setConfirm(true)}
        >
          <Trash2 size={14} aria-hidden="true" />
        </Button>
      ) : null}
      {rm.error ? (
        <span role="alert" className="basis-full text-[12px] text-red">
          {errorText(rm.error)}
        </span>
      ) : null}
      {confirm ? (
        <Dialog
          title={`Delete ${v.name}?`}
          onClose={() => setConfirm(false)}
          actions={
            <>
              <Button onClick={() => setConfirm(false)}>Cancel</Button>
              <Button kind="danger" onClick={() => rm.mutate(undefined, { onSettled: () => setConfirm(false) })}>
                Delete volume
              </Button>
            </>
          }
        >
          The data in this volume is deleted for good.
        </Dialog>
      ) : null}
    </li>
  );
}

const DONE = new Set(['succeeded', 'failed', 'cancelled']);

/** Age limits of Clean up (VM-1019): `older_than_days`, '' = any age. */
const AGE_OPTIONS: readonly [string, string][] = [
  ['', 'Any age'],
  ['1', 'Older than 1 day'],
  ['7', 'Older than 7 days'],
  ['30', 'Older than 30 days'],
  ['90', 'Older than 90 days'],
];

/**
 * Clean up (task 247 prune; VM-1019): options (kinds, age) → a dry-run job (preview list with reasons and sizes, each
 * selected, "frees ≈ X") → "Remove n selected" runs the real job for the selected objects only (`only`, planned again
 * on a fresh inventory: running runs' containers and `vibem.keep` objects are never in it) and shows what was removed
 * or failed (DESIGN `PrunePreview`).
 */
function PruneDialog({
  scope,
  nodeId,
  data,
  onClose,
}: {
  scope: Scope;
  nodeId: string;
  data: ContainersData;
  onClose: () => void;
}) {
  const errorText = useErrorText();
  const words = useCatalogText();
  const qc = useQueryClient();
  const [opts, setOpts] = useState({ containers: true, images: true, volumes: false });
  const [age, setAge] = useState('');
  const [jobId, setJobId] = useState<string | null>(null);
  // Targets the owner leaves selected in the preview (all of them at first).
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const start = useMutation({
    mutationFn: (dry_run: boolean) => {
      const body = {
        ...opts,
        dry_run,
        ...(age ? { older_than_days: Number(age) } : {}),
        ...(dry_run ? {} : { only: [...selected] }),
      };
      const res = scope.project
        ? api.ops.pruneProject({ params: { id: scope.project.id }, body: { ...body, node: nodeId } })
        : api.ops.pruneNode({ params: { id: nodeId }, body });
      return res as Promise<JobAccepted>;
    },
    onSuccess: (r) => setJobId(r.job.id),
  });
  const job = useQuery({
    queryKey: ['jobs', 'one', jobId],
    queryFn: () => api.ops.getJob({ params: { id: jobId! } }) as Promise<Job>,
    enabled: jobId !== null,
    refetchInterval: (q) => (q.state.data && DONE.has(q.state.data.status) ? false : 1500),
  });
  const done = job.data && DONE.has(job.data.status) ? job.data : null;
  const result = done?.status === 'succeeded' ? (done.result as unknown as PruneResult | null) : null;
  // The preview stays on screen while the real job runs; a finished real job refreshes the lists.
  const [preview, setPreview] = useState<PruneItem[] | null>(null);
  const applied = result && !result.dry_run ? result : null;
  useEffect(() => {
    if (!result) return;
    if (result.dry_run) {
      const items = result.would_remove ?? [];
      setPreview(items);
      setSelected(new Set(items.map((i) => i.target)));
    } else void qc.invalidateQueries({ queryKey: containersKey(scope) });
  }, [result]);
  const running = start.isPending || (jobId !== null && !done);
  // A preview belongs to its options: with others it goes, and Preview is offered again (VM-2641).
  const changeOptions = (change: () => void) => {
    change();
    setPreview(null);
    setJobId(null);
    start.reset();
  };
  const nodeName = nodesOf(data).find((n) => n.id === nodeId)?.name ?? words('the node');
  const chosen = preview?.filter((i) => selected.has(i.target)) ?? [];
  const frees = pruneFrees(chosen, data);
  return (
    <Dialog
      size="wide"
      title={`Clean up on ${nodeName}`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>{applied ? 'Close' : 'Cancel'}</Button>
          {preview === null ? (
            <Button kind="primary" disabled={running} onClick={() => start.mutate(true)}>
              {running ? 'Checking…' : 'Preview'}
            </Button>
          ) : null}
          {preview && preview.length > 0 && !applied ? (
            <Button kind="danger" disabled={running || chosen.length === 0} onClick={() => start.mutate(false)}>
              {running ? 'Removing…' : `Remove ${plural(chosen.length, 'selected item')}`}
            </Button>
          ) : null}
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <p>
          Removes only VibeMachine-managed objects nothing uses. Unmanaged objects, data volumes, containers of running
          runs and images a run keeps stay.
        </p>
        <p>
          Build cache, images without a name and other leftovers without a VibeMachine label are under{' '}
          <Link className="text-blue hover:underline" to={freeDiskHref(nodeId)}>
            Free disk space
          </Link>
          .
        </p>
        <fieldset className="flex flex-wrap items-center gap-x-4 gap-y-2" disabled={running || applied !== null}>
          <legend className="sr-only">What to clean up</legend>
          {(
            [
              ['containers', 'Stopped containers'],
              ['images', 'Unused images'],
              ['volumes', 'Throwaway volumes'],
            ] as const
          ).map(([k, label]) => (
            <label key={k} className="flex items-center gap-2 text-[13px] text-tx max-md:min-h-11">
              <input
                type="checkbox"
                checked={opts[k]}
                onChange={(e) => changeOptions(() => setOpts((o) => ({ ...o, [k]: e.target.checked })))}
              />
              {label}
            </label>
          ))}
          <select
            aria-label="Age"
            value={age}
            onChange={(e) => changeOptions(() => setAge(e.target.value))}
            className="h-8 rounded-md border border-bd bg-s1 px-2 text-[13px] text-tx max-md:h-11"
          >
            {AGE_OPTIONS.map(([v, label]) => (
              <option key={v} value={v}>
                {label}
              </option>
            ))}
          </select>
        </fieldset>
        {start.error ? <ErrorLine>{errorText(start.error)}</ErrorLine> : null}
        {done && done.status !== 'succeeded' ? (
          <ErrorLine>{`The job ${done.status}: ${done.error ?? ''}`}</ErrorLine>
        ) : null}
        {running && jobId ? (
          <p className="text-tx3">{job.data?.progress.message || words('Waiting for the node…')}</p>
        ) : null}
        {preview && !applied ? (
          preview.length === 0 ? (
            <p className="text-tx2">Nothing to clean up.</p>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <p className="text-tx2" data-testid="prune-summary">
                  {`${chosen.length} of ${plural(preview.length, 'item')} selected`}
                  {frees ? `, frees ≈ ${bytes(frees)}` : ''}
                </p>
                <button
                  type="button"
                  disabled={running}
                  className="text-[12px] text-blue hover:underline"
                  onClick={() =>
                    setSelected(chosen.length === preview.length ? new Set() : new Set(preview.map((i) => i.target)))
                  }
                >
                  {chosen.length === preview.length ? 'Select none' : 'Select all'}
                </button>
              </div>
              <PruneList
                items={preview}
                data={data}
                selected={selected}
                disabled={running}
                onToggle={(t) =>
                  setSelected((cur) => {
                    const next = new Set(cur);
                    if (next.has(t)) next.delete(t);
                    else next.add(t);
                    return next;
                  })
                }
              />
            </>
          )
        ) : null}
        {applied ? (
          <>
            <p className="text-tx2">
              {`Removed ${plural(applied.removed?.length ?? 0, 'item')}`}
              {applied.failed?.length ? `, ${applied.failed.length} failed` : ''}.
            </p>
            <PruneList items={[...(applied.failed ?? []), ...(applied.removed ?? [])]} data={data} />
          </>
        ) : null}
      </div>
    </Dialog>
  );
}

function PruneList({
  items,
  data,
  selected,
  disabled = false,
  onToggle,
}: {
  items: PruneItem[];
  data: ContainersData;
  /** With a selection (the preview): a checkbox per item. */
  selected?: ReadonlySet<string>;
  disabled?: boolean;
  onToggle?: (target: string) => void;
}) {
  const size = new Map(data.images.map((i) => [i.id, i.size_bytes]));
  return (
    <ul
      aria-label="Clean up items"
      className="max-h-[40vh] divide-y divide-bd overflow-y-auto rounded-md border border-bd"
    >
      {items.map((i) => {
        const bytesOf = i.kind === 'image' ? size.get(i.target) : undefined;
        const body = (
          <>
            {selected && onToggle ? (
              <input
                type="checkbox"
                aria-label={`Remove ${i.kind} ${i.name}`}
                checked={selected.has(i.target)}
                disabled={disabled}
                onChange={() => onToggle(i.target)}
              />
            ) : null}
            <Pill tone="tx3">{i.kind}</Pill>
            <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-tx" title={i.name}>
              {i.name}
            </span>
            {bytesOf !== undefined ? (
              <span className="font-mono text-[12px] text-tx2 tabular-nums">{bytes(bytesOf)}</span>
            ) : null}
            {i.error ? (
              <span className="text-[12px] text-red">{i.error}</span>
            ) : (
              <span className="text-[12px] text-tx3">{i.reason}</span>
            )}
          </>
        );
        return (
          <li key={`${i.kind}|${i.target}`}>
            {selected ? (
              <label className="flex min-w-0 cursor-pointer flex-wrap items-center gap-2 px-2.5 py-1.5 hover:bg-s2 max-md:min-h-11">
                {body}
              </label>
            ) : (
              <div className="flex min-w-0 flex-wrap items-center gap-2 px-2.5 py-1.5">{body}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
