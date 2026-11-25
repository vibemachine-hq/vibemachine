// Node commands (task 30, API.md "Nodes, devices, accounts"). Joining runs on the node: `vibem-node join`.
import type { Node } from '@vibem/shared';
import type { Command } from '../command.js';
import { detail, line, oneLine } from '../output.js';

/** `5s ago` style age of a heartbeat. */
function age(at: string | undefined, now = Date.now()): string {
  if (!at) return 'no heartbeat';
  const s = Math.max(0, Math.round((now - Date.parse(at)) / 1000));
  if (s < 120) return `${s}s ago`;
  if (s < 7200) return `${Math.round(s / 60)}m ago`;
  return `${Math.round(s / 3600)}h ago`;
}

function nodeLine(n: Node): string {
  const hb = n.last_heartbeat;
  return line(
    n.name,
    n.status,
    n.arch,
    hb?.cpu !== undefined ? `cpu ${hb.cpu}%` : '',
    hb?.ram ? `ram ${hb.ram.free_mb}/${hb.ram.total_mb}MB free` : '',
    hb?.temperature !== undefined && hb.temperature !== null ? `${hb.temperature}°C` : '',
    `beat ${age(hb?.at)}`,
  );
}

export const nodeCommands: Command[] = [
  {
    path: ['node', 'ls'],
    summary: 'list nodes with status and their last heartbeat',
    list: true,
    async run(ctx) {
      await ctx.list((query) => ctx.call('listNodes', { query: query as never }), nodeLine);
    },
  },
  {
    path: ['node', 'show'],
    summary: 'show a node (ULID or name)',
    args: [{ name: 'node', required: true }],
    async run(ctx) {
      const n = await ctx.call('getNode', { params: { id: ctx.arg('node') as string } });
      const hb = n.last_heartbeat;
      ctx.print(n, () =>
        detail([
          ['node', `${oneLine(n.name)} (${n.id})`],
          ['status', n.status],
          ['arch', n.arch],
          ['vibem version', n.vibem_version],
          ['version', n.version],
          ['labels', Object.entries(n.labels).map(([k, v]) => `${k}=${v}`)],
          ['taints', n.taints],
          ['capacity', n.capacity],
          ['last heartbeat', hb?.at ? `${hb.at} (${age(hb.at)})` : 'none'],
          ['cpu', hb?.cpu !== undefined ? `${hb.cpu}%` : undefined],
          ['load', hb?.load?.join(' ')],
          ['ram', hb?.ram ? `${hb.ram.free_mb} of ${hb.ram.total_mb} MB free` : undefined],
          ['disk', hb?.disk ? `${hb.disk.free_mb} of ${hb.disk.total_mb} MB free` : undefined],
          ['temperature', hb?.temperature ?? undefined],
          ['running runs', hb?.running_runs],
          ['devices', n.devices.map((d) => `${d.kind} ${d.label || d.id}`)],
        ]),
      );
    },
  },
  {
    path: ['node', 'token', 'create'],
    summary: 'create a single-use join token (then on the node: vibem-node join --master URL --token T)',
    options: {
      name: { type: 'string', value: '<name>', description: 'token name' },
      ttl: { type: 'string', value: '<seconds>', description: 'lifetime (default 3600, 60–604800)' },
    },
    async run(ctx) {
      const ttl = ctx.int('ttl', { min: 60, max: 604_800 });
      const created = await ctx.call('createNodeJoinToken', {
        body: {
          ...(ctx.str('name') ? { name: ctx.str('name') } : {}),
          ...(ttl !== undefined ? { expires_in_s: ttl } : {}),
        },
      });
      ctx.print(created, () => [
        line(created.token.id, `expires ${created.token.expires_at ?? 'never'}`),
        created.secret,
        `on the node: vibem-node join --master ${ctx.settings.api} --token <the token above>`,
      ]);
    },
  },
];
