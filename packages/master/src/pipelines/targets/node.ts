/**
 * The `node` pipeline target (SPEC §17.45.2, task VM-848): a step's command in a run-image container on a node with a
 * fresh checkout of the project's repos — the node's `script.run`, as deployments used it (§17.12): a read-only git
 * credential per step, revoked after it, nothing pushed, `memory_mb` (1024), 1 CPU, a node deploy target's Docker
 * socket with `docker_target`.
 *
 * - **What is checked out**: `ref` (`branch`, `tag`, or `commit` in every repo the step checks out), else the
 *   trigger's (a tag; a merge's commit in its repo, the branch elsewhere), else the merge branch heads. Every later
 *   node step of the same pipeline run checks out the **commits the first one got**, so build and deploy see the same
 *   code. (Files a step leaves are not shared yet: each step has its own checkout, VM-1152.)
 * - **Env**: the step's env reaches the container like a run's secrets (the node fetches it with `secrets.request`;
 *   never in the container config, a message or a log), and **only** it: no other project vault secret. The command
 *   itself travels the same way (`VIBEM_STEP_COMMAND`, unset before it runs) inside the `$VIBEM_OUTPUT` wrapper.
 * - **Timeout**: the step's, enforced by the node (at most 2 h). An abort (cancel, shutdown) stops waiting; the node
 *   ends the container at that timeout (no `script.stop` yet, VM-1152).
 */
import type { PipelineStep, ScriptCheckout } from '@vibem/shared';
import { ulid } from 'ulid';
import type { AutomationScripts } from '../../automations/scripts.js';
import type {
  PipelineStepContext,
  PipelineStepResult,
  PipelineTargetPipeline,
  PipelineTargetRunner,
} from '../targets.js';
import { MarkerSplitter, outputMarker, wrapCommand } from './shell.js';

const DEFAULT_MEMORY_MB = 1024;
/** `script.run.timeout_s` at most (protocol). */
export const MAX_TIMEOUT_S = 2 * 3600;
export const DEFAULT_TIMEOUT_MIN = 15;
/** Env name the command reaches the container under. */
export const STEP_COMMAND_ENV = 'VIBEM_STEP_COMMAND';

export interface NodeTargetOptions {
  scripts: Pick<AutomationScripts, 'dispatch'>;
  /** Script ids (tests pass fixed ones). */
  newId?: () => string;
}

export type NodeSettings = NonNullable<PipelineStep['target']['node']>;

function settings(step: PipelineStep): NodeSettings {
  const t = step.target.node;
  if (!t) throw new Error(`step ${step.name} is not a node step`);
  return t;
}

/** The checkout a step asks for: its own `ref`, else the trigger's; null = the merge branch heads. */
export function stepCheckout(
  t: NodeSettings,
  trigger: PipelineStepContext['run']['trigger'],
  repos: readonly string[] | undefined,
): ScriptCheckout | null {
  if (t.ref?.branch) return { branch: t.ref.branch };
  if (t.ref?.tag) return { tag: t.ref.tag };
  if (t.ref?.commit) {
    if (!repos?.length) throw new Error('ref.commit needs repos (which repo the commit is in)');
    return { commits: Object.fromEntries(repos.map((r) => [r, t.ref!.commit!])) };
  }
  const ref = trigger.ref;
  if (ref?.startsWith('refs/tags/')) return { tag: ref.slice('refs/tags/'.length) };
  const repo = typeof trigger.data.repo === 'string' ? trigger.data.repo : null;
  if (trigger.sha && repo && (!repos || repos.includes(repo))) return { commits: { [repo]: trigger.sha } };
  if (ref) return { branch: ref.replace(/^refs\/heads\//, '') };
  return null;
}

export class NodeTarget implements PipelineTargetRunner {
  /** Commits the first node step of a run checked out (later steps use them). */
  private readonly commits = new Map<string, Record<string, string>>();

  constructor(private readonly opts: NodeTargetOptions) {}

  validate(step: PipelineStep, pipeline: PipelineTargetPipeline): string[] {
    const t = settings(step);
    const out: string[] = [];
    if (pipeline.project_id === null) {
      out.push('a node step needs a project to check out (global pipelines: use ssh or http)');
    }
    if (t.ref?.commit && !t.repos?.length) out.push('ref.commit needs repos (which repos the commit is in)');
    return out;
  }

  run(ctx: PipelineStepContext): Promise<PipelineStepResult> {
    return this.runOnNode(ctx, settings(ctx.step));
  }

  /**
   * One step as `script.run` (also the docker target's transport, VM-849): `extra.prelude` and `extra.epilogue` are
   * shell text around the command inside the wrapper (the epilogue runs whatever the command's exit and may append to
   * `$VIBEM_OUTPUT`), `extra.env` adds session env, `extra.tools` mounts the project's tools.
   */
  async runOnNode(
    ctx: PipelineStepContext,
    t: NodeSettings,
    extra: {
      prelude?: string;
      epilogue?: string;
      env?: Record<string, string>;
      tools?: boolean;
      what?: string;
      /** The command instead of the step's `run` (targets without one, e.g. portainer), and how the log shows it. */
      command?: { script: string; display: string };
    } = {},
  ): Promise<PipelineStepResult> {
    const projectId = ctx.run.project_id;
    if (!projectId) throw new Error(`a ${extra.what ?? 'node'} step needs a project to check out`);
    // A step's own ref wins; else the commits earlier node steps of the run got (for the repos it checks out).
    const earlier = Object.entries(this.commits.get(ctx.run.id) ?? {}).filter(([r]) => !t.repos || t.repos.includes(r));
    const checkout: ScriptCheckout | null =
      !t.ref && earlier.length ? { commits: Object.fromEntries(earlier) } : stepCheckout(t, ctx.run.trigger, t.repos);
    const minutes = ctx.step.timeout_minutes ?? DEFAULT_TIMEOUT_MIN;
    const timeoutS = Math.min(minutes * 60, MAX_TIMEOUT_S);
    if (minutes * 60 > MAX_TIMEOUT_S) ctx.log(`vibem: the node stops a step after ${MAX_TIMEOUT_S / 3600} h\n`);
    const marker = outputMarker();
    const command = wrapCommand(
      [
        extra.prelude,
        `vibem_cmd="$${STEP_COMMAND_ENV}"; unset ${STEP_COMMAND_ENV}; sh -c "$vibem_cmd"`,
        ...(extra.epilogue ? ['vibem_step_rc=$?', extra.epilogue, '(exit "$vibem_step_rc")'] : []),
      ]
        .filter(Boolean)
        .join('\n'),
      marker,
    );
    const noted = (line: string) => ctx.log(`vibem: ${line}\n`);
    const { res, node } = await this.opts.scripts.dispatch(
      { log: noted, progress: () => undefined, signal: ctx.signal },
      {
        id: (this.opts.newId ?? ulid)(),
        project_id: projectId,
        command,
        display: extra.command?.display ?? ctx.step.run ?? 'true',
        timeout_s: timeoutS,
        memory_mb: t.memory_mb ?? DEFAULT_MEMORY_MB,
        ...(t.docker_target ? { deploy_target: t.docker_target } : {}),
        ...(checkout ? { checkout } : {}),
        ...(t.repos ? { repos: t.repos } : {}),
        ...(t.node ? { node: t.node } : {}),
        ...(extra.tools ? { tools: true } : {}),
        session_env: { ...ctx.env, ...extra.env, [STEP_COMMAND_ENV]: extra.command?.script ?? ctx.step.run ?? 'true' },
        isolated: true,
      },
      `pipeline ${extra.what ?? 'node'} steps`,
      { registry: t.docker_target !== undefined },
    );
    if (res.commits && Object.keys(res.commits).length) {
      const known = this.commits.get(ctx.run.id) ?? {};
      const fresh = Object.entries(res.commits).filter(([r]) => !(r in known));
      this.commits.set(ctx.run.id, { ...Object.fromEntries(fresh), ...known });
      noted(
        `checked out ${Object.entries(res.commits)
          .map(([r, c]) => `${r}@${c.slice(0, 12)}`)
          .join(', ')} on ${node.name}` +
          (fresh.length ? ' (later node steps of this run check out the same commits)' : ''),
      );
    }
    if (res.truncated) noted('earlier output cut (the node keeps the last 64 KiB)');
    const split = new MarkerSplitter(marker, (text) => ctx.log(text));
    split.write(res.output.endsWith('\n') || !res.output ? res.output : `${res.output}\n`);
    const output = split.end();
    if (res.timed_out) throw new Error(`timed out on node ${node.name} after ${timeoutS} s`);
    if (res.oom) throw new Error(`killed on node ${node.name}: out of memory (${t.memory_mb ?? DEFAULT_MEMORY_MB} MB)`);
    return { exit_code: res.exit_code ?? 1, ...(output ? { output } : {}) };
  }

  cleanup(runId: string): Promise<void> {
    this.commits.delete(runId);
    return Promise.resolve();
  }
}
