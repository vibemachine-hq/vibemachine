/**
 * Commands on nodes (task VM-347, SPEC §17.41): `POST /nodes/:id/exec` runs one shell command on a connected node as
 * a `node.exec` job that starts at once (no queue, never repeated by a restart). The command's output streams into the
 * job log (`out| ` / `err| ` lines, redacted by the job service) and its last part into the job result; the job ends
 * `succeeded` on exit code 0, else `failed` with the exit code, timeout or error.
 *
 * `as: node` needs nothing but a connected node of protocol 35. `as: host` (root on the machine) needs the node setting
 * `runtime.allow_host_exec`, which only the owner sets; a controller's call is confirmed by the owner every time (the
 * route is destructive for `as: host`). Every command is audited as `node.exec` in Activity (actor, node, as, command,
 * exit code, duration, job).
 */
import {
  NODE_EXEC_JOB,
  NODE_EXEC_LOG_PREFIX,
  NODE_EXEC_MEMORY_DEFAULT_MB,
  NODE_EXEC_PROTOCOL,
  NODE_EXEC_TAIL_MAX,
  NODE_EXEC_DEFAULT_S,
  nodeSetting,
  type Job,
  type JsonObject,
  type Node,
  type NodeExecAs,
  type NodeExecJobResult,
  type NodeExecRequest,
  type NodeExecResult,
} from '@vibem/shared';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import { prefixedLogLines, type JobContext, type JobService } from '../jobs/service.js';
import type { NodeService } from './service.js';

/** Commands one node runs at once (a stuck command should not pile up more). */
export const NODE_EXEC_MAX_PARALLEL = 4;
/** Characters of the command shown in Activity and the job (the job log has the output, not the command again). */
const SHOWN_MAX = 500;

export interface NodeExecsDeps {
  nodes: Pick<NodeService, 'load' | 'protocolOf' | 'exec'>;
  jobs: Pick<JobService, 'startNow' | 'settled' | 'load'> & {
    running?: (kind: string, nodeId: string) => number;
  };
  events?: EventBus;
  /** Redacts secrets (vault values, known patterns) in what is stored outside the job log. */
  redact?: (text: string) => string;
}

/** The validated input of one command. */
export interface NodeExecInput {
  command: string;
  as: NodeExecAs;
  timeout_s: number;
  memory_mb: number;
  cwd?: string | undefined;
}

/** Keeps the last `max` characters of a stream. */
class Tail {
  private text = '';
  constructor(private readonly max: number) {}
  add(line: string): void {
    this.text += `${line}\n`;
    if (this.text.length > this.max * 2) this.text = this.text.slice(-this.max);
  }
  value(): string {
    return this.text.length > this.max ? this.text.slice(-this.max) : this.text;
  }
}

export class NodeExecs {
  constructor(private readonly deps: NodeExecsDeps) {}

  private redact(text: string): string {
    return this.deps.redact ? this.deps.redact(text) : text;
  }

  /** The input with defaults (the route's parsed body already has them; other callers may omit them). */
  static input(body: NodeExecRequest): NodeExecInput {
    return {
      command: body.command,
      as: body.as ?? 'node',
      timeout_s: body.timeout_s ?? NODE_EXEC_DEFAULT_S,
      memory_mb: body.memory_mb ?? NODE_EXEC_MEMORY_DEFAULT_MB,
      ...(body.cwd ? { cwd: body.cwd } : {}),
    };
  }

  /**
   * Everything that refuses the call before it runs — before a controller's call asks the owner: an unknown node
   * (404), an offline or older node (409 `node_unavailable` / `node_outdated`), root on a node whose owner did not
   * allow it (403 `host_exec_not_allowed`), too many commands running there (409 `busy`).
   */
  check(nodeRef: string, input: Pick<NodeExecInput, 'as'>): Node {
    const node = this.deps.nodes.load(nodeRef);
    const proto = this.deps.nodes.protocolOf(node.id);
    if (proto === null) throw HttpError.conflict('the node is not connected', { reason: 'node_unavailable' });
    if (proto < NODE_EXEC_PROTOCOL) {
      throw HttpError.conflict(`the node speaks protocol ${proto}; update it to run commands on it`, {
        reason: 'node_outdated',
      });
    }
    if (input.as === 'host' && !nodeSetting(node.settings, 'runtime.allow_host_exec')) {
      throw new HttpError(
        403,
        'forbidden',
        `root commands are not allowed on ${node.name}: only the owner turns on its setting runtime.allow_host_exec`,
        { reason: 'host_exec_not_allowed' },
      );
    }
    const running = this.deps.jobs.running?.(NODE_EXEC_JOB, node.id) ?? 0;
    if (running >= NODE_EXEC_MAX_PARALLEL) {
      throw HttpError.conflict(`${node.name} already runs ${running} commands; wait for one to end or cancel it`, {
        reason: 'busy',
      });
    }
    return node;
  }

  /** Starts the command as a job; with `wait`, resolves once it ended (the job in the answer is finished). */
  async start(
    nodeRef: string,
    input: NodeExecInput,
    actor: string,
    wait = false,
  ): Promise<{ job_id: string; job: Job }> {
    const node = this.check(nodeRef, input);
    const shown = this.redact(input.command);
    const job = this.deps.jobs.startNow(
      {
        kind: NODE_EXEC_JOB,
        scope: 'node',
        node_id: node.id,
        params: {
          node_id: node.id,
          as: input.as,
          command: shown.length > SHOWN_MAX ? `${shown.slice(0, SHOWN_MAX - 1)}…` : shown,
          timeout_s: input.timeout_s,
          memory_mb: input.memory_mb,
          cwd: input.cwd ?? null,
        },
        max_attempts: 1,
        created_by: actor,
      },
      (ctx) => this.run(ctx, node, input, actor),
    );
    if (wait) await this.deps.jobs.settled(job.id);
    const current = wait ? this.deps.jobs.load(job.id) : job;
    return { job_id: current.id, job: current };
  }

  private async run(ctx: JobContext, node: Node, input: NodeExecInput, actor: string): Promise<JsonObject> {
    const tails = { stdout: new Tail(NODE_EXEC_TAIL_MAX), stderr: new Tail(NODE_EXEC_TAIL_MAX) };
    const shown = this.redact(input.command);
    ctx.log(`$ ${shown}`);
    ctx.log(
      `(on ${node.name} as ${input.as === 'host' ? 'root' : 'the node user'}; ${input.timeout_s} s, ${input.memory_mb} MB)`,
    );
    ctx.progress(0, `running on ${node.name}`);
    let result: NodeExecResult | undefined;
    let failure: string | undefined;
    try {
      result = await this.deps.nodes.exec(node.id, input, {
        signal: ctx.signal,
        onOutput: (stream, lines) => {
          for (const line of lines) {
            for (const l of prefixedLogLines(NODE_EXEC_LOG_PREFIX[stream], line)) ctx.log(l);
            tails[stream].add(line);
          }
        },
      });
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
    }
    const outcome = result
      ? (result.error ?? (result.exit_code !== null ? `exit ${result.exit_code}` : `killed (${result.signal ?? '?'})`))
      : `not run: ${failure}`;
    if (result)
      ctx.log(`${outcome} after ${(result.duration_ms / 1000).toFixed(1)} s${result.truncated ? ' (output cut)' : ''}`);
    this.audit(node, input, actor, ctx.job.id, result, outcome);
    if (!result) throw new Error(failure ?? 'the command did not run');
    const full: NodeExecJobResult = {
      ...result,
      node_id: node.id,
      node_name: node.name,
      as: input.as,
      stdout_tail: this.redact(tails.stdout.value()),
      stderr_tail: this.redact(tails.stderr.value()),
    };
    if (result.exit_code !== 0 || result.error) {
      // The job fails, but its result (exit code, output tail) is what the caller reads: keep it in the error too.
      throw Object.assign(new Error(`${outcome}${full.stderr_tail ? `: ${lastLine(full.stderr_tail)}` : ''}`), {
        result: full,
      });
    }
    return full as unknown as JsonObject;
  }

  private audit(
    node: Node,
    input: NodeExecInput,
    actor: string,
    jobId: string,
    result: NodeExecResult | undefined,
    outcome: string,
  ): void {
    const shown = this.redact(input.command);
    const cut = shown.length > 200 ? `${shown.slice(0, 199)}…` : shown;
    this.deps.events?.publish({
      type: 'node.exec',
      actor,
      node_id: node.id,
      summary: `exec on ${node.name}${input.as === 'host' ? ' as ROOT' : ''}: ${cut} → ${outcome}`,
      data: {
        node_id: node.id,
        job_id: jobId,
        as: input.as,
        command: shown.length > SHOWN_MAX ? `${shown.slice(0, SHOWN_MAX - 1)}…` : shown,
        exit_code: result?.exit_code ?? null,
        signal: result?.signal ?? null,
        timed_out: result?.timed_out ?? false,
        duration_ms: result?.duration_ms ?? null,
        error: result ? result.error : outcome,
      },
    });
  }
}

function lastLine(text: string): string {
  const lines = text.trimEnd().split('\n');
  const last = lines.at(-1) ?? '';
  return last.length > 300 ? `${last.slice(0, 299)}…` : last;
}
