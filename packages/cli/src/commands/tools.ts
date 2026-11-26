// Tool commands (task 211, SPEC §17.30): provider CLIs in a node's data dir — list, update (install + smoke test +
// switch), rollback. Sessions keep the version they started with.
import type { NodeToolChange } from '@vibem/shared';
import { UsageError, type Command } from '../command.js';
import { line } from '../output.js';

const changeLine = (c: NodeToolChange) =>
  c.action === 'unchanged'
    ? `${c.node_name}: ${c.name} stays at ${c.current ?? 'none'}`
    : `${c.node_name}: ${c.name} ${c.previous ?? 'none'} → ${c.current ?? 'none'} (${c.action})` +
      (c.removed.length ? `; removed ${c.removed.join(', ')}` : '');

const VERSION_OPTION = {
  version: { type: 'string', value: '<x.y.z>', description: 'exact version' },
} as const;

function nodeOf(node: string | undefined): string {
  if (!node) throw new UsageError('--node <node> is required');
  return node;
}

export const toolCommands: Command[] = [
  {
    path: ['tool', 'catalog'],
    summary: 'tools nodes can install and the preinstall list every node installs on join (tools.preinstall)',
    async run(ctx) {
      const res = await ctx.call('getToolCatalog', {});
      ctx.print(res, () => [
        ...res.tools.map((t) =>
          line(
            t.name,
            t.preinstall ? 'preinstall' : 'on first use',
            t.recommended ? 'recommended' : '-',
            t.description,
          ),
        ),
        ...Object.entries(res.exclude).map(([node, tools]) => `excluded on ${node}: ${tools.join(', ')}`),
      ]);
    },
  },
  {
    path: ['tool', 'ls'],
    summary: 'tools in a node data dir (claude, codex): current version and installed ones',
    options: { node: { type: 'string', value: '<node>', description: 'node name or ULID' } },
    async run(ctx) {
      const res = await ctx.call('getNodeTools', { params: { id: nodeOf(ctx.str('node')) } });
      // A header names the columns; no other versions is said in words, not an unlabeled '-' (task 275).
      ctx.print(res, () => [
        line('TOOL', 'CURRENT', 'OTHER VERSIONS'),
        ...res.tools.map((t) =>
          line(
            t.name,
            t.current ?? '(not installed)',
            t.versions.filter((v) => v !== t.current).join(', ') || '(none)',
          ),
        ),
      ]);
    },
  },
  {
    path: ['tool', 'check'],
    summary: 'check a node for tool updates now (acts on tools.policy: auto installs, notify asks in the inbox)',
    options: { node: { type: 'string', value: '<node>', description: 'node name or ULID' } },
    async run(ctx) {
      const res = await ctx.call('checkNodeTools', { params: { id: nodeOf(ctx.str('node')) } });
      ctx.print(res, () => [`queued ${res.job.kind} job ${res.job_id} (vibem job show ${res.job_id})`]);
    },
  },
  {
    path: ['tool', 'update'],
    summary: 'install a tool version on a node (default: latest), smoke-test it and make it current',
    args: [{ name: 'tool', required: true }],
    options: { node: { type: 'string', value: '<node>', description: 'node name or ULID' }, ...VERSION_OPTION },
    async run(ctx) {
      const version = ctx.str('version');
      const res = await ctx.call('updateNodeTool', {
        params: { id: nodeOf(ctx.str('node')), name: ctx.arg('tool') as string },
        body: version ? { version } : {},
      });
      ctx.print(res, () => [changeLine(res), ...(res.smoke ? [`smoke: ${res.smoke}`] : [])]);
    },
  },
  {
    path: ['tool', 'rollback'],
    summary: 'make an installed older tool version current again (default: the newest older one)',
    args: [{ name: 'tool', required: true }],
    options: { node: { type: 'string', value: '<node>', description: 'node name or ULID' }, ...VERSION_OPTION },
    async run(ctx) {
      const version = ctx.str('version');
      const res = await ctx.call('rollbackNodeTool', {
        params: { id: nodeOf(ctx.str('node')), name: ctx.arg('tool') as string },
        body: version ? { version } : {},
      });
      ctx.print(res, () => [changeLine(res)]);
    },
  },
];
