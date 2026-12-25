/**
 * Diagnose with controller (SPEC §17.37, task VM-30): the owner's "Diagnose with controller" on a failing check, a
 * node, a run or a job sends the **global controller** a brief — the subject, the related self-test results, the node's
 * state, recent events and the log tail — so its session starts from the facts instead of a blank question. The
 * controller reads more through the existing log routes and {@link DiagnosticsService.inspect} (read-only commands as
 * root on the machine through its probe; without a probe read-only through the node — a throwaway container with the
 * host's `/` read-only at `/host`, non-root, no network, task VM-136), explains the cause and proposes a fix plan. Applying the plan is
 * {@link DiagnosticsService.fix}: a destructive route, so a controller needs the owner's approval of that exact plan
 * (409 `confirmation_required`), and a step that changes remote access (SSH/VPN/network), disks or the kernel/bootloader
 * must be a plan of its own — the owner approves each such step separately. Every command is audited (`probe.exec`)
 * and runs in a diagnostic probe session that exists only for the call. Afterwards the self-test re-runs and its
 * result is returned (to the controller's transcript) or, when the owner applied the plan, posted to the session.
 */
import { randomBytes } from 'node:crypto';
import {
  DiagnosticsInspectRequest,
  FixPlanRequest,
  MACHINE_FIX_JOB,
  MACHINE_INSPECT_JOB,
  type ActivityEvent,
  type DiagnoseRequest,
  type DiagnoseResult,
  nodeDockerState,
  type DiagnosticsInspectResult,
  type DoctorCheck,
  type DoctorReport,
  type DoctorState,
  type DoctorTrigger,
  type FixPlanResult,
  type FixStepResult,
  type Job,
  type JobAccepted,
  type Node,
  type Probe,
  type ProbeCommand,
  type ProbeExecResult,
  type ProvisionDanger,
  type Run,
} from '@vibem/shared';
import { HttpError } from '../errors.js';
import { commandDangers, commandText, mutatesMachine } from '../nodes/provision-guard.js';
import type { OnExecOutput } from '../nodes/exec-output.js';
import {
  commandOutcome,
  planEnd,
  planParams,
  skippedStep,
  stepTitle,
  type CommandLog,
  type MachineJobs,
  type RunningCommand,
} from '../nodes/machine-jobs.js';
import { normalArch } from '../nodes/node-image.js';
import { nodeNameOf } from '../nodes/provision-sessions.js';
import { describeCommand } from '../nodes/probes.js';
import { checkKey } from './service.js';

/** The probe operations diagnostics use (`ProbeService`). */
export interface DiagnosticsProbes {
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
}

export interface DiagnosticsServiceOptions {
  doctor: { state(): DoctorState; run(trigger: DoctorTrigger, actor?: string): Promise<DoctorState> };
  nodes: { list(): Node[] };
  runs?: { get(id: string): Run | undefined };
  jobs?: { get(id: string): Job | undefined; logs(id: string): { line: string }[] };
  /** Recent events, newest first (the activity repository). */
  events?: { list(filter: { run_id?: string; types?: readonly string[]; limit?: number }): ActivityEvent[] };
  /** The run's system log as text (`RunLogService` + `runLogText`). */
  runLog?: (runId: string) => string;
  /** Undefined when this master has no provisioning (no probes): fix answers 503, inspect goes through the node. */
  probes?: DiagnosticsProbes;
  /**
   * Read-only host inspection through a node (`NodeService.inspectHost`, task VM-136): the way in when the machine
   * has no connected probe (task 511 removes it once the machine is a node).
   */
  nodeInspect?: (
    nodeId: string,
    command: ProbeCommand,
    timeoutS: number,
    actor: string,
    opts?: { onOutput?: OnExecOutput | undefined; job_id?: string | undefined },
  ) => Promise<{ node_id: string; node_name: string; result: ProbeExecResult }>;
  /** Runs a call as a job (`wait: false`, VM-3036). */
  machineJobs?: Pick<MachineJobs, 'start'>;
  /** Redacts secrets (vault values, known patterns) in the output that is answered, as the job log does (VM-2841). */
  redact?: (text: string) => string;
  /** Sends a message to the global controller (starting or resuming its session); returns the session. */
  say?: (text: string, actor: string) => Promise<Run>;
}

type ProbeNode = Pick<Node, 'id' | 'name' | 'arch' | 'status' | 'last_heartbeat'>;

/** Interfaces and addresses that are alike on many machines: container and VM bridges, link-local, QEMU's user NAT. */
const SHARED_IFACE = /^(lo|docker|br-|veth|virbr|vnet|cni|flannel|podman|lxc|lxd)/;
const SHARED_ADDRESS = /^(127\.|169\.254\.|10\.0\.2\.15$|::1$|fe80:)/i;

/** Whether the probe's machine has a network address the node reports now: the evidence that both are one machine. */
function sharesAddress(probe: Probe, node: ProbeNode): boolean {
  const own = new Set(
    (node.last_heartbeat?.system?.network?.addresses ?? [])
      .filter((a) => !SHARED_IFACE.test(a.iface) && !SHARED_ADDRESS.test(a.address))
      .map((a) => a.address.toLowerCase()),
  );
  return (probe.inventory?.network ?? []).some(
    (n) => !SHARED_IFACE.test(n.name) && n.addresses.some((a) => own.has(a.toLowerCase())),
  );
}

/** A probe session that lives for one call (diagnostics, an update plan, a removal), not a machine's setup. */
const isCallSession = (id: string) => /^(diag|update|remove)-/.test(id);

/**
 * Why a probe with the node's host name is not taken for the one on its machine; null = it is on that machine: nothing
 * speaks against it and it has an address of the connected node (an offline node's may belong to another machine now).
 */
function notItsProbe(probe: Probe, node: ProbeNode, namesakes: number, nodes: readonly ProbeNode[]): string | null {
  const others = nodes.filter((n) => n.id !== node.id);
  const other = others.find((n) => n.name === probe.name || n.name === nodeNameOf(probe.name));
  if (other) return `it is named like node ${other.name}`;
  if (probe.test_machine) return "it runs in a run's test machine";
  if (probe.sessions.some((s) => !isCallSession(s))) return 'a machine is being set up through it';
  if (node.arch && normalArch(node.arch) !== normalArch(probe.arch)) {
    return `its machine is ${probe.arch}, the node ${normalArch(node.arch)}`;
  }
  if (namesakes > 1) return 'several connected probes have this host name';
  const twin = others.find((n) => n.last_heartbeat?.system?.hostname === node.name);
  if (twin) return `node ${twin.name} has this host name too`;
  if (node.status === 'unreachable') return 'the node is not connected, so nothing shows that it is the same machine';
  if (!sharesAddress(probe, node)) return "it has none of the node's network addresses";
  return null;
}

/**
 * The connected probe on a node's machine: same name, or a node name derived from it. The host name is only a last
 * hint, as machines share default ones (`raspberrypi`) and a joined node has no probe of its own any more: such a probe
 * is taken only with evidence that it is the same machine ({@link notItsProbe}), else named in `skipped` (VM-2437), for
 * {@link skippedNote}.
 */
export function probeOfNode(
  all: readonly Probe[],
  node: ProbeNode,
  nodes: readonly ProbeNode[],
): { probe?: Probe; skipped: { name: string; why: string }[] } {
  const probes = all.filter((p) => p.status === 'connected');
  const named = probes.find((p) => p.name === node.name) ?? probes.find((p) => nodeNameOf(p.name) === node.name);
  if (named) return { probe: named, skipped: [] };
  const namesakes = probes.filter((p) => p.hostname === node.name || p.inventory?.hostname === node.name);
  const skipped: { name: string; why: string }[] = [];
  for (const probe of namesakes) {
    const why = notItsProbe(probe, node, namesakes.length, nodes);
    if (!why) return { probe, skipped: [] };
    skipped.push({ name: probe.name, why });
  }
  return { skipped };
}

/** What a `no_probe` answer says about the probes that were not taken; empty without any. */
export function skippedNote(skipped: readonly { name: string; why: string }[]): string {
  if (!skipped.length) return '';
  const list = skipped.map((s) => `"${cut(s.name, 80)}" (${s.why})`).join(', ');
  return `; not taken although its host name is the same: probe ${list}`;
}

/**
 * The dangers of each step of a root plan (fix or node update); 422 when a dangerous step (remote access, disks,
 * kernel/bootloader) shares its plan with others — checked before the owner is asked, so no approval is raised for a
 * plan that would be refused.
 */
export function checkPlanSteps(steps: readonly { title: string; command: ProbeCommand }[]): ProvisionDanger[][] {
  const dangers = steps.map((s) => commandDangers(s.command));
  const dangerous = dangers.findIndex((d) => d.length > 0);
  if (dangerous >= 0 && steps.length > 1) {
    throw new HttpError(
      422,
      'validation_failed',
      `step ${dangerous + 1} ("${cut(steps[dangerous]!.title, 80)}") changes ${dangers[dangerous]!.join('/')} (remote access, disks or kernel/bootloader): it needs its own approval — send it as a plan with only that step`,
      { reason: 'danger_needs_own_plan', step: dangerous + 1, dangers: dangers[dangerous]! },
    );
  }
  return dangers;
}

/** Lines of logs and events a brief carries (the controller reads more on its own). */
const BRIEF_LOG_LINES = 40;
const BRIEF_EVENTS = 15;
const BRIEF_MAX = 12_000;

/** A command's result with its output redacted. */
export function redactResult(r: ProbeExecResult, redact: ((text: string) => string) | undefined): ProbeExecResult {
  if (!redact) return r;
  return { ...r, stdout: redact(r.stdout), stderr: redact(r.stderr), error: r.error && redact(r.error) };
}

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const tail = (lines: string[], n: number) => lines.slice(-n).map((l) => cut(l, 400));

function checkLine(c: DoctorCheck): string {
  const where = c.node_name ? ` [${c.node_name}]` : '';
  return `- ${c.status.toUpperCase()} \`${c.id}\`${where}: ${c.detail}${c.fix ? `\n  Fix hint: ${c.fix}` : ''}`;
}

export class DiagnosticsService {
  constructor(private readonly opts: DiagnosticsServiceOptions) {}

  private node(ref: string): Node {
    const all = this.opts.nodes.list();
    const n = all.find((x) => x.id === ref) ?? all.find((x) => x.name === ref);
    if (!n) throw HttpError.notFound(`node ${cut(ref, 80)} not found`);
    return n;
  }

  private report(): DoctorReport | null {
    return this.opts.doctor.state().report;
  }

  // ── Brief ─────────────────────────────────────────────────────────────

  /** The diagnostic brief for a subject (throws 404 when the subject does not exist). */
  brief(req: DiagnoseRequest): string {
    const report = this.report();
    const checks = report?.checks ?? [];
    const out: string[] = [];
    let node: Node | undefined;
    switch (req.kind) {
      case 'check': {
        const matching = checks.filter(
          (c) => c.id === req.id && (!req.node_id || c.node_id === req.node_id || c.node_name === req.node_id),
        );
        if (!matching.length) throw HttpError.notFound(`no self-test result ${cut(req.id, 80)} in the last report`);
        const first = matching[0]!;
        out.push(`# Diagnose: self-test check \`${checkKey(first)}\` (${first.title})`, '', ...matching.map(checkLine));
        if (first.node_id) node = this.opts.nodes.list().find((n) => n.id === first.node_id);
        break;
      }
      case 'node':
        node = this.node(req.id);
        out.push(`# Diagnose: node ${node.name}`);
        break;
      case 'run': {
        const run = this.opts.runs?.get(req.id);
        if (!run) throw HttpError.notFound('run not found');
        out.push(
          `# Diagnose: run ${run.id}`,
          '',
          `- Mode ${run.mode}, status ${run.status}, model ${run.model}${run.node_id ? `, node ${this.nodeName(run.node_id)}` : ''}`,
          `- Read more: \`vibem run log ${run.id}\`, \`vibem run show ${run.id}\`, its transcript (\`getRunTranscript\`).`,
        );
        const log = this.opts.runLog?.(run.id).trim();
        if (log) out.push('', '## Run system log (tail)', '```', ...tail(log.split('\n'), BRIEF_LOG_LINES), '```');
        const events = this.opts.events?.list({ run_id: run.id, limit: BRIEF_EVENTS }) ?? [];
        if (events.length) out.push('', '## Recent events of the run', ...events.reverse().map(eventLine));
        if (run.node_id) node = this.opts.nodes.list().find((n) => n.id === run.node_id);
        break;
      }
      case 'job': {
        const job = this.opts.jobs?.get(req.id);
        if (!job) throw HttpError.notFound('job not found');
        out.push(
          `# Diagnose: job ${job.id} (${job.kind})`,
          '',
          `- Status ${job.status}, attempts ${job.attempts}/${job.max_attempts}, runs on ${job.runs_on}${job.node_id ? ` (${this.nodeName(job.node_id)})` : ''}`,
          ...(job.error ? [`- Error: ${cut(job.error, 1000)}`] : []),
        );
        const lines = this.opts.jobs?.logs(job.id).map((l) => l.line) ?? [];
        if (lines.length) out.push('', '## Job log (tail)', '```', ...tail(lines, BRIEF_LOG_LINES), '```');
        if (job.node_id) node = this.opts.nodes.list().find((n) => n.id === job.node_id);
        break;
      }
    }
    if (node) out.push('', ...this.nodeSection(node, checks, req.kind === 'check' ? req.id : null));
    if (req.kind !== 'check' && !node && report) {
      const failing = checks.filter((c) => c.status !== 'ok');
      if (failing.length) out.push('', '## Self-test problems', ...failing.map(checkLine));
    }
    if (report) out.push('', `Last self-test: ${report.finished_at} (${report.trigger}), status ${report.status}.`);
    else out.push('', 'No self-test report yet: run `vibem doctor`.');
    if (req.note?.trim()) out.push('', '## The owner notes', req.note.trim());
    out.push('', DIAGNOSE_STEPS);
    return cut(out.join('\n'), BRIEF_MAX);
  }

  private nodeName(id: string): string {
    return this.opts.nodes.list().find((n) => n.id === id)?.name ?? id;
  }

  private nodeSection(node: Node, checks: DoctorCheck[], skip: string | null): string[] {
    const hb = node.last_heartbeat;
    const out = [
      `## Node ${node.name}`,
      `- Status ${node.status}${node.vibem_version ? `, version ${node.vibem_version}` : ''}, last heartbeat ${hb?.at ?? 'never'}`,
    ];
    if (hb) {
      const facts = [
        { ok: 'Docker ok', down: 'Docker NOT running', host_only: 'no Docker (host runtime only)', unknown: null }[
          nodeDockerState(node)
        ],
        hb.disk ? `disk ${hb.disk.free_mb} of ${hb.disk.total_mb} MB free` : null,
        hb.ram ? `RAM ${hb.ram.free_mb} of ${hb.ram.total_mb} MB free` : null,
        hb.temperature != null ? `${hb.temperature} °C` : null,
        hb.throttling ? `throttling ${hb.throttling}` : null,
      ].filter(Boolean);
      if (facts.length) out.push(`- ${facts.join(', ')}`);
    }
    const { probe } = this.probeOf(node);
    out.push(
      probe
        ? `- Probe on the machine: "${probe.name}" (${probe.status}) — inspect and fix through it.`
        : this.opts.nodeInspect
          ? `- No probe on the machine: \`vibem diag inspect --node ${node.name}\` reads it through the node — read-only, ` +
            "not root, no network: the host's `/` is mounted at `/host` (e.g. `journalctl -D /host/var/log/journal -n 200`, " +
            '`cat /host/etc/fstab`); `systemctl` and `docker` do not work there. A fix needs a probe (the owner runs the ' +
            'bootstrap line from Nodes → Add machine).'
          : '- No connected probe on the machine: inspect/fix need one (Nodes → Add machine runs the bootstrap line on it).',
    );
    const others = checks.filter((c) => c.node_id === node.id && c.status !== 'ok' && c.id !== skip);
    if (others.length) out.push('', `### Other self-test problems of ${node.name}`, ...others.map(checkLine));
    const events = (this.opts.events?.list({ types: ['node', 'probe', 'run.failed'], limit: 200 }) ?? [])
      .filter((e) => e.node_id === node.id || (e.data as { node_id?: unknown }).node_id === node.id)
      .slice(0, BRIEF_EVENTS);
    if (events.length) out.push('', `### Recent events of ${node.name}`, ...events.reverse().map(eventLine));
    return out;
  }

  /** `POST /diagnose`: the brief goes to the global controller as a message (its session starts or resumes). */
  async diagnose(req: DiagnoseRequest, actor: string): Promise<DiagnoseResult> {
    if (!this.opts.say) throw new HttpError(503, 'unavailable', 'this master has no global controller');
    const brief = this.brief(req);
    const run = await this.opts.say(brief, actor);
    return { run_id: run.id, brief };
  }

  // ── Probe access ──────────────────────────────────────────────────────

  private probeOf(node: Node) {
    return probeOfNode(this.opts.probes?.list() ?? [], node, this.opts.nodes.list());
  }

  private target(t: { node?: string | undefined; probe?: string | undefined }): Probe {
    const probes = this.opts.probes;
    if (!probes) throw new HttpError(503, 'unavailable', 'this master has no probes (provisioning is off)');
    if (t.probe) {
      const p = probes.list().find((x) => x.id === t.probe || x.name === t.probe);
      if (!p) throw HttpError.notFound(`probe ${cut(t.probe, 80)} not found`);
      if (p.status !== 'connected') throw new HttpError(503, 'unavailable', `probe "${p.name}" is not connected`);
      return p;
    }
    const node = this.node(t.node!);
    const { probe: p, skipped } = this.probeOf(node);
    if (!p) {
      throw new HttpError(
        409,
        'conflict',
        `no connected probe on ${node.name}'s machine: root commands and fixes need one — ask the owner to run the bootstrap line there (Nodes → Add machine), or give --probe; reading works without it (vibem diag inspect --node ${node.name}, read-only via the node)${skippedNote(skipped)}`,
        { reason: 'no_probe', node: node.name, ...(skipped.length ? { skipped_probes: skipped } : {}) },
      );
    }
    return p;
  }

  /** The node a call named (not with `probe`, which wins over it): its commands are listed on the node's page. */
  private nodeIdOf(t: { node?: string | undefined; probe?: string | undefined }): string | undefined {
    return t.node && !t.probe ? this.node(t.node).id : undefined;
  }

  /** Runs `fn` inside a fresh diagnostic probe session, closed afterwards whatever happens. */
  private async inSession<T>(probe: Probe, actor: string, fn: (session: string) => Promise<T>): Promise<T> {
    const probes = this.opts.probes!;
    const session = `diag-${randomBytes(6).toString('hex')}`;
    probes.openSession(probe.id, session, actor);
    try {
      return await fn(session);
    } finally {
      probes.closeSession(probe.id, session, actor);
    }
  }

  private machineJobs(): Pick<MachineJobs, 'start'> {
    if (!this.opts.machineJobs) throw new HttpError(503, 'unavailable', 'this master runs no jobs');
    return this.opts.machineJobs;
  }

  /** {@link inspect} as a job (`wait: false`): what can be refused without the machine is refused here. */
  startInspect(input: DiagnosticsInspectRequest, actor: string): JobAccepted {
    const req = DiagnosticsInspectRequest.parse(input);
    this.checkReads(req.command);
    const node = req.node && !req.probe ? this.node(req.node) : undefined;
    const throughNode =
      node && this.opts.nodeInspect && (req.via === 'node' || (req.via === 'auto' && !this.probeOf(node).probe));
    if (!throughNode && req.via !== 'node') this.target(req);
    const shown = (this.opts.redact ?? String)(describeCommand(req.command));
    return this.machineJobs().start(
      MACHINE_INSPECT_JOB,
      { node_id: node?.id, actor, params: { command: shown, via: req.via, timeout_s: req.timeout_s } },
      async (log) => {
        const r = await this.inspect(req, actor, log);
        const { ok, exit_code, signal, timed_out, truncated, error } = r.result;
        const result = { via: r.via, probe_name: r.probe_name, exit_code, signal, timed_out, truncated, error };
        return ok ? { result } : { result, error: commandOutcome(r.result) };
      },
    );
  }

  private checkReads(command: ProbeCommand): void {
    if (mutatesMachine(command)) {
      throw new HttpError(
        422,
        'validation_failed',
        `only reading commands run without approval: \`${cut(commandText(command), 200)}\` changes the machine — propose it as a fix plan (applyFix)`,
        { reason: 'not_inspection' },
      );
    }
  }

  /**
   * `POST /diagnostics/inspect`: a read-only command (the inspection allowlist of the provisioning guard). `log`: the
   * job it runs as.
   */
  async inspect(input: DiagnosticsInspectRequest, actor: string, log?: CommandLog): Promise<DiagnosticsInspectResult> {
    const req = DiagnosticsInspectRequest.parse(input);
    this.checkReads(req.command);
    if (req.node && !req.probe && req.via !== 'probe') {
      const node = this.node(req.node);
      const probe = req.via === 'node' ? undefined : this.probeOf(node).probe;
      if (!probe) {
        if (!this.opts.nodeInspect) {
          if (req.via === 'node') throw new HttpError(503, 'unavailable', 'this master cannot inspect through nodes');
        } else {
          let r: Awaited<ReturnType<NonNullable<DiagnosticsServiceOptions['nodeInspect']>>>;
          try {
            log?.note(`(on ${node.name}, read only through the node; ${req.timeout_s} s)`);
            const running = log?.command(req.command);
            r = await this.opts.nodeInspect(
              node.id,
              req.command,
              req.timeout_s,
              actor,
              log && { onOutput: running?.onLines, job_id: log.jobId },
            );
            running?.end(r.result);
          } catch (err) {
            // An offline node and no probe: nothing can reach the machine — say both.
            const reason = err instanceof HttpError ? (err.details as { reason?: unknown } | undefined)?.reason : null;
            if (req.via === 'auto' && reason === 'node_unavailable') {
              throw new HttpError(
                409,
                'conflict',
                `${node.name} is not connected and its machine has no connected probe: start the node, or ask the owner to run the bootstrap line there (Nodes → Add machine)`,
                { reason: 'no_probe', node: node.name },
              );
            }
            throw err;
          }
          return {
            via: 'node',
            probe_id: null,
            probe_name: null,
            node_id: r.node_id,
            node_name: r.node_name,
            result: redactResult(r.result, this.opts.redact),
          };
        }
      }
    }
    const probe = this.target(req);
    const node_id = this.nodeIdOf(req);
    log?.note(`(as root through the probe "${probe.name}"; ${req.timeout_s} s)`);
    const running = log?.command(req.command);
    const raw = await this.inSession(probe, actor, (s) =>
      this.opts.probes!.exec(probe.id, s, req.command, {
        timeout_s: req.timeout_s,
        actor,
        node_id,
        ...(log ? { onOutput: running?.onChunk, job_id: log.jobId } : {}),
      }),
    );
    running?.end(raw);
    const result = redactResult(raw, this.opts.redact);
    return { via: 'probe', probe_id: probe.id, probe_name: probe.name, node_id: null, node_name: null, result };
  }

  /**
   * The dangers of each step; throws 422 when a dangerous step shares its plan with others (checked before the owner
   * is asked to approve, so no approval is raised for a plan that would be refused).
   */
  checkPlan(input: FixPlanRequest): ProvisionDanger[][] {
    return checkPlanSteps(FixPlanRequest.parse(input).steps);
  }

  /**
   * `POST /diagnostics/fix` (the owner's approval of a controller's call is checked by the route's confirmation):
   * runs the steps in order, stops at the first failure, then re-runs the self-test. `dry_run` only checks: the same
   * refusals, the probe and each step's dangers, and nothing runs (VM-2841). `log`: the job it runs as.
   */
  async fix(input: FixPlanRequest, actor: string, log?: CommandLog): Promise<FixPlanResult> {
    const req = FixPlanRequest.parse(input);
    const dangers = this.checkPlan(req);
    const probe = this.target(req);
    const redact = this.opts.redact ?? ((text: string) => text);
    if (req.dry_run) {
      const planned = req.steps.map((s, i): FixStepResult => {
        const command = redact(describeCommand(s.command));
        return { title: s.title, command, dangers: dangers[i]!, status: 'planned', result: null };
      });
      return { probe_id: probe.id, probe_name: probe.name, ok: true, steps: planned, doctor: null };
    }
    const node_id = this.nodeIdOf(req);
    const steps: FixStepResult[] = [];
    log?.note(`(as root through the probe "${probe.name}")`);
    await this.inSession(probe, actor, async (session) => {
      let failed = false;
      for (const [i, step] of req.steps.entries()) {
        const base = { title: step.title, command: redact(describeCommand(step.command)), dangers: dangers[i]! };
        if (failed || log?.signal.aborted) {
          log?.note(skippedStep(i, req.steps.length, step.title));
          steps.push({ ...base, status: 'skipped', result: null });
          continue;
        }
        const running = log?.command(step.command, stepTitle(i, req.steps.length, step.title));
        const raw = await this.opts.probes!.exec(probe.id, session, step.command, {
          timeout_s: step.timeout_s,
          actor,
          node_id,
          ...(log ? { onOutput: running?.onChunk, job_id: log.jobId } : {}),
        });
        running?.end(raw);
        const result = redactResult(raw, this.opts.redact);
        failed = !result.ok;
        steps.push({ ...base, status: result.ok ? 'ok' : 'failed', result });
      }
    });
    const ok = steps.every((s) => s.status === 'ok');
    const again = req.rerun_doctor && !log?.signal.aborted;
    if (again) log?.note('The self-test runs again.');
    const doctor = again ? (await this.opts.doctor.run('fix', actor)).report : null;
    if (doctor) log?.note(selfTestLine(doctor));
    const result: FixPlanResult = { probe_id: probe.id, probe_name: probe.name, ok, steps, doctor };
    // A controller gets the result as the call's answer (in its transcript); the owner's fix is posted to the session.
    if (!actor.startsWith('controller') && this.opts.say) {
      await this.opts.say(fixSummary(req.reason, result), actor).catch(() => undefined);
    }
    return result;
  }

  /** {@link fix} as a job (`wait: false`), after the checks of a dry run. */
  async startFix(input: FixPlanRequest, actor: string): Promise<JobAccepted> {
    const req = FixPlanRequest.parse(input);
    const planned = await this.fix({ ...req, dry_run: true }, actor);
    return this.machineJobs().start(
      MACHINE_FIX_JOB,
      { node_id: this.nodeIdOf(req), actor, params: planParams(req.reason, planned.steps) },
      async (log) => {
        const r = await this.fix(req, actor, log);
        const doctor = r.doctor && { status: r.doctor.status, counts: r.doctor.counts };
        return planEnd(r.steps, { probe_name: r.probe_name, doctor });
      },
    );
  }
}

const selfTestLine = (r: DoctorReport) =>
  `Self-test: ${r.counts.fail} failing, ${r.counts.warn} warnings, ${r.counts.ok} ok`;

function eventLine(e: ActivityEvent): string {
  return `- ${e.ts} \`${e.type}\` ${cut(e.summary, 300)}`;
}

/** What the session hears after the owner applied a fix plan. */
export function fixSummary(reason: string, r: FixPlanResult): string {
  const lines = [
    `# Fix applied on ${r.probe_name}: ${r.ok ? 'all steps ok' : 'a step failed'}`,
    '',
    `Reason: ${cut(reason, 500)}`,
    '',
    ...r.steps.map(
      (s) =>
        `- ${s.status.toUpperCase()} ${s.title} — \`${s.command}\`${s.result && !s.result.ok ? ` (${s.result.error ?? `exit ${s.result.exit_code ?? s.result.signal}`}: ${cut(s.result.stderr.trim(), 300)})` : ''}`,
    ),
  ];
  if (r.doctor) {
    const bad = r.doctor.checks.filter((c) => c.status !== 'ok');
    lines.push(
      '',
      `Self-test after the fix: ${r.doctor.status} (${r.doctor.counts.fail} failing, ${r.doctor.counts.warn} warnings, ${r.doctor.counts.ok} ok)`,
      ...bad.map(checkLine),
    );
  }
  return lines.join('\n');
}

/** How the controller should proceed (closes every brief). */
export const DIAGNOSE_STEPS = `## What to do
1. Find the cause: \`vibem doctor --last\`, the logs above, \`vibem diag inspect --node <name> -- <command>\` for the
   machine (journalctl, systemctl status, docker ps/logs — reading commands only, as root through the probe; a machine
   without a probe is read through the node: read-only, not root, the host's \`/\` at \`/host\`, no systemctl/docker).
2. Explain the cause to the owner in a few lines and propose a fix plan (steps with commands).
3. Apply it with \`vibem diag fix --node <name> --reason "<cause>" --step "<title>=<command>" …\`: it needs the owner's
   approval (inbox card); once approved the master runs it (the CLI waits and prints the result); repeat it with
   \`--confirm <id>\` only if it failed. A step that changes SSH, VPN,
   network, disks, the kernel or the bootloader must be a plan of its own (one approval per such step).
4. The self-test re-runs after the fix: report its result; if the check still fails, continue from step 1.`;
