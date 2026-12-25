// Lane commands (SPEC §17.35, API.md "Lanes"; task 474): parallel lanes of a project — task set, owned path globs and
// the justification of their independence. Opening one needs `workflow.max_dev_runs` > 1 (owner-set).
import type { LaneOrderPolicy, LanePatch, LaneView } from '@vibem/shared';
import { UsageError, type Command, type OptionSpec } from '../command.js';
import type { Context } from '../context.js';
import { detail, line } from '../output.js';
import { applyRunProfileEdit, runProfileEdit, runProfileOptions, runProfileText } from './run-profile.js';

const projectOpt: OptionSpec = { type: 'string', value: '<slug>', description: 'project (default $VIBEM_PROJECT)' };

/** Finished tasks the master skipped instead of failing the call (VM-810). */
const skippedLines = (l: LaneView) =>
  (l.skipped ?? []).map((x) => `skipped ${x.task}: already ${x.status} (finished tasks do not join a lane)`);
const laneLine = (l: LaneView) =>
  line(
    l.key,
    l.name,
    (l.status === 'open' ? (l.paused ? (l.stuck ? 'paused (stuck)' : 'paused') : 'open') : 'closed') +
      (l.ordered ? ' ordered' : ''),
    `${l.progress.done}/${l.progress.total} done`,
    l.owned_paths.join(' '),
  );

function filterOf(ctx: Context): { milestone?: string; labels?: string[] } | undefined {
  const milestone = ctx.str('milestone');
  const labels = ctx.strs('label');
  if (milestone === undefined && labels.length === 0) return undefined;
  return { ...(milestone !== undefined ? { milestone } : {}), ...(labels.length ? { labels } : {}) };
}

/** How an ordered lane runs (VM-863): `stop` waits on a held first task, `skip` takes the next one. */
function policyOf(ctx: Context): LaneOrderPolicy | undefined {
  const policy = ctx.str('policy');
  if (policy === undefined) return undefined;
  if (policy !== 'stop' && policy !== 'skip') throw new UsageError('--policy is stop or skip', ctx.command);
  return policy;
}

const ORDER_OPTIONS: Record<string, OptionSpec> = {
  ordered: {
    type: 'boolean',
    description: 'strict order: runs take the first unfinished task of the --task list (in the order given)',
  },
  policy: {
    type: 'string',
    value: '<stop|skip>',
    description: 'ordered lanes: when the first unfinished task is blocked/waiting, stop (wait, default) or skip it',
  },
  'wait-for-merge': {
    type: 'boolean',
    description: 'ordered lanes: a task in review holds the next one until its branch is merged',
  },
};

const SET_OPTIONS: Record<string, OptionSpec> = {
  task: { type: 'string', multiple: true, value: '<key>', description: 'a task of the lane (repeatable, in order)' },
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
  // VM-1910: --account, --run-model (--model is the lane's preferred model above), --effort, --allow-fallback.
  ...runProfileOptions('run-model', "the lane's tasks (a task's own profile replaces it)"),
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
          ...(l.ordered
            ? ([
                [
                  'order',
                  `strict, policy ${l.order_policy}${l.wait_for_merge ? ', waits for merges' : ''} (tasks below in order)`,
                ],
              ] as [string, string][])
            : []),
          ['why', l.justification],
          ...(l.model ? ([['model', l.model]] as [string, string][]) : []),
          ...(l.node ? ([['node', l.node]] as [string, string][]) : []),
          ...(l.run_profile ? ([['run profile', runProfileText(l.run_profile)]] as [string, string][]) : []),
          ['progress', `${l.progress.done}/${l.progress.total} done`],
          ...(l.idle_reason ? ([['idle', l.idle_reason]] as [string, string][]) : []),
          ['version', String(l.version)],
        ]),
        ...l.tasks.map((t, i) => `  ${l.ordered ? `${i + 1}. ` : ''}${line(t.key, t.status, t.title)}`),
      ]);
    },
  },
  {
    path: ['lane', 'open'],
    summary:
      'open a lane: --task/--milestone/--label for its tasks, --path for owned globs, --why for the independence (needs workflow.max_dev_runs > 1)',
    args: [{ name: 'name', required: true }],
    options: {
      project: projectOpt,
      ...SET_OPTIONS,
      ...ORDER_OPTIONS,
      why: {
        type: 'string',
        value: '<text>',
        description: 'why the work is independent (no cross-lane deps, disjoint paths)',
      },
    },
    async run(ctx) {
      const why = ctx.str('why');
      if (!why) throw new UsageError('--why is required (the justification is kept in the lane history)', ctx.command);
      const paths = ctx.strs('path');
      if (paths.length === 0) throw new UsageError('give at least one --path glob the lane owns', ctx.command);
      const filter = filterOf(ctx);
      const tasks = ctx.strs('task');
      if (!filter && tasks.length === 0) throw new UsageError('give --task, --milestone or --label', ctx.command);
      const policy = policyOf(ctx);
      const profileEdit = runProfileEdit(ctx, 'run-model');
      const profile = profileEdit ? applyRunProfileEdit(null, profileEdit) : null;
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
          ...(ctx.flag('ordered') ? { ordered: true } : {}),
          ...(policy ? { order_policy: policy } : {}),
          ...(ctx.flag('wait-for-merge') ? { wait_for_merge: true } : {}),
          ...(profile ? { run_profile: profile } : {}),
        },
      });
      ctx.print(l, () => [`opened ${laneLine(l)}`, ...skippedLines(l)]);
    },
  },
  {
    path: ['lane', 'set'],
    summary:
      'change an open lane (--task/--path replace the lists; --add-task/--remove-task/--move edit the task order; --clear-filter drops the filter)',
    args: [{ name: 'lane', required: true }],
    misuse: ([task, lane]) =>
      task && lane && /^[A-Z][A-Z0-9]*-\d+$/.test(task)
        ? `a task joins a lane with: vibem lane set ${lane} --add-task ${task}`
        : undefined,
    write: true,
    options: {
      project: projectOpt,
      name: { type: 'string', value: '<name>', description: 'new name' },
      why: { type: 'string', value: '<text>', description: 'new justification (kept in the lane history)' },
      ...SET_OPTIONS,
      'clear-filter': { type: 'boolean', description: 'remove the milestone/label filter' },
      ...ORDER_OPTIONS,
      unordered: { type: 'boolean', description: 'drop the strict order: priority decides again' },
      'no-wait-for-merge': { type: 'boolean', description: 'ordered lanes: review no longer holds the next task' },
      'add-task': {
        type: 'string',
        multiple: true,
        value: '<key>',
        description: 'insert a task (repeatable) at --before/--after <key>, else at the end',
      },
      'remove-task': { type: 'string', multiple: true, value: '<key>', description: 'remove a task from the list' },
      move: { type: 'string', value: '<key>', description: 'move a task of the list to --before/--after <key>' },
      before: { type: 'string', value: '<key>', description: 'position for --add-task/--move' },
      after: { type: 'string', value: '<key>', description: 'position for --add-task/--move' },
    },
    async run(ctx) {
      const body: LanePatch = {};
      const name = ctx.str('name');
      if (name !== undefined) body.name = name;
      if (ctx.str('why') !== undefined) body.justification = ctx.str('why')!;
      if (ctx.strs('task').length) body.tasks = ctx.strs('task');
      if (ctx.strs('path').length) body.owned_paths = ctx.strs('path');
      const filter = filterOf(ctx);
      if (filter && ctx.flag('clear-filter')) throw new UsageError('a filter or --clear-filter, not both', ctx.command);
      if (filter) body.filter = filter;
      if (ctx.flag('clear-filter')) body.filter = null;
      if (ctx.str('model') !== undefined) body.model = ctx.str('model')!;
      if (ctx.str('node') !== undefined) body.node = ctx.str('node')!;
      if (ctx.flag('ordered') && ctx.flag('unordered')) throw new UsageError('--ordered or --unordered', ctx.command);
      if (ctx.flag('ordered')) body.ordered = true;
      if (ctx.flag('unordered')) body.ordered = false;
      const policy = policyOf(ctx);
      if (policy) body.order_policy = policy;
      if (ctx.flag('wait-for-merge') && ctx.flag('no-wait-for-merge')) {
        throw new UsageError('--wait-for-merge or --no-wait-for-merge', ctx.command);
      }
      if (ctx.flag('wait-for-merge')) body.wait_for_merge = true;
      if (ctx.flag('no-wait-for-merge')) body.wait_for_merge = false;
      const before = ctx.str('before');
      const after = ctx.str('after');
      if (before !== undefined && after !== undefined) throw new UsageError('--before or --after', ctx.command);
      const position = { ...(before !== undefined ? { before } : {}), ...(after !== undefined ? { after } : {}) };
      const move = ctx.str('move');
      const add = ctx.strs('add-task');
      if (move !== undefined && add.length > 0) throw new UsageError('--move or --add-task, not both', ctx.command);
      if ((before !== undefined || after !== undefined) && move === undefined && add.length === 0) {
        throw new UsageError('--before/--after go with --add-task or --move', ctx.command);
      }
      if (move !== undefined) {
        if (before === undefined && after === undefined)
          throw new UsageError('--move needs --before or --after', ctx.command);
        body.move = { task: move, ...position };
      }
      if (add.length) body.add_tasks = { tasks: add, ...position };
      if (ctx.strs('remove-task').length) body.remove_tasks = ctx.strs('remove-task');
      // The profile is replaced as a whole (VM-1910): the given flags edit the stored one.
      const profileEdit = runProfileEdit(ctx, 'run-model');
      if (profileEdit) {
        const current = await ctx.call('getLane', { params: { id: ctx.project(), lane: ctx.arg('lane') as string } });
        body.run_profile = applyRunProfileEdit(current.run_profile, profileEdit);
      }
      if (Object.keys(body).length === 0) throw new UsageError('nothing to change', ctx.command);
      const l = await ctx.call('updateLane', {
        params: { id: ctx.project(), lane: ctx.arg('lane') as string },
        body,
      });
      ctx.print(l, () => [laneLine(l), ...skippedLines(l)]);
    },
  },
  {
    path: ['lane', 'close'],
    summary: 'close a lane (its open tasks go back to the main stream)',
    args: [{ name: 'lane', required: true }],
    write: true,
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
