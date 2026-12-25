/**
 * Node updates on the owner's approval (task VM-196, follow-up of the VM-37 decision "check and report only, no
 * standing root"). The node's own check reports pending OS updates (`nodes/updates.ts`); the global controller turns a
 * report into a plan — exact commands, why, the expected downtime — and calls `POST /nodes/:id/update`. The route is
 * destructive: a controller's call raises the owner's confirmation card with the plan and runs only once the owner
 * approved exactly that body (`confirmations/`).
 *
 * Root comes only from a provisioning probe on the machine (tasks 420/503/504), which the owner starts with the
 * bootstrap line (Nodes → Add machine) — VibeMachine installs no root helper of its own. The plan runs inside a probe
 * session of its own; afterwards the probe uninstalls itself and its record is deleted (its secret no longer
 * authenticates), so nothing on the machine accepts root commands from the master until the owner runs a bootstrap
 * line again. While the plan runs the node is cordoned (no new runs); with runs active it is cordoned first and the
 * call waits up to `drain_wait_s` for them to end (else 409 `runs_active`); its status is restored afterwards. The
 * session that made the call is not waited for (VM-2890): it waits for the plan itself. The plan runs in the master, so
 * a step that ends that session (a Docker restart) does not end the plan; the result is on the confirmation. Every
 * command, its exit and the end of its output go into the node's activity (`node.update.step`, `node.update.finished`
 * events with `node_id`; the event bus redacts secrets).
 */
import { randomBytes } from 'node:crypto';
import {
  MACHINE_UPDATE_JOB,
  NodeUpdatePlanRequest,
  type FixStepResult,
  type JobAccepted,
  type JsonObject,
  type Node,
  type NodeOsUpdates,
  type NodeCordonReason,
  type NodeStatus,
  type NodeUpdatePlanResult,
  type Probe,
  type ProbeCommand,
  type ProbeExecResult,
  type Run,
} from '@vibem/shared';
import { parseUpdateOutput, UPDATE_SCRIPT } from '@vibem/node';
import { checkPlanSteps, probeOfNode, redactResult, skippedNote } from '../doctor/diagnostics.js';
import { HttpError } from '../errors.js';
import {
  planEnd,
  planParams,
  skippedStep,
  stepTitle,
  type CommandLog,
  type MachineJobs,
  type RunningCommand,
} from './machine-jobs.js';
import { describeCommand } from './probes.js';
import { PROBE_REMOVE_SCRIPT } from './provision-agent.js';

/** The probe operations an update plan uses (`ProbeService`). */
export interface UpdatePlanProbes {
  list(): Probe[];
  openSession(probeId: string, sessionId: string, actor: string): void;
  closeSession(probeId: string, sessionId: string, actor: string): void;
  exec(
    probeId: string,
    sessionId: string,
    command: ProbeCommand,
    opts: {
      timeout_s: number;
      actor: string;
      node_id?: string | undefined;
      onOutput?: RunningCommand['onChunk'] | undefined;
      job_id?: string | undefined;
    },
  ): Promise<ProbeExecResult>;
  remove(probeId: string, actor: string): boolean;
}

export interface NodeUpdatePlansOptions {
  probes: UpdatePlanProbes;
  nodes: {
    list(): Node[];
    get(id: string): Node | undefined;
    getByName(name: string): Node | undefined;
    setState(id: string, patch: { status?: NodeStatus; cordon_reason?: NodeCordonReason | null }): Node | undefined;
  };
  /** Runs at work on the node (queued, starting, running); `idle` ones have no container there (VM-2358). */
  activeRuns: (nodeId: string) => Run[];
  publish?: (event: { type: string; actor: string; node_id: string; summary: string; data: JsonObject }) => void;
  /** Redacts secrets in the steps' output that is answered, as the job log does (VM-2841). */
  redact?: (text: string) => string;
  /** Runs a plan as a job (`wait: false`, VM-3036). */
  machineJobs?: Pick<MachineJobs, 'start'>;
  now?: () => number;
  /** Waits between drain checks (tests shorten it). */
  sleep?: (ms: number) => Promise<void>;
  drainPollMs?: number;
}

/** Output kept per step in the activity (the tail; the full output is the call's answer). */
const OUTPUT_TAIL = 2000;

const tail = (text: string, max = OUTPUT_TAIL) => (text.length > max ? `…${text.slice(-(max - 1))}` : text);

/** A plan that runs as a job is read in the Machine console: its refusal names no option of the API (VM-3039). */
function jobRefusal(err: unknown, node: string): unknown {
  const d = err instanceof HttpError ? (err.details as { reason?: unknown; runs?: string[] } | undefined) : undefined;
  if (d?.reason !== 'runs_active') return err;
  const runs = d.runs ?? [];
  return new Error(
    `runs are still active on ${node} (${runs.slice(0, 5).join(', ')}): run the plan again when they ended, or wait longer for them`,
  );
}

export class NodeUpdatePlans {
  /** Nodes with a plan running: a second plan for the same node waits for the first (409 `busy`). */
  private readonly running = new Set<string>();

  constructor(private readonly opts: NodeUpdatePlansOptions) {}

  /** Refuses a plan before the owner is asked (bad steps, unknown node). */
  check(nodeRef: string, input: NodeUpdatePlanRequest): void {
    checkPlanSteps(NodeUpdatePlanRequest.parse(input).steps);
    this.node(nodeRef);
  }

  private node(ref: string): Node {
    const node = this.opts.nodes.get(ref) ?? this.opts.nodes.getByName(ref);
    if (!node) throw HttpError.notFound(`node ${ref.slice(0, 80)} not found`);
    return node;
  }

  /** {@link apply} as a job (`wait: false`), after its checks: the probe, no other plan running there. */
  start(nodeRef: string, input: NodeUpdatePlanRequest, actor: string, callerRun?: string): JobAccepted {
    const jobs = this.opts.machineJobs;
    if (!jobs) throw new HttpError(503, 'unavailable', 'this master runs no jobs');
    const req = NodeUpdatePlanRequest.parse(input);
    checkPlanSteps(req.steps);
    const { node } = this.ready(nodeRef);
    const redact = this.opts.redact ?? String;
    const steps = req.steps.map((s) => ({ title: s.title, command: redact(describeCommand(s.command)) }));
    return jobs.start(
      MACHINE_UPDATE_JOB,
      { node_id: node.id, actor, params: { ...planParams(req.reason, steps), downtime: req.downtime } },
      async (log) => {
        const r = await this.apply(nodeRef, req, actor, callerRun, log).catch((err: unknown) => {
          throw jobRefusal(err, node.name);
        });
        return planEnd(r.steps, {
          probe_name: r.probe_name,
          probe_removed: r.probe_removed,
          updates_after: r.updates_after?.count ?? null,
        });
      },
    );
  }

  /** The node and the probe a plan runs through; 409 `no_probe` or `busy`. */
  private ready(nodeRef: string): { node: Node; probe: Probe } {
    const node = this.node(nodeRef);
    const { probe, skipped } = probeOfNode(this.opts.probes.list(), node, this.opts.nodes.list());
    if (!probe) {
      throw new HttpError(
        409,
        'conflict',
        `no connected probe on ${node.name}'s machine: ask the owner to run the bootstrap line there (Nodes → Add ` +
          `machine, named like the node); it gives root for this plan only and is removed afterwards — then repeat the call${skippedNote(skipped)}`,
        { reason: 'no_probe', node: node.name, ...(skipped.length ? { skipped_probes: skipped } : {}) },
      );
    }
    if (this.running.has(node.id)) {
      throw new HttpError(409, 'conflict', `an update plan is already running on ${node.name}`, { reason: 'busy' });
    }
    return { node, probe };
  }

  /**
   * `callerRun`: the session run that made the call; it is at work itself and not waited for (VM-2890). `log`: the job
   * the plan runs as.
   */
  async apply(
    nodeRef: string,
    input: NodeUpdatePlanRequest,
    actor: string,
    callerRun?: string,
    log?: CommandLog,
  ): Promise<NodeUpdatePlanResult> {
    const req = NodeUpdatePlanRequest.parse(input);
    const dangers = checkPlanSteps(req.steps);
    const { node, probe } = this.ready(nodeRef);
    this.running.add(node.id);
    const before = node.status;
    let cordoned = false;
    try {
      // Cordon: no new runs while the machine changes; wait for the active ones when the caller allows it.
      if (before === 'ready') {
        this.opts.nodes.setState(node.id, { status: 'cordoned', cordon_reason: 'update_plan' });
        cordoned = true;
        this.publish(actor, node, 'node.update.cordoned', `${node.name} cordoned for an update plan`, {});
        log?.note(`${node.name} takes no new runs while the plan runs.`);
      }
      await this.drain(node, req.drain_wait_s, callerRun, log);
      let steps: FixStepResult[];
      let updatesAfter: NodeOsUpdates | null = null;
      let removed = false;
      try {
        steps = await this.run(node, probe, req, dangers, actor, log);
        // The node's own check reports again only every 6 h: read the pending updates now.
        updatesAfter = await this.readUpdates(probe, actor);
      } finally {
        // Whatever happened once root was used: no root access stays behind.
        removed = await this.removeProbe(probe, actor);
      }
      log?.note(removed ? 'The probe is removed.' : 'The probe could not be removed from the machine.');
      if (updatesAfter) log?.note(`${updatesAfter.count} updates of the system are pending now.`);
      const ok = steps.every((s) => s.status === 'ok');
      const result: NodeUpdatePlanResult = {
        node_id: node.id,
        node_name: node.name,
        probe_id: probe.id,
        probe_name: probe.name,
        ok,
        steps,
        cordoned,
        probe_removed: removed,
        updates_after: updatesAfter,
      };
      this.publish(
        actor,
        node,
        'node.update.finished',
        `update plan on ${node.name}: ${ok ? 'all steps ok' : 'a step failed'}; ${
          updatesAfter ? `${updatesAfter.count} updates pending now` : 'pending updates unknown'
        }; probe ${removed ? 'removed' : 'NOT removed'}`,
        {
          reason: tail(req.reason, 1000),
          downtime: req.downtime,
          ok,
          steps: steps.map((s) => ({ title: s.title, command: s.command, status: s.status })),
          updates_after: (updatesAfter ?? null) as unknown as JsonObject,
          probe_removed: removed,
        },
      );
      return result;
    } finally {
      // Only its own cordon: the owner may have cordoned the node meanwhile (task VM-450).
      const now = this.opts.nodes.get(node.id);
      if (cordoned && now?.status === 'cordoned' && now.cordon_reason === 'update_plan') {
        this.opts.nodes.setState(node.id, { status: before });
        this.publish(actor, node, 'node.update.uncordoned', `${node.name} back to ${before} after the update plan`, {});
      }
      this.running.delete(node.id);
    }
  }

  /** Waits up to `waitS` for the node's runs except the caller's own to end; 409 `runs_active` when some are left. */
  private async drain(node: Node, waitS: number, callerRun?: string, log?: CommandLog): Promise<void> {
    const now = this.opts.now ?? Date.now;
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const end = now() + waitS * 1000;
    let told = false;
    for (;;) {
      if (log?.signal.aborted) throw HttpError.conflict('cancelled before the plan started');
      const active = this.opts.activeRuns(node.id).filter((r) => r.id !== callerRun);
      if (active.length === 0) return;
      if (now() >= end) {
        throw new HttpError(
          409,
          'conflict',
          `${active.length} run(s) still active on ${node.name} (${active
            .slice(0, 5)
            .map((r) => r.id)
            .join(', ')}): repeat the same call when they ended, or with a longer drain_wait_s (needs a new approval)`,
          { reason: 'runs_active', node: node.name, runs: active.slice(0, 20).map((r) => r.id) },
        );
      }
      if (!told) log?.note(`Waiting for ${active.length} active run(s) to end, up to ${Math.round(waitS / 60)} min.`);
      told = true;
      await sleep(Math.min(this.opts.drainPollMs ?? 5000, Math.max(1, end - now())));
    }
  }

  private async run(
    node: Node,
    probe: Probe,
    req: ReturnType<typeof NodeUpdatePlanRequest.parse>,
    dangers: ReturnType<typeof checkPlanSteps>,
    actor: string,
    log?: CommandLog,
  ): Promise<FixStepResult[]> {
    const steps: FixStepResult[] = [];
    log?.note(`(as root through the probe "${probe.name}")`);
    await this.inSession(probe, actor, async (session) => {
      let failed = false;
      for (const [i, step] of req.steps.entries()) {
        const base = { title: step.title, command: describeCommand(step.command), dangers: dangers[i]! };
        if (failed || log?.signal.aborted) {
          log?.note(skippedStep(i, req.steps.length, step.title));
          steps.push({ ...base, status: 'skipped', result: null });
          continue;
        }
        // A probe that went away (a reboot step, a lost connection) fails the step instead of the call.
        const running = log?.command(step.command, stepTitle(i, req.steps.length, step.title));
        const raw = await this.opts.probes
          .exec(probe.id, session, step.command, {
            timeout_s: step.timeout_s,
            actor,
            node_id: node.id,
            ...(log ? { onOutput: running?.onChunk, job_id: log.jobId } : {}),
          })
          .catch((err: unknown): ProbeExecResult => ({
            ok: false,
            exit_code: null,
            signal: null,
            timed_out: false,
            stdout: '',
            stderr: '',
            truncated: false,
            error: err instanceof Error ? err.message : String(err),
          }));
        running?.end(raw);
        const result = redactResult(raw, this.opts.redact);
        failed = !result.ok;
        steps.push({ ...base, status: result.ok ? 'ok' : 'failed', result });
        this.publish(
          actor,
          node,
          'node.update.step',
          `${node.name} update step ${i + 1}/${req.steps.length} "${step.title}": ${
            result.ok ? 'ok' : (result.error ?? `exit ${result.exit_code ?? result.signal}`)
          }`,
          {
            step: i + 1,
            title: step.title,
            command: base.command,
            exit_code: result.exit_code,
            timed_out: result.timed_out,
            stdout: tail(result.stdout),
            stderr: tail(result.stderr),
          },
        );
      }
    });
    return steps;
  }

  /** The machine's pending OS updates after the plan (the node's read-only check script, run on the host). */
  private async readUpdates(probe: Probe, actor: string): Promise<NodeOsUpdates | null> {
    try {
      const res = await this.inSession(probe, actor, (s) =>
        this.opts.probes.exec(probe.id, s, { script: UPDATE_SCRIPT }, { timeout_s: 120, actor }),
      );
      if (!res.ok) return null;
      return parseUpdateOutput(res.stdout, 'host', new Date((this.opts.now ?? Date.now)()).toISOString());
    } catch {
      return null;
    }
  }

  /** Uninstalls the probe on the machine and deletes its record (its secret stops working even if that failed). */
  private async removeProbe(probe: Probe, actor: string): Promise<boolean> {
    await this.inSession(probe, actor, (s) =>
      this.opts.probes.exec(probe.id, s, { script: PROBE_REMOVE_SCRIPT }, { timeout_s: 60, actor }),
    ).catch(() => undefined);
    return this.opts.probes.remove(probe.id, actor);
  }

  private async inSession<T>(probe: Probe, actor: string, fn: (session: string) => Promise<T>): Promise<T> {
    const session = `update-${randomBytes(6).toString('hex')}`;
    this.opts.probes.openSession(probe.id, session, actor);
    try {
      return await fn(session);
    } finally {
      this.opts.probes.closeSession(probe.id, session, actor);
    }
  }

  private publish(actor: string, node: Node, type: string, summary: string, data: JsonObject): void {
    this.opts.publish?.({ type, actor, node_id: node.id, summary, data: { node: node.name, ...data } });
  }
}
