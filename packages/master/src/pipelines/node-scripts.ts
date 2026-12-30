/**
 * Node scripts (task 356, kept for pipelines by VM-991): a shell command in a fresh checkout of the project's repos
 * inside a run-image container on a node — the transport of the pipeline `node`, `docker`, `portainer` and `kubernetes`
 * step targets (VM-848..851). {@link NodeScripts.dispatch} picks a connected node (by name, by deploy target or the
 * first ready one), gets a **read-scoped** git token of the project's machine account under the script's own label
 * (through the run dispatcher: same principal, same repo access as a run and the same per-principal queue, so a script
 * never downgrades or races a run's tokens), sends `script.run` and waits for the exit. The node fetches the session
 * env with `secrets.request` (the script id): {@link NodeScripts.sessionTarget} admits it for the node it was sent to
 * while it runs, and {@link NodeScripts.sessionEnv} adds the git credentials and the step env.
 */
import {
  REGISTRY_AUTH_ENV,
  REGISTRY_IMAGES_PROTOCOL,
  SCRIPT_FILES_PROTOCOL,
  SCRIPT_SHARED_PROTOCOL,
  SCRIPT_TOOLS_PROTOCOL,
  type Artifact,
  type Node,
  type Project,
  type RegistryAccess,
  type ScriptCheckout,
  type ScriptFile,
  type ScriptRunResult,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { sessionReadProxyEnv, type GitReadProxy } from '../git/read-proxy.js';
import type { JobContext } from '../jobs/index.js';
import type { NodeService } from '../nodes/service.js';
import { runStartRepo } from '../runs/dispatch.js';

/** Token label of a script's git token at the provider: one per script, so parallel scripts never revoke each other's. */
export const scriptGitToken = (id: string) => `vibem-script-${id.toLowerCase()}`;
/** The nodes reconnect after a master restart with a back-off of at most 30 s; twice that (VM-2261). */
export const NODE_RETURN_MS = 60_000;
const NODE_RETURN_POLL_MS = 200;
/** CPU and PID limits of a script container (memory comes from the action). */
const SCRIPT_CPUS = 1;
const SCRIPT_PIDS = 512;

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

export interface NodeScriptsDeps {
  repos: Pick<Repositories, 'projects' | 'repos'> & Partial<Pick<Repositories, 'nodes'>>;
  nodes: Pick<NodeService, 'runScript' | 'connectedNodes' | 'protocolOf'> &
    Partial<Pick<NodeService, 'deployTargetsOf' | 'deployTargetsInfo' | 'stopScript'>>;
  git?: ScriptGit;
  /** The master's git proxy (task VM-971): scripts clone their repos in their container through it. */
  readProxy?: Pick<GitReadProxy, 'issue' | 'revoke'>;
  log?: (msg: string, data?: Record<string, unknown>) => void;
  /**
   * How long after the master's start a script waits for a node that has not connected again yet instead of failing
   * (VM-2261, {@link NODE_RETURN_MS}); absent: no wait.
   */
  nodeReturnMs?: number;
  /**
   * The project's registry access (task VM-208, `RegistryService.imageAccess`): steps on a deploy target get it
   * node-only, so the deploy-target socket can push and pull the project's images; null with the reason when there is
   * none.
   */
  registryAccess?: (
    project: Project,
  ) => { access: RegistryAccess | null; reason: string | null; problem?: string } | null;
}

/** What a script reports to; `untimed` runs a wait that the caller's own timeout leaves out (VM-2261). */
export type ScriptContext = Pick<JobContext, 'log' | 'progress' | 'signal'> & {
  untimed?: <T>(wait: () => Promise<T>) => Promise<T>;
};

/** Options of {@link NodeScripts.dispatch}. */
export interface ScriptExecuteOptions {
  /** Hand the project's registry access to the node (steps on a deploy target, task VM-208). */
  registry?: boolean;
  /** Wait up to this long for a stopped script's result instead of rejecting at once (pipeline steps, VM-2259). */
  stopWaitMs?: number;
}

interface ActiveScript {
  id: string;
  project_id: string;
  node_id: string;
  env: Record<string, string>;
  /** A pipeline step (VM-848): the container gets only `env` (its step env), none of the project's vault secrets. */
  isolated?: boolean;
  /** Artifacts its node may stream (`files`). */
  files?: ReadonlySet<string>;
  /** The file it may store, until its node sent one (`collect`). */
  collect?: ScriptCollect & { sent?: boolean; result?: CollectedFile };
}

/** A file a pipeline step built (VM-3148): its path in the checkout and whose it is. */
export interface ScriptCollect {
  path: string;
  pipeline_run_id: string;
  /** Who the artifact is created by. */
  actor: string;
}

/** The stored file, or why there is none. */
export type CollectedFile = { artifact_id: string } | { error: string };

/** What {@link NodeScripts.dispatch} sends (a pipeline step, task VM-848). */
export interface ScriptDispatch {
  /** Script id (the session id the node asks `secrets.request` with). */
  id: string;
  project_id: string;
  command: string;
  timeout_s: number;
  memory_mb: number;
  deploy_target?: string;
  checkout?: ScriptCheckout;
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
  /** Stored files the script gets (VM-3142, protocol 52). */
  files?: ScriptFile[];
  /** The file it leaves for the master (VM-3148, protocol 52). */
  collect?: ScriptCollect;
}

export class NodeScripts {
  private readonly active = new Map<string, ActiveScript>();
  private readonly startedAt = performance.now();

  constructor(private readonly deps: NodeScriptsDeps) {}

  /** The script a node may fetch the session env for (`secrets.request`), or null. */
  sessionTarget(id: string): {
    id: string;
    project_id: string;
    node_id: string;
    isolated?: boolean;
  } | null {
    const s = this.active.get(id);
    return s
      ? {
          id: s.id,
          project_id: s.project_id,
          node_id: s.node_id,
          ...(s.isolated ? { isolated: true } : {}),
        }
      : null;
  }

  /** Whether the node may stream this artifact: it runs the script `id` now, which was sent with that file (VM-3142). */
  mayFetch(nodeId: string, id: string, artifactId: string): boolean {
    const s = this.active.get(id);
    return s?.node_id === nodeId && s.files?.has(artifactId) === true;
  }

  /**
   * The file the node sends for the script `id` it runs now (VM-3148): `store` keeps it for the script's project. Null
   * when that script leaves none, runs elsewhere or has sent its file already.
   */
  collect(
    nodeId: string,
    id: string,
    store: (of: ScriptCollect & { project_id: string }) => Promise<Artifact>,
  ): Promise<Artifact> | null {
    const s = this.active.get(id);
    if (s?.node_id !== nodeId || !s.collect || s.collect.sent) return null;
    const { collect } = s;
    collect.sent = true;
    return store({ ...collect, project_id: s.project_id }).then(
      (artifact) => {
        collect.result = { artifact_id: artifact.id };
        return artifact;
      },
      (err: unknown) => {
        collect.result = { error: err instanceof Error ? err.message : String(err) };
        throw err;
      },
    );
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
  pickNode(what = 'scripts', target?: string, minProtocol = 17, name?: string): Node {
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
   * {@link pickNode}, but shortly after the master's start it waits while a node that could take the script has not
   * connected again (VM-2261): pipeline runs start before the server listens. Rejects with pickNode's error when every
   * such node is back or the time is over, and when `ctx.signal` aborts.
   */
  private async awaitNode(
    ctx: Pick<ScriptContext, 'log' | 'signal' | 'untimed'>,
    ...args: Parameters<NodeScripts['pickNode']>
  ): Promise<Node> {
    const name = args[3];
    const mayReturn = () => {
      if (performance.now() - this.startedAt >= (this.deps.nodeReturnMs ?? 0)) return false;
      const connected = new Set(this.deps.nodes.connectedNodes().map((n) => n.id));
      return (this.deps.repos.nodes?.list() ?? []).some(
        (n) =>
          !connected.has(n.id) &&
          (name === undefined || n.name === name) &&
          n.status !== 'cordoned' &&
          n.status !== 'draining',
      );
    };
    try {
      return this.pickNode(...args);
    } catch (err) {
      if (!mayReturn()) throw err;
    }
    ctx.log(`the master has just started: waiting for ${name === undefined ? 'a node' : `node ${name}`} to reconnect`);
    const wait = async () => {
      for (;;) {
        await abortable(new Promise<void>((resolve) => setTimeout(resolve, NODE_RETURN_POLL_MS)), ctx.signal);
        try {
          return this.pickNode(...args);
        } catch (err) {
          if (!mayReturn()) throw err;
        }
      }
    };
    return ctx.untimed ? ctx.untimed(wait) : wait();
  }

  /**
   * {@link REGISTRY_AUTH_ENV} for a script's node (task VM-208): only a node that keeps it node-only (protocol 31)
   * gets it; kind none adds nothing and says nothing.
   */
  private registryEnv(ctx: Pick<JobContext, 'log'>, project: Project, node: Node): Record<string, string> {
    const res = this.deps.registryAccess?.(project);
    if (!res) return {};
    if (!res.access) {
      if (res.problem || res.reason !== 'not_configured')
        ctx.log(`registry images: not available (${res.problem ?? res.reason})`);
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

  /**
   * Sends `script.run` for a command in a fresh checkout on a node and waits for its end (git token, read proxy token
   * and session env issued for the script id, revoked after it); resolves with the node's raw result whatever the exit.
   * Rejects when nothing ran (no node, no project) or `ctx.signal` aborted (a node of protocol 42 is told to stop the
   * script, VM-1152; an older one ends it at its timeout). With `opts.stopWaitMs` an abort other than the master's
   * shutdown waits that long for the stopped script's result and resolves with it (VM-2259: its output, `ctx.signal`
   * stays aborted). `shared`: the script ran in the shared workspace
   * `params.workspace_key` (the node speaks protocol 42). `collected`: the file of `params.collect`, when the script
   * succeeded.
   */
  async dispatch(
    ctx: ScriptContext,
    params: ScriptDispatch,
    what = 'scripts',
    opts: ScriptExecuteOptions = {},
  ): Promise<{ res: ScriptRunResult; node: Node; shared: boolean; collected?: CollectedFile }> {
    const project = this.deps.repos.projects.get(params.project_id);
    if (!project) throw new Error(`project ${params.project_id} no longer exists`);
    const all = this.deps.repos.repos.list(project.id);
    const wanted = params.repos;
    const missing = wanted?.filter((r) => !all.some((x) => x.name === r)) ?? [];
    if (missing.length) throw new Error(`the project has no repo ${missing.join(', ')}`);
    const repos = all.filter((r) => !wanted || wanted.includes(r.name)).map(runStartRepo);
    const node = await this.awaitNode(
      ctx,
      what,
      params.deploy_target,
      params.files?.length || params.collect
        ? SCRIPT_FILES_PROTOCOL
        : params.tools
          ? SCRIPT_TOOLS_PROTOCOL
          : params.checkout
            ? 32
            : 17,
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
    const collect: ActiveScript['collect'] = params.collect && { ...params.collect };
    this.active.set(id, {
      id,
      project_id: project.id,
      node_id: node.id,
      env: { ...params.session_env, ...env, ...proxyEnv },
      ...(params.isolated ? { isolated: true } : {}),
      ...(params.files?.length ? { files: new Set(params.files.map((f) => f.artifact_id)) } : {}),
      ...(collect ? { collect } : {}),
    });
    let res: ScriptRunResult;
    let running: Promise<ScriptRunResult> | undefined;
    try {
      running = this.deps.nodes.runScript(node.id, {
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
        ...(params.tools ? { tools: true } : {}),
        ...(shared ? { workspace_key: params.workspace_key } : {}),
        ...(params.files?.length ? { files: params.files } : {}),
        ...(collect ? { collect: { path: collect.path } } : {}),
      });
      res = await abortable(running, ctx.signal);
    } catch (err) {
      if (!ctx.signal.aborted || !running || !sharedProto || !this.deps.nodes.stopScript) throw err;
      // A cancel stops the container on the node (VM-1152) instead of letting it run to its timeout.
      const stopped = this.deps.nodes.stopScript(node.id, id).catch((e: unknown) => {
        this.deps.log?.('the script could not be stopped on its node', {
          job_id: id,
          error: e instanceof Error ? e.message : String(e),
        });
        return false;
      });
      const late =
        opts.stopWaitMs && ctx.signal.reason !== 'shutdown'
          ? await stoppedResult(running, stopped, opts.stopWaitMs)
          : null;
      if (!late) throw err;
      res = late;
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
    if (!collect || res.exit_code !== 0) return { res, node, shared };
    // What the master stored itself counts, not what the node says about it.
    const collected = collect.result ?? { error: res.collect_error ?? `node ${node.name} sent no file` };
    return { res, node, shared, collected };
  }
}

/**
 * Rejects when the job is cancelled or the master shuts down. {@link NodeScripts.dispatch} then sends the node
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

/** The result of a script told to stop; null when the node does not run it, failed it or took longer than `waitMs`. */
async function stoppedResult(
  running: Promise<ScriptRunResult>,
  stopped: Promise<boolean>,
  waitMs: number,
): Promise<ScriptRunResult | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      running.catch(() => null),
      // Not running there (any more): a result it sent came before this answer.
      new Promise<null>((resolve) => void stopped.then((ok) => (ok ? undefined : resolve(null)))),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), waitMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function abortError(signal: AbortSignal): Error {
  const reason = signal.reason === 'shutdown' ? 'the master shut down' : 'the job was cancelled';
  return new Error(`${reason} while the script ran (the node stops it at its timeout)`);
}
