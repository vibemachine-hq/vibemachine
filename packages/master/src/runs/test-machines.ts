/**
 * Test machines (task VM-534, SPEC §17.43): a run asks a node for a throwaway privileged machine (systemd as PID 1,
 * its own dockerd) and execs scripts in it — e.g. a fresh amd64 machine joining the master (VM-270). The node agent
 * creates and owns the container; the run never starts a privileged container itself (its Docker proxy still refuses
 * them, CLAUDE.md rule 4).
 *
 * Gates: the node's owner-only setting `runtime.allow_test_machines` and the project's owner-only config
 * `test_machines.enabled` (403 `test_machines_not_allowed` while either is off); an active run; a project whose run
 * network is `full` (a test machine sits on the node's default bridge, outside the run's egress policy: 409
 * `egress_restricted` otherwise); a node of protocol 37; one machine per run.
 *
 * State lives on the nodes (container labels: run, id, expiry): lists ask every connected node. Machines go when their
 * run ends (any status), at their expiry (the node's own timer) and by orphan reaping when a node (re)connects and every
 * few minutes (the master sends the active runs; the node removes the rest). The master's own records bound to a
 * machine (probe, sessions, test node) go with it, and are swept for ended runs even when no node reports the machine
 * gone (VM-555). Every create, script and removal is an
 * Activity event (`test_machine.created|exec|removed`) on the run and the node.
 */
import type { RequestAddress } from '../nodes/bootstrap-url.js';
import {
  NodeExecResult,
  NodeTestMachine,
  NodeTestMachineRemoved,
  NODE_EXEC_LOG_PREFIX,
  NODE_EXEC_TAIL_MAX,
  nodeSetting,
  resolveConfig,
  TEST_MACHINE_EXEC_DEFAULT_S,
  TEST_MACHINE_EXEC_JOB,
  TEST_MACHINE_MEMORY_DEFAULT_MB,
  TEST_MACHINE_PROTOCOL,
  TEST_MACHINE_COPY_PROTOCOL,
  TEST_MACHINE_COPY_CHUNK_BYTES,
  TEST_MACHINE_TTL_MAX_MIN,
  TEST_MACHINES_PER_RUN,
  type ConfigOverrides,
  type Job,
  type JsonObject,
  type Node,
  type Run,
  type TestMachine,
  type TestMachineCreate,
  type TestMachineExecJobResult,
  type TestMachineExecLog,
  type TestMachineExecRequest,
  type TestMachineList,
  type TestMachineRemoved,
  type ProvisionTokenCreated,
} from '@vibem/shared';
import { PassThrough, type Readable } from 'node:stream';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import { prefixedLogLines, type JobContext, type JobService } from '../jobs/service.js';
import type { NodeService } from '../nodes/service.js';
import { runDeadline } from '../tasks/deadline.js';

const ACTIVE = new Set(['starting', 'running']);
/** Job statuses a script's job never leaves (the long-poll of {@link TestMachines.execLog} answers at once). */
const EXEC_ENDED = new Set(['succeeded', 'failed', 'cancelled']);
/** How often a long-poll looks for new lines (VM-1562; in-process reads, no API calls). */
const EXEC_WAIT_STEP_MS = 200;
function waitForDrain(stream: PassThrough): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      stream.off('drain', drained);
      stream.off('close', closed);
      stream.off('error', failed);
    };
    const drained = () => {
      cleanup();
      resolve();
    };
    const closed = () => {
      cleanup();
      reject(new Error('test-machine download was closed by the client'));
    };
    const failed = (err: Error) => {
      cleanup();
      reject(err);
    };
    stream.once('drain', drained);
    stream.once('close', closed);
    stream.once('error', failed);
  });
}
/** Statuses whose machines the reaper keeps. */
const KEEP = ['queued', 'starting', 'running'] as const;
/** Time a node gets for create (the first one builds the image), list/remove and a script beyond its own limit. */
const CREATE_TIMEOUT_MS = 25 * 60_000;
const SHORT_TIMEOUT_MS = 60_000;
const EXEC_GRACE_MS = 120_000;
/** Characters of a script shown in Activity and the job. */
const SHOWN_MAX = 500;
/** Orphan reaping of every connected node. */
export const TEST_MACHINE_REAP_INTERVAL_MS = 5 * 60_000;

export interface TestMachinesDeps {
  repos: Pick<Repositories, 'runs' | 'projects' | 'config' | 'jobs' | 'events'>;
  nodes: Pick<
    NodeService,
    | 'load'
    | 'protocolOf'
    | 'testMachineRequest'
    | 'cancelTestMachineExec'
    | 'connectedNodeIds'
    | 'testMachineCopyIn'
    | 'testMachineCopyOut'
  >;
  jobs?: Pick<JobService, 'startNow'>;
  events?: EventBus;
  redact?: (text: string) => string;
  now?: () => number;
  log?: (msg: string) => void;
  /** A provisioning token bound to the machine (task VM-535); absent = no autonomous provisioning on this master. */
  bootstrap?: (tm: { run_id: string; id: string }, actor: string, from: RequestAddress) => ProvisionTokenCreated;
  /** The probe registered from the machine's bootstrap line (task VM-554); absent = always null. */
  probeOf?: (tm: { run_id: string; id: string }) => string | null;
  /** After a machine was removed (any reason): its probe, sessions and test node go too (task VM-535). */
  onRemoved?: (tm: { run_id: string; id: string }, actor: string) => Promise<void>;
  /**
   * The test machines master records are bound to — probes, provisioning sessions, test nodes (task VM-555). Those of
   * ended runs are swept even when no node reports the machine removed (its node was offline as it went away).
   */
  bound?: () => { run_id: string; id: string }[];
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

const notAllowed = (why: string) => new HttpError(403, 'forbidden', why, { reason: 'test_machines_not_allowed' });

/** A node's `command.result` error as an HttpError. */
function nodeFailure(res: { error?: { code: string; message: string } | undefined }, what: string): HttpError {
  const code = res.error?.code ?? 'failed';
  const text = res.error?.message ?? `the node could not ${what}`;
  if (code === 'unsupported') return HttpError.conflict(text, { reason: 'node_unsupported' });
  if (code === 'limit') return HttpError.conflict(text, { reason: 'limit' });
  if (code === 'not_found') return HttpError.notFound(text);
  return new HttpError(502, 'unavailable', text, { reason: code });
}

export class TestMachines {
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: TestMachinesDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private redact(text: string): string {
    return this.deps.redact ? this.deps.redact(text) : text;
  }

  private shown(script: string): string {
    const s = this.redact(script);
    return s.length > SHOWN_MAX ? `${s.slice(0, SHOWN_MAX - 1)}…` : s;
  }

  /** The run; 404 when unknown. */
  run(id: string): Run {
    const run = this.deps.repos.runs.get(id);
    if (!run) throw HttpError.notFound('run not found');
    return run;
  }

  private config(run: Run) {
    const project = this.deps.repos.projects.get(run.project_id);
    if (!project) throw HttpError.notFound('project not found');
    const config = resolveConfig({
      global: (this.deps.repos.config.get()?.data ?? {}) as ConfigOverrides,
      project: (project.config_overrides ?? {}) as ConfigOverrides,
    }).config;
    return { project, config };
  }

  /** 403 `test_machines_not_allowed` unless the project's and the node's owner turned test machines on. */
  private gate(run: Run, node: Node): void {
    const { project, config } = this.config(run);
    if (!config.test_machines.enabled) {
      throw notAllowed(
        `test machines are off for project ${project.slug}: only the owner turns on its setting test_machines.enabled`,
      );
    }
    if (!nodeSetting(node.settings, 'runtime.allow_test_machines')) {
      throw notAllowed(
        `test machines are not allowed on ${node.name}: only the owner turns on its setting runtime.allow_test_machines`,
      );
    }
  }

  private toApi(tm: NodeTestMachine, node: Pick<Node, 'id' | 'name'>): TestMachine {
    return { ...tm, node_id: node.id, node: node.name, probe_id: this.deps.probeOf?.(tm) ?? null };
  }

  /** The machines one node reports, of `run` or of every run; a failed answer goes in `errors`. */
  private async ask(node: Node, run: Run | null): Promise<TestMachineList> {
    const failed = (message: string): TestMachineList => ({ items: [], errors: [{ node: node.name, message }] });
    try {
      const res = await this.deps.nodes.testMachineRequest(node.id, SHORT_TIMEOUT_MS, (request_id) => ({
        type: 'test_machine.list',
        request_id,
        ...(run ? { run_id: run.id } : {}),
      }));
      if (!res.ok) {
        return res.error?.code === 'unsupported' ? { items: [], errors: [] } : failed(res.error?.message ?? '?');
      }
      const parsed = NodeTestMachine.array().safeParse((res.result as { items?: unknown } | undefined)?.items);
      if (!parsed.success) return failed('invalid answer');
      const own = parsed.data.filter((tm) => !run || tm.run_id === run.id);
      return { items: own.map((tm) => this.toApi(tm, node)), errors: [] };
    } catch (err) {
      return failed(err instanceof Error ? err.message : String(err));
    }
  }

  /** The run's machines on every connected node of protocol 37 (failed answers in `errors`). */
  async list(run: Run): Promise<TestMachineList> {
    const answers = await Promise.all(
      this.deps.nodes.connectedNodeIds(TEST_MACHINE_PROTOCOL).map((nodeId) => {
        let node: Node;
        try {
          node = this.deps.nodes.load(nodeId);
        } catch {
          return { items: [], errors: [] };
        }
        return this.ask(node, run);
      }),
    );
    return {
      items: answers.flatMap((a) => a.items).sort((a, b) => a.id.localeCompare(b.id)),
      errors: answers.flatMap((a) => a.errors),
    };
  }

  /** The machines of every run on one node (VM-2829); a node that is not connected is an entry in `errors`. */
  async listOnNode(nodeId: string): Promise<TestMachineList> {
    const node = this.deps.nodes.load(nodeId);
    const protocol = this.deps.nodes.protocolOf(node.id);
    if (protocol === null) return { items: [], errors: [{ node: node.name, message: 'the node is not connected' }] };
    // An older node has no test machines at all.
    if (protocol < TEST_MACHINE_PROTOCOL) return { items: [], errors: [] };
    const { items, errors } = await this.ask(node, null);
    return { items: items.sort((a, b) => a.id.localeCompare(b.id)), errors };
  }

  /** One machine of the run (404 when no connected node has it). */
  private async find(run: Run, tmId: string): Promise<TestMachine> {
    const tm = (await this.list(run)).items.find((t) => t.id === tmId);
    if (!tm) throw HttpError.notFound(`test machine ${tmId} not found (or its node is not connected)`);
    return tm;
  }

  private async copyTarget(run: Run, tmId: string): Promise<{ machine: TestMachine; node: Node }> {
    if (!ACTIVE.has(run.status)) {
      throw HttpError.conflict(`run ${run.id} is ${run.status}; test-machine file copy is for active runs`, {
        reason: 'run_not_active',
      });
    }
    const machine = await this.find(run, tmId);
    const node = this.deps.nodes.load(machine.node_id);
    this.gate(run, node);
    const protocol = this.deps.nodes.protocolOf(node.id);
    if (protocol === null) throw HttpError.conflict(`${node.name} is not connected`, { reason: 'node_unavailable' });
    if (protocol < TEST_MACHINE_COPY_PROTOCOL) {
      throw HttpError.conflict(`${node.name} speaks protocol ${protocol}; update it for test-machine file copy`, {
        reason: 'node_outdated',
      });
    }
    return { machine, node };
  }

  /** Streams a tar archive into a path of this run's test machine. */
  async copyIn(run: Run, tmId: string, path: string, source: AsyncIterable<Uint8Array>): Promise<{ copied: true }> {
    const { machine, node } = await this.copyTarget(run, tmId);
    try {
      await this.deps.nodes.testMachineCopyIn(node.id, { run_id: run.id, id: machine.id, path }, source);
    } catch (err) {
      throw copyInError(err, machine.id, path);
    }
    return { copied: true };
  }

  /** Streams a Docker archive out of this run's test machine with backpressure to the API response. */
  async copyOut(run: Run, tmId: string, path: string): Promise<Readable> {
    const { machine, node } = await this.copyTarget(run, tmId);
    const output = new PassThrough({ highWaterMark: TEST_MACHINE_COPY_CHUNK_BYTES });
    void this.deps.nodes
      .testMachineCopyOut(node.id, { run_id: run.id, id: machine.id, path }, async (chunk) => {
        if (output.destroyed) throw new Error('test-machine download was closed by the client');
        if (!output.write(chunk)) await waitForDrain(output);
      })
      .then(() => output.end())
      .catch((err: unknown) => output.destroy(err instanceof Error ? err : new Error(String(err))));
    return output;
  }

  /** `POST /runs/:id/test-machines`. */
  async create(run: Run, body: TestMachineCreate, actor: string): Promise<TestMachine> {
    if (!ACTIVE.has(run.status)) {
      throw HttpError.conflict(`run ${run.id} is ${run.status}; test machines are for active runs`, {
        reason: 'run_not_active',
      });
    }
    const node = this.deps.nodes.load(body.node);
    this.gate(run, node);
    const { project, config } = this.config(run);
    const network = (config.network as Record<string, { policy: string } | undefined>)[run.mode];
    if (network && network.policy !== 'full') {
      throw HttpError.conflict(
        `project ${project.slug} restricts the ${run.mode} run network (${network.policy}); a test machine sits on ` +
          "the node's default bridge outside that policy, so it needs network.policy full",
        { reason: 'egress_restricted' },
      );
    }
    const proto = this.deps.nodes.protocolOf(node.id);
    if (proto === null) throw HttpError.conflict(`${node.name} is not connected`, { reason: 'node_unavailable' });
    if (proto < TEST_MACHINE_PROTOCOL) {
      throw HttpError.conflict(`${node.name} speaks protocol ${proto}; update it for test machines`, {
        reason: 'node_outdated',
      });
    }
    const existing = await this.list(run);
    if (existing.items.length >= TEST_MACHINES_PER_RUN) {
      throw HttpError.conflict(
        `run ${run.id} already has test machine ${existing.items[0]!.id} on ${existing.items[0]!.node} ` +
          `(at most ${TEST_MACHINES_PER_RUN}); remove it first`,
        { reason: 'limit' },
      );
    }
    // Default life: the run's time left (at most 240 min); a run without a deadline gets the maximum.
    const deadline = runDeadline(this.deps.repos, project, run);
    const left = deadline ? Math.max(1, Math.ceil((deadline.at - this.now()) / 60_000)) : TEST_MACHINE_TTL_MAX_MIN;
    const ttl = Math.min(body.ttl_min ?? left, TEST_MACHINE_TTL_MAX_MIN);
    const memory = body.memory_mb ?? TEST_MACHINE_MEMORY_DEFAULT_MB;
    const suffix = run.id.slice(-8).toLowerCase();
    const id = `${suffix}-${this.nextNumber(run.id)}`;
    const expires = new Date(this.now() + ttl * 60_000).toISOString();
    const res = await this.deps.nodes.testMachineRequest(node.id, CREATE_TIMEOUT_MS, (request_id) => ({
      type: 'test_machine.create',
      request_id,
      id,
      run_id: run.id,
      memory_mb: memory,
      expires_at: expires,
    }));
    if (!res.ok) throw nodeFailure(res, 'create the test machine');
    const parsed = NodeTestMachine.safeParse(res.result ?? {});
    if (!parsed.success) throw new HttpError(502, 'unavailable', `${node.name} sent an invalid test machine`);
    const tm = this.toApi(parsed.data, node);
    this.deps.events?.publish({
      type: 'test_machine.created',
      actor,
      project_id: run.project_id,
      run_id: run.id,
      node_id: node.id,
      summary: `test machine ${tm.id} on ${node.name} (${tm.arch}, ${memory} MB, ${ttl} min) for run ${run.id}`,
      data: { id: tm.id, run_id: run.id, node_id: node.id, arch: tm.arch, memory_mb: memory, expires_at: expires },
    });
    return tm;
  }

  /** The next `<n>` of the run's machine ids: one more than the run's earlier `test_machine.created` events. */
  private nextNumber(runId: string): number {
    const earlier = this.deps.repos.events
      .list({ types: ['test_machine.created'], limit: 1000 })
      .filter((e) => e.run_id === runId).length;
    return Math.min(earlier + 1, 9999);
  }

  /** `POST /runs/:id/test-machines/:tm/exec`: the script as a job whose log is its output. */
  async exec(
    run: Run,
    tmId: string,
    body: TestMachineExecRequest,
    actor: string,
  ): Promise<{ job_id: string; job: Job }> {
    if (!this.deps.jobs) throw new HttpError(503, 'unavailable', 'jobs are not available on this master');
    const tm = await this.find(run, tmId);
    const node = this.deps.nodes.load(tm.node_id);
    this.gate(run, node);
    const input = { script: body.script, timeout_s: body.timeout_s ?? TEST_MACHINE_EXEC_DEFAULT_S };
    const job = this.deps.jobs.startNow(
      {
        kind: TEST_MACHINE_EXEC_JOB,
        scope: 'node',
        node_id: node.id,
        project_id: run.project_id,
        params: {
          run_id: run.id,
          test_machine: tm.id,
          node_id: node.id,
          script: this.shown(input.script),
          timeout_s: input.timeout_s,
        },
        max_attempts: 1,
        created_by: actor,
      },
      (ctx) => this.runScript(ctx, run, tm, node, input, actor),
    );
    return { job_id: job.id, job };
  }

  private async runScript(
    ctx: JobContext,
    run: Run,
    tm: TestMachine,
    node: Node,
    input: { script: string; timeout_s: number },
    actor: string,
  ): Promise<JsonObject> {
    const tails = { stdout: new Tail(NODE_EXEC_TAIL_MAX), stderr: new Tail(NODE_EXEC_TAIL_MAX) };
    ctx.log(`$ ${this.shown(input.script)}`);
    ctx.log(`(in test machine ${tm.id} on ${node.name} as root; ${input.timeout_s} s)`);
    let requestId: string | undefined;
    const onAbort = () => {
      if (requestId) this.deps.nodes.cancelTestMachineExec(node.id, requestId);
    };
    ctx.signal.addEventListener('abort', onAbort, { once: true });
    let result: NodeExecResult | undefined;
    let failure: string | undefined;
    try {
      const res = await this.deps.nodes.testMachineRequest(
        node.id,
        input.timeout_s * 1000 + EXEC_GRACE_MS,
        (request_id) => {
          requestId = request_id;
          return {
            type: 'test_machine.exec',
            request_id,
            id: tm.id,
            run_id: run.id,
            script: input.script,
            timeout_s: input.timeout_s,
          };
        },
        (stream, lines) => {
          for (const line of lines) {
            for (const l of prefixedLogLines(NODE_EXEC_LOG_PREFIX[stream], line)) ctx.log(l);
            tails[stream].add(line);
          }
        },
      );
      if (!res.ok) failure = res.error?.message ?? 'the node could not run the script';
      else {
        const parsed = NodeExecResult.safeParse(res.result ?? {});
        if (parsed.success) result = parsed.data;
        else failure = 'the node sent an invalid result';
      }
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
    } finally {
      ctx.signal.removeEventListener('abort', onAbort);
    }
    const outcome = result
      ? (result.error ?? (result.exit_code !== null ? `exit ${result.exit_code}` : `killed (${result.signal ?? '?'})`))
      : `not run: ${failure}`;
    if (result) ctx.log(`${outcome} after ${(result.duration_ms / 1000).toFixed(1)} s`);
    const shown = this.shown(input.script);
    this.deps.events?.publish({
      type: 'test_machine.exec',
      actor,
      project_id: run.project_id,
      run_id: run.id,
      node_id: node.id,
      summary: `exec in test machine ${tm.id} on ${node.name}: ${shown.length > 200 ? `${shown.slice(0, 199)}…` : shown} → ${outcome}`,
      data: {
        id: tm.id,
        run_id: run.id,
        node_id: node.id,
        job_id: ctx.job.id,
        command: shown,
        exit_code: result?.exit_code ?? null,
        timed_out: result?.timed_out ?? false,
        duration_ms: result?.duration_ms ?? null,
        error: result ? result.error : outcome,
      },
    });
    if (!result) throw new Error(failure ?? 'the script did not run');
    const full: TestMachineExecJobResult = {
      ...result,
      test_machine: tm.id,
      node_id: node.id,
      stdout_tail: this.redact(tails.stdout.value()),
      stderr_tail: this.redact(tails.stderr.value()),
    };
    if (result.exit_code !== 0 || result.error) {
      throw Object.assign(new Error(outcome), { result: full });
    }
    return full as unknown as JsonObject;
  }

  /** `GET /runs/:id/test-machines/:tm/exec/:job`: the script's job and its log lines after `after`. */
  /**
   * A script's job and its log lines after `after`. With `waitMs` (VM-1562: a long-poll) it answers once there is a
   * line after `after` or the job ended, at the latest after `waitMs` (or when `signal` aborts: the client went away),
   * looking every {@link EXEC_WAIT_STEP_MS}: one request per output burst instead of a poll every half second, which
   * burnt runs' api_calls guard.
   */
  async execLog(
    run: Run,
    tmId: string,
    jobId: string,
    after: number,
    waitMs = 0,
    signal?: AbortSignal,
  ): Promise<TestMachineExecLog> {
    const read = (): TestMachineExecLog => {
      const job = this.deps.repos.jobs.get(jobId);
      const params = (job?.params ?? {}) as { run_id?: string; test_machine?: string };
      if (!job || job.kind !== TEST_MACHINE_EXEC_JOB || params.run_id !== run.id || params.test_machine !== tmId) {
        throw HttpError.notFound('no such script of this test machine');
      }
      const all = this.deps.repos.jobs.logs(job.id).filter((l) => l.seq > after);
      const lines = all.slice(0, 500);
      return { job, lines, more: all.length > lines.length };
    };
    const until = Date.now() + waitMs;
    for (;;) {
      const page = read();
      if (page.lines.length || EXEC_ENDED.has(page.job.status) || Date.now() >= until || signal?.aborted) return page;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, Math.min(EXEC_WAIT_STEP_MS, Math.max(0, until - Date.now())));
        function done() {
          clearTimeout(timer);
          signal?.removeEventListener('abort', done);
          resolve();
        }
        signal?.addEventListener('abort', done, { once: true });
      });
    }
  }

  private published(
    run: { id: string; project_id?: string | undefined },
    node: Pick<Node, 'id' | 'name'>,
    removed: NodeTestMachineRemoved,
    actor: string,
    why: string,
  ): void {
    for (const tm of removed.removed) {
      void this.deps
        .onRemoved?.({ run_id: tm.run_id, id: tm.id }, actor)
        .catch((err: unknown) =>
          this.deps.log?.(`cleanup after test machine ${tm.id}: ${err instanceof Error ? err.message : err}`),
        );
      this.deps.events?.publish({
        type: 'test_machine.removed',
        actor,
        ...(run.project_id ? { project_id: run.project_id } : {}),
        run_id: tm.run_id,
        node_id: node.id,
        summary: `test machine ${tm.id} on ${node.name} removed (${why})`,
        data: {
          id: tm.id,
          run_id: tm.run_id,
          node_id: node.id,
          reason: why,
          container: tm.container,
          volume: tm.volume,
        },
      });
    }
  }

  /**
   * `POST /runs/:id/test-machines/:tm/bootstrap` (task VM-535): a one-time bootstrap line bound to the machine; the
   * probe it installs is the run's to provision.
   */
  async bootstrap(run: Run, tmId: string, actor: string, from: RequestAddress): Promise<ProvisionTokenCreated> {
    if (!this.deps.bootstrap) throw new HttpError(503, 'unavailable', 'this master has no autonomous provisioning');
    if (!ACTIVE.has(run.status)) {
      throw HttpError.conflict(`run ${run.id} is ${run.status}`, { reason: 'run_not_active' });
    }
    const tm = await this.find(run, tmId);
    this.gate(run, this.deps.nodes.load(tm.node_id));
    const created = this.deps.bootstrap({ run_id: run.id, id: tm.id }, actor, from);
    this.deps.events?.publish({
      type: 'test_machine.bootstrap',
      actor,
      project_id: run.project_id,
      run_id: run.id,
      node_id: tm.node_id,
      summary: `bootstrap line for test machine ${tm.id} (expires ${created.expires_at})`,
      data: { id: tm.id, run_id: run.id, provision_token_id: created.id },
    });
    return created;
  }

  /** `DELETE /runs/:id/test-machines/:tm`: its container and its Docker volume, nothing else. */
  async remove(run: Run, tmId: string, actor: string): Promise<TestMachineRemoved> {
    const tm = await this.find(run, tmId);
    const node = this.deps.nodes.load(tm.node_id);
    const res = await this.deps.nodes.testMachineRequest(node.id, SHORT_TIMEOUT_MS * 2, (request_id) => ({
      type: 'test_machine.remove',
      request_id,
      run_id: run.id,
      id: tm.id,
    }));
    if (!res.ok) throw nodeFailure(res, 'remove the test machine');
    const parsed = NodeTestMachineRemoved.safeParse(res.result ?? {});
    if (parsed.success) this.published(run, node, parsed.data, actor, 'removed by request');
    if (parsed.success && parsed.data.errors.length > 0) {
      throw new HttpError(502, 'unavailable', `${node.name}: ${parsed.data.errors.join('; ')}`);
    }
    return { id: tm.id, node: node.name, container: tm.container, volume: tm.volume };
  }

  /**
   * Master records (probe, provisioning sessions, test node) bound to machines of runs that are no longer active go
   * (task VM-555): the node-reported cleanup misses them when the hosting node was offline at run end and the
   * machine was gone when it came back (host reboot, docker prune), so reaping reports nothing. Returns the machines
   * swept.
   */
  async sweep(): Promise<{ run_id: string; id: string }[]> {
    if (!this.deps.bound || !this.deps.onRemoved) return [];
    const active = new Set(KEEP.flatMap((status) => this.deps.repos.runs.list({ status }).map((r) => r.id)));
    const seen = new Map<string, { run_id: string; id: string }>();
    for (const tm of this.deps.bound()) {
      if (tm.run_id && tm.id && !active.has(tm.run_id)) seen.set(`${tm.run_id}/${tm.id}`, tm);
    }
    const swept: { run_id: string; id: string }[] = [];
    for (const tm of seen.values()) {
      try {
        await this.deps.onRemoved(tm, 'system');
        swept.push(tm);
        this.deps.log?.(`test machine ${tm.id}: records of ended run ${tm.run_id} removed`);
      } catch (err) {
        this.deps.log?.(`sweep after test machine ${tm.id}: ${err instanceof Error ? err.message : err}`);
      }
    }
    return swept;
  }

  /**
   * A run ended (any status): every connected node removes its machines, then the master sweeps what an offline
   * node could not report (task VM-555). Never rejects (task VM-689): it runs detached from the `run.ended` event, so a
   * failure (the database closed under it at shutdown, a node error) is logged — unhandled, it would end the process.
   */
  async onRunEnded(run: Pick<Run, 'id' | 'project_id' | 'status'>): Promise<void> {
    try {
      await this.removeOnNodes(run);
      await this.sweep();
    } catch (err) {
      this.deps.log?.(`test machines after run ${run.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async removeOnNodes(run: Pick<Run, 'id' | 'project_id' | 'status'>): Promise<void> {
    await Promise.all(
      this.deps.nodes.connectedNodeIds(TEST_MACHINE_PROTOCOL).map(async (nodeId) => {
        try {
          const node = this.deps.nodes.load(nodeId);
          const res = await this.deps.nodes.testMachineRequest(nodeId, SHORT_TIMEOUT_MS * 2, (request_id) => ({
            type: 'test_machine.remove',
            request_id,
            run_id: run.id,
          }));
          const parsed = res.ok ? NodeTestMachineRemoved.safeParse(res.result ?? {}) : null;
          if (parsed?.success) this.published(run, node, parsed.data, 'system', `run ${run.status}`);
        } catch (err) {
          this.deps.log?.(`test machines of run ${run.id} on ${nodeId}: ${err instanceof Error ? err.message : err}`);
        }
      }),
    );
  }

  /** Orphan reaping on one node: it removes machines of runs not active here, expired ones and stray volumes. */
  async reapNode(nodeId: string): Promise<void> {
    if ((this.deps.nodes.protocolOf(nodeId) ?? 0) < TEST_MACHINE_PROTOCOL) return;
    const active = KEEP.flatMap((status) => this.deps.repos.runs.list({ status }).map((r) => r.id));
    try {
      const node = this.deps.nodes.load(nodeId);
      const res = await this.deps.nodes.testMachineRequest(nodeId, SHORT_TIMEOUT_MS * 2, (request_id) => ({
        type: 'test_machine.reap',
        request_id,
        active_runs: active,
      }));
      const parsed = res.ok ? NodeTestMachineRemoved.safeParse(res.result ?? {}) : null;
      if (!parsed?.success) return;
      for (const tm of parsed.data.removed) {
        const run = this.deps.repos.runs.get(tm.run_id);
        this.published(
          { id: tm.run_id, project_id: run?.project_id },
          node,
          { removed: [tm], errors: [] },
          'system',
          'orphan reaping',
        );
      }
    } catch (err) {
      this.deps.log?.(`test machine reaping on ${nodeId}: ${err instanceof Error ? err.message : err}`);
    }
  }

  /**
   * Sweeps now (runs that ended while the master was down) and every {@link TEST_MACHINE_REAP_INTERVAL_MS} reaps
   * every connected node and sweeps again.
   */
  start(): void {
    void this.sweep();
    this.timer ??= setInterval(() => {
      for (const id of this.deps.nodes.connectedNodeIds(TEST_MACHINE_PROTOCOL)) void this.reapNode(id);
      void this.sweep();
    }, TEST_MACHINE_REAP_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }
}

/**
 * Docker's archive errors of a copy into a test machine as API errors (VM-2105): the extraction directory is missing
 * (404) or not a directory (409 `not_a_directory`). `vibem test-machine cp` tells a destination directory from a
 * destination file by them; anything else stays an internal error.
 */
export function copyInError(err: unknown, machine: string, path: string): unknown {
  const message = err instanceof Error ? err.message : String(err);
  if (/not a directory/i.test(message)) {
    return HttpError.conflict(`${machine}:${path} is not a directory`, { reason: 'not_a_directory', path });
  }
  if (/could not find the file|no such file or directory/i.test(message)) {
    return new HttpError(404, 'not_found', `${machine}:${path} does not exist`, { reason: 'path_not_found', path });
  }
  return err;
}
