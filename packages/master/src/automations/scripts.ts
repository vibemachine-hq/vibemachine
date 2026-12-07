/**
 * Automation scripts (task 356): the `script` action of an automation runs a shell command in a fresh checkout of the
 * project's repos inside a run-image container on a node. The action enqueues a master job `automation_script`
 * (one attempt); its runner picks a connected node (protocol ≥ 17), gets a **read-scoped** git token of the project's
 * machine account under its own label (through the run dispatcher: same principal, same repo access as a run and the
 * same per-principal queue, so a script never downgrades or races a run's tokens), sends `script.run` and waits for
 * the exit. The node fetches the session env with `secrets.request` (the script id = the job id):
 * {@link AutomationScripts.sessionTarget} admits it for the node it was sent to while it runs, and
 * {@link AutomationScripts.sessionEnv} adds the git credentials. The output tail goes into the job log; a non-zero
 * exit, a timeout or an OOM kill fails the job. Every outcome is reported back to the automation (execution row,
 * `automation.executed|failed`, the rule's failure item) exactly once: a job aborted by cancel or shutdown reports a
 * failure, a requeued attempt whose execution already ended does nothing, and {@link AutomationScripts.recover} fails
 * executions whose job a master restart ended.
 */
import {
  JOB_TERMINAL,
  REGISTRY_AUTH_ENV,
  REGISTRY_IMAGES_PROTOCOL,
  SCRIPT_SHARED_PROTOCOL,
  SCRIPT_TOOLS_PROTOCOL,
  type JsonObject,
  type Node,
  type NodeHealthCheck,
  type Project,
  type RegistryAccess,
  type ScriptCheckout,
  type ScriptRunResult,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { sessionReadProxyEnv, type GitReadProxy } from '../git/read-proxy.js';
import type { JobContext, JobRunner } from '../jobs/index.js';
import type { NodeService } from '../nodes/service.js';
import { runStartRepo } from '../runs/dispatch.js';

export const AUTOMATION_SCRIPT_JOB = 'automation_script';
/** Token label of a script's git token at the provider: one per script, so parallel scripts never revoke each other's. */
export const scriptGitToken = (id: string) => `vibem-script-${id.toLowerCase()}`;
/** CPU and PID limits of a script container (memory comes from the action). */
const SCRIPT_CPUS = 1;
const SCRIPT_PIDS = 512;
/** Lines of the output tail repeated in a failure message. */
const FAILURE_TAIL_LINES = 15;

/** Parameters of an `automation_script` job. */
export interface ScriptJobParams {
  automation_id: string;
  execution_id: string;
  project_id: string;
  command: string;
  timeout_s: number;
  memory_mb: number;
}

export type ScriptOutcome = { ok: true; result: Record<string, unknown> } | { ok: false; error: string };

/** Git tokens of scripts (the run dispatcher in app.ts). */
export interface ScriptGit {
  issue(
    projectId: string,
    slug: string,
    repos: ReturnType<typeof runStartRepo>[],
    tokenName: string,
  ): Promise<Record<string, string> | null>;
  revoke(slug: string, tokenName: string): Promise<void>;
}

export interface AutomationScriptsDeps {
  repos: Pick<Repositories, 'projects' | 'repos' | 'jobs'>;
  nodes: Pick<NodeService, 'runScript' | 'connectedNodes' | 'protocolOf'> &
    Partial<Pick<NodeService, 'deployTargetsOf' | 'deployTargetsInfo' | 'stopScript'>>;
  git?: ScriptGit;
  /** The master's git proxy (task VM-971): scripts clone their repos in their container through it. */
  readProxy?: Pick<GitReadProxy, 'issue' | 'revoke'>;
  /** Whether the execution still waits for its script (a requeued attempt after it ended must not run again). */
  pending?: (params: ScriptJobParams) => boolean;
  /** Reports the script's end to the automation (wired to `AutomationService.scriptEnded`). */
  onEnded?: (params: ScriptJobParams, jobId: string, outcome: ScriptOutcome) => void;
  log?: (msg: string, data?: Record<string, unknown>) => void;
  /**
   * The project's registry access (task VM-208, `RegistryService.imageAccess`): deployments get it node-only, so the
   * deploy-target socket can push and pull the project's images; null with the reason when there is none.
   */
  registryAccess?: (project: Project) => { access: RegistryAccess | null; reason: string | null } | null;
}

/** Options of {@link AutomationScripts.execute}. */
export interface ScriptExecuteOptions {
  /** Hand the project's registry access to the node (deployments, task VM-208). */
  registry?: boolean;
}

interface ActiveScript {
  id: string;
  project_id: string;
  node_id: string;
  env: Record<string, string>;
  /** A deployment's environment (VM-259): which vault scope its container gets. */
  environment?: { id: string; gated: boolean };
  /** A pipeline step (VM-848): the container gets only `env` (its step env), none of the project's vault secrets. */
  isolated?: boolean;
}

/** What {@link AutomationScripts.dispatch} sends (a pipeline step, task VM-848, or an automation script). */
export interface ScriptDispatch {
  /** Script id (the session id the node asks `secrets.request` with). */
  id: string;
  project_id: string;
  command: string;
  timeout_s: number;
  memory_mb: number;
  deploy_target?: string;
  checkout?: ScriptCheckout;
  health_checks?: NodeHealthCheck[];
  environment?: { id: string; gated: boolean; vars?: Record<string, string> };
  /** Only these repos (names) are checked out; absent = all. */
  repos?: readonly string[];
  /** A node by name instead of the first ready one. */
  node?: string;
  /** Session env the container gets (node-delivered like secrets: never in the container config or a message). */
  session_env?: Record<string, string>;
  /** The container gets only `session_env` and the git credentials, no project vault secrets. */
  isolated?: boolean;
  /** The command as the log shows it (default `command`). */
  display?: string;
  /** The project's tools in the container (a pipeline docker step, VM-849; protocol 40). */
  tools?: boolean;
  /**
   * A checkout shared with the other scripts of this key on the node (VM-1152, protocol 42: `script.run.workspace_key`);
   * dropped for an older node (the script gets its own checkout: {@link dispatch}'s `shared` says which).
   */
  workspace_key?: string;
}

export class AutomationScripts {
  private readonly active = new Map<string, ActiveScript>();

  constructor(private readonly deps: AutomationScriptsDeps) {}

  /** The script a node may fetch the session env for (`secrets.request`), or null. */
  sessionTarget(id: string): {
    id: string;
    project_id: string;
    node_id: string;
    environment?: { id: string; gated: boolean };
    isolated?: boolean;
  } | null {
    const s = this.active.get(id);
    return s
      ? {
          id: s.id,
          project_id: s.project_id,
          node_id: s.node_id,
          ...(s.environment ? { environment: s.environment } : {}),
          ...(s.isolated ? { isolated: true } : {}),
        }
      : null;
  }

  /** Git credentials of an active script (node-side clone; the read token also reaches the container). */
  sessionEnv(id: string): Record<string, string> {
    return { ...this.active.get(id)?.env };
  }

  /**
   * The node a script runs on: a connected, ready node that speaks `script.run` (first by name). With a deploy target
   * (task VM-231) only a node that declares that target in its hello; none → an error that names the target and the
   * nodes it looked at.
   */
  pickNode(what = 'automation scripts', target?: string, minProtocol = 17, name?: string): Node {
    const connected = this.deps.nodes.connectedNodes();
    if (name !== undefined && !connected.some((n) => n.name === name)) {
      throw new Error(`node ${name} is not connected`);
    }
    const ready = connected
      .filter((n) => name === undefined || n.name === name)
      .filter((n) => n.status === 'ready' && (this.deps.nodes.protocolOf(n.id) ?? 0) >= minProtocol)
      .sort((a, b) => a.name.localeCompare(b.name));
    if (name !== undefined && !ready.length) {
      throw new Error(`node ${name} cannot run ${what} now (not ready or older than protocol ${minProtocol})`);
    }
    if (target === undefined) {
      const node = ready[0];
      if (!node) throw new Error(`no connected node can run ${what} (needs a ready node of protocol ${minProtocol})`);
      return node;
    }
    const node = ready.find((n) => this.deps.nodes.deployTargetsOf?.(n.id).includes(target));
    if (node) return node;
    const seen = ready.length
      ? ` (ready nodes: ${ready
          .map((n) => {
            const targets = this.deps.nodes.deployTargetsOf?.(n.id) ?? [];
            // A node that refused this very target says why (VM-257), e.g. it names the node's own instance.
            const refused = this.deps.nodes.deployTargetsInfo?.(n.id)?.refused.find((r) => r.name === target);
            return (
              `${n.name}: ${targets.length ? targets.join(', ') : 'no targets'}` +
              `${refused ? ` (refused ${target}: ${refused.reason})` : ''}`
            );
          })
          .join('; ')})`
      : ' (no ready node is connected)';
    throw new Error(
      `no connected node has the deploy target ${target}${seen}: declare it in deploy-targets.json in the ` +
        `node's data dir (SPEC §17.12) and restart the node`,
    );
  }

  /**
   * {@link REGISTRY_AUTH_ENV} for a deployment's node (task VM-208): only a node that keeps it node-only (protocol 31)
   * gets it; kind none adds nothing and says nothing (behaviour unchanged).
   */
  private registryEnv(ctx: Pick<JobContext, 'log'>, project: Project, node: Node): Record<string, string> {
    const res = this.deps.registryAccess?.(project);
    if (!res) return {};
    if (!res.access) {
      if (res.reason !== 'not_configured') ctx.log(`registry images: not available (${res.reason})`);
      return {};
    }
    const proto = this.deps.nodes.protocolOf(node.id) ?? 0;
    if (proto < REGISTRY_IMAGES_PROTOCOL) {
      ctx.log(
        `registry images: node ${node.name} speaks protocol ${proto}; update it to ${REGISTRY_IMAGES_PROTOCOL} to push ` +
          'and pull through the registry',
      );
      return {};
    }
    ctx.log(`registry images: ${res.access.prefix}<image>:<tag> (login by the node)`);
    return { [REGISTRY_AUTH_ENV]: JSON.stringify(res.access) };
  }

  /** The job runner; reports every end (also a throw or an abort) to `onEnded` once. */
  runner(): JobRunner {
    return async (ctx) => {
      const params = ctx.params as unknown as ScriptJobParams;
      // A shutdown requeues a running job; its first attempt already reported (the node may even have run it).
      if (this.deps.pending && !this.deps.pending(params)) {
        ctx.log('the automation execution already ended; not running the script again');
        return { skipped: true };
      }
      try {
        const result = await this.execute(ctx, params);
        this.deps.onEnded?.(params, ctx.job.id, { ok: true, result });
        return result as JsonObject;
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        this.deps.onEnded?.(params, ctx.job.id, { ok: false, error });
        throw err;
      }
    };
  }

  /**
   * After a master restart: executions still `running` whose job ended (a restart fails a running one-attempt job
   * without calling its runner) or is gone are reported as failed, and their git tokens revoked.
   */
  recover(executions: readonly { params: ScriptJobParams; jobId: string }[]): void {
    for (const { params, jobId } of executions) {
      const job = this.deps.repos.jobs.get(jobId);
      if (job && !JOB_TERMINAL.includes(job.status)) continue;
      const why = job?.error ?? 'the job is gone';
      this.deps.onEnded?.(params, jobId, { ok: false, error: `the script did not report its end: ${why}` });
      const project = this.deps.repos.projects.get(params.project_id);
      if (project && this.deps.git)
        void this.deps.git.revoke(project.slug, scriptGitToken(jobId)).catch(() => undefined);
    }
  }

  /**
   * Runs `params.command` in a fresh checkout on a node within the job `ctx` (also used by deployments, task 160);
   * resolves with the result (exit, duration, node, `commits` per repo), rejects on a failed exit with the tail.
   */
  async execute(
    ctx: JobContext,
    params: Pick<ScriptJobParams, 'project_id' | 'command' | 'timeout_s' | 'memory_mb'> & {
      /** A deployment's node deploy target (task VM-231): only a node that has it runs the command. */
      deploy_target?: string;
      /**
       * What to check out instead of the merge branch heads (VM-255): needs a node of protocol 32 — an older one would
       * ignore it and run on the heads.
       */
      checkout?: ScriptCheckout;
      /** Health checks the node runs after the command (VM-258; protocol 32). */
      health_checks?: NodeHealthCheck[];
      /** A deployment's environment (VM-259): its secrets scope (gated = only its own) and vars. */
      environment?: { id: string; gated: boolean; vars?: Record<string, string> };
    },
    /** What runs, for messages (`deployments` for deploy actions, task 431). */
    what = 'automation scripts',
    opts: ScriptExecuteOptions = {},
  ): Promise<Record<string, unknown> & { commits: Record<string, string> }> {
    const { res, node } = await this.dispatch(ctx, { ...params, id: ctx.job.id }, what, opts);
    const lines = res.output ? res.output.split('\n') : [];
    if (res.truncated) ctx.log('… (earlier output cut)');
    for (const line of lines) ctx.log(line);
    const seconds = Math.round(res.duration_ms / 100) / 10;
    ctx.log(
      `exit ${res.exit_code ?? '?'} after ${seconds} s${res.timed_out ? ' (timed out)' : ''}${res.oom ? ' (OOM)' : ''}`,
    );
    const result = {
      node_id: node.id,
      exit_code: res.exit_code,
      duration_ms: res.duration_ms,
      timed_out: res.timed_out,
      oom: res.oom,
      commits: res.commits ?? {},
      ...(res.health ? { health: res.health } : {}),
    };
    if (res.exit_code === 0 && !res.timed_out && !res.oom) return result;
    const why = res.timed_out
      ? `timed out after ${params.timeout_s} s`
      : res.oom
        ? `was killed: out of memory (${params.memory_mb} MB)`
        : `exited with code ${res.exit_code ?? 'unknown'}`;
    const tail = lines.slice(-FAILURE_TAIL_LINES).join('\n');
    throw new Error(`the script ${why}${tail ? `:\n${tail}` : ''}`);
  }

  /**
   * Sends `script.run` for a command in a fresh checkout on a node and waits for its end (git token, read proxy token
   * and session env issued for the script id, revoked after it); resolves with the node's raw result whatever the exit.
   * Rejects when nothing ran (no node, no project) or `ctx.signal` aborted (a node of protocol 42 is told to stop the
   * script, VM-1152; an older one ends it at its timeout). `shared`: the script ran in the shared workspace
   * `params.workspace_key` (the node speaks protocol 42).
   */
  async dispatch(
    ctx: Pick<JobContext, 'log' | 'progress' | 'signal'>,
    params: ScriptDispatch,
    what = 'automation scripts',
    opts: ScriptExecuteOptions = {},
  ): Promise<{ res: ScriptRunResult; node: Node; shared: boolean }> {
    const project = this.deps.repos.projects.get(params.project_id);
    if (!project) throw new Error(`project ${params.project_id} no longer exists`);
    const all = this.deps.repos.repos.list(project.id);
    const wanted = params.repos;
    const missing = wanted?.filter((r) => !all.some((x) => x.name === r)) ?? [];
    if (missing.length) throw new Error(`the project has no repo ${missing.join(', ')}`);
    const repos = all.filter((r) => !wanted || wanted.includes(r.name)).map(runStartRepo);
    const node = this.pickNode(
      what,
      params.deploy_target,
      params.tools ? SCRIPT_TOOLS_PROTOCOL : params.checkout || params.health_checks ? 32 : 17,
      params.node,
    );
    const id = params.id;
    const tokenName = scriptGitToken(id);
    const proto = this.deps.nodes.protocolOf(node.id);
    const sharedProto = proto !== null && proto >= SCRIPT_SHARED_PROTOCOL;
    const shared = params.workspace_key !== undefined && sharedProto;
    ctx.log(`$ ${params.display ?? params.command}`);
    ctx.log(
      `node ${node.name}${params.deploy_target ? ` · deploy target ${params.deploy_target}` : ''} · ` +
        `${repos.length} repo(s) · ${params.memory_mb} MB · timeout ${params.timeout_s} s`,
    );
    ctx.progress(5, `checking out on ${node.name}`);
    let env: Record<string, string> = {};
    try {
      env = (await this.deps.git?.issue(project.id, project.slug, repos, tokenName)) ?? {};
    } catch (err) {
      // Best effort like runs: public repos still clone; a private one fails visibly on the node.
      this.deps.log?.('script git credentials could not be issued', {
        job_id: id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (opts.registry) Object.assign(env, this.registryEnv(ctx, project, node));
    // A read-only proxy token (VM-971), revoked below; kept apart from `env`, whose keys decide the git token revoke.
    const proxyEnv = this.deps.readProxy ? sessionReadProxyEnv(this.deps.readProxy, id, project.id) : {};
    this.active.set(id, {
      id,
      project_id: project.id,
      node_id: node.id,
      env: { ...params.session_env, ...env, ...proxyEnv },
      ...(params.isolated ? { isolated: true } : {}),
      ...(params.environment ? { environment: { id: params.environment.id, gated: params.environment.gated } } : {}),
    });
    let res: ScriptRunResult;
    try {
      res = await abortable(
        this.deps.nodes.runScript(node.id, {
          id,
          project_id: project.id,
          project_slug: project.slug,
          command: params.command,
          branch: `vibem/script-${id.toLowerCase()}`,
          timeout_s: params.timeout_s,
          resources: { mem_limit_mb: params.memory_mb, cpus: SCRIPT_CPUS, pids: SCRIPT_PIDS },
          repos,
          ...(params.deploy_target ? { deploy_target: params.deploy_target } : {}),
          ...(params.checkout ? { checkout: params.checkout } : {}),
          ...(params.health_checks ? { health_checks: params.health_checks } : {}),
          ...(params.tools ? { tools: true } : {}),
          ...(shared ? { workspace_key: params.workspace_key } : {}),
          ...(params.environment?.vars && Object.keys(params.environment.vars).length
            ? { env: params.environment.vars }
            : {}),
        }),
        ctx.signal,
      );
    } catch (err) {
      // A cancel stops the container on the node (VM-1152) instead of letting it run to its timeout.
      if (ctx.signal.aborted && sharedProto && this.deps.nodes.stopScript) {
        void this.deps.nodes.stopScript(node.id, id).catch((e: unknown) =>
          this.deps.log?.('the script could not be stopped on its node', {
            job_id: id,
            error: e instanceof Error ? e.message : String(e),
          }),
        );
      }
      throw err;
    } finally {
      this.active.delete(id);
      this.deps.readProxy?.revoke(id);
      if (Object.keys(env).length && this.deps.git) {
        void this.deps.git.revoke(project.slug, tokenName).catch((err: unknown) =>
          this.deps.log?.('script git token could not be revoked', {
            job_id: id,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    }
    return { res, node, shared };
  }
}

/**
 * Rejects when the job is cancelled or the master shuts down. {@link AutomationScripts.dispatch} then sends the node
 * `script.stop` (protocol 42, VM-1152); an older node ends the container at the script's own timeout.
 */
function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

function abortError(signal: AbortSignal): Error {
  const reason = signal.reason === 'shutdown' ? 'the master shut down' : 'the job was cancelled';
  return new Error(`${reason} while the script ran (the node stops it at its timeout)`);
}
