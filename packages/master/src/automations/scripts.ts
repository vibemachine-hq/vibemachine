/**
 * Automation scripts (task 356): the `script` action of an automation runs a shell command in a fresh checkout of the
 * project's repos inside a run-image container on a node. The action enqueues a master job `automation_script`; its
 * runner picks a connected node (protocol ≥ 17), issues a **read-only** git token for the project's provider repos
 * (machine account `<slug>-scripts`, so it never replaces or downgrades the tokens of a run of the same project),
 * sends `script.run` and waits for the exit. The node fetches the session env with `secrets.request` (the script id
 * = the job id): {@link AutomationScripts.sessionTarget} admits it for the node it was sent to while it runs, and
 * {@link AutomationScripts.sessionEnv} adds the git credentials. The output tail goes into the job log; a non-zero
 * exit, a timeout or an OOM kill fails the job. Every outcome is reported back to the automation (execution row,
 * `automation.executed|failed`, the rule's failure item).
 */
import type { GitProvider, JsonObject, Node, Repo, ScriptRunResult } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { JobContext, JobRunner } from '../jobs/index.js';
import type { NodeService } from '../nodes/service.js';
import { runStartRepo } from '../runs/dispatch.js';

export const AUTOMATION_SCRIPT_JOB = 'automation_script';
/** Token label of a script's git token at the provider: one per script, so parallel scripts never revoke each other's. */
const scriptGitToken = (id: string) => `vibem-script-${id.toLowerCase()}`;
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

export interface AutomationScriptsDeps {
  repos: Pick<Repositories, 'projects' | 'repos'>;
  nodes: Pick<NodeService, 'runScript' | 'connectedNodes' | 'protocolOf'>;
  /** Issues the read-only git token (providers with scoped tokens only). */
  git?: Pick<GitProvider, 'capabilities' | 'issueScopedToken' | 'revokeScopedTokens' | 'name'>;
  /** Registers issued tokens for redaction. */
  redactor?: { addSecret(secret: string): void };
  /** Reports the script's end to the automation (wired to `AutomationService.scriptEnded`). */
  onEnded?: (params: ScriptJobParams, jobId: string, outcome: ScriptOutcome) => void;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

interface ActiveScript {
  id: string;
  project_id: string;
  node_id: string;
  env: Record<string, string>;
}

/** Principal (machine account) of a project's script tokens. */
export const scriptPrincipal = (slug: string) => `${slug}-scripts`;

export class AutomationScripts {
  private readonly active = new Map<string, ActiveScript>();

  constructor(private readonly deps: AutomationScriptsDeps) {}

  /** The script a node may fetch the session env for (`secrets.request`), or null. */
  sessionTarget(id: string): { id: string; project_id: string; node_id: string } | null {
    const s = this.active.get(id);
    return s ? { id: s.id, project_id: s.project_id, node_id: s.node_id } : null;
  }

  /** Git credentials of an active script (node-side clone; the read token also reaches the container). */
  sessionEnv(id: string): Record<string, string> {
    return { ...this.active.get(id)?.env };
  }

  /** The node a script runs on: a connected, ready node that speaks `script.run` (first by name). */
  pickNode(): Node {
    const nodes = this.deps.nodes
      .connectedNodes()
      .filter((n) => n.status === 'ready' && (this.deps.nodes.protocolOf(n.id) ?? 0) >= 17)
      .sort((a, b) => a.name.localeCompare(b.name));
    const node = nodes[0];
    if (!node) throw new Error('no connected node can run automation scripts (needs a ready node of protocol 17)');
    return node;
  }

  /** The job runner; reports every end (also a throw) to `onEnded`. */
  runner(): JobRunner {
    return async (ctx) => {
      const params = ctx.params as unknown as ScriptJobParams;
      try {
        const result = await this.run(ctx, params);
        this.deps.onEnded?.(params, ctx.job.id, { ok: true, result });
        return result as JsonObject;
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        this.deps.onEnded?.(params, ctx.job.id, { ok: false, error });
        throw err;
      }
    };
  }

  private async run(ctx: JobContext, params: ScriptJobParams): Promise<Record<string, unknown>> {
    const project = this.deps.repos.projects.get(params.project_id);
    if (!project) throw new Error(`project ${params.project_id} no longer exists`);
    const repos = this.deps.repos.repos.list(project.id);
    const node = this.pickNode();
    const id = ctx.job.id;
    ctx.log(`$ ${params.command}`);
    ctx.log(`node ${node.name} · ${repos.length} repo(s) · ${params.memory_mb} MB · timeout ${params.timeout_s} s`);
    ctx.progress(5, `checking out on ${node.name}`);
    const env = await this.issueGit(project.slug, repos, id);
    this.active.set(id, { id, project_id: project.id, node_id: node.id, env });
    let res: ScriptRunResult;
    try {
      res = await this.deps.nodes.runScript(node.id, {
        id,
        project_id: project.id,
        project_slug: project.slug,
        command: params.command,
        branch: `vibem/script-${id.toLowerCase()}`,
        timeout_s: params.timeout_s,
        resources: { mem_limit_mb: params.memory_mb, cpus: SCRIPT_CPUS, pids: SCRIPT_PIDS },
        repos: repos.map(runStartRepo),
      });
    } finally {
      this.active.delete(id);
      if (Object.keys(env).length) this.revokeGit(project.slug, id);
    }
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

  /** A read-only token of the script principal for the project's repos on the provider (best effort). */
  private async issueGit(slug: string, repos: readonly Repo[], id: string): Promise<Record<string, string>> {
    const git = this.deps.git;
    if (!git?.capabilities.scopedTokens) return {};
    const onProvider = repos
      .filter((r) => !r.credential)
      .map((r) => ({ r, url: parseUrl(r.remote) }))
      .filter((x): x is { r: Repo; url: URL } => x.url !== null);
    const origin = onProvider[0]?.url.origin;
    if (!origin) return {};
    const names = onProvider
      .filter((x) => x.url.origin === origin)
      .map((x) => ({
        name: x.url.pathname
          .split('/')
          .pop()!
          .replace(/\.git$/, ''),
        access: 'read' as const,
      }));
    try {
      const read = await git.issueScopedToken({
        principal: scriptPrincipal(slug),
        repos: names,
        tokenName: scriptGitToken(id),
        scope: 'read',
      });
      this.deps.redactor?.addSecret(read.token);
      return {
        VIBEM_GIT_USER: read.username,
        VIBEM_GIT_TOKEN: read.token,
        VIBEM_GIT_ORIGIN: origin,
        ...(git.name === 'gitea' ? { VIBEM_GITEA_URL: origin } : {}),
      };
    } catch (err) {
      this.deps.log?.('script git credentials could not be issued', {
        job_id: id,
        error: err instanceof Error ? err.message : String(err),
      });
      return {};
    }
  }

  private revokeGit(slug: string, id: string): void {
    const git = this.deps.git;
    if (!git) return;
    void git.revokeScopedTokens(scriptPrincipal(slug), [scriptGitToken(id)]).catch((err: unknown) =>
      this.deps.log?.('script git token could not be revoked', {
        job_id: id,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}

function parseUrl(remote: string): URL | null {
  try {
    const u = new URL(remote);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : null;
  } catch {
    return null;
  }
}
