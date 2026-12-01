// Environments and deployments (SPEC §17.12, API.md "Environments"; task 160).
import type { DeployAction, Deployment, Environment, EnvironmentCreate, EnvironmentPatch } from '@vibem/shared';
import { UsageError, type Command, type OptionSpec } from '../command.js';
import type { Context } from '../context.js';
import { detail, line } from '../output.js';
import { renamedFrom } from './by-name.js';
import { projectOpt } from './inbox.js';

const ENV_OPTIONS: Record<string, OptionSpec> = {
  project: projectOpt,
  command: { type: 'string', value: '<cmd>', description: 'deploy command, run in a fresh checkout on a node' },
  url: { type: 'string', value: '<url>', description: 'where the deployed app is reached ("" clears it)' },
  health: { type: 'string', value: '<url>', description: 'health check URL, polled after the deploy ("" clears it)' },
  'expect-status': { type: 'string', value: '<code>', description: 'health check: expected HTTP status (200)' },
  gate: { type: 'string', value: '<gate>', description: 'none | approval (each deploy waits for your approval)' },
  timeout: { type: 'string', value: '<min>', description: 'deploy command timeout in minutes (default 15)' },
  memory: { type: 'string', value: '<MB>', description: 'deploy container memory limit (default 1024)' },
  target: {
    type: 'string',
    value: '<name>',
    description: 'node deploy target: runs on a node that declares it, with its scoped Docker ("" clears it)',
  },
};

const envLine = (e: Environment): string =>
  line(
    e.id,
    e.name,
    e.gate === 'approval' ? 'gated' : '',
    e.deploy.target ? `target ${e.deploy.target}` : '',
    e.url ?? '',
    e.deploy.command,
  );

const deploymentLine = (d: Deployment): string =>
  line(
    d.id,
    d.environment,
    d.status,
    d.created_at.replace('T', ' ').slice(0, 19),
    d.triggered_by,
    Object.entries(d.commits)
      .map(([repo, sha]) => `${repo}@${sha.slice(0, 8)}`)
      .join(' ') ||
      (d.error ?? ''),
  );

async function envByName(ctx: Context, name: string): Promise<Environment> {
  const page = (await ctx.call('listEnvironments', {
    params: { id: ctx.project() },
    query: { limit: 200 } as never,
  })) as { items: Environment[] };
  let env = page.items.find((e) => e.name === name || e.id === name);
  if (!env) {
    const id = await renamedFrom(ctx, ctx.project(), 'environment', name);
    env = page.items.find((e) => e.id === id);
    if (env) ctx.renamedHint('environment', name, env.name);
  }
  if (!env) throw new UsageError(`no environment ${name} in ${ctx.project()}`, ctx.command);
  return env;
}

function fields(ctx: Context, create: boolean, current?: DeployAction): EnvironmentPatch {
  const out: EnvironmentPatch = {};
  const rename = create ? undefined : ctx.str('name');
  if (rename !== undefined) out.name = rename;
  const url = ctx.str('url');
  if (url !== undefined) out.url = url === '' ? null : url;
  const gate = ctx.str('gate');
  if (gate !== undefined) {
    if (gate !== 'none' && gate !== 'approval') throw new UsageError('--gate must be none or approval', ctx.command);
    out.gate = gate;
  }
  const health = ctx.str('health');
  if (health !== undefined) {
    out.health =
      health === ''
        ? null
        : {
            url: health,
            ...(ctx.str('expect-status') !== undefined
              ? { expect_status: ctx.int('expect-status', { min: 100, max: 599 }) }
              : {}),
          };
  }
  // Deploy fields (`set` keeps what is not given: VM-231 lets `--target` change alone).
  const command = ctx.str('command');
  const target = ctx.str('target');
  const timeout = ctx.str('timeout');
  const memory = ctx.str('memory');
  if ([command, target, timeout, memory].some((v) => v !== undefined)) {
    const cmd = command ?? current?.command;
    if (!cmd?.trim()) throw new UsageError('--command is required', ctx.command);
    const base: Partial<DeployAction> = command === undefined ? { ...current } : {};
    if (target !== undefined) delete base.target;
    out.deploy = {
      ...base,
      kind: 'script',
      command: cmd,
      ...(timeout !== undefined ? { timeout_minutes: ctx.int('timeout', { min: 1, max: 120 }) } : {}),
      ...(memory !== undefined ? { memory_mb: ctx.int('memory', { min: 128, max: 16_384 }) } : {}),
      ...(target ? { target } : {}),
    };
  } else if (create) {
    throw new UsageError('--command is required', ctx.command);
  }
  return out;
}

export const environmentCommands: Command[] = [
  {
    path: ['env', 'ls'],
    options: { project: projectOpt },
    summary: "list the project's deploy environments",
    list: true,
    async run(ctx) {
      await ctx.list(
        (query) => ctx.call('listEnvironments', { params: { id: ctx.project() }, query: query as never }),
        (e: Environment) => envLine(e),
      );
    },
  },
  {
    path: ['env', 'show'],
    options: { project: projectOpt },
    summary: 'show an environment and its last deployment',
    args: [{ name: 'name', required: true }],
    async run(ctx) {
      const e = await envByName(ctx, ctx.arg('name') as string);
      const page = (await ctx.call('listDeployments', {
        params: { id: ctx.project() },
        query: { limit: 50 } as never,
      })) as { items: Deployment[] };
      const last = page.items.find((d) => d.environment_id === e.id);
      ctx.print(e, () =>
        detail([
          ['id', e.id],
          ['name', e.name],
          ['url', e.url ?? '—'],
          ['gate', e.gate],
          ['deploy', `${e.deploy.command} (timeout ${e.deploy.timeout_minutes ?? 15} min)`],
          ['target', e.deploy.target ?? '— (any node, no Docker)'],
          ['health', e.health ? `${e.health.url} → ${e.health.expect_status ?? 200}` : '—'],
          ['last deployment', last ? `${last.status} ${last.created_at.slice(0, 19).replace('T', ' ')}` : '—'],
          ['version', String(e.version)],
        ]),
      );
    },
  },
  {
    path: ['env', 'add'],
    summary: 'add an environment: --command <deploy command> [--target] [--url] [--health] [--gate approval]',
    args: [{ name: 'name', required: true }],
    write: true,
    options: ENV_OPTIONS,
    async run(ctx) {
      const body = { name: ctx.arg('name') as string, ...fields(ctx, true) } as EnvironmentCreate;
      const e = await ctx.call('createEnvironment', { params: { id: ctx.project() }, body });
      ctx.print(e, () => [`added environment ${e.name} (${e.id})`]);
    },
  },
  {
    path: ['env', 'set'],
    summary: 'change an environment',
    args: [{ name: 'name', required: true }],
    write: true,
    options: {
      name: { type: 'string', value: '<new>', description: 'rename (deploy rules and schedules follow)' },
      ...ENV_OPTIONS,
    },
    async run(ctx) {
      const env = await envByName(ctx, ctx.arg('name') as string);
      const body = fields(ctx, false, env.deploy);
      if (Object.keys(body).length === 0) throw new UsageError('nothing to change', ctx.command);
      const e = await ctx.call('patchEnvironment', { params: { id: env.id }, body });
      ctx.print(e, () => [`${e.name}: version ${e.version}`]);
    },
  },
  {
    path: ['env', 'rm'],
    options: { project: projectOpt },
    summary: 'remove an environment and its deployment history',
    args: [{ name: 'name', required: true }],
    write: true,
    async run(ctx) {
      const env = await envByName(ctx, ctx.arg('name') as string);
      const r = await ctx.call('deleteEnvironment', { params: { id: env.id } });
      ctx.print(r, () => [`removed ${env.name}`]);
    },
  },
  {
    path: ['deploy'],
    options: { project: projectOpt },
    summary: 'deploy the project to an environment (a gated one waits for your approval in the inbox)',
    args: [{ name: 'env', required: true }],
    write: true,
    async run(ctx) {
      const env = await envByName(ctx, ctx.arg('env') as string);
      const d = await ctx.call('deployEnvironment', { params: { id: env.id } });
      ctx.print(d, () => [
        d.status === 'pending_approval'
          ? `deployment ${d.id} waits for approval (inbox item ${d.inbox_item_id ?? '?'})`
          : `deployment ${d.id} queued (job ${d.job_id ?? '?'}; \`vibem job logs ${d.job_id ?? '<id>'}\`)`,
      ]);
    },
  },
  {
    path: ['deployment', 'ls'],
    options: { project: projectOpt },
    summary: "list the project's deployments, newest first",
    list: true,
    async run(ctx) {
      await ctx.list(
        (query) => ctx.call('listDeployments', { params: { id: ctx.project() }, query: query as never }),
        (d: Deployment) => deploymentLine(d),
      );
    },
  },
];
