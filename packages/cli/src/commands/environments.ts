// Environments and deployments (SPEC §17.12, API.md "Environments"; task 160).
import type {
  DeployAction,
  Deployment,
  DeploySource,
  DeploymentSource,
  Environment,
  EnvironmentCreate,
  EnvironmentPatch,
} from '@vibem/shared';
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
  'check-http': {
    type: 'string',
    multiple: true,
    value: '<url>',
    description: 'health check the deploying node runs: GET <url> (e.g. http://127.0.0.1:3100/…; repeatable)',
  },
  'check-command': {
    type: 'string',
    multiple: true,
    value: '<cmd>',
    description: 'health check the node runs in a container like the deploy (exit 0 passes; repeatable)',
  },
  'no-checks': { type: 'boolean', description: 'remove the node health checks' },
  var: {
    type: 'string',
    multiple: true,
    value: '<NAME=value>',
    description: 'a variable of the deploy container (repeatable; set: adds or changes)',
  },
  'unset-var': { type: 'string', multiple: true, value: '<NAME>', description: 'remove a variable (set)' },
  gate: { type: 'string', value: '<gate>', description: 'none | approval (each deploy waits for your approval)' },
  'runs-may-deploy': {
    type: 'string',
    value: '<on|off|default>',
    description: 'runs may deploy it themselves (vibem deploy --wait); default: on for gate none, off for approval',
  },
  timeout: { type: 'string', value: '<min>', description: 'deploy command timeout in minutes (default 15)' },
  memory: { type: 'string', value: '<MB>', description: 'deploy container memory limit (default 1024)' },
  target: {
    type: 'string',
    value: '<name>',
    description: 'node deploy target: runs on a node that declares it, with its scoped Docker ("" clears it)',
  },
};

/** `runsMayDeploy` of @vibem/shared (VM-260), kept here: the CLI bundle imports no zod-bearing module. */
const runsMayDeploy = (e: Pick<Environment, 'gate' | 'runs_may_deploy'>): boolean =>
  e.runs_may_deploy ?? e.gate !== 'approval';

const envLine = (e: Environment): string =>
  line(
    e.id,
    e.name,
    e.gate === 'approval' ? 'gated' : '',
    e.deploy.target ? `target ${e.deploy.target}` : '',
    e.url ?? '',
    e.deploy.command,
  );

/**
 * A deployment's source in one word (VM-255): `heads`, `branch:x`, `tag:x`, `commit`, `redeploy:<id>`; a rollback
 * (VM-256) `rollback:<id>`.
 */
export function sourceLabel(source: DeploymentSource | null, rollbackOf?: string | null): string {
  if (!source) return 'heads';
  if ('external' in source) return `external${source.external.artifact ? `:${source.external.artifact}` : ''}`;
  if ('deployment' in source && rollbackOf) return `rollback:${source.deployment}`;
  if ('branch' in source) return `branch:${source.branch}`;
  if ('tag' in source) return `tag:${source.tag}`;
  if ('commit' in source) return 'commit';
  return `redeploy:${source.deployment}`;
}

const deploymentLine = (d: Deployment): string =>
  line(
    d.id,
    d.environment,
    d.status,
    d.created_at.replace('T', ' ').slice(0, 19),
    d.triggered_by,
    sourceLabel(d.source ?? null, d.rollback_of),
    // Health results (VM-258): `health 2/2` or `health 1/2 ✗`.
    d.health?.length
      ? `health ${d.health.filter((h) => h.ok).length}/${d.health.length}${d.health.every((h) => h.ok) ? '' : ' ✗'}`
      : '',
    Object.entries(d.commits)
      .map(([repo, sha]) => `${repo}@${sha.slice(0, 8)}`)
      .join(' ') ||
      (d.error ?? ''),
  );

const DEPLOY_POLL_MS = 3000;
const DONE: Deployment['status'][] = ['succeeded', 'failed', 'rejected'];

/** The result of a finished (or still running) deployment for `vibem deploy --wait` (VM-260). */
export function deploymentReport(d: Deployment, env: Pick<Environment, 'url'>): string[] {
  const out = [`deployment ${d.id} ${d.status} (${d.environment}, ${sourceLabel(d.source ?? null, d.rollback_of)})`];
  if (env.url) out.push(`url: ${env.url}`);
  const commits = Object.entries(d.commits).map(([repo, sha]) => `${repo}@${sha.slice(0, 12)}`);
  if (commits.length) out.push(`commits: ${commits.join(' ')}`);
  if (d.health.length) {
    out.push(`health ${d.health.filter((h) => h.ok).length}/${d.health.length}:`);
    for (const h of d.health) {
      out.push(`  ${h.ok ? '✓' : '✗'} ${h.by} ${h.kind} ${h.target} — ${h.detail} (${h.duration_ms} ms)`);
    }
  } else if (d.status === 'succeeded') {
    out.push('health: no checks configured');
  }
  if (d.error) out.push(`error: ${d.error}`);
  if (d.job_id && d.status !== 'succeeded') out.push(`logs: vibem job logs ${d.job_id}`);
  return out;
}

/**
 * Polls a deployment until it ends (VM-260): progress on stderr (approval, running), the result on stdout (`--json`:
 * the deployment). 0 when it succeeded; 1 when it failed, was rejected or is still going at the timeout.
 */
async function waitForDeployment(ctx: Context, env: Environment, first: Deployment): Promise<number> {
  const sleep = ctx.io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = ctx.io.now ?? Date.now;
  const health = env.health;
  const budgetS =
    (env.deploy.timeout_minutes ?? 15) * 60 +
    (health?.url ? (health.timeout_seconds ?? 60) : 0) +
    300 +
    (first.status === 'pending_approval' ? 3600 : 0);
  const deadline = now() + (ctx.int('wait-timeout', { min: 1, max: 86_400 }) ?? budgetS) * 1000;
  let d = first;
  let said = '';
  for (;;) {
    if (d.status !== said) {
      said = d.status;
      if (d.status === 'pending_approval') {
        ctx.io.err(`waiting for the owner to approve deployment ${d.id} (inbox item ${d.inbox_item_id ?? '?'})…`);
      } else if (d.status === 'queued' || d.status === 'running') {
        ctx.io.err(`deployment ${d.id} ${d.status}${d.job_id ? ` (job ${d.job_id})` : ''}…`);
      }
    }
    if (DONE.includes(d.status)) break;
    if (now() >= deadline) {
      ctx.io.err(`vibem: deployment ${d.id} is still ${d.status.replace('_', ' ')} after the wait; check back later`);
      break;
    }
    await sleep(DEPLOY_POLL_MS);
    d = await ctx.call('getDeployment', { params: { id: d.id } });
  }
  ctx.print(d, () => deploymentReport(d, env));
  return d.status === 'succeeded' ? 0 : 1;
}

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

/** `vibem deploy` source options (VM-255): at most one kind; `--commit <sha>` alone = the workspace repo. */
async function deploySource(ctx: Context): Promise<DeploySource | undefined> {
  const branch = ctx.str('branch');
  const tag = ctx.str('tag');
  const commits = ctx.strs('commit');
  const deployment = ctx.str('deployment');
  const given = [branch, tag, commits.length ? 'x' : undefined, deployment].filter((v) => v !== undefined);
  if (given.length > 1) throw new UsageError('use one of --branch, --tag, --commit, --deployment', ctx.command);
  if (branch !== undefined) return { branch };
  if (tag !== undefined) return { tag };
  if (deployment !== undefined) return { deployment };
  if (!commits.length) return undefined;
  const commit: Record<string, string> = {};
  let workspace: string | undefined;
  for (const raw of commits) {
    const eq = raw.indexOf('=');
    let repo = eq > 0 ? raw.slice(0, eq) : undefined;
    const sha = eq > 0 ? raw.slice(eq + 1) : raw;
    if (!/^[0-9a-f]{7,64}$/.test(sha)) throw new UsageError(`--commit ${raw}: expected [<repo>=]<sha>`, ctx.command);
    if (!repo) {
      workspace ??= (await ctx.call('listRepos', { params: { id: ctx.project() } })).items.find(
        (r) => r.role === 'workspace',
      )?.name;
      if (!workspace) throw new UsageError('the project has no workspace repo: use --commit <repo>=<sha>', ctx.command);
      repo = workspace;
    }
    commit[repo] = sha;
  }
  return { commit };
}

function fields(
  ctx: Context,
  create: boolean,
  current?: DeployAction,
  currentHealth?: Environment['health'],
  currentVars?: Environment['vars'],
): EnvironmentPatch {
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
  const runs = ctx.str('runs-may-deploy');
  if (runs !== undefined) {
    if (runs !== 'on' && runs !== 'off' && runs !== 'default') {
      throw new UsageError('--runs-may-deploy must be on, off or default', ctx.command);
    }
    out.runs_may_deploy = runs === 'default' ? null : runs === 'on';
  }
  const health = ctx.str('health');
  // Node checks (VM-258): `--check-http <url>` / `--check-command <cmd>` replace the node checks; `--no-checks` drops them.
  const checkHttp = ctx.strs('check-http');
  const checkCommand = ctx.strs('check-command');
  const noChecks = ctx.flag('no-checks');
  if (health !== undefined || checkHttp.length || checkCommand.length || noChecks) {
    const checks = noChecks
      ? []
      : checkHttp.length || checkCommand.length
        ? [
            ...checkHttp.map((url) => ({ kind: 'http' as const, url })),
            ...checkCommand.map((command) => ({ kind: 'command' as const, command })),
          ]
        : (currentHealth?.checks ?? []);
    const url = health === undefined ? currentHealth?.url : health || undefined;
    const keep = health === undefined && currentHealth ? currentHealth : {};
    out.health =
      url === undefined && checks.length === 0
        ? null
        : {
            ...keep,
            ...(url !== undefined ? { url } : {}),
            ...(health !== undefined && ctx.str('expect-status') !== undefined
              ? { expect_status: ctx.int('expect-status', { min: 100, max: 599 }) }
              : {}),
            checks,
          };
    if (out.health && url === undefined) delete out.health.url;
    if (out.health && !checks.length) delete out.health.checks;
  }
  // Variables (VM-259): `--var` adds or changes, `--unset-var` removes; the rest stays.
  const setVars = ctx.strs('var');
  const unset = ctx.strs('unset-var');
  if (setVars.length || unset.length) {
    const vars: Record<string, string> = { ...(currentVars ?? {}) };
    for (const raw of setVars) {
      const eq = raw.indexOf('=');
      if (eq < 1) throw new UsageError(`--var ${raw}: expected NAME=value`, ctx.command);
      vars[raw.slice(0, eq)] = raw.slice(eq + 1);
    }
    for (const name of unset) delete vars[name];
    out.vars = vars;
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
      // Its vault secrets by name (VM-259); listing secrets is the owner's, others just do not see the line.
      const scoped = await ctx
        .call('listSecrets', { query: { limit: 500 } as never })
        .then((p) => p.items.filter((x) => x.environment_ids?.includes(e.id)).map((x) => x.name))
        .catch(() => null);
      ctx.print(e, () =>
        detail([
          ['id', e.id],
          ['name', e.name],
          ['url', e.url ?? '—'],
          ['gate', e.gate],
          [
            'runs may deploy',
            `${runsMayDeploy(e) ? 'yes' : 'no'}${e.runs_may_deploy === null || e.runs_may_deploy === undefined ? ' (default of the gate)' : ''}`,
          ],
          ['deploy', `${e.deploy.command} (timeout ${e.deploy.timeout_minutes ?? 15} min)`],
          ['target', e.deploy.target ?? '— (any node, no Docker)'],
          ['vars', Object.entries(e.vars ?? {}).map(([k, v]) => `${k}=${v}`)],
          ['secrets', scoped ?? undefined],
          [
            'health',
            e.health
              ? [
                  ...(e.health.url ? [`${e.health.url} → ${e.health.expect_status ?? 200}`] : []),
                  ...(e.health.checks ?? []).map((c) =>
                    c.kind === 'http' ? `on the node: GET ${c.url}` : `on the node: \`${c.command}\``,
                  ),
                ]
              : '—',
          ],
          [
            'last deployment',
            last
              ? `${last.status} ${last.created_at.slice(0, 19).replace('T', ' ')} (${sourceLabel(last.source ?? null, last.rollback_of)})`
              : '—',
          ],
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
      const body = fields(ctx, false, env.deploy, env.health, env.vars);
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
    options: {
      project: projectOpt,
      branch: {
        type: 'string',
        value: '<branch>',
        description: "deploy a branch's head (repos without it: merge branch)",
      },
      tag: { type: 'string', value: '<tag>', description: 'deploy a tag (repos without it: merge branch)' },
      commit: {
        type: 'string',
        multiple: true,
        value: '[<repo>=]<sha>',
        description: 'deploy a commit; without <repo>= the workspace repo (repeatable, other repos: merge branch)',
      },
      deployment: {
        type: 'string',
        value: '<id>',
        description: 'deploy exactly the commits a previous deployment recorded (rollback, promotion)',
      },
      wait: {
        type: 'boolean',
        description: 'wait for the result: status, URL and health checks; exit 1 unless it succeeded (VM-260)',
      },
      'wait-timeout': {
        type: 'string',
        value: '<s>',
        description:
          "--wait: give up after this many seconds (default: the deploy's timeout + 5 min, +1 h for an approval)",
      },
    },
    summary:
      'deploy the project to an environment: merge branch heads, or --branch/--tag/--commit/--deployment (a gated one waits for your approval in the inbox); --wait prints the result',
    args: [{ name: 'env', required: true }],
    write: true,
    async run(ctx) {
      const source = await deploySource(ctx);
      const env = await envByName(ctx, ctx.arg('env') as string);
      const d = await ctx.call('deployEnvironment', {
        params: { id: env.id },
        body: source ? { source } : {},
      });
      if (ctx.flag('wait')) return waitForDeployment(ctx, env, d);
      ctx.print(d, () => [
        d.status === 'pending_approval'
          ? `deployment ${d.id} waits for approval (inbox item ${d.inbox_item_id ?? '?'})`
          : `deployment ${d.id} queued (job ${d.job_id ?? '?'}; \`vibem job logs ${d.job_id ?? '<id>'}\`)`,
      ]);
    },
  },
  {
    path: ['rollback'],
    options: {
      project: projectOpt,
      to: {
        type: 'string',
        value: '<deployment id>',
        description: 'the succeeded deployment to restore (default: the one before the newest succeeded)',
      },
    },
    summary:
      "roll an environment back: re-deploy a succeeded deployment's commits with the environment version it ran with",
    args: [{ name: 'env', required: true }],
    write: true,
    async run(ctx) {
      const env = await envByName(ctx, ctx.arg('env') as string);
      const to = ctx.str('to');
      const d = await ctx.call('rollbackEnvironment', { params: { id: env.id }, body: to ? { to } : {} });
      ctx.print(d, () => [
        d.status === 'pending_approval'
          ? `rollback ${d.id} to ${d.rollback_of ?? '?'} waits for approval (inbox item ${d.inbox_item_id ?? '?'})`
          : `rollback ${d.id} to ${d.rollback_of ?? '?'} queued (job ${d.job_id ?? '?'}; \`vibem job logs ${d.job_id ?? '<id>'}\`)`,
      ]);
    },
  },
  {
    path: ['deployment', 'record'],
    options: {
      project: projectOpt,
      commit: {
        type: 'string',
        multiple: true,
        value: '[<repo>=]<sha>',
        description: 'what was deployed; without <repo>= the workspace repo (repeatable)',
      },
      status: { type: 'string', value: '<status>', description: 'succeeded (default) | failed' },
      artifact: { type: 'string', value: '<ref>', description: 'what was deployed, e.g. an image tag' },
      started: { type: 'string', value: '<iso time>', description: 'when it started (default: when it ended)' },
      ended: { type: 'string', value: '<iso time>', description: 'when it ended (default: now)' },
      error: { type: 'string', value: '<text>', description: 'why it failed' },
    },
    summary: 'record a deployment run outside VibeMachine (a prod script, CI): nothing is executed',
    args: [{ name: 'env', required: true }],
    write: true,
    async run(ctx) {
      const source = await deploySource(ctx);
      if (!source || !('commit' in source)) throw new UsageError('--commit is required', ctx.command);
      const status = ctx.str('status') ?? 'succeeded';
      if (status !== 'succeeded' && status !== 'failed') {
        throw new UsageError('--status must be succeeded or failed', ctx.command);
      }
      const iso = (name: string) => {
        const v = ctx.str(name);
        if (v === undefined) return undefined;
        const t = new Date(v);
        if (Number.isNaN(t.getTime())) throw new UsageError(`--${name} takes an ISO time`, ctx.command);
        return t.toISOString();
      };
      const started = iso('started');
      const ended = iso('ended');
      const artifact = ctx.str('artifact');
      const error = ctx.str('error');
      const env = await envByName(ctx, ctx.arg('env') as string);
      const d = await ctx.call('recordDeployment', {
        params: { id: env.id },
        body: {
          commits: source.commit,
          status,
          ...(artifact ? { artifact } : {}),
          ...(started ? { started_at: started } : {}),
          ...(ended ? { ended_at: ended } : {}),
          ...(error ? { error } : {}),
        },
      });
      ctx.print(d, () => [`recorded ${d.id} (${d.environment}, ${d.status})`]);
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
