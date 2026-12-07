// Pipeline commands (SPEC §17.45, task VM-987): definitions are YAML files (`-f`, the controller's drafts; the master
// parses them, so the CLI bundle stays small), per project (the default, `-p`/$VIBEM_PROJECT) or global (`--global`,
// owner only). `test` is the dry-run; runs, logs and rerun come with the executor (VM-988).
import type { Pipeline, PipelineCreate, PipelinePatch, PipelinePlan } from '@vibem/shared';
import { UsageError, type Command, type OptionSpec } from '../command.js';
import type { Context } from '../context.js';
import { detail, line } from '../output.js';

const projectOpt: OptionSpec = {
  type: 'string',
  value: '<slug>',
  description: 'project (default $VIBEM_PROJECT)',
};

const fileOpt: OptionSpec = {
  type: 'string',
  short: 'f',
  value: '<file|->',
  description: 'the definition as YAML (or JSON); - reads stdin',
};

/** The definition file: JSON files are sent as fields, anything else as YAML text the master parses. */
async function definition(ctx: Context): Promise<{ yaml: string } | Record<string, unknown> | undefined> {
  const f = ctx.str('file');
  if (f === undefined) return undefined;
  const text = f === '-' ? await ctx.io.readStdin() : await ctx.io.readFile(f);
  if (f.endsWith('.json')) {
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch (err) {
      throw new UsageError(`${f}: not JSON (${err instanceof Error ? err.message : String(err)})`, ctx.command);
    }
  }
  return { yaml: text };
}

const scope = (ctx: Context): { project?: string } => {
  if (ctx.flag('global')) return {};
  const p = ctx.str('project') ?? ctx.settings.project;
  return p ? { project: p } : {};
};

const triggersText = (p: Pipeline) => p.triggers.map((t) => t.type).join(',') || 'none';

const pipelineLine = (p: Pipeline) =>
  line(
    p.id,
    p.name,
    `${p.steps.length} step${p.steps.length === 1 ? '' : 's'}`,
    triggersText(p),
    p.enabled ? '' : 'disabled',
    p.approval ? 'approval' : '',
  );

function planLines(plan: PipelinePlan): string[] {
  const mark = (s: string) => (s === 'ok' ? 'ok  ' : s === 'warn' ? 'warn' : 'FAIL');
  const out = [
    `${plan.pipeline} v${plan.version}: ${plan.ok ? 'would run' : 'would fail'}`,
    `trigger: ${plan.trigger.detail}`,
    ...(plan.approval ? ['approval: the owner approves each run first'] : []),
    ...plan.checks.map((c) => `  ${mark(c.status)} ${c.check}: ${c.detail}`),
  ];
  plan.steps.forEach((s, i) => {
    out.push(`${i + 1}. ${s.name} [${s.target}] ${s.summary}`);
    for (const c of s.checks) out.push(`     ${mark(c.status)} ${c.check}: ${c.detail}`);
  });
  if (plan.rollback_steps.length) {
    out.push('on rollback:');
    plan.rollback_steps.forEach((s) => out.push(`   ${s.name} [${s.target}] ${s.summary}`));
  }
  return out;
}

export const pipelineCommands: Command[] = [
  {
    path: ['pipeline', 'ls'],
    summary: "list pipelines (the project's with -p or $VIBEM_PROJECT, else all you may see)",
    list: true,
    options: { project: projectOpt },
    async run(ctx) {
      const project = ctx.str('project') ?? ctx.settings.project;
      await ctx.list(
        (query) =>
          ctx.call('listPipelines', { query: { ...(query as object), ...(project ? { project } : {}) } as never }),
        pipelineLine,
      );
    },
  },
  {
    path: ['pipeline', 'show'],
    summary: 'show a pipeline (name or id): triggers, rules and steps',
    args: [{ name: 'name', required: true }],
    options: { project: projectOpt, global: { type: 'boolean', description: 'a global pipeline' } },
    async run(ctx) {
      const p = await ctx.call('getPipeline', { params: { id: ctx.arg('name') as string }, query: scope(ctx) });
      ctx.print(p, () => [
        ...detail([
          ['id', p.id],
          ['name', p.name],
          ['description', p.description || '-'],
          ['enabled', p.enabled ? 'yes' : 'no'],
          ['approval', p.approval ? 'yes: the owner approves each run' : 'no'],
          ['runs may run', p.runs_may_run ? 'yes' : 'no'],
          ['triggers', triggersText(p)],
          ['vars', Object.keys(p.vars).join(', ') || '-'],
          ['secrets', p.secrets.map((s) => `${s.env}←${s.secret}`).join(', ') || '-'],
          ['version', String(p.version)],
          ['created by', p.created_by],
        ]),
        'steps:',
        ...p.steps.map(
          (s, i) => `  ${i + 1}. ${s.name} [${Object.keys(s.target)[0]}]${s.run ? `: ${s.run.split('\n')[0]}` : ''}`,
        ),
        ...(p.rollback_steps.length
          ? ['rollback:', ...p.rollback_steps.map((s) => `  ${s.name} [${Object.keys(s.target)[0]}]`)]
          : []),
      ]);
    },
  },
  {
    path: ['pipeline', 'add'],
    summary: 'add a pipeline from a definition file: vibem pipeline add -f deploy.yaml [-p <project>|--global]',
    write: true,
    options: {
      file: fileOpt,
      project: projectOpt,
      global: { type: 'boolean', description: 'a global pipeline (owner only)' },
      name: { type: 'string', value: '<name>', description: 'name (overrides the file’s)' },
    },
    async run(ctx) {
      const def = await definition(ctx);
      if (!def) throw new UsageError('-f <file> is required (the pipeline as YAML)', ctx.command);
      const project = ctx.flag('global') ? undefined : ctx.project();
      const name = ctx.str('name');
      const body = { ...def, ...(project ? { project } : {}), ...(name ? { name } : {}) } as PipelineCreate;
      const p = await ctx.call('createPipeline', { body });
      ctx.print(p, () => [
        `added ${p.id}  ${p.name}  ${p.steps.length} steps  (dry-run: vibem pipeline test ${p.name})`,
      ]);
    },
  },
  {
    path: ['pipeline', 'set'],
    summary:
      'change a pipeline: -f <file> (its keys replace the pipeline’s), --enable/--disable, --approval/--no-approval',
    args: [{ name: 'name', required: true }],
    write: true,
    options: {
      file: fileOpt,
      project: projectOpt,
      global: { type: 'boolean', description: 'a global pipeline' },
      enable: { type: 'boolean', description: 'enable it' },
      disable: { type: 'boolean', description: 'disable it' },
      approval: { type: 'boolean', description: 'the owner approves every run first' },
      'no-approval': { type: 'boolean', description: 'no approval (owner only once it was on)' },
      description: { type: 'string', value: '<text>', description: 'new description' },
    },
    async run(ctx) {
      for (const [a, b] of [
        ['enable', 'disable'],
        ['approval', 'no-approval'],
      ] as const) {
        if (ctx.flag(a) && ctx.flag(b)) throw new UsageError(`--${a} or --${b}, not both`, ctx.command);
      }
      const body: PipelinePatch = { ...((await definition(ctx)) ?? {}) };
      if (ctx.flag('enable')) body.enabled = true;
      if (ctx.flag('disable')) body.enabled = false;
      if (ctx.flag('approval')) body.approval = true;
      if (ctx.flag('no-approval')) body.approval = false;
      const description = ctx.str('description');
      if (description !== undefined) body.description = description;
      if (Object.keys(body).length === 0) throw new UsageError('nothing to change', ctx.command);
      const p = await ctx.call('patchPipeline', { params: { id: ctx.arg('name') as string }, query: scope(ctx), body });
      ctx.print(p, () => [`${p.name}: version ${p.version}${p.enabled ? '' : ', disabled'}`]);
    },
  },
  {
    path: ['pipeline', 'rm'],
    summary: 'remove a pipeline (its history stays)',
    args: [{ name: 'name', required: true }],
    options: { project: projectOpt, global: { type: 'boolean', description: 'a global pipeline' } },
    async run(ctx) {
      const res = await ctx.call('deletePipeline', { params: { id: ctx.arg('name') as string }, query: scope(ctx) });
      ctx.print(res, () => [`removed ${ctx.arg('name') as string}`]);
    },
  },
  {
    path: ['pipeline', 'test'],
    summary:
      'dry-run: resolve triggers, conditions, targets, secrets and placeholders; nothing runs, nothing is sent (exit 1: it would fail)',
    args: [{ name: 'name', required: true }],
    options: {
      project: projectOpt,
      global: { type: 'boolean', description: 'a global pipeline' },
      event: { type: 'string', value: '<seq>', description: 'match the triggers against this event (vibem activity)' },
      var: { type: 'string', multiple: true, value: '<name=value>', description: 'a variable (repeatable)' },
    },
    async run(ctx) {
      const vars: Record<string, string> = {};
      for (const v of ctx.strs('var')) {
        const eq = v.indexOf('=');
        if (eq <= 0) throw new UsageError(`--var: expected name=value, got ${v}`, ctx.command);
        vars[v.slice(0, eq)] = v.slice(eq + 1);
      }
      const plan = await ctx.call('testPipeline', {
        params: { id: ctx.arg('name') as string },
        query: scope(ctx),
        body: {
          ...(Object.keys(vars).length ? { vars } : {}),
          ...(ctx.str('event') !== undefined ? { event: ctx.int('event', { min: 1 }) } : {}),
        },
      });
      ctx.print(plan, () => planLines(plan));
      return plan.ok ? 0 : 1;
    },
  },
];
