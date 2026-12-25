// Schedule commands (SPEC §17.38, API.md "Schedules"; task 104): cron-like recurring actions, per project (the
// default, `-p`/$VIBEM_PROJECT) or global (`--global`, owner only).
import type { Schedule, ScheduleAction, SchedulePatch } from '@vibem/shared';
import { UsageError, type Command, type OptionSpec } from '../command.js';
import type { Context } from '../context.js';
import { idOrName } from './by-name.js';
import { checkActionOptions } from './given-options.js';
import { detail, line } from '../output.js';

const KINDS = ['create_task', 'inbox', 'start_run', 'runbook', 'event', 'integration_smoke'] as const;

function actionText(a: ScheduleAction, runbooks: ReadonlyMap<string, string> = new Map()): string {
  switch (a.kind) {
    case 'create_task':
      return `create task "${a.title}"`;
    case 'inbox':
      return `inbox "${a.title}"`;
    case 'start_run':
      return `start ${a.mode ?? 'a'} run`;
    case 'event':
      return 'event only';
    case 'integration_smoke':
      return `live smoke ${a.providers?.join(', ') ?? 'of every provider'}`;
    case 'runbook': {
      const name = runbooks.get(a.runbook_id);
      return name ? `runbook "${name}"` : `runbook ${a.runbook_id}`;
    }
  }
}

const when = (iso: string | null) => (iso ? iso.replace('T', ' ').slice(0, 16) : '—');

const projectOpt: OptionSpec = {
  type: 'string',
  value: '<slug>',
  description: 'project (default $VIBEM_PROJECT)',
};

const ACTION_OPTIONS: Record<string, OptionSpec> = {
  do: { type: 'string', value: '<action>', description: KINDS.join('|') },
  title: { type: 'string', value: '<text>', description: 'create_task/inbox: title' },
  text: { type: 'string', value: '<text>', description: 'create_task: description; inbox: context' },
  priority: { type: 'string', value: '<0-3|urgent|high|medium|low>', description: 'create_task: priority' },
  mode: { type: 'string', value: '<mode>', description: 'start_run: dev|test|merge (default: the scheduler choice)' },
  runbook: {
    type: 'string',
    value: '<id>',
    description: "runbook: the runbook to run (its policy: ask first or run; 'vibem runbook ls')",
  },
  input: { type: 'string', multiple: true, value: '<name=value>', description: 'runbook: an input value (repeatable)' },
  provider: {
    type: 'string',
    multiple: true,
    value: '<id>',
    description: 'integration_smoke (global): a provider to check (repeatable; default all)',
  },
};

/** The options each action reads. */
const ACTION_TAKES: Record<(typeof KINDS)[number], readonly string[]> = {
  create_task: ['title', 'text', 'priority'],
  inbox: ['title', 'text'],
  start_run: ['mode'],
  runbook: ['runbook', 'input'],
  event: [],
  integration_smoke: ['provider'],
};

function action(ctx: Context, required: boolean): ScheduleAction | undefined {
  const kind = ctx.str('do');
  if (kind === undefined) {
    if (required) throw new UsageError(`--do is required (${KINDS.join(', ')})`, ctx.command);
    checkActionOptions(ctx, ACTION_TAKES);
    return undefined;
  }
  if (!(KINDS as readonly string[]).includes(kind)) {
    throw new UsageError(`--do must be one of ${KINDS.join(', ')}`, ctx.command);
  }
  checkActionOptions(ctx, ACTION_TAKES);
  const title = ctx.str('title');
  const text = ctx.str('text');
  switch (kind) {
    case 'create_task':
      if (!title) throw new UsageError('--do create_task needs --title', ctx.command);
      return {
        kind,
        title,
        ...(text !== undefined ? { description: text } : {}),
        ...(ctx.str('priority') !== undefined ? { priority: ctx.priority() } : {}),
      };
    case 'inbox':
      if (!title) throw new UsageError('--do inbox needs --title', ctx.command);
      return { kind, title, ...(text !== undefined ? { context: text } : {}) };
    case 'start_run': {
      const mode = ctx.str('mode');
      if (mode !== undefined && !['dev', 'test', 'merge'].includes(mode)) {
        throw new UsageError('--mode must be dev, test or merge', ctx.command);
      }
      return { kind, ...(mode ? { mode: mode as 'dev' } : {}) };
    }
    case 'runbook': {
      const runbook_id = ctx.str('runbook');
      if (!runbook_id) throw new UsageError('--do runbook needs --runbook <id>', ctx.command);
      const inputs: Record<string, string> = {};
      for (const r of ctx.strs('input')) {
        const eq = r.indexOf('=');
        if (eq <= 0) throw new UsageError(`--input: expected name=value, got ${r}`, ctx.command);
        inputs[r.slice(0, eq)] = r.slice(eq + 1);
      }
      return { kind, runbook_id, ...(Object.keys(inputs).length ? { inputs } : {}) };
    }
    case 'integration_smoke': {
      const providers = ctx.strs('provider');
      return { kind, ...(providers.length ? { providers } : {}) };
    }
    default:
      return { kind: 'event' };
  }
}

async function slugs(ctx: Context): Promise<(id: string | null) => string> {
  const projects = (await ctx.call('listProjects', { query: { limit: 500 } as never })) as {
    items: { id: string; slug: string }[];
  };
  const by = new Map(projects.items.map((p) => [p.id, p.slug]));
  return (id) => (id === null ? 'global' : (by.get(id) ?? id));
}

/** Names of the runbooks the schedules run (task 465); a runbook that is gone keeps its id. */
async function runbookNames(ctx: Context, schedules: readonly Schedule[], into: Map<string, string>): Promise<void> {
  const ids = new Set(
    schedules.flatMap((s) =>
      s.action.kind === 'runbook' && !into.has(s.action.runbook_id) ? [s.action.runbook_id] : [],
    ),
  );
  await Promise.all(
    [...ids].map(async (id) => {
      try {
        into.set(id, (await ctx.call('getRunbook', { params: { id } })).name);
      } catch {
        // deleted or not visible: the id is shown
      }
    }),
  );
}

const scheduleLine = (
  s: Schedule,
  slug: (id: string | null) => string,
  runbooks: ReadonlyMap<string, string>,
): string =>
  line(
    s.id,
    s.name,
    slug(s.project_id),
    s.cron,
    actionText(s.action, runbooks),
    s.enabled ? `next ${when(s.next_run_at)}` : 'disabled',
    s.last_status ? `last ${s.last_status}` : '',
  );

export const scheduleCommands: Command[] = [
  {
    path: ['schedule', 'ls'],
    summary: "list schedules (the project's with -p or $VIBEM_PROJECT, else all you may see)",
    list: true,
    options: { project: projectOpt },
    async run(ctx) {
      const slug = await slugs(ctx);
      const project = ctx.str('project') ?? ctx.settings.project;
      const runbooks = new Map<string, string>();
      await ctx.list(
        async (query) => {
          const page = await ctx.call('listSchedules', {
            query: { ...(query as object), ...(project ? { project } : {}) } as never,
          });
          if (!ctx.json) await runbookNames(ctx, page.items, runbooks);
          return page;
        },
        (s: Schedule) => scheduleLine(s, slug, runbooks),
      );
    },
  },
  {
    path: ['schedule', 'show'],
    summary: 'show a schedule with its next and last fire',
    args: [{ name: 'id', required: true }],
    async run(ctx) {
      const s = await ctx.call('getSchedule', { params: { id: await idOrName(ctx, 'schedule') } });
      const slug = await slugs(ctx);
      const runbooks = new Map<string, string>();
      if (!ctx.json) await runbookNames(ctx, [s], runbooks);
      ctx.print(s, () =>
        detail([
          ['id', s.id],
          ['name', s.name],
          ['project', slug(s.project_id)],
          ['cron', s.cron],
          ['action', actionText(s.action, runbooks)],
          ['enabled', s.enabled ? 'yes' : 'no'],
          ['next', when(s.next_run_at)],
          ['last', s.last_run_at ? `${when(s.last_run_at)} ${s.last_status ?? ''}`.trim() : 'never'],
          ...(s.last_error ? ([['error', s.last_error]] as [string, string][]) : []),
          ['created by', s.created_by],
          ['version', String(s.version)],
        ]),
      );
    },
  },
  {
    path: ['schedule', 'add'],
    summary:
      "add a schedule: --cron '<min hour day month weekday>' (owner's timezone; or @daily, @weekly…) --do <action>",
    args: [{ name: 'name', required: true }],
    write: 'unversioned',
    options: {
      project: projectOpt,
      global: {
        type: 'boolean',
        description: 'a global schedule (owner only; inbox, event or integration_smoke actions)',
      },
      cron: { type: 'string', value: '<expr>', description: "e.g. '0 3 * * *' (every night at 3), '@weekly'" },
      disabled: { type: 'boolean', description: 'create it disabled' },
      ...ACTION_OPTIONS,
    },
    async run(ctx) {
      const cron = ctx.str('cron');
      if (!cron) throw new UsageError("--cron is required (e.g. --cron '0 3 * * *')", ctx.command);
      const project = ctx.flag('global') ? undefined : ctx.project();
      const s = await ctx.call('createSchedule', {
        body: {
          name: ctx.arg('name') as string,
          cron,
          action: action(ctx, true)!,
          ...(project ? { project } : {}),
          ...(ctx.flag('disabled') ? { enabled: false } : {}),
        },
      });
      ctx.print(s, () => [`added ${s.id}  ${s.name}  next ${when(s.next_run_at)}`]);
    },
  },
  {
    path: ['schedule', 'set'],
    summary: 'change a schedule (--cron, --name, --enable/--disable, --do replaces the action)',
    args: [{ name: 'id', required: true }],
    write: true,
    options: {
      name: { type: 'string', value: '<name>', description: 'new name' },
      cron: { type: 'string', value: '<expr>', description: 'new cron expression' },
      enable: { type: 'boolean', description: 'enable it' },
      disable: { type: 'boolean', description: 'disable it' },
      ...ACTION_OPTIONS,
    },
    async run(ctx) {
      const body: SchedulePatch = {};
      if (ctx.flag('enable') && ctx.flag('disable')) {
        throw new UsageError('--enable or --disable, not both', ctx.command);
      }
      if (ctx.flag('enable')) body.enabled = true;
      if (ctx.flag('disable')) body.enabled = false;
      const name = ctx.str('name');
      if (name !== undefined) body.name = name;
      const cron = ctx.str('cron');
      if (cron !== undefined) body.cron = cron;
      const a = action(ctx, false);
      if (a) body.action = a;
      if (Object.keys(body).length === 0) throw new UsageError('nothing to change', ctx.command);
      const s = await ctx.call('patchSchedule', { params: { id: await idOrName(ctx, 'schedule') }, body });
      ctx.print(s, () => [`${s.name}: ${s.enabled ? `next ${when(s.next_run_at)}` : 'disabled'}`]);
    },
  },
  {
    path: ['schedule', 'rm'],
    summary: 'remove a schedule',
    args: [{ name: 'id', required: true }],
    write: true,
    async run(ctx) {
      const res = await ctx.call('deleteSchedule', { params: { id: await idOrName(ctx, 'schedule') } });
      ctx.print(res, () => [`removed ${ctx.arg('id') as string}`]);
    },
  },
  {
    path: ['schedule', 'run'],
    summary: 'fire a schedule now (its regular next fire stays)',
    args: [{ name: 'id', required: true }],
    async run(ctx) {
      const s = await ctx.call('runSchedule', { params: { id: await idOrName(ctx, 'schedule') } });
      ctx.print(s, () => [`${s.name}: ${s.last_status ?? 'fired'}${s.last_error ? ` — ${s.last_error}` : ''}`]);
    },
  },
];
