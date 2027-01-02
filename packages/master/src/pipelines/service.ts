/**
 * Pipelines (SPEC §17.45, task VM-987): definitions with versions, validation and the dry-run. The executor (runs,
 * steps, logs) is VM-988, triggers and rules VM-989; this service is what they read.
 *
 * - **Who** (§17.45.6): the owner manages every pipeline; a project controller its project's; global pipelines are the
 *   owner's. Turning `approval` off and `runs_may_run` on are owner-only. Runs read and dry-run their project's.
 * - **Validation** collects every problem into one 400 (`problems[]`): unknown targets, integrations, nodes and repos,
 *   secrets that do not exist or the pipeline may not use (by name; never values), secret-looking literals in vars,
 *   env, URLs and headers, invalid triggers (cron), duplicate step names, commands on the wrong targets and
 *   placeholders/inputs that name no earlier step.
 * - **Dry-run** (`test`) resolves everything without side effects: no command, connection or request.
 */
import { missingPipelineSecrets } from './secret-uses.js';
import {
  INTEGRATION_ROLE_NAMES,
  PIPELINE_COMMAND_TARGETS,
  PipelineCreate as PipelineCreateSchema,
  parseCron,
  pipelineTargetKind,
  parseExternalSecretRef,
  type JsonObject,
  type Pipeline,
  type PipelineCheck,
  type PipelineCreate,
  type PipelinePatch,
  type PipelinePlan,
  type PipelineStep,
  type PipelineTestRequest,
  type PipelineTrigger,
} from '@vibem/shared';
import { parse as parseYaml } from 'yaml';
import { contextOf, whenMatches, type AutomationContext } from '../automations/service.js';
import { projectRestriction } from '../auth/authorize.js';
import type { Grant } from '../auth/tokens.js';
import type { Repositories } from '../db/index.js';
import type { PipelineInput } from '../db/repositories/pipelines.js';
import { checkVersion, HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import { matchesWorkflow, WORKFLOW_RUN_EVENT } from '../git/ci-workflow-runs.js';
import { lineFingerprint } from '../git/ssh.js';
import { integrationByName } from '../integrations/by-name.js';
import { looksSecret } from '../mcp/service.js';
import type { PipelineBuilds } from './builds.js';
import { BUILD_FIELDS, buildEnvName, describeBuild } from './build-fields.js';
import { nextWindowStart } from './rules.js';
import type { PipelineTargets } from './targets.js';
import { dockerEndpoint, dockerHostOf } from './targets/docker.js';
import { placeholderTexts } from './targets/git.js';
import { publishTexts } from './targets/publish.js';

/** Who calls: the actor for events, the project a token is confined to, and its kind. */
export interface PipelineCaller {
  actor: string;
  /** controller:<project> and run tokens: their project; owner and the global controller: null. */
  project: string | null;
  kind: 'owner' | 'controller' | 'run' | 'other';
}

/** A connected node as the dry-run sees it. */
export interface PipelineNodeView {
  name: string;
  connected: boolean;
  deploy_targets: readonly string[];
}

export interface PipelineServiceDeps {
  repos: Pick<Repositories, 'pipelines' | 'projects' | 'repos' | 'milestones' | 'events' | 'nodes' | 'integrations'>;
  /**
   * Secret metadata by name; values only for the dry-run's logins (`reveal`, VM-2192: never returned, never logged).
   */
  secrets?: {
    get(name: string): { name: string; project_ids: readonly string[] } | undefined;
    reveal?(name: string): string;
  };
  events?: EventBus;
  /** Connected nodes with their deploy targets (the node service); absent = nodes are only checked by name. */
  nodes?: () => readonly PipelineNodeView[];
  /** Input builds and records (VM-3142); absent = they are not checked. */
  builds?: Pick<PipelineBuilds, 'resolve' | 'targetProblem'>;
  /** The step targets (VM-848): their own checks at save and in the dry-run; late-bound (they use the service). */
  targets?: () => PipelineTargets;
  /** The owner's timezone and the clock, for the dry-run's window check (VM-989). */
  timeZone?: () => string;
  now?: () => number;
  /** The executor (late-bound, VM-2100): a deleted pipeline's waiting and running runs are cancelled. */
  runs?: () => { cancelActive(pipelineId: string, actor: string, why: string): number } | undefined;
}

const forbidden = (message: string) => new HttpError(403, 'forbidden', message);

/** The pipeline caller of a request's grant. */
export function pipelineCaller(grant: Grant | null, actor: string): PipelineCaller {
  const kind = grant?.kind;
  return {
    actor,
    project: grant ? projectRestriction(grant) : null,
    kind: kind === 'owner' || kind === 'controller' || kind === 'run' ? kind : 'other',
  };
}

/** Who changes a pipeline of `projectId` (null = global; §17.45.6), also through a history revert. */
export function assertMayWritePipeline(caller: PipelineCaller, projectId: string | null): void {
  if (caller.kind === 'owner') return;
  if (caller.kind !== 'controller') throw forbidden('only the owner and controllers change pipelines');
  if (projectId === null) throw forbidden('global pipelines are the owner’s (SPEC §17.45.6)');
  if (caller.project !== null && caller.project !== projectId) throw HttpError.notFound('pipeline not found');
}

/** Placeholders of HTTP steps: `{{vars.X}}`, `{{trigger.x}}`, `{{steps.s.outputs.k}}`. */
const PLACEHOLDER = /\{\{\s*([^}]*?)\s*\}\}/g;
const DEFINITION_KEYS = new Set([
  'name',
  'description',
  'enabled',
  'triggers',
  'rules',
  'vars',
  'secrets',
  'builds',
  'steps',
  'rollback_steps',
  'approval',
  'runs_may_run',
]);

type Definition = Omit<PipelineCreate, 'project' | 'yaml'>;

export class PipelineService {
  constructor(private readonly deps: PipelineServiceDeps) {}

  private get repo() {
    return this.deps.repos.pipelines;
  }

  // ── reading ────────────────────────────────────────────────────────────────

  /** The project a request names (`?project=`), confined callers get theirs; null = global. */
  private scope(projectRef: string | undefined, caller: PipelineCaller): string | null {
    if (projectRef) {
      const p = this.deps.repos.projects.resolve(projectRef);
      if (!p || (caller.project !== null && p.id !== caller.project)) {
        throw HttpError.notFound(`project ${projectRef} not found`);
      }
      return p.id;
    }
    return caller.project;
  }

  /** The pipeline with `missing_secrets`: what it names and the vault lacks (VM-2190; the page says "needs secret X"). */
  withNeeds(p: Pipeline): Pipeline {
    return { ...p, missing_secrets: missingPipelineSecrets(p, this.deps.secrets) };
  }

  list(projectRef: string | undefined, caller: PipelineCaller): Pipeline[] {
    if (projectRef || caller.project !== null) return this.repo.list(this.scope(projectRef, caller));
    return this.repo.list();
  }

  /** By id, or by name in `?project=` (else the caller's project, else the global ones). */
  get(ref: string, projectRef: string | undefined, caller: PipelineCaller): Pipeline {
    const byId = this.repo.get(ref);
    const found = byId ?? this.repo.getByName(this.scope(projectRef, caller), ref);
    if (!found || (caller.project !== null && found.project_id !== caller.project)) {
      throw HttpError.notFound(`pipeline ${ref} not found`);
    }
    return found;
  }

  // ── writing ────────────────────────────────────────────────────────────────

  create(body: PipelineCreate, caller: PipelineCaller): Pipeline {
    const projectId = body.project ? this.scope(body.project, caller) : caller.project;
    assertMayWritePipeline(caller, projectId);
    const def = this.definition(body);
    if (!def.name)
      throw HttpError.badRequest('a pipeline needs a name', { field: 'name', problems: ['name: required'] });
    if (!def.steps?.length) {
      throw HttpError.badRequest('a pipeline needs at least one step', {
        field: 'steps',
        problems: ['steps: required'],
      });
    }
    if (def.runs_may_run && caller.kind !== 'owner') {
      throw forbidden('only the owner lets runs start a pipeline (runs_may_run)');
    }
    if (this.repo.getByName(projectId, def.name)) {
      throw HttpError.conflict(`pipeline ${def.name} already exists`, { field: 'name' });
    }
    const input: PipelineInput = {
      project_id: projectId,
      name: def.name,
      description: def.description ?? '',
      enabled: def.enabled ?? true,
      triggers: def.triggers ?? [{ type: 'manual' }],
      rules: def.rules ?? {},
      vars: def.vars ?? {},
      secrets: def.secrets ?? [],
      builds: def.builds ?? [],
      steps: def.steps,
      rollback_steps: def.rollback_steps ?? [],
      approval: def.approval ?? false,
      runs_may_run: def.runs_may_run ?? false,
      created_by: caller.actor,
    };
    this.validate(input);
    const row = this.repo.create(input);
    this.publish('pipeline.created', row, caller, `pipeline ${row.name} added`);
    return row;
  }

  patch(
    ref: string,
    body: PipelinePatch,
    ifMatch: number[] | undefined,
    projectRef: string | undefined,
    caller: PipelineCaller,
  ): Pipeline {
    const row = this.get(ref, projectRef, caller);
    assertMayWritePipeline(caller, row.project_id);
    checkVersion(row, ifMatch);
    const def = this.definition(body);
    if (caller.kind !== 'owner') {
      if (row.approval && def.approval === false) {
        throw forbidden('only the owner turns a pipeline’s approval off (SPEC §17.45.4)');
      }
      if (!row.runs_may_run && def.runs_may_run === true) {
        throw forbidden('only the owner lets runs start a pipeline (runs_may_run)');
      }
    }
    if (def.name && def.name !== row.name && this.repo.getByName(row.project_id, def.name)) {
      throw HttpError.conflict(`pipeline ${def.name} already exists`, { field: 'name' });
    }
    const next: PipelineInput = {
      project_id: row.project_id,
      created_by: row.created_by,
      name: def.name ?? row.name,
      description: def.description ?? row.description,
      enabled: def.enabled ?? row.enabled,
      triggers: def.triggers ?? row.triggers,
      rules: def.rules ?? row.rules,
      vars: def.vars ?? row.vars,
      secrets: def.secrets ?? row.secrets,
      builds: def.builds ?? row.builds,
      steps: def.steps ?? row.steps,
      rollback_steps: def.rollback_steps ?? row.rollback_steps,
      approval: def.approval ?? row.approval,
      runs_may_run: def.runs_may_run ?? row.runs_may_run,
    };
    this.validate(next, row.triggers);
    const { project_id: _p, created_by: _c, ...update } = next;
    const updated = this.repo.update(row.id, update)!;
    if (updated.version !== row.version)
      this.publish('pipeline.updated', updated, caller, `pipeline ${updated.name} changed`);
    return updated;
  }

  // ── ssh host keys (VM-848) ─────────────────────────────────────────────────

  /** The engine of a docker step's integration (VM-1157): its ssh:// host and port take pins like an inline url. */
  private readonly integrationUrl = (ref: string): string | null =>
    dockerHostOf((integrationByName(this.deps.repos, ref) ?? this.deps.repos.integrations.get(ref))?.settings);

  /**
   * The host key the pipeline's current definition pins for host:port (its ssh and ssh:// docker steps), or null:
   * the fingerprint, and the public key recorded with it (VM-1203) when a step has one that matches.
   */
  hostKeyPin(pipelineId: string, host: string, port: number): { fingerprint: string; key: string | null } | null {
    const row = this.repo.get(pipelineId);
    if (!row) return null;
    const ends = [...row.steps, ...row.rollback_steps]
      .map((s) => sshEndpointOf(s, this.integrationUrl))
      .filter((e) => e !== null && e.host === host.toLowerCase() && e.port === port);
    const fingerprint = ends.find((e) => e!.host_key)?.host_key;
    if (!fingerprint) return null;
    const key = ends.find(
      (e) => e!.host_public_key && sameFingerprint(lineFingerprint(e!.host_public_key), fingerprint),
    );
    return { fingerprint, key: key?.host_public_key ?? null };
  }

  /**
   * Pins a host key on first use (§17.45.2): every ssh step (and ssh:// docker step, VM-849) of the pipeline to
   * host:port without a `host_key` gets it, with the key itself in `host_public_key` (VM-1203); steps that pin that
   * fingerprint already get the missing public key (also when other steps pin another key type of the host). A new
   * version (its history shows the change); `pipeline.updated` with actor `pipeline:<id>`.
   */
  pinHostKey(pipelineId: string, host: string, port: number, fingerprint: string, key: string): void {
    const row = this.repo.get(pipelineId);
    if (!row || !sameFingerprint(lineFingerprint(key), fingerprint)) return;
    const existing = this.hostKeyPin(pipelineId, host, port);
    // Unpinned steps take it only when the pipeline pins nothing else for host:port.
    const pinsOther = !!existing && !sameFingerprint(existing.fingerprint, fingerprint);
    const pin = (steps: PipelineStep[]) =>
      steps.map((s) => {
        const e = sshEndpointOf(s, this.integrationUrl);
        if (!e || e.host !== host.toLowerCase() || e.port !== port) return s;
        if (e.host_key ? !sameFingerprint(e.host_key, fingerprint) || e.host_public_key : pinsOther) return s;
        const patch = { host_key: e.host_key ?? fingerprint, host_public_key: key };
        if (s.target.ssh) return { ...s, target: { ssh: { ...s.target.ssh, ...patch } } };
        return { ...s, target: { docker: { ...s.target.docker, ...patch } } };
      });
    const updated = this.repo.update(row.id, { steps: pin(row.steps), rollback_steps: pin(row.rollback_steps) });
    if (updated && updated.version !== row.version) {
      const where = `${host}${port === 22 ? '' : `:${port}`}`;
      this.publish(
        'pipeline.updated',
        updated,
        { actor: `pipeline:${row.id}`, project: row.project_id, kind: 'other' },
        existing
          ? `pipeline ${updated.name}: public host key of ${where} recorded for the pin (${fingerprint})`
          : `pipeline ${updated.name}: host key of ${where} pinned (${fingerprint})`,
      );
    }
  }

  delete(ref: string, projectRef: string | undefined, caller: PipelineCaller, ifMatch?: number[]): { ok: true } {
    const row = this.get(ref, projectRef, caller);
    assertMayWritePipeline(caller, row.project_id);
    checkVersion(row, ifMatch);
    // Its triggers stop with it; runs still waiting or running are cancelled. Ended runs and their logs stay (VM-2100).
    this.deps.runs?.()?.cancelActive(row.id, caller.actor, `pipeline ${row.name} was deleted`);
    this.repo.delete(row.id);
    this.publish('pipeline.deleted', row, caller, `pipeline ${row.name} removed`);
    return { ok: true };
  }

  private publish(type: string, row: Pipeline, caller: PipelineCaller, summary: string): void {
    this.deps.events?.publish({
      type,
      actor: caller.actor,
      ...(row.project_id ? { project_id: row.project_id } : {}),
      summary,
      data: { id: row.id, name: row.name, version: row.version },
    });
  }

  /** The body's definition: its `yaml` (parsed and checked like the fields) with the explicit fields on top. */
  private definition(body: PipelineCreate | PipelinePatch): Definition {
    const { yaml, ...fields } = body as PipelineCreate;
    delete (fields as { project?: string }).project;
    if (!yaml) return fields;
    let parsed: unknown;
    try {
      parsed = parseYaml(yaml);
    } catch (err) {
      const msg = err instanceof Error ? err.message.split('\n')[0] : String(err);
      throw HttpError.badRequest(`the YAML does not parse: ${msg}`, { field: 'yaml', problems: [`yaml: ${msg}`] });
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw HttpError.badRequest('the YAML must be a mapping of pipeline fields', { field: 'yaml' });
    }
    const unknown = Object.keys(parsed).filter((k) => !DEFINITION_KEYS.has(k));
    if (unknown.length) {
      const problems = unknown.map((k) =>
        k === 'project' ? 'yaml.project: give the project with --project, not in the YAML' : `yaml.${k}: unknown field`,
      );
      throw HttpError.badRequest(problems.join('; '), { field: 'yaml', problems });
    }
    const checked = PipelineCreateSchema.safeParse(parsed);
    if (!checked.success) {
      const problems = checked.error.issues.map((i) => `${['yaml', ...i.path].join('.')}: ${i.message}`);
      throw HttpError.badRequest(problems.join('; '), { field: 'yaml', problems });
    }
    const { yaml: _y, project: _p, ...fromYaml } = checked.data;
    const explicit = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
    return { ...fromYaml, ...explicit };
  }

  // ── validation ─────────────────────────────────────────────────────────────

  /**
   * Every problem of a definition, or nothing; throws one 400 with all of them. `before` = the saved triggers of a
   * pipeline being changed: a milestone (any repo of a global pipeline) they already name may be gone by now without
   * blocking other changes; the dry-run still reports it.
   */
  validate(p: PipelineInput, before: readonly PipelineTrigger[] = []): void {
    const reasons: string[] = [];
    const problems = this.problems(p, reasons, before);
    if (problems.length) {
      throw HttpError.badRequest(problems.join('; '), { problems, ...(reasons[0] ? { reason: reasons[0] } : {}) });
    }
  }

  /** `reasons` collects the machine reasons of external secret ref problems (VM-1218). */
  problems(p: PipelineInput, reasons: string[] = [], before: readonly PipelineTrigger[] = []): string[] {
    const out: string[] = [];
    const { repos } = this.deps;
    const projectRepos = p.project_id ? repos.repos.list(p.project_id).map((r) => r.name) : [];

    // Secrets: exist, and usable here (a project's own or a global one; a global pipeline only global ones).
    const checkSecret = (name: string, where: string) => {
      // An external ref (VM-1218): its integration exists, is a secrets integration and may serve this pipeline; the
      // value is read when a run starts.
      const ext = parseExternalSecretRef(name);
      if (ext) {
        const row = integrationByName(repos, ext.integration);
        if (!row) {
          out.push(`${where}: ${name}: no integration named ${ext.integration}`);
          reasons.push('unknown_reference');
        } else if (!row.kinds.includes('secrets')) {
          out.push(`${where}: ${name}: ${row.name} is not a secrets integration`);
          reasons.push('wrong_kind');
        } else if (
          row.allowed_projects.length > 0 &&
          (p.project_id === null || !row.allowed_projects.includes(p.project_id))
        ) {
          out.push(
            `${where}: ${name}: integration ${row.name} is not allowed for ` +
              (p.project_id ? 'this project' : 'global pipelines (it is limited to projects)'),
          );
        }
        return;
      }
      if (!this.deps.secrets) return;
      const s = this.deps.secrets.get(name);
      if (!s) out.push(`${where}: needs secret ${name}: it is not in the vault (vibem secret set ${name})`);
      else if (s.project_ids.length > 0 && (p.project_id === null || !s.project_ids.includes(p.project_id))) {
        out.push(`${where}: secret ${name} is not allowed for ${p.project_id ? 'this project' : 'global pipelines'}`);
      }
    };
    const checkIntegration = (name: string, where: string, kind?: 'deploy') => {
      const row = integrationByName(repos, name);
      if (!row) out.push(`${where}: integration ${name} not found`);
      else if (!row.enabled) out.push(`${where}: integration ${name} is disabled`);
      else if (kind && !row.kinds.includes(kind)) out.push(`${where}: integration ${name} has no ${kind} role`);
      else if (p.project_id && row.allowed_projects.length > 0 && !row.allowed_projects.includes(p.project_id)) {
        out.push(`${where}: integration ${name} is not allowed for this project`);
      }
    };
    const checkNode = (name: string, where: string) => {
      if (!repos.nodes.getByName(name)) out.push(`${where}: node ${name} not found`);
    };
    const literal = (key: string, value: string, where: string) => {
      if (looksSecret(key, value))
        out.push(`${where} looks like a secret: store it in the vault and list it in secrets`);
    };

    // Vars and secrets.
    for (const [k, v] of Object.entries(p.vars)) literal(k, v, `vars.${k}`);
    const envNames = new Set(Object.keys(p.vars));
    p.secrets.forEach((s, i) => {
      checkSecret(s.secret, `secrets[${i}]`);
      if (envNames.has(s.env)) out.push(`secrets[${i}]: ${s.env} is also a var`);
      envNames.add(s.env);
    });

    // Input builds (VM-3142).
    const buildNames = (p.builds ?? []).map((b) => b.name);
    if (buildNames.length && !p.project_id)
      out.push('builds: a global pipeline has no project whose builds it could take');
    buildNames.forEach((name, i) => {
      if (buildNames.indexOf(name) !== i) out.push(`builds[${i}]: the name ${name} is used twice`);
    });

    // Triggers.
    p.triggers.forEach((t, i) => {
      const where = `triggers[${i}]`;
      out.push(...this.triggerProblems(t, where, p, projectRepos, checkSecret));
      out.push(...this.triggerNameProblems(t, where, p.project_id, before));
    });

    // Steps.
    const names = new Set<string>();
    const outputsFrom = new Set<string>();
    const steps = [
      ...p.steps.map((s, i) => ({ s, where: `steps[${i}]`, rollback: false })),
      ...p.rollback_steps.map((s, i) => ({ s, where: `rollback_steps[${i}]`, rollback: true })),
    ];
    if (!p.rollback_steps.length && p.steps.some((s) => s.on_failure === 'rollback')) {
      out.push('a step fails over to rollback, but the pipeline has no rollback_steps');
    }
    const mainNames = new Set(p.steps.map((s) => s.name));
    for (const { s, where, rollback } of steps) {
      if (names.has(s.name)) out.push(`${where}: step name ${s.name} is used twice`);
      names.add(s.name);
      // Rollback steps see every main step's outputs; a main step only earlier ones.
      const visible = rollback ? new Set([...mainNames, ...outputsFrom]) : new Set(outputsFrom);
      out.push(
        ...this.stepProblems(s, where, p, projectRepos, visible, { checkSecret, checkIntegration, checkNode, literal }),
      );
      out.push(...this.recordProblems(s, where, p, projectRepos, new Set([...visible, s.name])));
      const kind = pipelineTargetKind(s.target);
      const target = this.deps.targets?.()[kind];
      for (const problem of target?.validate?.(s, { id: null, project_id: p.project_id, name: p.name }) ?? []) {
        // `field: why` problems name the field under the target; others are about the target as a whole.
        out.push(`${where}.target.${kind}${/^[a-z_.]+: /.test(problem) ? '.' : ': '}${problem}`);
      }
      outputsFrom.add(s.name);
    }
    return out;
  }

  /**
   * A trigger naming a milestone that does not exist never fires (VM-2702); nor does a global pipeline's naming a repo
   * no project has (a project pipeline's repo is checked in `triggerProblems`).
   */
  private triggerNameProblems(
    t: PipelineTrigger,
    where: string,
    projectId: string | null,
    before: readonly PipelineTrigger[],
  ): string[] {
    const { repos } = this.deps;
    const projectIds = () => (projectId ? [projectId] : repos.projects.list().map((x) => x.id));
    if ((t.type === 'task' || t.type === 'milestone_done') && t.milestone) {
      const ref = t.milestone;
      if (before.some((b) => (b.type === 'task' || b.type === 'milestone_done') && b.milestone === ref)) return [];
      if (projectIds().some((id) => repos.milestones.list(id).some((m) => milestoneNamed(ref, m)))) return [];
      if (!projectId) return [`${where}.milestone: no project has a milestone ${ref}`];
      const keys = repos.milestones.list(projectId).map((m) => m.key);
      return [`${where}.milestone: the project has no milestone ${ref} (it has ${keys.join(', ') || 'none'})`];
    }
    if ((t.type === 'merge' || t.type === 'tag') && t.repo && !projectId) {
      const ref = t.repo;
      if (before.some((b) => (b.type === 'merge' || b.type === 'tag') && b.repo === ref)) return [];
      if (!projectIds().some((id) => repos.repos.getByName(id, ref))) {
        return [`${where}.repo: no project has a repo ${ref}`];
      }
    }
    return [];
  }

  private triggerProblems(
    t: PipelineTrigger,
    where: string,
    p: PipelineInput,
    projectRepos: readonly string[],
    checkSecret: (name: string, where: string) => void,
  ): string[] {
    const out: string[] = [];
    switch (t.type) {
      case 'schedule':
        try {
          parseCron(t.cron);
        } catch (err) {
          out.push(`${where}.cron: ${err instanceof Error ? err.message : String(err)}`);
        }
        break;
      case 'merge':
      case 'tag':
        if (t.repo && p.project_id && !projectRepos.includes(t.repo)) {
          out.push(`${where}.repo: the project has no repo ${t.repo} (it has ${projectRepos.join(', ') || 'none'})`);
        }
        break;
      case 'webhook':
        checkSecret(t.secret, `${where}.secret`);
        break;
      case 'ci':
        // The runs come from the project's repos (VM-1845): a global pipeline has none to watch.
        if (!p.project_id) out.push(`${where}: a ci trigger needs a project pipeline (its repos' CI runs)`);
        break;
      default:
        break;
    }
    return out;
  }

  private stepProblems(
    s: PipelineStep,
    where: string,
    p: PipelineInput,
    projectRepos: readonly string[],
    visible: ReadonlySet<string>,
    c: {
      checkSecret: (name: string, where: string) => void;
      checkIntegration: (name: string, where: string, kind?: 'deploy') => void;
      checkNode: (name: string, where: string) => void;
      literal: (key: string, value: string, where: string) => void;
    },
  ): string[] {
    const out: string[] = [];
    const kind = pipelineTargetKind(s.target);
    const w = `${where}.target.${kind}`;
    const takesCommand = PIPELINE_COMMAND_TARGETS.includes(kind);
    // A publish step may export a folder as it is (its `dir`, checked below).
    if (takesCommand && !s.run && kind !== 'publish') out.push(`${where}: a ${kind} step needs run (the command)`);
    if (!takesCommand && s.run) out.push(`${where}: a ${kind} step takes no run command`);
    for (const [k, v] of Object.entries(s.env ?? {})) c.literal(k, v, `${where}.env.${k}`);
    if (s.on_failure === 'rollback' && where.startsWith('rollback_steps')) {
      out.push(`${where}: a rollback step cannot fail over to rollback`);
    }
    const t = s.target;
    if (t.node) {
      if (t.node.node) c.checkNode(t.node.node, `${w}.node`);
      if (t.node.repos?.length) {
        if (!p.project_id) out.push(`${w}.repos: a global pipeline has no repos to check out`);
        for (const r of t.node.repos) {
          if (p.project_id && !projectRepos.includes(r)) out.push(`${w}.repos: the project has no repo ${r}`);
        }
      }
    }
    if (t.ssh) {
      if (t.ssh.integration) c.checkIntegration(t.ssh.integration, `${w}.integration`);
      else {
        if (!t.ssh.user) out.push(`${w}: user is required (or an integration)`);
        if (!t.ssh.key_secret && !t.ssh.password_secret) {
          out.push(`${w}: key_secret or password_secret is required (keys only from secrets)`);
        }
      }
      if (t.ssh.key_secret) c.checkSecret(t.ssh.key_secret, `${w}.key_secret`);
      if (t.ssh.password_secret) c.checkSecret(t.ssh.password_secret, `${w}.password_secret`);
      if (t.ssh.via_node) c.checkNode(t.ssh.via_node, `${w}.via_node`);
    }
    if (t.docker) {
      if (t.docker.integration) c.checkIntegration(t.docker.integration, `${w}.integration`, 'deploy');
      else if (!t.docker.url) out.push(`${w}: url or integration is required`);
      for (const f of ['ca_secret', 'cert_secret', 'key_secret'] as const) {
        const name = t.docker[f];
        if (name) c.checkSecret(name, `${w}.${f}`);
      }
    }
    if (t.portainer) c.checkIntegration(t.portainer.integration, `${w}.integration`, 'deploy');
    if (t.kubernetes) {
      c.checkIntegration(t.kubernetes.integration, `${w}.integration`, 'deploy');
      if (!t.kubernetes.manifests?.length && !t.kubernetes.helm) out.push(`${w}: manifests or helm is required`);
    }
    if (t.http) {
      const h = t.http;
      if (h.via_node) c.checkNode(h.via_node, `${w}.via_node`);
      const texts: [string, string][] = [[`${w}.url`, h.url]];
      for (const [k, v] of Object.entries(h.headers ?? {})) {
        if (typeof v === 'string') {
          c.literal(k, v, `${w}.headers.${k}`);
          texts.push([`${w}.headers.${k}`, v]);
        } else c.checkSecret(v.secret, `${w}.headers.${k}`);
      }
      if (typeof h.body === 'string') texts.push([`${w}.body`, h.body]);
      else if (h.body) texts.push([`${w}.body`, JSON.stringify(h.body)]);
      // Vars resolve to their values (a URL may start with one); other placeholders to a neutral word.
      const urlNoPlaceholders = h.url.replace(PLACEHOLDER, (_m, path: string) => {
        const [root, name] = path.split('.');
        return root === 'vars' && name !== undefined && name in p.vars ? p.vars[name]! : 'x';
      });
      if (!/^https?:\/\/[^\s/]+/.test(urlNoPlaceholders)) out.push(`${w}.url: expected an http(s) URL`);
      else if (/^https?:\/\/[^/\s]*@/.test(urlNoPlaceholders)) {
        out.push(`${w}.url: no credentials in URLs (use a header with a secret)`);
      }
      for (const [at, text] of texts) out.push(...this.placeholderProblems(text, at, p, visible));
    }
    if (t.git) {
      const g = t.git;
      // A role name (repo_host) resolves per project at run time; a name must exist now.
      if (g.integration && !(INTEGRATION_ROLE_NAMES as readonly string[]).includes(g.integration)) {
        c.checkIntegration(g.integration, `${w}.integration`);
      }
      if (g.repo && p.project_id && !projectRepos.includes(g.repo)) {
        out.push(`${w}.repo: the project has no repo ${g.repo} (it has ${projectRepos.join(', ') || 'none'})`);
      }
      for (const [field, text] of placeholderTexts(g)) {
        out.push(...this.placeholderProblems(text, `${w}.${field}`, p, visible));
      }
    }
    if (t.publish) {
      const g = t.publish;
      if (where.startsWith('rollback_steps')) out.push(`${where}: a publish step cannot be a rollback step`);
      if (!s.run && !g.dir) out.push(`${where}: a publish step needs run (the export command) or dir`);
      if (s.record_build?.file) out.push(`${where}.record_build: a publish step builds no file`);
      if (g.node) c.checkNode(g.node, `${w}.node`);
      for (const r of p.project_id ? new Set([g.to, ...(g.repos ?? [])]) : []) {
        if (!projectRepos.includes(r)) {
          out.push(`${w}: the project has no repo ${r} (it has ${projectRepos.join(', ') || 'none'})`);
        }
      }
      for (const [field, text] of publishTexts(g)) {
        out.push(...this.placeholderProblems(text, `${w}.${field}`, p, visible));
      }
    }
    if (t.agent) {
      for (const input of t.agent.inputs ?? []) {
        const [step, key] = input.split('.', 2);
        const ok = key ? visible.has(step!) : input in p.vars;
        if (!ok) out.push(`${w}.inputs: ${input} is neither a var nor an earlier step's output (step.key)`);
      }
    }
    return out;
  }

  /** What a step records (VM-3142); its placeholders may name its own outputs. */
  private recordProblems(
    s: PipelineStep,
    where: string,
    p: PipelineInput,
    projectRepos: readonly string[],
    visible: ReadonlySet<string>,
  ): string[] {
    const out: string[] = [];
    const { record_build: made, record_installs: installs = [] } = s;
    if ((made || installs.length) && !p.project_id) {
      return [`${where}: a global pipeline has no project to record builds in`];
    }
    const texts = (at: string, record: object) => {
      for (const [field, v] of Object.entries(record)) {
        if (typeof v === 'string') out.push(...this.placeholderProblems(v, `${at}.${field}`, p, visible));
      }
    };
    if (made) {
      texts(`${where}.record_build`, made);
      if (made.file && !s.target.node && !s.target.docker) {
        out.push(`${where}.record_build.file: only node and docker steps have a checkout to take a file from`);
      }
      if (made.repo && !projectRepos.includes(made.repo)) {
        out.push(`${where}.record_build.repo: the project has no repo ${made.repo}`);
      }
    }
    const recorded = [...p.steps, ...p.rollback_steps]
      .filter((x) => visible.has(x.name))
      .flatMap((x) => (x.record_build ? [x.record_build.package] : []));
    installs.forEach((r, i) => {
      const at = `${where}.record_installs[${i}]`;
      texts(at, r);
      if (r.build && !p.builds?.some((b) => b.name === r.build)) {
        out.push(`${at}.build: ${r.build} is none of the pipeline's builds`);
      }
      if (r.package && !recorded.includes(r.package)) {
        out.push(`${at}.package: neither this step nor an earlier one records a build of ${r.package}`);
      }
      const problem = r.target.includes('{{') ? null : this.deps.builds?.targetProblem(p.project_id!, r.kind, r.target);
      if (problem) out.push(`${at}.target: ${problem}`);
    });
    return out;
  }

  private placeholderProblems(text: string, where: string, p: PipelineInput, visible: ReadonlySet<string>): string[] {
    const out: string[] = [];
    for (const m of text.matchAll(PLACEHOLDER)) {
      const path = (m[1] ?? '').split('.');
      const [root] = path;
      if (root === 'vars') {
        if (path.length !== 2 || !(path[1]! in p.vars)) out.push(`${where}: {{${m[1]}}} names no var`);
      } else if (root === 'trigger') {
        if (path.length !== 2 || !/^[a-z_]+$/.test(path[1]!)) out.push(`${where}: {{${m[1]}}} is not trigger.<field>`);
      } else if (root === 'builds') {
        if (path.length !== 3 || !(BUILD_FIELDS as readonly string[]).includes(path[2]!)) {
          out.push(`${where}: {{${m[1]}}} is not builds.<name>.<${BUILD_FIELDS.join('|')}>`);
        } else if (!p.builds?.some((b) => b.name === path[1])) {
          out.push(`${where}: {{${m[1]}}} names none of the pipeline's builds`);
        }
      } else if (root === 'steps') {
        if (path.length !== 4 || path[2] !== 'outputs')
          out.push(`${where}: {{${m[1]}}} is not steps.<step>.outputs.<key>`);
        else if (!visible.has(path[1]!)) out.push(`${where}: {{${m[1]}}} names no earlier step`);
      } else {
        out.push(`${where}: {{${m[1]}}} is not a placeholder (vars.*, trigger.*, builds.*, steps.<step>.outputs.*)`);
      }
    }
    return out;
  }

  // ── dry-run ────────────────────────────────────────────────────────────────

  /** `POST /pipelines/:id/test`: the plan, with every check; nothing runs and nothing is sent. */
  async test(
    ref: string,
    body: PipelineTestRequest,
    projectRef: string | undefined,
    caller: PipelineCaller,
    signal: AbortSignal = AbortSignal.timeout(60_000),
  ): Promise<PipelinePlan> {
    const row = this.get(ref, projectRef, caller);
    const checks: PipelineCheck[] = [];
    const def: PipelineInput = { ...row };
    for (const problem of this.problems(def)) checks.push({ check: 'definition', status: 'error', detail: problem });
    if (!row.enabled)
      checks.push({ check: 'enabled', status: 'warn', detail: 'the pipeline is disabled: triggers do not start it' });
    if (row.approval) {
      checks.push({ check: 'approval', status: 'ok', detail: 'a run first waits for the owner’s approval card' });
    }
    if (row.rules.windows?.length) {
      const tz = this.deps.timeZone?.() ?? 'UTC';
      const now = (this.deps.now ?? Date.now)();
      const next = nextWindowStart(now, row.rules.windows, tz);
      checks.push(
        next === now
          ? { check: 'windows', status: 'ok', detail: `inside its windows now (${tz})` }
          : {
              check: 'windows',
              status: 'warn',
              detail:
                row.rules.window_policy === 'skip'
                  ? `outside its windows now (${tz}): a run would be skipped`
                  : `outside its windows now (${tz}): a run would wait until ${next === null ? 'a window opens' : new Date(next).toISOString()}`,
            },
      );
    }
    for (const b of this.deps.builds?.resolve(row.project_id, row.builds) ?? []) {
      const loose = b.build?.image && !b.build.image.digest;
      checks.push({
        check: `build ${b.name}`,
        status: !b.build || (b.build.file && !b.build.artifact_id) ? 'error' : loose ? 'warn' : 'ok',
        detail:
          describeBuild(b) +
          (b.build?.file && !b.build.artifact_id ? ': its file was removed' : '') +
          (loose ? ': recorded without a digest, its tag may move' : ''),
      });
    }
    if (body.vars) {
      for (const k of Object.keys(body.vars)) {
        if (!(k in row.vars))
          checks.push({ check: 'vars', status: 'warn', detail: `--var ${k} is not a var of the pipeline` });
      }
    }
    const trigger = this.triggerPlan(row, body.event);
    const nodes = this.deps.nodes?.();
    const targets = this.deps.targets?.() ?? {};
    const steps = await Promise.all(
      row.steps.map(async (s) => {
        const kind = pipelineTargetKind(s.target);
        const own = targets[kind]?.dryRun;
        const checks = this.stepChecks(s, row, nodes, own !== undefined);
        // The target's own checks: host keys against the pin, and a login with the step's credentials (VM-2192).
        if (own) {
          const extra = await own
            .call(targets[kind], s, row, signal, (name) => this.dryRunSecret(row, name))
            .catch((err: unknown) => [
              { check: 'target', status: 'error' as const, detail: err instanceof Error ? err.message : String(err) },
            ]);
          checks.push(...extra);
        }
        return { name: s.name, target: kind, summary: summary(s), env: this.envOf(row, s), checks };
      }),
    );
    const ok = ![...checks, ...steps.flatMap((s) => s.checks)].some((c) => c.status === 'error');
    return {
      pipeline: row.name,
      version: row.version,
      ok,
      trigger,
      approval: row.approval,
      checks,
      steps,
      rollback_steps: row.rollback_steps.map((s) => ({
        name: s.name,
        target: pipelineTargetKind(s.target),
        summary: summary(s),
      })),
    };
  }

  /**
   * A secret's value for a dry-run login (VM-2192), by the executor's rules: it exists and the pipeline's project may
   * use it. External refs are not read (null: the target skips its login).
   */
  private dryRunSecret(row: Pipeline, name: string): string | null {
    if (parseExternalSecretRef(name)) return null;
    const vault = this.deps.secrets;
    if (!vault?.reveal) throw new Error(`secret ${name}: no vault on this master`);
    const meta = vault.get(name);
    if (!meta) throw new Error(`secret ${name} not found`);
    if (meta.project_ids.length > 0 && (row.project_id === null || !meta.project_ids.includes(row.project_id))) {
      throw new Error(`secret ${name} is not allowed for ${row.project_id ? 'this project' : 'global pipelines'}`);
    }
    return vault.reveal(name);
  }

  /** Env var names a step gets (values are never shown). */
  private envOf(row: Pipeline, s: PipelineStep): string[] {
    return [
      ...Object.keys(row.vars),
      ...row.secrets.map((x) => x.env),
      ...row.builds.flatMap((b) => BUILD_FIELDS.map((f) => buildEnvName(b.name, f))),
      ...Object.keys(s.env ?? {}),
      'VIBEM_PIPELINE',
      'VIBEM_PIPELINE_RUN',
      'VIBEM_TRIGGER_TYPE',
      'VIBEM_TRIGGER_REF',
      'VIBEM_TRIGGER_SHA',
      'VIBEM_TRIGGER_JSON',
      'VIBEM_OUTPUT',
    ];
  }

  private stepChecks(
    s: PipelineStep,
    row: Pipeline,
    nodes: readonly PipelineNodeView[] | undefined,
    targetChecks = false,
  ): PipelineCheck[] {
    const out: PipelineCheck[] = [];
    const t = s.target;
    const integration = (name: string) => {
      const r = integrationByName(this.deps.repos, name);
      if (!r) return;
      const state = r.health.state;
      out.push({
        check: `integration ${name}`,
        status: state === 'failing' ? 'error' : state === 'ok' ? 'ok' : 'warn',
        detail: `health ${state}${r.health.error ? `: ${r.health.error}` : ''}`,
      });
    };
    const onNode = t.node ?? (t.publish && { node: t.publish.node, docker_target: undefined });
    if (onNode && nodes) {
      const wanted = onNode.node;
      const fits = nodes.filter(
        (n) =>
          n.connected &&
          (!wanted || n.name === wanted) &&
          (!onNode.docker_target || n.deploy_targets.includes(onNode.docker_target)),
      );
      const what = [
        wanted ? `node ${wanted}` : 'a ready node',
        onNode.docker_target ? `with deploy target ${onNode.docker_target}` : '',
      ]
        .filter(Boolean)
        .join(' ');
      out.push(
        fits.length
          ? { check: 'node', status: 'ok', detail: `${what}: ${fits.map((n) => n.name).join(', ')}` }
          : { check: 'node', status: 'error', detail: `no connected node fits (${what})` },
      );
    }
    if (t.ssh) {
      if (t.ssh.integration) integration(t.ssh.integration);
      if (!targetChecks)
        out.push(
          t.ssh.host_key
            ? { check: 'host key', status: 'ok', detail: `pinned ${t.ssh.host_key}` }
            : {
                check: 'host key',
                status: 'warn',
                detail: `not pinned yet: the first connection to ${t.ssh.host} records it (a later change fails the step)`,
              },
        );
    }
    if (t.docker?.integration) integration(t.docker.integration);
    if (t.portainer) integration(t.portainer.integration);
    if (t.kubernetes) integration(t.kubernetes.integration);
    if (t.agent) {
      out.push({
        check: 'agent step',
        status: 'warn',
        detail: `starts a ${t.agent.mode} run${t.agent.token_cap ? ` (token cap ${t.agent.token_cap})` : ' without a token cap'}: prefer a command step where a script can check it`,
      });
    }
    if (out.length === 0 && !targetChecks) out.push({ check: 'target', status: 'ok', detail: 'resolved' });
    void row;
    return out;
  }

  /** Which trigger an event would start, with the conditions' verdict; no event = a manual run. */
  private triggerPlan(row: Pipeline, seq: number | undefined): PipelinePlan['trigger'] {
    if (seq === undefined) {
      const manual = row.triggers.some((t) => t.type === 'manual');
      return {
        type: 'manual',
        event_seq: null,
        matches: true,
        detail: manual
          ? 'a manual run'
          : 'a manual run (the pipeline has no manual trigger: only the owner and controllers start it)',
      };
    }
    const event = this.deps.repos.events.list({ after_seq: seq - 1, order: 'asc', limit: 1 })[0];
    if (!event || event.seq !== seq) throw HttpError.notFound(`event ${seq} not found`);
    if (row.project_id && event.project_id !== row.project_id) {
      return { type: event.type, event_seq: seq, matches: false, detail: `event ${seq} belongs to another project` };
    }
    const match = matchingTrigger(row, contextOf(event), triggerLookups(this.deps.repos));
    if (!match) {
      return {
        type: event.type,
        event_seq: seq,
        matches: false,
        detail: `no trigger of the pipeline matches ${event.type}`,
      };
    }
    const { trigger: hit, ctx } = match;
    if (ctx.actor.startsWith('pipeline:')) {
      return {
        type: hit.type,
        event_seq: seq,
        matches: false,
        detail: 'events caused by a pipeline never start pipelines',
      };
    }
    const cond = row.rules.if ?? {};
    const pass = whenMatches({ events: [event.type], if: cond as JsonObject } as never, ctx);
    return {
      type: hit.type,
      event_seq: seq,
      matches: pass,
      detail: pass
        ? `trigger ${hit.type} matches ${event.type}${Object.keys(cond).length ? ' and the conditions hold' : ''}`
        : `trigger ${hit.type} matches ${event.type}, but the conditions do not hold`,
    };
  }
}

/**
 * The `merge_to` of the repo an event names (by `repo_id`, else by name in the event's project), for `merge` triggers
 * without `branch` on `repo.pushed` (VM-1799: no publisher puts `merge_to` into the event data).
 */
export function eventMergeTo(repos: Pick<Repositories, 'repos'>, ctx: AutomationContext): string | undefined {
  const data = (ctx.data ?? {}) as Record<string, unknown>;
  const byId = typeof data.repo_id === 'string' ? repos.repos.get(data.repo_id) : undefined;
  const repo =
    byId ??
    (typeof data.repo === 'string' && ctx.project_id ? repos.repos.getByName(ctx.project_id, data.repo) : undefined);
  return repo?.merge_to ?? undefined;
}

/** What `triggerMatches` looks up beyond the event data. */
export interface TriggerLookups {
  /** The pushed repo's `merge_to` (`eventMergeTo`), for `merge` triggers without `branch`. */
  mergeTo?: (ctx: AutomationContext) => string | undefined;
  /** A milestone by id, for `task` (VM-2020) and `milestone_done` (VM-2702) triggers with `milestone`. */
  milestone?: (id: string) => { id: string; key: string; title: string } | undefined;
}

/** The lookups of `triggerMatches` against the master's repositories; `merge_to` resolved once per event. */
export function triggerLookups(repos: Pick<Repositories, 'repos' | 'milestones'>): TriggerLookups {
  const cache = new Map<AutomationContext, string | undefined>();
  return {
    mergeTo: (c) => {
      if (!cache.has(c)) cache.set(c, eventMergeTo(repos, c));
      return cache.get(c);
    },
    milestone: (id) => repos.milestones.get(id) ?? undefined,
  };
}

/**
 * Runs publish one run.merged per repo, then one run.integrated including the work merged on review.
 * Match that batch once per pipeline, projecting the selected repo into the usual merge fields for
 * conditions and trigger variables. Terminal merges and external pushes keep their individual events.
 */
export function matchingTrigger(p: Pipeline, ctx: AutomationContext, lookups: TriggerLookups = {}) {
  if (ctx.type !== 'run.integrated') {
    const trigger = p.triggers.find((t) => triggerMatches(t, ctx, lookups));
    return trigger ? { trigger, ctx } : null;
  }
  const data = ctx.data as {
    mode?: string;
    repos?: { repo: string; base: string; branch?: string; status: string; sha?: string }[];
  };
  if (!ctx.run_id || data.mode === 'pull_request' || !Array.isArray(data.repos)) return null;
  let first: { trigger: PipelineTrigger; ctx: AutomationContext } | null = null;
  for (const trigger of p.triggers) {
    if (trigger.type !== 'merge') continue;
    for (const m of data.repos) {
      if (m.status !== 'merged' && m.status !== 'fast_forward') continue;
      if (trigger.repo && trigger.repo !== m.repo) continue;
      if (trigger.branch && trigger.branch !== m.base && trigger.branch !== m.branch) continue;
      const selected = {
        ...ctx,
        data: { ...data, repo: m.repo, base: m.base, branch: m.branch, result: { status: m.status, sha: m.sha } },
      };
      const match = { trigger, ctx: selected };
      if (whenMatches({ events: [ctx.type], if: p.rules.if ?? {} } as never, selected)) return match;
      first ??= match;
    }
  }
  return first; // preserve the normal conditions verdict for the plan and the fire log
}

/**
 * Whether an event is one a trigger fires on (§17.45.3; schedules, webhooks and manual runs have no event).
 * `lookups.mergeTo` resolves the pushed repo's `merge_to` (`eventMergeTo`); a push fires a `merge` trigger without
 * `branch` only on that branch (or `data.merge_to` when the event carries one), never on a hard-coded `main`.
 * A `task` trigger's `milestone` (key, title or id) is compared with the task's `milestone_id` through
 * `lookups.milestone` (VM-2020); a task without a milestone never matches it. A `milestone_done` trigger's `milestone`
 * is compared the same way with the milestone of the event (VM-2702).
 */
export function triggerMatches(t: PipelineTrigger, ctx: AutomationContext, lookups: TriggerLookups = {}): boolean {
  const data = (ctx.data ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  switch (t.type) {
    case 'task': {
      const to = str(data.to) ?? (ctx.type === 'task.done' ? 'done' : undefined);
      if (!(ctx.type === 'task.updated' || ctx.type === 'task.done') || to !== t.to) return false;
      const task = (data.task ?? {}) as Record<string, unknown>;
      if (t.task_type && task.type !== t.task_type) return false;
      if (t.labels?.length) {
        const labels = Array.isArray(task.labels) ? task.labels : [];
        if (!t.labels.every((l) => labels.includes(l))) return false;
      }
      if (t.milestone && !taskMilestoneMatches(t.milestone, str(task.milestone_id), lookups.milestone)) return false;
      return true;
    }
    case 'milestone_done':
      return (
        ctx.type === 'milestone.done' && (!t.milestone || doneMilestoneMatches(t.milestone, data, lookups.milestone))
      );
    case 'merge': {
      if (ctx.type !== 'run.merged' && ctx.type !== 'repo.pushed') return false;
      if (ctx.type === 'run.merged') {
        const status = (data.result as { status?: string } | undefined)?.status;
        if (ctx.run_id || (status !== 'merged' && status !== 'fast_forward')) return false;
      }
      if (t.repo && str(data.repo) !== t.repo) return false;
      if (ctx.type === 'repo.pushed') {
        const branch = str(data.branch);
        if (branch === undefined || data.after === null) return false;
        if (t.branch) return branch === t.branch;
        const target = str(data.merge_to) ?? lookups.mergeTo?.(ctx);
        return target !== undefined && branch === target;
      }
      return !t.branch || str(data.branch) === t.branch || str(data.base) === t.branch;
    }
    case 'tag':
      return (
        ctx.type === 'repo.tagged' &&
        (!t.repo || str(data.repo) === t.repo) &&
        (!t.pattern || globMatch(t.pattern, str(data.tag) ?? ''))
      );
    case 'ci':
      // A completed CI workflow run (VM-1845): by workflow name or file, branch, conclusion.
      return (
        ctx.type === WORKFLOW_RUN_EVENT &&
        data.trusted === true &&
        matchesWorkflow(
          {
            workflow: str(data.workflow) ?? '',
            branch: str(data.branch) ?? '',
            ...(str(data.workflow_file) ? { workflow_file: str(data.workflow_file)! } : {}),
          },
          { workflow: t.workflow, branch: t.branch },
        ) &&
        (!t.conclusion || str(data.conclusion) === t.conclusion)
      );
    default:
      return false;
  }
}

/** A trigger's `milestone` names this milestone: its key or title (any case), or its id. */
function milestoneNamed(ref: string, m: { id?: string; key?: string; title?: string }): boolean {
  const name = ref.trim().toLowerCase();
  return [m.id, m.key, m.title].some((v) => v !== undefined && v.trim().toLowerCase() === name);
}

/** The finished milestone of a `milestone.done` event, whose data has its id and key but no title. */
function doneMilestoneMatches(
  ref: string,
  data: Record<string, unknown>,
  milestone: TriggerLookups['milestone'],
): boolean {
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  const id = str(data.id);
  if (milestoneNamed(ref, { id, key: str(data.key), title: str(data.title) })) return true;
  const m = id ? milestone?.(id) : undefined;
  return !!m && milestoneNamed(ref, m);
}

/** A task trigger's `milestone` names the task's milestone. */
function taskMilestoneMatches(
  ref: string,
  milestoneId: string | undefined,
  milestone: TriggerLookups['milestone'],
): boolean {
  if (!milestoneId) return false;
  if (ref === milestoneId) return true;
  const m = milestone?.(milestoneId);
  return !!m && milestoneNamed(ref, m);
}

function globMatch(pattern: string, text: string): boolean {
  const re = new RegExp(
    `^${pattern
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.')}$`,
  );
  return re.test(text);
}

/** Two SHA256 fingerprints are the same (OpenSSH prints them without the base64 padding). */
const sameFingerprint = (a: string, b: string) => a.replace(/=+$/, '') === b.replace(/=+$/, '');

/** One line per step: where it runs and what it does. */
/** The SSH endpoint a step connects to (an ssh step, or a docker step with an ssh:// url), host lower-cased. */
function sshEndpointOf(
  s: PipelineStep,
  integrationUrl?: (name: string) => string | null,
): { host: string; port: number; host_key: string | null; host_public_key: string | null } | null {
  if (s.target.ssh) {
    return {
      host: s.target.ssh.host.toLowerCase(),
      port: s.target.ssh.port ?? 22,
      host_key: s.target.ssh.host_key ?? null,
      host_public_key: s.target.ssh.host_public_key ?? null,
    };
  }
  const d = s.target.docker;
  const url = d?.integration ? (integrationUrl?.(d.integration) ?? null) : d?.url;
  if (!url?.startsWith('ssh://')) return null;
  try {
    const e = dockerEndpoint(url);
    return {
      host: e.host.toLowerCase(),
      port: e.port,
      host_key: s.target.docker?.host_key ?? null,
      host_public_key: s.target.docker?.host_public_key ?? null,
    };
  } catch {
    return null;
  }
}

export function summary(s: PipelineStep): string {
  const t = s.target;
  const cmd = s.run ? `: ${s.run.split('\n')[0]!.slice(0, 120)}` : '';
  if (t.node) {
    const where = [
      t.node.node ? `node ${t.node.node}` : 'a ready node',
      t.node.docker_target ? `deploy target ${t.node.docker_target}` : '',
    ]
      .filter(Boolean)
      .join(', ');
    return `container on ${where}, checkout of ${t.node.repos?.join(', ') ?? 'all repos'}${cmd}`;
  }
  if (t.ssh)
    return `ssh ${t.ssh.integration ?? `${t.ssh.user ?? ''}@${t.ssh.host}${t.ssh.port ? `:${t.ssh.port}` : ''}`}${cmd}`;
  if (t.docker) return `docker ${t.docker.integration ?? t.docker.url ?? ''}${cmd}`;
  if (t.portainer)
    return `portainer ${t.portainer.integration}: stack ${t.portainer.stack} on endpoint ${t.portainer.endpoint}`;
  if (t.kubernetes) {
    const what = t.kubernetes.helm
      ? `helm ${t.kubernetes.helm.release} (${t.kubernetes.helm.chart})`
      : `apply ${t.kubernetes.manifests?.join(', ')}`;
    return `kubernetes ${t.kubernetes.integration}/${t.kubernetes.namespace}: ${what}`;
  }
  if (t.http) return `${t.http.method ?? 'GET'} ${t.http.url} (expect ${(t.http.expect_status ?? [200]).join('/')})`;
  if (t.publish) {
    const g = t.publish;
    const what = s.run ? `the export of${cmd.slice(1)}` : g.dir;
    return `publish ${what} to ${g.to}${g.branch ? ` ${g.branch}` : ''}${g.tag ? ` as ${g.tag}` : ''} (after the owner approved the diff)`;
  }
  if (t.agent) return `agent ${t.agent.mode} run: ${t.agent.instruction.split('\n')[0]!.slice(0, 120)}`;
  if (t.git) {
    const g = t.git;
    const on = `${g.repo ?? 'the repo'} on ${g.integration ?? 'repo_host'}`;
    if (g.action === 'merge') return `git merge ${g.from} into ${g.into} (${on}, merge commit, never forced)`;
    if (g.action === 'tag') return `git tag ${g.name} at ${g.ref} (${on})`;
    if (g.action === 'read_file') return `git read ${g.path}${g.field ? ` ${g.field}` : ''} of ${g.ref} (${on})`;
    if (g.action === 'check_tag') return `git check_tag: ${g.name} must not exist yet (${on})`;
    if (g.action === 'set_version') {
      const to = g.bump === 'patch' ? `the patch after ${g.version}` : g.version;
      return `git set_version: ${to} on ${g.ref} in ${g.files?.length ?? 0} files (${on}, one commit)`;
    }
    if (g.action === 'run_ci') return `git run_ci: start ${g.workflow} on ${g.ref} (${on})`;
    if (g.action === 'wait_ci') {
      const which = g.run_id ? `run ${g.run_id}` : `the newest run on ${g.ref}${g.sha ? ` of ${g.sha}` : ''}`;
      return `git wait_ci: ${g.workflow} ${which} ends green (${on})`;
    }
    return `git check_ci of ${g.ref} (${on})`;
  }
  return 'unknown target';
}
