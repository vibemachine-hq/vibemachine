// Lane commands (SPEC §17.35, API.md "Lanes"; task 474): parallel lanes of a project — task set, owned path globs and
// the justification of their independence. Opening one needs `parallel.max_lanes` > 1 (owner-set).
import type { LanePatch, LaneView } from '@vibem/shared';
import { UsageError, type Command, type OptionSpec } from '../command.js';
import type { Context } from '../context.js';
import { detail, line } from '../output.js';

const projectOpt: OptionSpec = { type: 'string', value: '<slug>', description: 'project (default $VIBEM_PROJECT)' };

const laneLine = (l: LaneView) =>
  line(
    l.key,
    l.name,
    l.status === 'open' ? (l.paused ? (l.stuck ? 'paused (stuck)' : 'paused') : 'open') : 'closed',
    `${l.progress.done}/${l.progress.total} done`,
    l.owned_paths.join(' '),
  );

function filterOf(ctx: Context): { milestone?: string; labels?: string[] } | undefined {
  const milestone = ctx.str('milestone');
  const labels = ctx.strs('label');
  if (milestone === undefined && labels.length === 0) return undefined;
  return { ...(milestone !== undefined ? { milestone } : {}), ...(labels.length ? { labels } : {}) };
}

const SET_OPTIONS: Record<string, OptionSpec> = {
  task: { type: 'string', multiple: true, value: '<key>', description: 'a task of the lane (repeatable)' },
  milestone: { type: 'string', value: '<M<n>>', description: 'filter: open tasks of this milestone' },
  label: {
    type: 'string',
    multiple: true,
    value: '<label>',
    description: 'filter: tasks with this label (repeatable)',
  },
  path: {
    type: 'string',
    multiple: true,
    value: '<glob>',
    description: 'owned path glob, e.g. packages/web/** (repeatable)',
  },
  model: { type: 'string', value: '<model>', description: "preferred model for the lane's runs" },
  node: { type: 'string', value: '<node>', description: "preferred node for the lane's runs" },
};

export const laneCommands: Command[] = [
  {
    path: ['lane', 'ls'],
    summary: 'list the parallel lanes of a project (open first)',
    list: true,
    options: { project: projectOpt },
    async run(ctx) {
      const id = ctx.project();
      await ctx.list((query) => ctx.call('listLanes', { params: { id }, query: query as never }), laneLine);
    },
  },
  {
    path: ['lane', 'show'],
    summary: 'show a lane (key like A or ULID) with its tasks',
    args: [{ name: 'lane', required: true }],
    options: { project: projectOpt },
    async run(ctx) {
      const l = await ctx.call('getLane', { params: { id: ctx.project(), lane: ctx.arg('lane') as string } });
      ctx.print(l, () => [
        ...detail([
          ['lane', `${l.key}  ${l.name}`],
          [
            'status',
            l.status === 'open'
              ? l.paused
                ? `paused: ${l.paused.reason}${l.stuck ? ` (stuck: ${l.stuck})` : ''}`
                : 'open'
              : `closed: ${l.closed_reason ?? ''}`,
          ],
          ['owns', l.owned_paths.join(' ')],
          ['why', l.justification],
          ...(l.model ? ([['model', l.model]] as [string, string][]) : []),
          ...(l.node ? ([['node', l.node]] as [string, string][]) : []),
          ['progress', `${l.progress.done}/${l.progress.total} done`],
          ...(l.idle_reason ? ([['idle', l.idle_reason]] as [string, string][]) : []),
          ['version', String(l.version)],
        ]),
        ...l.tasks.map((t) => `  ${line(t.key, t.status, t.title)}`),
      ]);
    },
  },
  {
    path: ['lane', 'open'],
    summary:
      'open a lane: --task/--milestone/--label for its tasks, --path for owned globs, --why for the independence (needs parallel.max_lanes > 1)',
    args: [{ name: 'name', required: true }],
    options: {
      project: projectOpt,
      ...SET_OPTIONS,
      why: {
        type: 'string',
        value: '<text>',
        description: 'why the work is independent (no cross-lane deps, disjoint paths)',
      },
    },
    async run(ctx) {
      const why = ctx.str('why');
      if (!why) throw new UsageError('--why is required (the justification is recorded as a decision)', ctx.command);
      const paths = ctx.strs('path');
      if (paths.length === 0) throw new UsageError('give at least one --path glob the lane owns', ctx.command);
      const filter = filterOf(ctx);
      const tasks = ctx.strs('task');
      if (!filter && tasks.length === 0) throw new UsageError('give --task, --milestone or --label', ctx.command);
      const l = await ctx.call('openLane', {
        params: { id: ctx.project() },
        body: {
          name: ctx.arg('name') as string,
          owned_paths: paths,
          justification: why,
          ...(tasks.length ? { tasks } : {}),
          ...(filter ? { filter } : {}),
          ...(ctx.str('model') ? { model: ctx.str('model') } : {}),
          ...(ctx.str('node') ? { node: ctx.str('node') } : {}),
        },
      });
      ctx.print(l, () => [`opened ${laneLine(l)}`]);
    },
  },
  {
    path: ['lane', 'set'],
    summary: 'change an open lane (--task/--path replace the lists; --clear-filter drops the filter)',
    args: [{ name: 'lane', required: true }],
    write: true,
    options: {
      project: projectOpt,
      name: { type: 'string', value: '<name>', description: 'new name' },
      ...SET_OPTIONS,
      'clear-filter': { type: 'boolean', description: 'remove the milestone/label filter' },
    },
    async run(ctx) {
      const body: LanePatch = {};
      const name = ctx.str('name');
      if (name !== undefined) body.name = name;
      if (ctx.strs('task').length) body.tasks = ctx.strs('task');
      if (ctx.strs('path').length) body.owned_paths = ctx.strs('path');
      const filter = filterOf(ctx);
      if (filter && ctx.flag('clear-filter')) throw new UsageError('a filter or --clear-filter, not both', ctx.command);
      if (filter) body.filter = filter;
      if (ctx.flag('clear-filter')) body.filter = null;
      if (ctx.str('model') !== undefined) body.model = ctx.str('model')!;
      if (ctx.str('node') !== undefined) body.node = ctx.str('node')!;
      if (Object.keys(body).length === 0) throw new UsageError('nothing to change', ctx.command);
      const l = await ctx.call('updateLane', {
        params: { id: ctx.project(), lane: ctx.arg('lane') as string },
        body,
      });
      ctx.print(l, () => [laneLine(l)]);
    },
  },
  {
    path: ['lane', 'close'],
    summary: 'close a lane (its open tasks go back to the main stream)',
    args: [{ name: 'lane', required: true }],
    options: { project: projectOpt, message: { type: 'string', short: 'm', value: '<reason>', description: 'why' } },
    async run(ctx) {
      const reason = ctx.str('message');
      const l = await ctx.call('closeLane', {
        params: { id: ctx.project(), lane: ctx.arg('lane') as string },
        body: reason ? { reason } : {},
      });
      ctx.print(l, () => [`closed ${l.key}  ${l.name}`]);
    },
  },
];
