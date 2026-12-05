/**
 * Environments and deployments (SPEC §17.12, task 160). An environment is a project's deploy target with a deploy
 * action, an optional URL and health check, and a gate. `deploy()` records a deployment and queues job `deployment`
 * — or, for a gated (`approval`) environment, opens an approval inbox item first and queues the job when the owner
 * approves (a rejection ends it `rejected`). The job runs the action like an automation script (a shell command in a
 * fresh checkout on a node, task 356), records the commit of every repo, then polls the health check. A failure ends
 * the deployment `failed` and opens a non-blocking inbox item. One deployment per environment at a time.
 */
import type {
  Deployment,
  DeploySource,
  DeploymentRecord,
  DeploymentSource,
  Environment,
  EnvironmentCreate,
  HealthCheck,
  EnvironmentPatch,
  InboxItem,
  JsonObject,
  HealthCheckResult,
  NodeHealthCheck,
  ScriptCheckout,
} from '@vibem/shared';
import { runsMayDeploy } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { checkVersion, HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import type { JobContext, JobRunner, JobService } from '../jobs/index.js';

export const DEPLOYMENT_JOB = 'deployment';
/**
 * Inbox `gate` of deployment approvals: the configured `deploy` gate. The gate-hook service skips approvals that
 * belong to a deployment, so a `gate_hooks.deploy` webhook does not deploy a second time.
 */
export const DEPLOY_GATE = 'deploy';
const DEFAULT_TIMEOUT_MINUTES = 15;
const DEFAULT_MEMORY_MB = 1024;
const DEFAULT_HEALTH_TIMEOUT_S = 60;
const HEALTH_INTERVAL_MS = 2000;
const ACTIVE: Deployment['status'][] = ['pending_approval', 'queued', 'running'];

/** Runs a deploy command on a node within a job (the automation script runner). */
export interface DeployExecutor {
  execute(
    ctx: JobContext,
    params: {
      project_id: string;
      command: string;
      timeout_s: number;
      memory_mb: number;
      deploy_target?: string;
      /** What to check out instead of the merge branch heads (VM-255). */
      checkout?: ScriptCheckout;
      /** Health checks the node runs after the command (VM-258). */
      health_checks?: NodeHealthCheck[];
      /** The deployment's environment (VM-259): vault scope and variables. */
      environment?: { id: string; gated: boolean; vars?: Record<string, string> };
    },
    /** What runs, for error messages (task 431). */
    what?: string,
    /** `registry`: the node gets the project's registry access for its images (task VM-208). */
    opts?: { registry?: boolean },
  ): Promise<Record<string, unknown> & { commits: Record<string, string>; health?: HealthCheckResult[] }>;
}

export interface DeploymentServiceDeps {
  repos: Pick<Repositories, 'environments' | 'projects'> &
    Partial<Pick<Repositories, 'automations' | 'schedules' | 'events' | 'repos' | 'history'>>;
  /** One SQLite transaction for a rename and the references it moves (default: runs `fn` as is). */
  transaction?: <T>(fn: () => T) => T;
  jobs: Pick<JobService, 'enqueue'>;
  executor?: DeployExecutor;
  events?: EventBus;
  /** Opens the approval item of a gated deployment; returns its id. */
  askApproval: (input: { project_id: string; title: string; context: string }) => string;
  /**
   * Closes the approval item of a deployment that can no longer happen (task 434: its environment was removed) with a
   * note why, so it cannot be approved afterwards.
   */
  closeApproval?: (itemId: string, why: string, actor: string) => void;
  /**
   * Opens a `health` item about a failed deployment (task VM-166): one per environment and failure episode (`key`,
   * {@link deployFailureKey}); {@link resolveFailure} ends it when a later deployment there succeeds.
   */
  reportFailure: (input: { project_id: string; key: string; title: string; context: string }) => void;
  resolveFailure?: (key: string, note: string) => void;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** A failed master health check, with the short reason for its result row (VM-258). */
type HealthFailure = Error & { detail?: string };

/** A deploy source in words (approval items, job logs; VM-255). */
export function describeSource(source: DeploymentSource | null | undefined): string {
  if (!source) return "what is on the repos' merge branches when you approve";
  if ('external' in source)
    return `an external deployment${source.external.artifact ? ` of ${source.external.artifact}` : ''}`;
  if ('branch' in source) return `the head of branch ${source.branch} (repos without it: their merge branch)`;
  if ('tag' in source) return `tag ${source.tag} (repos without it: their merge branch)`;
  if ('commit' in source) {
    const pins = Object.entries(source.commit).map(([repo, sha]) => `${repo} at ${sha.slice(0, 12)}`);
    return `${pins.join(', ')} (other repos: their merge branch)`;
  }
  return `exactly the commits of deployment ${source.deployment}`;
}

/** A deploy asked for by a run token (`run:<id>`, VM-260). */
export const isRunActor = (actor: string): boolean => actor.startsWith('run:');

/** Key of an environment's "deployment failed" health item (task VM-166). */
export const deployFailureKey = (environmentId: string) => `deploy:${environmentId}`;

export class DeploymentService {
  private readonly now: () => number;

  constructor(private readonly deps: DeploymentServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  private project(ref: string) {
    const project = this.deps.repos.projects.resolve(ref);
    if (!project) throw HttpError.notFound(`project ${ref} not found`);
    return project;
  }

  // ── environments ─────────────────────────────────────────────────────────────────────────────────────────────

  list(projectRef: string): Environment[] {
    return this.deps.repos.environments.list(this.project(projectRef).id);
  }

  get(id: string): Environment {
    const env = this.deps.repos.environments.get(id);
    if (!env) throw HttpError.notFound('environment not found');
    return env;
  }

  create(projectRef: string, body: EnvironmentCreate, actor: string): Environment {
    const project = this.project(projectRef);
    if (this.deps.repos.environments.getByName(project.id, body.name)) {
      throw HttpError.conflict(`environment ${body.name} already exists in ${project.slug}`, { reason: 'exists' });
    }
    const env = this.deps.repos.environments.create({
      project_id: project.id,
      name: body.name,
      deploy: body.deploy,
      ...(body.url !== undefined ? { url: body.url } : {}),
      ...(body.gate !== undefined ? { gate: body.gate } : {}),
      ...(body.health !== undefined ? { health: body.health } : {}),
      ...(body.vars !== undefined ? { vars: body.vars } : {}),
      ...(body.runs_may_deploy !== undefined ? { runs_may_deploy: body.runs_may_deploy } : {}),
    });
    this.publish('environment.created', env, actor, `environment ${env.name} added`);
    return env;
  }

  /**
   * Changes an environment. A new `name` renames it (task VM-103): 409 when the project has one by that name; the deploy
   * actions of the project's automations and schedules that name it move along in the same transaction, and
   * `environment.renamed {environment_id, from, name}` lets the old name resolve for a while (DECISIONS 2026-11-29).
   */
  patch(id: string, body: EnvironmentPatch, ifMatch: number[] | undefined, actor: string): Environment {
    const current = this.get(id);
    checkVersion(current, ifMatch);
    const rename = body.name !== undefined && body.name !== current.name ? body.name : undefined;
    if (rename !== undefined && this.deps.repos.environments.getByName(current.project_id, rename)) {
      throw HttpError.conflict(`environment ${rename} already exists in this project`, { reason: 'exists' });
    }
    const tx = this.deps.transaction ?? (<T>(fn: () => T): T => fn());
    const env = tx(() => {
      const updated = this.deps.repos.environments.update(id, body)!;
      if (rename !== undefined) this.moveDeployReferences(current.project_id, current.name, rename);
      return updated;
    });
    this.publish('environment.updated', env, actor, `environment ${env.name} changed`);
    if (rename !== undefined) {
      this.deps.events?.publish({
        type: 'environment.renamed',
        project_id: env.project_id,
        actor,
        summary: `environment renamed ${current.name} → ${env.name}`,
        data: { environment_id: env.id, from: current.name, name: env.name },
      });
    }
    return env;
  }

  /** Deploy actions of the project's automations and schedules that name `from` now name `to`. */
  private moveDeployReferences(projectId: string, from: string, to: string): void {
    const { automations, schedules } = this.deps.repos;
    for (const rule of automations?.list({ project_id: projectId }) ?? []) {
      if (rule.then.kind === 'deploy' && rule.then.environment === from) {
        automations!.update(rule.id, { then: { ...rule.then, environment: to } });
      }
    }
    for (const s of schedules?.list(projectId) ?? []) {
      if (s.action.kind === 'deploy' && s.action.environment === from) {
        schedules!.update(s.id, { action: { ...s.action, environment: to } });
      }
    }
  }

  /**
   * The project's environment under a former name (task VM-103): the newest `environment.renamed` from `name` in the
   * project, while no other environment has taken the name.
   */
  private byFormerName(projectId: string, name: string): Environment | undefined {
    const hit = this.deps.repos.events
      ?.list({ project_id: projectId, type: 'environment.renamed', limit: 200 })
      .find((e) => (e.data as { from?: unknown }).from === name);
    const id = (hit?.data as { environment_id?: unknown } | undefined)?.environment_id;
    const env = typeof id === 'string' ? this.deps.repos.environments.get(id) : undefined;
    return env?.project_id === projectId ? env : undefined;
  }

  /**
   * Removes an environment with its deployments. One still waiting for approval is rejected first and its inbox item
   * closed (task 434), so the approval cannot be granted afterwards; queued/running ones fail ("the environment was
   * removed").
   */
  delete(id: string, actor: string): { ok: true } {
    const env = this.get(id);
    // Before the delete: an environment's deployments go with it.
    for (const d of this.deps.repos.environments.deployments({ environment_id: id, status: ['pending_approval'] })) {
      this.rejectOrphan(d, actor, `the environment ${env.name} was removed by ${actor}`);
    }
    this.deps.repos.environments.delete(id);
    this.publish('environment.deleted', env, actor, `environment ${env.name} removed`);
    return { ok: true };
  }

  /** A pending deployment whose environment is gone: rejected, its approval item closed. */
  private rejectOrphan(d: Deployment, actor: string, why: string): void {
    const ended = this.deps.repos.environments.updateDeployment(d.id, {
      status: 'rejected',
      error: why,
      ended_at: this.iso(),
    })!;
    this.publishDeployment('deployment.rejected', ended, actor, `deployment of ${d.environment} rejected: ${why}`);
    if (d.inbox_item_id) this.deps.closeApproval?.(d.inbox_item_id, why, actor);
  }

  // ── deployments ──────────────────────────────────────────────────────────────────────────────────────────────

  deployments(projectRef: string): Deployment[] {
    return this.deps.repos.environments.deployments({ project_id: this.project(projectRef).id });
  }

  deployment(id: string): Deployment {
    const d = this.deps.repos.environments.deployment(id);
    if (!d) throw HttpError.notFound('deployment not found');
    return d;
  }

  /** Deploys by environment id, or by project + environment name (automations). */
  deployByName(projectId: string, name: string, actor: string): Deployment {
    const env = this.deps.repos.environments.getByName(projectId, name) ?? this.byFormerName(projectId, name);
    if (!env) throw HttpError.notFound(`environment ${name} not found`);
    return this.deploy(env.id, actor);
  }

  /**
   * Deploys an environment: what the merge branch heads hold, or `source` (VM-255) — checked here (a commit's repo
   * must be the project's, a previous deployment must be the project's and have recorded commits), so a bad request
   * fails before an approval is asked for.
   */
  deploy(environmentId: string, actor: string, source?: DeploySource): Deployment {
    const env = this.get(environmentId);
    // A run (VM-260) only where the environment lets runs deploy; a gated one still waits for the approval below.
    if (isRunActor(actor) && !runsMayDeploy(env)) {
      throw new HttpError(
        403,
        'forbidden',
        `runs may not deploy ${env.name}` +
          (env.runs_may_deploy === false
            ? ' (runs_may_deploy is off)'
            : ` (gate ${env.gate}: the owner turns runs_may_deploy on to allow it)`),
        { reason: 'runs_may_not_deploy' },
      );
    }
    if (source) this.checkoutOf(env.project_id, source);
    return this.start(env, actor, { source: source ?? null });
  }

  /**
   * Rolls an environment back (VM-256): a new deployment of `to` (a succeeded deployment of this environment; default
   * the newest succeeded one before the newest succeeded one) with its commits and the environment version it ran
   * with. The environment's gate applies. 409 `no_rollback_target` when there is none.
   */
  rollback(environmentId: string, actor: string, to?: string): Deployment {
    const env = this.get(environmentId);
    let target: Deployment | undefined;
    if (to) {
      target = this.deps.repos.environments.deployment(to);
      if (!target || target.environment_id !== env.id) {
        throw HttpError.notFound(`deployment ${to} is not a deployment of ${env.name}`);
      }
      if (target.status !== 'succeeded' || !Object.keys(target.commits).length) {
        throw HttpError.conflict(
          `deployment ${to} did not succeed (${target.status}): only a succeeded one is restored`,
          {
            reason: 'no_rollback_target',
          },
        );
      }
    } else {
      const done = this.deps.repos.environments
        .deployments({ environment_id: env.id, status: ['succeeded'] })
        .filter((d) => Object.keys(d.commits).length);
      target = done[1];
      if (!target) {
        throw HttpError.conflict(
          `${env.name} has no earlier succeeded deployment to roll back to (${done.length ? 'only the current one' : 'none'})`,
          { reason: 'no_rollback_target' },
        );
      }
    }
    return this.start(env, actor, {
      source: { deployment: target.id },
      rollback_of: target.id,
      environment_version: target.environment_version,
    });
  }

  /** Records a deployment and queues it, or asks for approval first (gated environments). */
  private start(
    env: Environment,
    actor: string,
    what: { source: DeploySource | null; rollback_of?: string; environment_version?: number | null },
  ): Deployment {
    const busy = this.deps.repos.environments.deployments({ environment_id: env.id, status: ACTIVE })[0];
    if (busy) {
      throw HttpError.conflict(`environment ${env.name} has a deployment ${busy.status.replace('_', ' ')}`, {
        reason: 'deployment_active',
        deployment_id: busy.id,
      });
    }
    const project = this.deps.repos.projects.get(env.project_id)!;
    let d = this.deps.repos.environments.createDeployment({
      project_id: env.project_id,
      environment_id: env.id,
      environment: env.name,
      status: env.gate === 'approval' ? 'pending_approval' : 'queued',
      triggered_by: actor,
      source: what.source,
      ...(what.rollback_of
        ? { rollback_of: what.rollback_of, environment_version: what.environment_version ?? null }
        : {}),
    });
    if (env.gate === 'approval') {
      const rollback = what.rollback_of
        ? `Approve to roll back to deployment ${what.rollback_of}: its commits` +
          `${what.environment_version ? ` with environment version ${what.environment_version}` : ''}; reject to cancel. `
        : `Approve to deploy ${describeSource(what.source)}; reject to cancel. `;
      const itemId = this.deps.askApproval({
        project_id: env.project_id,
        title: `${what.rollback_of ? 'Roll back' : 'Deploy'} ${project.slug} ${what.rollback_of ? 'in' : 'to'} ${env.name}?`,
        context:
          `${actor} asks to ${what.rollback_of ? 'roll back' : 'deploy'} ${project.slug} ${what.rollback_of ? 'in' : 'to'} ` +
          `the gated environment \`${env.name}\`` +
          `${env.url ? ` (${env.url})` : ''}: \`${env.deploy.command}\` in a fresh checkout of the project's repos` +
          `${env.deploy.target ? ` on a node with deploy target \`${env.deploy.target}\`` : ''}. ` +
          rollback +
          `(deployment ${d.id})`,
      });
      d = this.deps.repos.environments.updateDeployment(d.id, { inbox_item_id: itemId })!;
      this.publishDeployment('deployment.pending', d, actor, `deployment of ${env.name} waits for approval`);
      return d;
    }
    return this.enqueue(d, actor);
  }

  /**
   * The environment a deployment runs with (VM-256): a rollback's recorded version from the entity history (url, gate,
   * deploy action, health of then; identity of now), else the current one. Null `note` = as recorded.
   */
  private settingsFor(d: Deployment, current: Environment): { env: Environment; note?: string } {
    if (!d.rollback_of) return { env: current };
    if (!d.environment_version) {
      return { env: current, note: 'the restored deployment recorded no environment version: current settings' };
    }
    const rec = this.deps.repos.history?.get('environment', current.id, d.environment_version);
    if (!rec || rec.op === 'delete') {
      return {
        env: current,
        note: `environment version ${d.environment_version} is not in the history: current settings`,
      };
    }
    const then = rec.data as unknown as Environment;
    return {
      env: {
        ...current,
        url: then.url,
        gate: then.gate,
        deploy: then.deploy,
        health: then.health,
        // Variables of then (VM-259); versions before it had none.
        vars: then.vars ?? {},
      },
    };
  }

  /**
   * Records a deployment run outside VibeMachine (VM-261): stored as it happened (status, commits, times, artifact)
   * with source `{external}`; no job, no approval, no node. The repos must be the project's.
   */
  record(environmentId: string, body: DeploymentRecord, actor: string): Deployment {
    const env = this.get(environmentId);
    this.checkoutOf(env.project_id, { commit: body.commits });
    const ended = body.ended_at ?? this.iso();
    let d = this.deps.repos.environments.createDeployment({
      project_id: env.project_id,
      environment_id: env.id,
      environment: env.name,
      status: body.status,
      triggered_by: actor,
      source: { external: body.artifact ? { artifact: body.artifact } : {} },
    });
    d = this.deps.repos.environments.updateDeployment(d.id, {
      commits: { ...body.commits },
      environment_version: env.version,
      started_at: body.started_at ?? ended,
      ended_at: ended,
      ...(body.status === 'failed' ? { error: body.error ?? 'recorded as failed' } : {}),
    })!;
    this.publishDeployment(
      body.status === 'succeeded' ? 'deployment.succeeded' : 'deployment.failed',
      d,
      actor,
      `${env.name}: external deployment recorded (${body.status})`,
    );
    if (body.status === 'succeeded') {
      try {
        this.deps.resolveFailure?.(deployFailureKey(env.id), `deployment ${d.id} succeeded (recorded)`);
      } catch {
        // recorded anyway
      }
    }
    return d;
  }

  /** What the node checks out for a source (VM-255); a source that cannot be deployed is an HTTP error. */
  private checkoutOf(projectId: string, source: DeploySource): ScriptCheckout {
    if ('branch' in source) return { branch: source.branch };
    if ('tag' in source) return { tag: source.tag };
    if ('commit' in source) {
      const names = this.deps.repos.repos?.list(projectId).map((r) => r.name);
      const unknown = names ? Object.keys(source.commit).filter((n) => !names.includes(n)) : [];
      if (unknown.length) {
        throw HttpError.badRequest(
          `the project has no repo ${unknown.join(', ')} (repos: ${names!.join(', ') || 'none'})`,
          { reason: 'unknown_repo' },
        );
      }
      return { commits: { ...source.commit } };
    }
    const prev = this.deps.repos.environments.deployment(source.deployment);
    if (!prev || prev.project_id !== projectId) {
      throw HttpError.notFound(`deployment ${source.deployment} not found in this project`);
    }
    if (!Object.keys(prev.commits).length) {
      throw HttpError.conflict(
        `deployment ${prev.id} (${prev.environment}, ${prev.status}) recorded no commits: it never checked out`,
        { reason: 'no_commits', deployment_id: prev.id },
      );
    }
    return { commits: { ...prev.commits } };
  }

  private enqueue(d: Deployment, actor: string): Deployment {
    const { job } = this.deps.jobs.enqueue({
      kind: DEPLOYMENT_JOB,
      scope: 'project',
      project_id: d.project_id,
      runs_on: 'master',
      params: { deployment_id: d.id },
      max_attempts: 1,
      created_by: actor,
    });
    const queued = this.deps.repos.environments.updateDeployment(d.id, { status: 'queued', job_id: job.id })!;
    this.publishDeployment('deployment.queued', queued, actor, `deployment of ${d.environment} queued`);
    return queued;
  }

  /** `inbox.answered` of a deployment approval: the owner's approve queues it, anything else rejects it. */
  onEvent(event: { type: string; data?: unknown }): void {
    if (event.type !== 'inbox.answered') return;
    const item = event.data as Partial<InboxItem> | undefined;
    if (item?.type !== 'approval' || item.gate !== DEPLOY_GATE || typeof item.project_id !== 'string' || !item.id)
      return;
    const d = this.deps.repos.environments
      .deployments({ project_id: item.project_id, status: ['pending_approval'] })
      .find((x) => x.inbox_item_id === item.id);
    if (!d) return;
    if (item.answer?.option === 'approve' && item.answer.by === 'owner') {
      this.enqueue(d, 'owner');
      return;
    }
    const ended = this.deps.repos.environments.updateDeployment(d.id, {
      status: 'rejected',
      error: `not approved (${item.answer?.option ?? item.status ?? 'answered'} by ${item.answer?.by ?? 'unknown'})`,
      ended_at: this.iso(),
    })!;
    this.publishDeployment(
      'deployment.rejected',
      ended,
      item.answer?.by ?? 'owner',
      `deployment of ${d.environment} rejected`,
    );
  }

  runner(): JobRunner {
    return async (ctx) => {
      const id = String((ctx.params as { deployment_id?: unknown }).deployment_id ?? '');
      const d = this.deps.repos.environments.deployment(id);
      if (!d || d.status !== 'queued') return { skipped: true };
      const env = this.deps.repos.environments.get(d.environment_id);
      const fail = (message: string) => this.fail(d, env, message);
      if (!env) {
        fail('the environment was removed');
        throw new Error('the environment was removed');
      }
      const { env: run, note } = this.settingsFor(d, env);
      this.deps.repos.environments.updateDeployment(d.id, {
        status: 'running',
        started_at: this.iso(),
        // What it ran with (VM-256): a rollback keeps its target's version.
        ...(d.rollback_of ? {} : { environment_version: env.version }),
      });
      try {
        if (!this.deps.executor) throw new Error('this master cannot run deploy actions (no nodes)');
        if (d.rollback_of) {
          ctx.log(
            `rollback to deployment ${d.rollback_of}` +
              `${d.environment_version && !note ? ` with environment version ${d.environment_version}` : ''}`,
          );
        }
        if (note) ctx.log(note);
        // A source still has to hold (e.g. the deployment it re-deploys went with its environment meanwhile).
        // A recorded deployment (VM-261) is never queued; its source cannot be checked out.
        const source = d.source && !('external' in d.source) ? d.source : null;
        if (d.source && !source) throw new Error('a recorded deployment is not executed');
        const checkout = source ? this.checkoutOf(d.project_id, source) : undefined;
        if (source) ctx.log(`source: ${describeSource(source)}`);
        const res = await this.deps.executor.execute(
          ctx,
          {
            project_id: d.project_id,
            command: run.deploy.command,
            timeout_s: (run.deploy.timeout_minutes ?? DEFAULT_TIMEOUT_MINUTES) * 60,
            memory_mb: run.deploy.memory_mb ?? DEFAULT_MEMORY_MB,
            // A node deploy target (task VM-231): only a node that declares it runs the deployment.
            ...(run.deploy.target ? { deploy_target: run.deploy.target } : {}),
            ...(checkout ? { checkout } : {}),
            ...(run.health?.checks?.length ? { health_checks: run.health.checks } : {}),
            // Its vault scope and variables (VM-259): a gated environment's container gets only its own secrets; so
            // does one a run asked for (VM-260: it may deploy its own branch, whose code must not see project secrets).
            environment: {
              id: env.id,
              gated: env.gate === 'approval' || isRunActor(d.triggered_by),
              vars: run.vars ?? {},
            },
          },
          'deployments',
          { registry: true },
        );
        // Node checks first (VM-258): every result is kept, a failed one fails the deployment.
        const health: HealthCheckResult[] = [...(res.health ?? [])];
        this.deps.repos.environments.updateDeployment(d.id, { commits: res.commits, health });
        for (const h of health) ctx.log(`health (node) ${h.kind} ${h.target}: ${h.ok ? 'ok' : 'FAILED'} — ${h.detail}`);
        const failedNode = health.find((h) => !h.ok);
        if (failedNode) {
          throw new Error(
            `health check on the node failed: ${failedNode.kind} ${failedNode.target}: ${failedNode.detail}`,
          );
        }
        if (run.health?.checks?.length && health.length < run.health.checks.length) {
          throw new Error('the node did not report its health checks (it may run an older VibeMachine)');
        }
        if (run.health?.url) {
          const url = run.health.url;
          const started = this.now();
          let result: HealthCheckResult;
          try {
            const detail = await this.healthCheck(ctx, run.health as Required<Pick<HealthCheck, 'url'>> & HealthCheck);
            result = { by: 'master', kind: 'http', target: url, ok: true, detail, duration_ms: this.now() - started };
          } catch (err) {
            result = {
              by: 'master',
              kind: 'http',
              target: url,
              ok: false,
              detail: (err as HealthFailure).detail ?? (err instanceof Error ? err.message : String(err)),
              duration_ms: this.now() - started,
            };
            this.deps.repos.environments.updateDeployment(d.id, { health: [...health, result] });
            throw err;
          }
          health.push(result);
          this.deps.repos.environments.updateDeployment(d.id, { health });
        }
        const done = this.deps.repos.environments.updateDeployment(d.id, {
          status: 'succeeded',
          ended_at: this.iso(),
        })!;
        this.publishDeployment('deployment.succeeded', done, 'system', `${env.name} deployed`);
        try {
          this.deps.resolveFailure?.(deployFailureKey(env.id), `deployment ${d.id} succeeded`);
        } catch {
          // the deployment still succeeded
        }
        return { deployment_id: d.id, commits: res.commits } as JsonObject;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        fail(message);
        throw err;
      }
    };
  }

  private fail(d: Deployment, env: Environment | undefined, message: string): void {
    const ended = this.deps.repos.environments.updateDeployment(d.id, {
      status: 'failed',
      error: message.slice(0, 2000),
      ended_at: this.iso(),
    })!;
    this.publishDeployment(
      'deployment.failed',
      ended,
      'system',
      `deployment of ${d.environment} failed: ${message.split('\n')[0]}`,
    );
    const project = this.deps.repos.projects.get(d.project_id);
    try {
      this.deps.reportFailure({
        project_id: d.project_id,
        key: deployFailureKey(d.environment_id),
        title: `Deployment of ${project?.slug ?? 'the project'} to ${d.environment} failed`,
        context:
          `Deployment ${d.id} (${env ? `\`${env.deploy.command}\`` : 'environment removed'}) failed:\n\n${message}` +
          `${d.job_id ? `\n\nThe job log has the output (job ${d.job_id}).` : ''}`,
      });
    } catch {
      // the deployment row and the event still carry the failure
    }
  }

  /** GETs the health URL until it answers the expected status or the timeout passes. */
  private async healthCheck(ctx: JobContext, health: HealthCheck & { url: string }): Promise<string> {
    const want = health.expect_status ?? 200;
    const deadline = this.now() + (health.timeout_seconds ?? DEFAULT_HEALTH_TIMEOUT_S) * 1000;
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    let last: string;
    ctx.log(`health check: GET ${health.url} (expect ${want})`);
    for (;;) {
      try {
        const res = await (this.deps.fetch ?? fetch)(health.url, { signal: AbortSignal.timeout(5000) });
        if (res.status === want) {
          ctx.log(`health check passed: HTTP ${res.status}`);
          return `HTTP ${res.status}`;
        }
        last = `HTTP ${res.status}`;
      } catch (err) {
        last = err instanceof Error ? err.message : String(err);
      }
      if (this.now() >= deadline || ctx.signal.aborted) break;
      await sleep(HEALTH_INTERVAL_MS);
    }
    ctx.log(`health check failed: ${last}`);
    const err = new Error(`health check of ${health.url} failed: ${last} (expected HTTP ${want})`) as HealthFailure;
    err.detail = `${last} (expected HTTP ${want})`;
    throw err;
  }

  private publish(type: string, env: Environment, actor: string, summary: string): void {
    this.deps.events?.publish({
      type,
      project_id: env.project_id,
      actor,
      summary,
      data: { environment: env } as unknown as JsonObject,
    });
  }

  private publishDeployment(type: string, d: Deployment, actor: string, summary: string): void {
    this.deps.events?.publish({
      type,
      project_id: d.project_id,
      actor,
      summary,
      data: { deployment: d } as unknown as JsonObject,
    });
  }
}
