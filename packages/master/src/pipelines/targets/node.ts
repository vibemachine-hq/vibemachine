/**
 * The `node` pipeline target (SPEC §17.45.2, task VM-848): a step's command in a run-image container on a node with a
 * fresh checkout of the project's repos — the node's `script.run`, as deployments used it (§17.12): a read-only git
 * credential per step, revoked after it, nothing pushed, `memory_mb` (1024), 1 CPU, a node deploy target's Docker
 * socket with `docker_target`.
 *
 * - **What is checked out**: `ref` (`branch`, `tag`, or `commit` in every repo the step checks out), else the
 *   trigger's (a tag; a merge's commit in its repo, the branch elsewhere), else the merge branch heads. Every later
 *   node step of the same pipeline run checks out the **commits the first one got**, so build and deploy see the same
 *   code. They are kept on the run (`run.commits`, VM-2476): a run resumed after a master restart and a rerun use them.
 * - **One checkout per run and node** (VM-1152, nodes of protocol 42): the steps without their own `ref` that check
 *   out the same repos on the same node share one workspace (`script.run.workspace_key`), so files a step leaves
 *   (a build's output) are there for the next one. `cleanup(runId)` sends `script.release` to every node the run
 *   used; a node removes a workspace nobody released after 6 h idle. Older nodes: a fresh checkout per step.
 * - **Env**: the step's env reaches the container like a run's secrets (the node fetches it with `secrets.request`;
 *   never in the container config, a message or a log), and **only** it: no other project vault secret. The command
 *   itself travels the same way (`VIBEM_STEP_COMMAND`, unset before it runs) inside the `$VIBEM_OUTPUT` wrapper.
 * - **Input builds** (VM-3142): the file of each is streamed to the node and mounted read-only outside the checkout;
 *   `VIBEM_BUILD_<NAME>_FILE` holds its path (nodes of protocol 52).
 * - **A file the step built** (`record_build.file`, VM-3148): the node stores it as an artifact of the project once the
 *   command succeeded; the upload counts towards the step's timeout.
 * - **Timeout**: the step's, enforced by the node (at most 2 h). An abort (cancel, shutdown) stops waiting and sends
 *   `script.stop` (VM-1152): the node stops the container; an older node ends it at that timeout.
 */
import {
  attachmentFileName,
  attachmentPathName,
  type PipelineStep,
  type ScriptCheckout,
  type ScriptFile,
} from '@vibem/shared';
import { createHash } from 'node:crypto';
import { ulid } from 'ulid';
import type { NodeScripts } from '../../pipelines/node-scripts.js';
import { buildEnvName } from '../build-fields.js';
import type {
  PipelineStepContext,
  PipelineStepResult,
  PipelineTargetPipeline,
  PipelineTargetRunner,
} from '../targets.js';
import { MarkerSplitter, outputMarker, takeEntrypointReports, wrapCommand } from './shell.js';

const DEFAULT_MEMORY_MB = 1024;
/**
 * How long a stopped step's output is waited for (VM-2259): the node gives the container 10 s to stop. Shorter than the
 * executor's `ABORT_GRACE_MS`.
 */
const STOP_WAIT_MS = 15_000;
/** `script.run.timeout_s` at most (protocol). */
export const MAX_TIMEOUT_S = 2 * 3600;
export const DEFAULT_TIMEOUT_MIN = 15;
/** Env name the command reaches the container under. */
export const STEP_COMMAND_ENV = 'VIBEM_STEP_COMMAND';

export interface NodeTargetOptions {
  /** Tests: how long a stopped step's output is waited for (default {@link STOP_WAIT_MS}). */
  stopWaitMs?: number;
  scripts: Pick<NodeScripts, 'dispatch'>;
  /** `script.release` of a run's shared workspaces at cleanup (VM-1152; `NodeService.releaseScriptWorkspace`). */
  release?: (nodeId: string, key: string) => Promise<unknown>;
  log?: (msg: string, data?: Record<string, unknown>) => void;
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

/**
 * The shared workspace key of a run's steps that check out `repos` (VM-1152): lower-case run id and a digest of the
 * sorted repo set (all repos: `*`); within `script.run.workspace_key`'s pattern.
 */
export function sharedWorkspaceKey(runId: string, repos: readonly string[] | undefined): string {
  const set = repos?.length ? [...new Set(repos)].sort().join('\n') : '*';
  return `pipe-${runId.toLowerCase()}-${createHash('sha256').update(set).digest('hex').slice(0, 10)}`;
}

/** The files of the run's input builds for a step's container (VM-3142). */
export function buildFiles(run: PipelineStepContext['run']): ScriptFile[] {
  return (run.builds ?? []).flatMap(({ name, build }) => {
    if (!build?.file) return [];
    if (!build.artifact_id) throw new Error(`the file ${build.file.name} of build ${name} was removed`);
    return [
      {
        env: buildEnvName(name, 'file'),
        name: attachmentPathName(attachmentFileName(build.file.name)),
        artifact_id: build.artifact_id,
        size: build.file.size,
        sha256: build.file.sha256,
      },
    ];
  });
}

export class NodeTarget implements PipelineTargetRunner {
  /** Shared workspaces per run: node id → keys (released at cleanup). */
  private readonly workspaces = new Map<string, Map<string, Set<string>>>();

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
      /**
       * No checkout (VM-1151: ssh/http steps `via_node`, key scans): an empty scratch workspace of its own, no shared
       * workspace, no commits recorded.
       */
      scratch?: boolean;
      /** The input builds' files although `command` replaces the step's own (a publish step runs it inside, VM-3119). */
      buildFiles?: boolean;
      /** A file the command leaves in the checkout, stored as an artifact (the result's `file`). */
      collect?: string;
    } = {},
  ): Promise<PipelineStepResult> {
    const projectId = ctx.run.project_id;
    if (!projectId) {
      throw new Error(
        extra.scratch
          ? `a ${extra.what ?? 'node'} step runs in a container of the pipeline's project: global pipelines have none`
          : `a ${extra.what ?? 'node'} step needs a project to check out`,
      );
    }
    // A step's own ref wins; else the commits earlier node steps of the run (or of the one it reruns) got, for the
    // repos it checks out.
    const earlier = extra.scratch
      ? []
      : Object.entries(ctx.run.commits ?? {}).filter(([r]) => !t.repos || t.repos.includes(r));
    const checkout: ScriptCheckout | null = extra.scratch
      ? null
      : !t.ref && earlier.length
        ? { commits: Object.fromEntries(earlier) }
        : stepCheckout(t, ctx.run.trigger, t.repos);
    if (!extra.scratch && !t.ref && ctx.run.commits === null && !(checkout && 'commits' in checkout)) {
      ctx.log(
        'vibem: the commits of the earlier steps are not known (the run began before VibeMachine recorded them): this ' +
          `step checks out ${checkout ? 'the ref' : 'the branch'} as it is now\n`,
      );
    }
    const minutes = ctx.step.timeout_minutes ?? DEFAULT_TIMEOUT_MIN;
    const timeoutS = Math.min(minutes * 60, MAX_TIMEOUT_S);
    if (minutes * 60 > MAX_TIMEOUT_S) ctx.log(`vibem: the node stops a step after ${MAX_TIMEOUT_S / 3600} h\n`);
    // Commands of the pipeline's own (node and docker steps) get the input builds' files.
    const files = extra.scratch || (extra.command && !extra.buildFiles) ? [] : buildFiles(ctx.run);
    const file = extra.collect ?? (extra.scratch || extra.command ? undefined : ctx.step.record_build?.file);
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
    // A step with its own ref gets its own checkout; the others share one per repo set and node.
    const key = t.ref || extra.scratch ? undefined : sharedWorkspaceKey(ctx.run.id, t.repos);
    const { res, node, shared, collected } = await this.opts.scripts.dispatch(
      { log: noted, progress: () => undefined, signal: ctx.signal, ...(ctx.untimed ? { untimed: ctx.untimed } : {}) },
      {
        id: (this.opts.newId ?? ulid)(),
        project_id: projectId,
        command,
        display: extra.command?.display ?? ctx.step.run ?? 'true',
        timeout_s: timeoutS,
        memory_mb: t.memory_mb ?? DEFAULT_MEMORY_MB,
        ...(t.docker_target ? { deploy_target: t.docker_target } : {}),
        ...(checkout ? { checkout } : {}),
        ...(extra.scratch ? { repos: [] } : t.repos ? { repos: t.repos } : {}),
        ...(t.node ? { node: t.node } : {}),
        ...(extra.tools ? { tools: true } : {}),
        ...(key ? { workspace_key: key } : {}),
        ...(files.length ? { files } : {}),
        ...(file
          ? { collect: { path: file, pipeline_run_id: ctx.run.id, actor: `pipeline:${ctx.run.pipeline_id}` } }
          : {}),
        session_env: { ...ctx.env, ...extra.env, [STEP_COMMAND_ENV]: extra.command?.script ?? ctx.step.run ?? 'true' },
        isolated: true,
      },
      `pipeline ${extra.what ?? 'node'} steps`,
      { registry: t.docker_target !== undefined, stopWaitMs: this.opts.stopWaitMs ?? STOP_WAIT_MS },
    );
    if (shared && key) {
      const nodes = this.workspaces.get(ctx.run.id) ?? new Map<string, Set<string>>();
      const keys = nodes.get(node.id) ?? new Set<string>();
      if (!keys.has(key)) noted(`the checkout on ${node.name} stays for the later node steps of this run`);
      else noted(`in the checkout earlier steps of this run used on ${node.name}`);
      keys.add(key);
      nodes.set(node.id, keys);
      this.workspaces.set(ctx.run.id, nodes);
    }
    if (res.commits && Object.keys(res.commits).length) {
      const known = ctx.run.commits ?? {};
      const fresh = Object.entries(res.commits).filter(([r]) => !(r in known));
      if (fresh.length) ctx.recordCommits(Object.fromEntries(fresh));
      noted(
        `checked out ${Object.entries(res.commits)
          .map(([r, c]) => `${r}@${c.slice(0, 12)}`)
          .join(', ')} on ${node.name}` +
          (fresh.length ? ' (later node steps of this run check out the same commits)' : ''),
      );
    }
    if (res.truncated) noted('earlier output cut (the node keeps the last 64 KiB)');
    const split = new MarkerSplitter(marker, (text) => ctx.log(text));
    const { text, notable } = takeEntrypointReports(res.output);
    split.write(text.endsWith('\n') || !text ? text : `${text}\n`);
    const output = split.end();
    for (const line of notable) ctx.log(`${line}\n`);
    // Stopped at the step's timeout or by a cancel (VM-2259): the output above is logged, the caller names the reason.
    if (ctx.signal.aborted) throw new Error(`stopped on node ${node.name}`);
    if (res.timed_out) throw new Error(`timed out on node ${node.name} after ${timeoutS} s`);
    if (res.oom) throw new Error(`killed on node ${node.name}: out of memory (${t.memory_mb ?? DEFAULT_MEMORY_MB} MB)`);
    return {
      exit_code: res.exit_code ?? 1,
      ...(output ? { output } : {}),
      ...(collected ? { file: collected } : {}),
    };
  }

  /** Releases the run's shared workspaces on their nodes (best effort, never throws). */
  async cleanup(runId: string): Promise<void> {
    const nodes = this.workspaces.get(runId);
    this.workspaces.delete(runId);
    if (!nodes || !this.opts.release) return;
    const release = this.opts.release;
    await Promise.all(
      [...nodes].flatMap(([nodeId, keys]) =>
        [...keys].map((key) =>
          release(nodeId, key).catch((err: unknown) =>
            this.opts.log?.('a pipeline run workspace could not be released (the node removes it when idle)', {
              run_id: runId,
              node_id: nodeId,
              key,
              error: err instanceof Error ? err.message : String(err),
            }),
          ),
        ),
      ),
    );
  }
}
