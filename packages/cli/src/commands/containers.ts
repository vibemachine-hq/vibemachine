// Container/image/volume inventory (SPEC §17.28, task 180, API.md "Nodes"): what VibeMachine runs and stores on
// each node, from the nodes' inventory reports. Actions (logs/stop/rm/prune) arrive with task 233.
import type { InventoryContainer, InventoryImage, InventoryVolume, NodeInventoryView } from '@vibem/shared';
import type { Command } from '../command.js';
import type { Context } from '../context.js';
import { line, oneLine } from '../output.js';

type At = { node_name: string };

/** `1.2 GB` / `340 MB` / `12 KB`. */
export function bytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`;
  return `${Math.round(n / 1024)} KB`;
}

const owner = (o: { managed: boolean; kind: string | null; project_id: string | null }) =>
  o.managed ? `${o.kind ?? 'managed'}${o.project_id ? ` project ${o.project_id}` : ''}` : 'unmanaged';

function containerLine(c: InventoryContainer & At): string {
  const ports = c.ports
    .filter((p) => p.public !== null)
    .map((p) => `${p.public}->${p.private}/${p.type}`)
    .join(',');
  return line(
    c.node_name,
    oneLine(c.name, 60),
    c.state,
    oneLine(c.image, 60),
    owner(c),
    c.run_id ? `run ${c.run_id}` : '',
    ports,
    oneLine(c.status, 40),
  );
}

const imageLine = (i: InventoryImage & At) =>
  line(
    i.node_name,
    i.tags.length ? oneLine(i.tags.join(','), 80) : i.id.slice(0, 19),
    bytes(i.size_bytes),
    `${i.containers} containers`,
    owner(i),
  );

const volumeLine = (v: InventoryVolume & At) => line(v.node_name, oneLine(v.name, 80), v.driver, owner(v));

/** Inventory views of `--node` or of every node; nodes without a report yet are noted on stderr. */
async function inventories(ctx: Context): Promise<NodeInventoryView[]> {
  const ref = ctx.str('node');
  const ids = ref
    ? [ref]
    : (await ctx.call('listNodes', { query: { limit: 200 } as never })).items.map((n: { id: string }) => n.id);
  const views: NodeInventoryView[] = [];
  for (const id of ids) {
    const v = await ctx.call('getNodeInventory', { params: { id } });
    if (!v.inventory) ctx.io.err(`node ${v.node_name}: no inventory report yet`);
    else if (v.inventory.error) ctx.io.err(`node ${v.node_name}: ${oneLine(v.inventory.error)}`);
    views.push(v);
  }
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

const scopeOptions = {
  node: { type: 'string', value: '<node>', description: 'only this node (ULID or name)' },
  project: { type: 'string', value: '<project>', description: "only this project's managed objects (across nodes)" },
  unmanaged: { type: 'boolean', description: 'include objects VibeMachine did not create (read-only)' },
} as const;

async function projectView(ctx: Context) {
  return ctx.call('getProjectContainers', { params: { id: ctx.str('project') as string } });
}

export const containerCommands: Command[] = [
  {
    path: ['container', 'ls'],
    summary: 'list containers on the nodes: managed ones (labels vibem.*), with --unmanaged all',
    options: scopeOptions,
    async run(ctx) {
      if (ctx.str('project')) {
        const p = await projectView(ctx);
        const rows = ctx.str('node')
          ? p.containers.filter((c) => c.node_name === ctx.str('node') || c.node_id === ctx.str('node'))
          : p.containers;
        ctx.print(rows, () => rows.map(containerLine));
        return;
      }
      const rows = collect(await inventories(ctx), (i) => i.containers, ctx.flag('unmanaged'));
      ctx.print(rows, () => rows.map(containerLine));
    },
  },
  {
    path: ['image', 'ls'],
    summary: 'list images on the nodes (size, containers using them, owner)',
    options: scopeOptions,
    async run(ctx) {
      if (ctx.str('project')) {
        const rows = (await projectView(ctx)).images;
        ctx.print(rows, () => rows.map(imageLine));
        return;
      }
      const rows = collect(await inventories(ctx), (i) => i.images, ctx.flag('unmanaged'));
      ctx.print(rows, () => rows.map(imageLine));
    },
  },
  {
    path: ['volume', 'ls'],
    summary: 'list volumes on the nodes (driver, owner)',
    options: scopeOptions,
    async run(ctx) {
      if (ctx.str('project')) {
        const rows = (await projectView(ctx)).volumes;
        ctx.print(rows, () => rows.map(volumeLine));
        return;
      }
      const rows = collect(await inventories(ctx), (i) => i.volumes, ctx.flag('unmanaged'));
      ctx.print(rows, () => rows.map(volumeLine));
    },
  },
];
