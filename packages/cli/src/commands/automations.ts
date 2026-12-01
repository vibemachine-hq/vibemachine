// Automation commands (SPEC §17.11, API.md "Automations"; task 159): rules `when <events> [if …] then <action>`,
// global or per project, and their execution log. Owner only.
import type { Automation, AutomationAction, AutomationExecution, AutomationPatch } from '@vibem/shared';
import { UsageError, type Command, type OptionSpec } from '../command.js';
import type { Context } from '../context.js';
import { detail, line } from '../output.js';

const ACTIONS = ['create_task', 'inbox', 'start_run', 'webhook', 'script', 'deploy'] as const;
/** Built-in rule templates (VM-27; `AUTOMATION_TEMPLATES` in @vibem/shared, kept here so the CLI loads no zod). */
const AUTOMATION_TEMPLATES = ['deploy-dev'] as const;

function actionText(a: AutomationAction): string {
  switch (a.kind) {
    case 'create_task':
      return `create task "${a.title}"`;
    case 'inbox':
      return `inbox "${a.title}"`;
    case 'start_run':
      return `start ${a.mode ?? 'a'} run`;
    case 'webhook':
      return `webhook ${a.url}`;
    case 'script':
      return `script \`${a.command}\``;
    case 'deploy':
      return `deploy to ${a.environment}`;
  }
}

function whenText(a: Automation): string {
  const conds = Object.entries(a.when.if ?? {}).map(([k, v]) => `${k}=${Array.isArray(v) ? v.join('|') : String(v)}`);
  return `${a.when.events.join(',')}${conds.length ? ` if ${conds.join(' ')}` : ''}`;
}

const ruleLine = (a: Automation, slug: (id: string | null) => string): string =>
  line(a.id, a.name, slug(a.project_id), `${whenText(a)} → ${actionText(a.then)}`, a.enabled ? '' : 'disabled');

const RULE_OPTIONS: Record<string, OptionSpec> = {
  on: {
    type: 'string',
    multiple: true,
    value: '<event>',
    description: 'event type or prefix that triggers it, e.g. run.ended, task.updated (repeatable)',
  },
  if: {
    type: 'string',
    multiple: true,
    value: '<path=value>',
    description: 'condition on the event, e.g. data.run.mode=dev or data.to=done|review (repeatable, all must hold)',
  },
  do: { type: 'string', value: '<action>', description: `${ACTIONS.join('|')}` },
  title: { type: 'string', value: '<text>', description: 'create_task/inbox: title ({{data.…}} placeholders)' },
  text: { type: 'string', value: '<text>', description: 'create_task: description; inbox: context' },
  priority: { type: 'string', value: '<0-3>', description: 'create_task: priority' },
  urgency: { type: 'string', value: '<u>', description: 'inbox: low|normal|urgent' },
  mode: { type: 'string', value: '<mode>', description: 'start_run: dev|test|merge (default: the scheduler choice)' },
  url: { type: 'string', value: '<url>', description: 'webhook: http(s) URL' },
  secret: { type: 'string', value: '<NAME>', description: 'webhook: vault secret signing the body (HMAC-SHA256)' },
  command: {
    type: 'string',
    value: '<cmd>',
    description: 'script: shell command run in a fresh checkout on a node (verbatim, no placeholders)',
  },
  timeout: {
    type: 'string',
    value: '<min>',
    description: 'script: minutes before it is stopped (default 10, max 120)',
  },
  memory: { type: 'string', value: '<MB>', description: 'script: container memory limit (default 1024)' },
  env: { type: 'string', value: '<name>', description: 'deploy: environment of the project (e.g. dev)' },
  'max-per-hour': { type: 'string', value: '<n>', description: 'executions per rolling hour (default 20)' },
};

/** `--if path=value` → condition map; `a|b` = any of; true/false/null/numbers are typed. */
function conditions(ctx: Context): Record<string, unknown> | undefined {
  const raw = ctx.strs('if');
  if (raw.length === 0) return undefined;
  const scalar = (v: string): unknown =>
    v === 'true' ? true : v === 'false' ? false : v === 'null' ? null : /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v;
  const out: Record<string, unknown> = {};
  for (const r of raw) {
    const eq = r.indexOf('=');
    if (eq <= 0) throw new UsageError(`--if: expected path=value, got ${r}`, ctx.command);
    const values = r
      .slice(eq + 1)
      .split('|')
      .map(scalar);
    out[r.slice(0, eq)] = values.length === 1 ? values[0] : values;
  }
  return out;
}

function action(ctx: Context, required: boolean): AutomationAction | undefined {
  const kind = ctx.str('do');
  if (kind === undefined) {
    if (required) throw new UsageError(`--do is required (${ACTIONS.join(', ')})`, ctx.command);
    return undefined;
  }
  if (!(ACTIONS as readonly string[]).includes(kind)) {
    throw new UsageError(`--do must be one of ${ACTIONS.join(', ')}`, ctx.command);
  }
  const title = ctx.str('title');
  const text = ctx.str('text');
  switch (kind) {
    case 'create_task':
    case 'inbox': {
      if (!title) throw new UsageError(`--do ${kind} needs --title`, ctx.command);
      if (kind === 'create_task') {
        return {
          kind,
          title,
          ...(text !== undefined ? { description: text } : {}),
          ...(ctx.str('priority') !== undefined ? { priority: ctx.int('priority', { min: 0, max: 3 }) } : {}),
        };
      }
      const urgency = ctx.str('urgency');
      if (urgency !== undefined && !['low', 'normal', 'urgent'].includes(urgency)) {
        throw new UsageError('--urgency must be low, normal or urgent', ctx.command);
      }
      return {
        kind,
        title,
        ...(text !== undefined ? { context: text } : {}),
        ...(urgency ? { urgency: urgency as 'normal' } : {}),
      };
    }
    case 'start_run': {
      const mode = ctx.str('mode');
      if (mode !== undefined && !['dev', 'test', 'merge'].includes(mode)) {
        throw new UsageError('--mode must be dev, test or merge', ctx.command);
      }
      return { kind, ...(mode ? { mode: mode as 'dev' } : {}) };
    }
    case 'deploy': {
      const environment = ctx.str('env');
      if (!environment) throw new UsageError('--do deploy needs --env', ctx.command);
      return { kind, environment };
    }
    case 'script': {
      const command = ctx.str('command');
      if (!command?.trim()) throw new UsageError('--do script needs --command', ctx.command);
      return {
        kind,
        command,
        ...(ctx.str('timeout') !== undefined ? { timeout_minutes: ctx.int('timeout', { min: 1, max: 120 }) } : {}),
        ...(ctx.str('memory') !== undefined ? { memory_mb: ctx.int('memory', { min: 128, max: 16_384 }) } : {}),
      };
    }
    default: {
      const url = ctx.str('url');
      if (!url) throw new UsageError('--do webhook needs --url', ctx.command);
      const secret = ctx.str('secret');
      return { kind: 'webhook', url, ...(secret ? { secret } : {}) };
    }
  }
}

async function slugs(ctx: Context): Promise<(id: string | null) => string> {
  const projects = (await ctx.call('listProjects', { query: { limit: 500 } as never })) as {
    items: { id: string; slug: string }[];
  };
  const by = new Map(projects.items.map((p) => [p.id, p.slug]));
  return (id) => (id === null ? 'global' : (by.get(id) ?? id));
}

const executionLine = (e: AutomationExecution): string =>
  line(
    e.started_at.replace('T', ' ').slice(0, 19),
    e.status,
    `${e.event_type} #${e.event_seq}`,
    e.error ??
      (e.result
        ? Object.entries(e.result)
            .map(([k, v]) => `${k}=${String(v)}`)
            .join(' ')
        : ''),
  );

export const automationCommands: Command[] = [
  {
    path: ['automation', 'ls'],
    summary: 'list automation rules (global and per project)',
    list: true,
    async run(ctx) {
      const slug = await slugs(ctx);
      await ctx.list(
        (query) => ctx.call('listAutomations', { query: query as never }),
        (a: Automation) => ruleLine(a, slug),
      );
    },
  },
  {
    path: ['automation', 'show'],
    summary: 'show an automation rule',
    args: [{ name: 'id', required: true }],
    async run(ctx) {
      const a = await ctx.call('getAutomation', { params: { id: ctx.arg('id') as string } });
      const slug = await slugs(ctx);
      ctx.print(a, () =>
        detail([
          ['id', a.id],
          ['name', a.name],
          ['project', slug(a.project_id)],
          ['enabled', a.enabled ? 'yes' : 'no'],
          ['when', whenText(a)],
          ['then', actionText(a.then)],
          ['max per hour', String(a.max_per_hour)],
          ['version', String(a.version)],
        ]),
      );
    },
  },
  {
    path: ['automation', 'add'],
    summary:
      'add a rule: --on <event> [--if path=value] --do <action> [action options], or --template deploy-dev [--env dev]',
    args: [{ name: 'name', required: false }],
    write: true,
    options: {
      project: { type: 'string', value: '<slug>', description: 'project (default: a global rule)' },
      disabled: { type: 'boolean', description: 'create it disabled' },
      template: {
        type: 'string',
        value: '<template>',
        description: `a built-in rule: ${AUTOMATION_TEMPLATES.join('|')} (deploy-dev: deploy --env after every merge)`,
      },
      env: { type: 'string', value: '<environment>', description: 'deploy-dev: the environment (default dev)' },
      ...RULE_OPTIONS,
    },
    async run(ctx) {
      const template = ctx.str('template');
      const name = ctx.arg('name') as string | undefined;
      if (template !== undefined) {
        if (!(AUTOMATION_TEMPLATES as readonly string[]).includes(template)) {
          throw new UsageError(`--template must be one of ${AUTOMATION_TEMPLATES.join('|')}`, ctx.command);
        }
        if (ctx.strs('on').length || ctx.str('do') !== undefined) {
          throw new UsageError('--template sets the trigger and the action: no --on/--do with it', ctx.command);
        }
        const env = ctx.str('env');
        const a = await ctx.call('createAutomationFromTemplate', {
          body: {
            template: template as (typeof AUTOMATION_TEMPLATES)[number],
            project: ctx.project(),
            ...(env ? { environment: env } : {}),
            ...(name ? { name } : {}),
            ...(ctx.flag('disabled') ? { enabled: false } : {}),
          },
        });
        ctx.print(a, () => [`added ${a.id}  ${a.name}  (${whenText(a)} → ${actionText(a.then)})`]);
        return;
      }
      if (!name) throw new UsageError('<name> is required (or use --template)', ctx.command);
      const events = ctx.strs('on');
      if (events.length === 0) throw new UsageError('--on is required (e.g. --on run.ended)', ctx.command);
      const cond = conditions(ctx);
      const project = ctx.str('project');
      const a = await ctx.call('createAutomation', {
        body: {
          name,
          ...(project ? { project } : {}),
          ...(ctx.flag('disabled') ? { enabled: false } : {}),
          when: { events, ...(cond ? { if: cond as never } : {}) },
          then: action(ctx, true)!,
          ...(ctx.str('max-per-hour') !== undefined
            ? { max_per_hour: ctx.int('max-per-hour', { min: 1, max: 1000 }) }
            : {}),
        },
      });
      ctx.print(a, () => [`added ${a.id}  ${a.name}`]);
    },
  },
  {
    path: ['automation', 'set'],
    summary: 'change a rule (--on/--if replace the trigger, --do replaces the action)',
    args: [{ name: 'id', required: true }],
    write: true,
    options: {
      name: { type: 'string', value: '<name>', description: 'new name' },
      enable: { type: 'boolean', description: 'enable it' },
      disable: { type: 'boolean', description: 'disable it' },
      ...RULE_OPTIONS,
    },
    async run(ctx) {
      const body: AutomationPatch = {};
      if (ctx.flag('enable') && ctx.flag('disable'))
        throw new UsageError('--enable or --disable, not both', ctx.command);
      if (ctx.flag('enable')) body.enabled = true;
      if (ctx.flag('disable')) body.enabled = false;
      const name = ctx.str('name');
      if (name !== undefined) body.name = name;
      const events = ctx.strs('on');
      const cond = conditions(ctx);
      if (cond && events.length === 0)
        throw new UsageError('--if needs --on (the trigger is replaced whole)', ctx.command);
      if (events.length) body.when = { events, ...(cond ? { if: cond as never } : {}) };
      const then = action(ctx, false);
      if (then) body.then = then;
      if (ctx.str('max-per-hour') !== undefined) body.max_per_hour = ctx.int('max-per-hour', { min: 1, max: 1000 });
      if (Object.keys(body).length === 0) throw new UsageError('nothing to change', ctx.command);
      const a = await ctx.call('patchAutomation', { params: { id: ctx.arg('id') as string }, body });
      ctx.print(a, () => [`${a.name}: version ${a.version}${a.enabled ? '' : ' (disabled)'}`]);
    },
  },
  {
    path: ['automation', 'rm'],
    summary: 'remove a rule and its execution log',
    args: [{ name: 'id', required: true }],
    async run(ctx) {
      const res = await ctx.call('deleteAutomation', { params: { id: ctx.arg('id') as string } });
      ctx.print(res, () => [`removed ${ctx.arg('id') as string}`]);
    },
  },
  {
    path: ['automation', 'log'],
    summary: 'execution log of a rule, newest first',
    args: [{ name: 'id', required: true }],
    list: true,
    async run(ctx) {
      const id = ctx.arg('id') as string;
      await ctx.list(
        (query) => ctx.call('listAutomationExecutions', { params: { id }, query: query as never }),
        executionLine,
      );
    },
  },
];
