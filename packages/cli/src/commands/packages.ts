// Nix package commands (SPEC §17.32, task 298): the shared list (every project) or a project's list (-p), what each
// node has of it, pins, sync and GC. Lists live in config (`packages.*`), so changes are audited and undoable.
import type { PackagesOverview } from '@vibem/shared';
import { ApiError } from '@vibem/shared/light';
import type { Command } from '../command.js';
import type { Context } from '../context.js';
import { line } from '../output.js';
import { follow } from './ops.js';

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

/** Waits for a job quietly (progress on stderr with --json); 0 when it succeeded. */
async function waitFor(ctx: Context, jobId: string): Promise<number> {
  const job = await ctx.call('getJob', { params: { id: jobId } });
  return follow(ctx, job, { quiet: true });
}

interface PreviewResult {
  channel: string;
  from: string;
  to: string;
  changes: { attr: string; from: string | null; to: string | null; scopes: string[] }[];
  unchanged: number;
}

export const packageCommands: Command[] = [
  {
    path: ['pkg', 'search'],
    summary: 'search nixpkgs (the cluster revision) by attribute and description; the first search indexes it (~1 min)',
    args: [{ name: 'query', required: true, rest: true }],
    options: { limit: { type: 'string', short: 'n', value: '<n>', description: 'results (default 20, max 200)' } },
    async run(ctx) {
      const q = (ctx.args.query as string[]).join(' ');
      const query = { q, limit: ctx.int('limit', { min: 1, max: 200 }) ?? 20 };
      let res;
      try {
        res = await ctx.call('searchPackages', { query });
      } catch (err) {
        const jobId = (err as ApiError).details as { reason?: string; job_id?: string } | undefined;
        if (!(err instanceof ApiError) || jobId?.reason !== 'index_building' || !jobId.job_id) throw err;
        ctx.io.err(`indexing nixpkgs for search (job ${jobId.job_id}, about a minute)…`);
        if ((await waitFor(ctx, jobId.job_id)) !== 0) return 1;
        res = await ctx.call('searchPackages', { query });
      }
      ctx.print(res, () =>
        res.items.length
          ? res.items.map((p) => line(p.attr, p.version || '-', p.description))
          : [`no nixpkgs package matches "${q}" (nixpkgs ${res.revision.slice(0, 12)})`],
      );
    },
  },
  {
    path: ['pkg', 'update-nixpkgs'],
    summary: "show version changes of listed packages up to the channel's newest nixpkgs; --apply moves the cluster",
    options: {
      apply: { type: 'boolean', description: 'switch packages.nixpkgs to that revision (nodes re-install)' },
      channel: {
        type: 'string',
        value: '<channel>',
        description: 'channel to compare with (default packages.channel)',
      },
    },
    async run(ctx) {
      const channel = ctx.str('channel');
      const accepted = await ctx.call('previewNixpkgs', { body: channel ? { channel } : {} });
      ctx.io.err(`comparing package versions (job ${accepted.job_id}; indexing can take a minute per revision)…`);
      if ((await waitFor(ctx, accepted.job_id)) !== 0) return 1;
      const job = await ctx.call('getJob', { params: { id: accepted.job_id } });
      const r = job.result as unknown as PreviewResult;
      let applied: { nixpkgs: string; previous: string } | undefined;
      if (ctx.flag('apply') && r.from !== r.to) applied = await ctx.call('setNixpkgs', { body: { revision: r.to } });
      ctx.print({ ...r, ...(applied ? { applied } : {}) }, () => [
        r.from === r.to
          ? `nixpkgs ${r.from.slice(0, 12)} is the newest ${r.channel} revision`
          : `${r.channel}: ${r.from.slice(0, 12)} → ${r.to.slice(0, 12)}`,
        ...r.changes.map((c) => line(c.attr, `${c.from ?? '(none)'} → ${c.to ?? '(gone)'}`, c.scopes.join(', '))),
        `${r.unchanged} listed package(s) unchanged${r.changes.length ? '' : ', nothing changes'}`,
        ...(applied
          ? [`switched to ${applied.nixpkgs.slice(0, 12)}; nodes re-install in package_sync jobs`]
          : r.from !== r.to && !ctx.flag('apply')
            ? ['run again with --apply to switch']
            : []),
      ]);
    },
  },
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
