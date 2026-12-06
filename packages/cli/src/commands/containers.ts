// Container/image/volume inventory (SPEC §17.28, task 180, API.md "Nodes"): what VibeMachine runs and stores on
// each node, from the nodes' inventory reports; actions (logs, inspect, stop, restart, rm; task 233) go to the node
// over the master.
import type {
  InventoryContainer,
  InventoryImage,
  InventoryVolume,
  NodeInventoryView,
  ProjectContainers,
} from '@vibem/shared';
import { ApiError } from '@vibem/shared/light';
import { UsageError, type Command } from '../command.js';
import type { Context } from '../context.js';
import { json, line, oneLine } from '../output.js';
import { raw } from '../raw.js';
import { loadProjectSlugs, type Slugs } from './slugs.js';

type At = { node_name: string };

/** `1.2 GB` / `340 MB` / `12 KB` / `66 B`. */
export function bytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`;
  if (n < 1024) return `${n} B`;
  return `${Math.round(n / 1024)} KB`;
}

type Owned = { managed: boolean; kind: string | null; project_id: string | null };

const owner = (o: Owned, slugs: Slugs) =>
  o.managed
    ? `${o.kind ?? 'managed'}${o.project_id ? ` project ${slugs.get(o.project_id) ?? o.project_id}` : ''}`
    : 'unmanaged';

/** Slugs of the projects referenced by `rows` (one list call, only when needed; failures keep the ids). */
const projectSlugs = (ctx: Context, rows: Owned[]): Promise<Slugs> =>
  loadProjectSlugs(
    ctx,
    rows.some((r) => r.project_id),
  );

function containerLine(c: InventoryContainer & At, slugs: Slugs): string {
  const ports = c.ports
    .filter((p) => p.public !== null)
    .map((p) => `${p.public}->${p.private}/${p.type}`)
    .join(',');
  return line(
    c.node_name,
    oneLine(c.name, 60),
    c.state,
    oneLine(c.image, 60),
    owner(c, slugs),
    c.run_id ? `run ${c.run_id}` : '',
    ports,
    oneLine(c.status, 40),
    c.orphan ? `orphaned (${c.orphan.reason.replace('_', ' ')})` : '',
  );
}

const imageLine = (i: InventoryImage & At, slugs: Slugs) =>
  line(
    i.node_name,
    i.tags.length ? oneLine(i.tags.join(','), 80) : i.id.slice(0, 19),
    bytes(i.size_bytes),
    `${i.containers} container${i.containers === 1 ? '' : 's'}`,
    owner(i, slugs),
  );

const volumeLine = (v: InventoryVolume & At, slugs: Slugs) =>
  line(v.node_name, oneLine(v.name, 80), v.driver, owner(v, slugs));

/** Prints rows as JSON or as lines with project slugs. */
async function printRows<T extends Owned>(ctx: Context, rows: T[], fmt: (r: T, slugs: Slugs) => string) {
  const slugs = ctx.json ? new Map<string, string>() : await projectSlugs(ctx, rows);
  ctx.print(rows, () => rows.map((r) => fmt(r, slugs)));
}

/**
 * Inventory views of `--node` or of every node. A node without a report is named on stderr: per node with `--node`,
 * otherwise once for all of them (offline/cordoned nodes must not add a line to every call; task 245).
 */
async function inventories(ctx: Context): Promise<NodeInventoryView[]> {
  const ref = ctx.str('node');
  const ids = ref
    ? [ref]
    : (await ctx.call('listNodes', { query: { limit: 200 } as never })).items.map((n: { id: string }) => n.id);
  const views: NodeInventoryView[] = [];
  const silent: string[] = [];
  for (const id of ids) {
    const v = await ctx.call('getNodeInventory', { params: { id } });
    if (!v.inventory) silent.push(v.node_name);
    else if (v.inventory.error) ctx.io.err(`node ${v.node_name}: ${oneLine(v.inventory.error)}`);
    views.push(v);
  }
  if (ref && silent.length) ctx.io.err(`node ${silent[0]}: no inventory report yet`);
  else if (silent.length) ctx.io.err(`no inventory report yet: ${silent.join(', ')}`);
  return views;
}

function collect<T extends { managed: boolean }>(
  views: NodeInventoryView[],
  pick: (inv: NonNullable<NodeInventoryView['inventory']>) => T[],
  unmanaged: boolean,
): (T & At)[] {
  return views.flatMap((v) =>
    v.inventory
      ? pick(v.inventory)
          .filter((x) => unmanaged || x.managed)
          .map((x) => ({ ...x, node_name: v.node_name }))
      : [],
  );
}

/**
 * An empty listing says so (task 303): how many unmanaged objects `--unmanaged` would add and how old the inventory is
 * (nodes report every 60 s, so a container started seconds ago may not be listed yet).
 */
function emptyHint(
  ctx: Context,
  kind: ObjectKind,
  views: NodeInventoryView[],
  pick: (inv: NonNullable<NodeInventoryView['inventory']>) => { managed: boolean }[],
): void {
  if (ctx.json) return;
  const reported = views.filter((v) => v.inventory);
  if (reported.length === 0) return; // silent nodes are already named on stderr (task 245)
  const unmanaged = reported.flatMap((v) => pick(v.inventory!)).filter((x) => !x.managed).length;
  const now = (ctx.io.now ?? Date.now)();
  const ages = reported.map((v) => Math.max(0, Math.round((now - Date.parse(v.inventory!.collected_at)) / 1000)));
  const age = ages.length ? `; inventory from ${Math.max(...ages)} s ago (nodes report every 60 s)` : '';
  const more = !ctx.flag('unmanaged') && unmanaged ? ` (${unmanaged} unmanaged: --unmanaged)` : '';
  ctx.out(`no ${ctx.flag('unmanaged') ? '' : 'managed '}${kind}s${more}${age}`);
}

const scopeOptions = {
  node: { type: 'string', value: '<node>', description: 'only this node (ULID or name)' },
  project: { type: 'string', value: '<project>', description: "only this project's managed objects (across nodes)" },
  unmanaged: { type: 'boolean', description: 'include objects VibeMachine did not create (read-only)' },
} as const;

async function projectView(ctx: Context, project = ctx.str('project') as string) {
  return ctx.call('getProjectContainers', { params: { id: project } });
}

type Kind = 'containers' | 'images' | 'volumes';
const KIND: Record<Kind, ObjectKind> = { containers: 'container', images: 'image', volumes: 'volume' };
type ProjectRow = ProjectContainers[Kind][number];
/** A line formatter; each kind's own row type is checked where it is written (`containerLine`, …). */
type Fmt = (r: Owned & At, slugs: Slugs) => string;

/**
 * Rows of one kind: with `--project` the project's managed objects (filtered by `--node`), otherwise the nodes'
 * inventories. A project controller may not read node inventories (they hold every project's and unmanaged objects;
 * owner 2026-12-06, VM-815), so a 403 there falls back to the view of its own project (`VIBEM_PROJECT`), said on stderr.
 */
async function listKind(ctx: Context, kind: Kind, fmt: Fmt): Promise<void> {
  const fromProject = async (project: string) => {
    const all = (await projectView(ctx, project))[kind] as ProjectRow[];
    const node = ctx.str('node');
    return node ? all.filter((r) => r.node_name === node || r.node_id === node) : all;
  };
  const project = ctx.str('project');
  if (project) return printRows(ctx, await fromProject(project), fmt);
  let views: NodeInventoryView[];
  try {
    views = await inventories(ctx);
  } catch (err) {
    const own = ctx.settings.project;
    if (!(err instanceof ApiError) || err.status !== 403 || !own) throw err;
    ctx.io.err(`node inventories are not readable with this token: managed ${kind} of project ${own} only`);
    return printRows(ctx, await fromProject(own), fmt);
  }
  const rows = collect(views, (i) => i[kind] as Owned[], ctx.flag('unmanaged'));
  if (rows.length === 0) emptyHint(ctx, KIND[kind], views, (i) => i[kind]);
  await printRows(ctx, rows, fmt);
}

export const containerCommands: Command[] = [
  {
    path: ['container', 'ls'],
    summary: 'list containers on the nodes: managed ones (labels vibem.*), with --unmanaged all',
    options: scopeOptions,
    run: (ctx) => listKind(ctx, 'containers', containerLine as Fmt),
  },
  {
    path: ['image', 'ls'],
    summary: 'list images on the nodes (size, containers using them, owner)',
    options: scopeOptions,
    run: (ctx) => listKind(ctx, 'images', imageLine as Fmt),
  },
  {
    path: ['volume', 'ls'],
    summary: 'list volumes on the nodes (driver, owner)',
    options: scopeOptions,
    run: (ctx) => listKind(ctx, 'volumes', volumeLine as Fmt),
  },
];

type ObjectKind = 'container' | 'image' | 'volume';

/**
 * The node holding `ref`: `--node`, else `$VIBEM_NODE` (set in runs), else the one node whose inventory lists it
 * (owner / global controller tokens only; others pass --node).
 */
async function nodeOf(ctx: Context, kind: ObjectKind, ref: string): Promise<string> {
  const given = ctx.str('node') ?? ctx.io.env.VIBEM_NODE;
  if (given) return given;
  const views: NodeInventoryView[] = [];
  try {
    const page = await ctx.call('listNodes', { query: { limit: 200 } as never });
    for (const n of page.items) views.push(await ctx.call('getNodeInventory', { params: { id: n.id } }));
  } catch {
    throw new UsageError(`--node is required to find ${kind} ${ref}`);
  }
  const name = ref.replace(/^\//, '');
  const bare = ref.replace(/^sha256:/, '');
  const holds = (v: NodeInventoryView): boolean => {
    const inv = v.inventory;
    if (!inv) return false;
    if (kind === 'container') return inv.containers.some((c) => c.id.startsWith(ref) || c.name === name);
    if (kind === 'image') {
      return inv.images.some((i) => i.id.replace(/^sha256:/, '').startsWith(bare) || i.tags.includes(ref));
    }
    return inv.volumes.some((x) => x.name === ref);
  };
  const hits = views.filter(holds);
  if (hits.length === 1) return hits[0]!.node_id;
  if (hits.length === 0) throw new UsageError(`${kind} ${ref} is not in any node inventory; pass --node`);
  throw new UsageError(`${kind} ${ref} is on several nodes (${hits.map((h) => h.node_name).join(', ')}); pass --node`);
}

const nodeOption = {
  node: {
    type: 'string',
    value: '<node>',
    description: 'node holding it (default: $VIBEM_NODE, else found in the inventories)',
  },
} as const;
const forceOption = { force: { type: 'boolean', description: 'also when running / in use' } } as const;
const forceQuery = (ctx: Context) => (ctx.flag('force') ? { force: 'true' } : {}) as never;

type ActionResult = { node_name: string; action: string; target: string; name?: string };
/** `<node>  <verb>  <name>  ok` — the name (or short id), never the 64-hex id (task 250). */
const done = (ctx: Context, r: ActionResult) =>
  ctx.print(r, () => [line(r.node_name, r.action.split('.').pop() ?? r.action, r.name ?? r.target, 'ok')]);

export const containerActionCommands: Command[] = [
  {
    path: ['container', 'logs'],
    summary: "print a container's last log lines (-f: keep following until it stops or Ctrl-C)",
    args: [{ name: 'container', required: true }],
    options: {
      ...nodeOption,
      tail: { type: 'string', value: '<n>', description: 'last n lines (default 200, max 5000)' },
      follow: { type: 'boolean', short: 'f', description: 'stream new output until the container stops (Ctrl-C ends)' },
    },
    async run(ctx) {
      const ref = ctx.arg('container') as string;
      const tail = ctx.int('tail', { min: 1, max: 5000 });
      const node = await nodeOf(ctx, 'container', ref);
      if (ctx.flag('follow')) {
        if (ctx.json) throw new UsageError('--follow streams plain text; drop --json', ctx.command);
        if (!ctx.io.writeStdout) throw new UsageError('this CLI build cannot stream output', ctx.command);
        // Streamed over the node channel (task 258): bytes as they arrive, until the container stops.
        const q = new URLSearchParams({ follow: 'true', ...(tail !== undefined ? { tail: String(tail) } : {}) });
        const path = `/nodes/${encodeURIComponent(node)}/containers/${encodeURIComponent(ref)}/logs?${q.toString()}`;
        const res = await raw(ctx, 'GET', path);
        if (res.body) for await (const chunk of res.body) await ctx.io.writeStdout(chunk);
        return;
      }
      const r = await ctx.call('getContainerLogs', {
        params: { id: node, container: ref },
        query: (tail !== undefined ? { tail } : {}) as never,
      });
      if (ctx.json) ctx.io.out(json(r));
      else {
        const logs = typeof r.result.logs === 'string' ? r.result.logs : '';
        if (logs) ctx.io.out(logs.replace(/\n$/, ''));
      }
    },
  },
  {
    path: ['container', 'inspect'],
    summary: "Docker's inspect data of a container (JSON)",
    args: [{ name: 'container', required: true }],
    options: nodeOption,
    async run(ctx) {
      const ref = ctx.arg('container') as string;
      const r = await ctx.call('inspectContainer', {
        params: { id: await nodeOf(ctx, 'container', ref), container: ref },
      });
      ctx.io.out(json(ctx.json ? r : r.result.inspect));
    },
  },
  {
    path: ['container', 'stop'],
    summary: 'stop a managed container (SIGTERM, SIGKILL after 10 s)',
    args: [{ name: 'container', required: true }],
    options: nodeOption,
    async run(ctx) {
      const ref = ctx.arg('container') as string;
      done(
        ctx,
        await ctx.call('stopContainer', { params: { id: await nodeOf(ctx, 'container', ref), container: ref } }),
      );
    },
  },
  {
    path: ['container', 'restart'],
    summary: 'restart a managed container',
    args: [{ name: 'container', required: true }],
    options: nodeOption,
    async run(ctx) {
      const ref = ctx.arg('container') as string;
      done(
        ctx,
        await ctx.call('restartContainer', { params: { id: await nodeOf(ctx, 'container', ref), container: ref } }),
      );
    },
  },
  {
    path: ['container', 'rm'],
    summary: 'remove a managed container',
    args: [{ name: 'container', required: true }],
    options: { ...nodeOption, ...forceOption },
    async run(ctx) {
      const ref = ctx.arg('container') as string;
      done(
        ctx,
        await ctx.call('removeContainer', {
          params: { id: await nodeOf(ctx, 'container', ref), container: ref },
          query: forceQuery(ctx),
        }),
      );
    },
  },
  {
    path: ['image', 'rm'],
    summary: 'remove a managed image',
    args: [{ name: 'image', required: true }],
    options: { ...nodeOption, ...forceOption },
    async run(ctx) {
      const ref = ctx.arg('image') as string;
      done(
        ctx,
        await ctx.call('removeImage', {
          params: { id: await nodeOf(ctx, 'image', ref), image: ref },
          query: forceQuery(ctx),
        }),
      );
    },
  },
  {
    path: ['volume', 'rm'],
    summary: 'remove a managed volume',
    args: [{ name: 'volume', required: true }],
    options: { ...nodeOption, ...forceOption },
    async run(ctx) {
      const ref = ctx.arg('volume') as string;
      done(
        ctx,
        await ctx.call('removeVolume', {
          params: { id: await nodeOf(ctx, 'volume', ref), volume: ref },
          query: forceQuery(ctx),
        }),
      );
    },
  },
];
