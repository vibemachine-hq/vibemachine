// Nix package commands (SPEC §17.32, task 298): the shared list (every project) or a project's list (-p), what each
// node has of it, pins, sync and GC. Lists live in config (`packages.*`), so changes are audited and undoable.
import type { PackagesOverview } from '@vibem/shared';
import type { Command } from '../command.js';
import type { Context } from '../context.js';
import { line } from '../output.js';

const projectOpt = {
  type: 'string',
  short: 'p',
  value: '<slug>',
  description: "a project's list (default: the shared list every project gets)",
} as const;

const attrsOf = (ctx: Context) => ctx.args.attrs as string[];

function overviewLines(res: PackagesOverview): string[] {
  const out = [
    `${res.scope === 'shared' ? 'shared list' : 'project list'}: ${res.wanted.join(' ') || '(empty)'}`,
    `nixpkgs ${res.nixpkgs.slice(0, 12)} (${res.channel}), agent policy ${res.agent_policy}`,
    ...Object.entries(res.pins).map(([attr, rev]) => `pinned: ${attr} @ ${rev.slice(0, 12)}`),
    line('NODE', 'STATE', 'INSTALLED', 'MISSING'),
  ];
  for (const n of res.nodes) {
    out.push(
      line(
        n.node_name,
        n.state + (n.bootstrapped === false ? ' (no Nix yet)' : ''),
        n.installed.map((p) => `${p.attr}${p.version ? ` ${p.version}` : ''}`).join(', ') || '(none)',
        n.missing.join(', ') || (n.error ? `error: ${n.error}` : '(none)'),
      ),
    );
  }
  return out;
}

export const packageCommands: Command[] = [
  {
    path: ['pkg', 'ls'],
    summary: 'Nix packages of the shared list (or -p a project list) and what every node has of it',
    options: { project: projectOpt },
    async run(ctx) {
      const project = ctx.str('project');
      const res = await ctx.call('getPackages', { query: project ? { project } : {} });
      ctx.print(res, () => overviewLines(res));
    },
  },
  {
    path: ['pkg', 'install'],
    summary: 'add nixpkgs packages (e.g. ripgrep, python3Packages.requests) to the shared list or -p a project list',
    args: [{ name: 'attrs', required: true, rest: true }],
    options: { project: projectOpt },
    async run(ctx) {
      const project = ctx.str('project');
      const res = await ctx.call('addPackages', { body: { attrs: attrsOf(ctx), ...(project ? { project } : {}) } });
      ctx.print(res, () => [
        `${res.scope}: ${res.wanted.join(' ')}`,
        'nodes install them in package_sync jobs (vibem pkg ls shows the state)',
      ]);
    },
  },
  {
    path: ['pkg', 'rm'],
    summary: 'remove packages from the shared list or -p a project list',
    args: [{ name: 'attrs', required: true, rest: true }],
    options: { project: projectOpt },
    async run(ctx) {
      const project = ctx.str('project');
      const res = await ctx.call('removePackages', { body: { attrs: attrsOf(ctx), ...(project ? { project } : {}) } });
      ctx.print(res, () => [`${res.scope}: ${res.wanted.join(' ') || '(empty)'}`]);
    },
  },
  {
    path: ['pkg', 'pin'],
    summary: 'keep a package at a nixpkgs commit (40 hex) when packages.nixpkgs moves; --unpin follows it again',
    args: [{ name: 'attr', required: true }, { name: 'revision' }],
    options: { unpin: { type: 'boolean', description: 'remove the pin' } },
    async run(ctx) {
      const revision = ctx.flag('unpin') ? null : (ctx.arg('revision') ?? null);
      if (revision === null && !ctx.flag('unpin')) {
        ctx.out('give a nixpkgs commit to pin to, or --unpin');
        return 2;
      }
      const res = await ctx.call('pinPackage', { body: { attr: ctx.arg('attr') as string, revision } });
      ctx.print(res, () =>
        Object.keys(res.pins).length
          ? Object.entries(res.pins).map(([a, r]) => `pinned: ${a} @ ${r.slice(0, 12)}`)
          : ['no pinned packages'],
      );
    },
  },
  {
    path: ['pkg', 'sync'],
    summary: 'make nodes converge to the package lists now (package_sync jobs)',
    options: { node: { type: 'string', value: '<node>', description: 'one node (default: every connected node)' } },
    async run(ctx) {
      const node = ctx.str('node');
      const res = await ctx.call('syncPackages', { body: node ? { node } : {} });
      ctx.print(res, () => [
        res.job_ids.length ? `queued ${res.job_ids.join(', ')} (vibem job show <id>)` : 'no node to sync',
      ]);
    },
  },
  {
    path: ['pkg', 'gc'],
    summary: 'collect unreferenced Nix store paths and old profile generations on nodes (package_gc jobs)',
    options: { node: { type: 'string', value: '<node>', description: 'one node (default: every connected node)' } },
    async run(ctx) {
      const node = ctx.str('node');
      const res = await ctx.call('gcPackages', { body: node ? { node } : {} });
      ctx.print(res, () => [
        res.job_ids.length ? `queued ${res.job_ids.join(', ')} (vibem job show <id>)` : 'no node to collect',
      ]);
    },
  },
];
