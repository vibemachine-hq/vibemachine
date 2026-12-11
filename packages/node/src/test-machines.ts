/**
 * Test machines on this node (task VM-534, protocol 37, SPEC §17.43): throwaway privileged "machines" a run asks for
 * through the master — a container of the in-tree image `images/vibemachine-test-machine` (systemd as PID 1, its own
 * dockerd on a Docker volume), privileged with a private cgroup namespace, memory capped without swap, a pids limit, on
 * Docker's default bridge so it reaches the master over the LAN like a real machine. The node agent creates and owns
 * them; the run only execs scripts in them. Runs still cannot start privileged containers themselves (their Docker
 * proxy refuses), and the master sends these messages only when the node's owner set `runtime.allow_test_machines`.
 *
 * Everything here touches only objects labelled `vibem.managed=true` + `vibem.kind=test-machine` (+ this node's
 * `vibem.node` when known) whose names start with `vibem-test-machine-` — checked in code on every object, not just
 * through Docker's label filter — so neither the node's own container nor its data volume can ever be removed here.
 *
 * Lifecycle: the master removes a run's machines when the run ends and reaps those of inactive runs after a node
 * (re)connects; the node itself removes expired ones (`vibem.expires`) on start and every minute.
 */
import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import type { NodeExecResult, NodeTestMachine, NodeTestMachineRemoved } from '@vibem/shared';
import {
  NODE_EXEC_OUTPUT_MAX,
  TEST_MACHINE_EXPIRES_LABEL,
  TEST_MACHINE_ID_LABEL,
  TEST_MACHINE_KIND,
  TEST_MACHINE_PREFIX,
  TEST_MACHINES_PER_RUN,
  VIBEM_LABELS,
} from '@vibem/shared/node';
import { tarFiles } from './docker/engine.js';
import { LineSink, type NodeExecOutput, type NodeExecStream } from './node-exec.js';

/**
 * The test machine image's Dockerfile, verbatim from `images/vibemachine-test-machine/Dockerfile` (a unit test keeps
 * both equal). Embedded so a node builds it without the source tree.
 */
export const TEST_MACHINE_DOCKERFILE = `# Test machine (task VM-534, SPEC §17.43): a throwaway "machine" for runs — systemd as PID 1 and its own dockerd.
# The node agent builds it natively on first use (classic builder, memory capped) as vibem-test-machine:<hash> and
# starts it privileged with a private cgroup namespace; it is never pushed. packages/node/src/test-machines.ts embeds
# this file verbatim (a unit test keeps both equal): change both together.
FROM debian:bookworm-slim
ENV container=docker DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8
RUN apt-get update \\
 && apt-get install -y --no-install-recommends systemd systemd-sysv dbus docker.io ca-certificates curl iproute2 \\
    procps less \\
 && apt-get clean && rm -rf /var/lib/apt/lists/* \\
 && systemctl enable docker.service containerd.service \\
 && systemctl mask getty.target console-getty.service systemd-firstboot.service systemd-udevd.service \\
    systemd-udevd-control.socket systemd-udevd-kernel.socket systemd-logind.service sys-kernel-debug.mount \\
    sys-kernel-tracing.mount dev-hugepages.mount systemd-remount-fs.service \\
 && rm -f /etc/machine-id /var/lib/dbus/machine-id && touch /etc/machine-id
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
`;

/** The image tag: `vibem-test-machine:<first 12 hex of the Dockerfile's sha256>` — a changed Dockerfile builds anew. */
export const TEST_MACHINE_IMAGE = `vibem-test-machine:${createHash('sha256').update(TEST_MACHINE_DOCKERFILE).digest('hex').slice(0, 12)}`;
/** Memory cap of the image build (bytes; classic builder `memory`). */
const BUILD_MEMORY = 1024 * 1024 * 1024;
const BUILD_TIMEOUT_MS = 20 * 60_000;
/** Processes a test machine may run (systemd, dockerd, containerd, the containers inside). */
export const TEST_MACHINE_PIDS_LIMIT = 4096;
/** Label with the memory cap (MB), shown in lists without inspecting each container. */
const MEMORY_LABEL = 'vibem.memory_mb';
const MB = 1024 * 1024;
const PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

/**
 * The exec wrapper: records its pid (cancel sends TERM to it), then runs the script (`$0`) under coreutils `timeout`
 * (`$1` seconds, KILL 10 s later). Positional so the script is never spliced into the wrapper.
 */
export const TEST_MACHINE_EXEC_WRAPPER =
  'echo $$ > "/run/vibem-exec-$2.pid" 2>/dev/null; exec timeout -k 10 "$1" sh -s';

/** The Docker calls test machines need (a fake in unit tests). */
export interface TestMachineDocker {
  json<T>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T>;
  putArchive(id: string, path: string, tar: Readable): Promise<void>;
  getArchive(id: string, path: string): Promise<Readable>;
  execFollow(
    id: string,
    cmd: readonly string[],
    onData: (stream: NodeExecStream, chunk: Buffer) => void,
    opts?: { user?: string; env?: readonly string[]; idleMs?: number; stdin?: Buffer },
  ): Promise<number | null>;
  buildImage(context: Buffer, query: string, timeoutMs: number, onLine?: (line: string) => void): Promise<void>;
}

export interface TestMachinesOptions {
  docker: TestMachineDocker;
  /** This node's ULID: only objects labelled with it are touched (several nodes may share one Docker daemon). */
  nodeId?: string;
  /** Redacts script output before it leaves the node. */
  redact?: (text: string) => string;
  maxOutput?: number;
  now?: () => number;
  log?: (msg: string) => void;
}

/** Typed refusal (`command.result.error.code`). */
export class TestMachineError extends Error {
  constructor(
    readonly code: 'limit' | 'not_found' | 'unsupported' | 'failed',
    message: string,
  ) {
    super(message);
  }
}

/** Container and volume names of test machine `id`. */
export function testMachineNames(id: string): { container: string; volume: string } {
  return { container: `${TEST_MACHINE_PREFIX}${id}`, volume: `${TEST_MACHINE_PREFIX}${id}-docker` };
}

/** What a test machine's container is created from. */
export interface TestMachineCreateInput {
  id: string;
  run_id: string;
  memory_mb: number;
  expires_at: string;
}

/** The labels of a test machine's container and volume. */
export function testMachineLabels(input: TestMachineCreateInput, nodeId?: string): Record<string, string> {
  return {
    [VIBEM_LABELS.managed]: 'true',
    [VIBEM_LABELS.kind]: TEST_MACHINE_KIND,
    [VIBEM_LABELS.run]: input.run_id,
    [VIBEM_LABELS.createdBy]: 'agent',
    [TEST_MACHINE_ID_LABEL]: input.id,
    [TEST_MACHINE_EXPIRES_LABEL]: input.expires_at,
    [MEMORY_LABEL]: String(input.memory_mb),
    ...(nodeId ? { [VIBEM_LABELS.node]: nodeId } : {}),
  };
}

/** The container of a test machine (exported for tests: every setting in one place). */
export function testMachineBody(image: string, input: TestMachineCreateInput, nodeId?: string) {
  const { volume } = testMachineNames(input.id);
  return {
    Image: image,
    Hostname: `tm-${input.id}`.slice(0, 63),
    Env: ['container=docker', `PATH=${PATH}`, 'LANG=C.UTF-8'],
    Labels: testMachineLabels(input, nodeId),
    // systemd's clean shutdown signal.
    StopSignal: 'SIGRTMIN+3',
    HostConfig: {
      // systemd as PID 1 and a dockerd inside need a privileged container with its own cgroup namespace.
      Privileged: true,
      CgroupnsMode: 'private',
      Memory: input.memory_mb * MB,
      // No swap on top of the memory cap.
      MemorySwap: input.memory_mb * MB,
      PidsLimit: TEST_MACHINE_PIDS_LIMIT,
      // Docker's default bridge: it reaches the master over the LAN like a real machine.
      NetworkMode: 'bridge',
      RestartPolicy: { Name: 'no' },
      Mounts: [{ Type: 'volume', Source: volume, Target: '/var/lib/docker' }],
      Tmpfs: { '/run': 'rw,mode=755', '/run/lock': 'rw', '/tmp': 'rw,mode=1777' },
    },
  };
}

type Labels = Readonly<Record<string, string>> | null | undefined;

/**
 * Is this object a test machine (or its volume) this node may touch? `vibem.managed=true`, `vibem.kind=test-machine`,
 * the `vibem-test-machine-` name prefix and — when the node knows its id — its own `vibem.node`. Everything else
 * (the node's own container, `vibem-node-data`, runs, other projects) is never touched.
 */
export function isOwnTestMachine(name: string, labels: Labels, nodeId?: string): boolean {
  if (!labels) return false;
  if (labels[VIBEM_LABELS.managed] !== 'true' || labels[VIBEM_LABELS.kind] !== TEST_MACHINE_KIND) return false;
  if (!name.replace(/^\//, '').startsWith(TEST_MACHINE_PREFIX)) return false;
  return nodeId === undefined || labels[VIBEM_LABELS.node] === nodeId;
}

interface ContainerRow {
  Id: string;
  Names?: string[];
  Image?: string;
  State?: string;
  Created?: number;
  Labels?: Record<string, string> | null;
}
interface VolumeRow {
  Name: string;
  Labels?: Record<string, string> | null;
}

const filterQuery = () => encodeURIComponent(JSON.stringify({ label: [`${VIBEM_LABELS.kind}=${TEST_MACHINE_KIND}`] }));

const message = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 500);
const notFound = (err: unknown) => (err as { status?: number }).status === 404;

export class TestMachines {
  private building: Promise<string> | null = null;
  private archCache: string | null = null;
  private readonly creating = new Set<string>();

  constructor(private readonly opts: TestMachinesOptions) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /** The Docker daemon's own architecture (`amd64`, `arm64`, …). */
  async arch(): Promise<string> {
    if (this.archCache) return this.archCache;
    const v = await this.opts.docker.json<{ Arch?: string }>('GET', '/version');
    this.archCache = v.Arch ?? 'unknown';
    return this.archCache;
  }

  /** The test machine image, built natively here on first use (classic builder, memory capped; never pushed). */
  ensureImage(onLine?: (line: string) => void): Promise<string> {
    this.building ??= (async () => {
      const exists = await this.opts.docker
        .json('GET', `/images/${encodeURIComponent(TEST_MACHINE_IMAGE)}/json`)
        .then(() => true)
        .catch((err: unknown) => {
          if (notFound(err)) return false;
          throw err;
        });
      if (exists) return TEST_MACHINE_IMAGE;
      this.opts.log?.(`test machines: building ${TEST_MACHINE_IMAGE} natively`);
      const labels = JSON.stringify({
        [VIBEM_LABELS.managed]: 'true',
        [VIBEM_LABELS.kind]: TEST_MACHINE_KIND,
        [VIBEM_LABELS.createdBy]: 'system',
      });
      const q = [
        `t=${encodeURIComponent(TEST_MACHINE_IMAGE)}`,
        `memory=${BUILD_MEMORY}`,
        `memswap=${BUILD_MEMORY}`,
        'forcerm=1',
        'pull=1',
        `labels=${encodeURIComponent(labels)}`,
      ].join('&');
      await this.opts.docker.buildImage(
        tarFiles({ Dockerfile: TEST_MACHINE_DOCKERFILE }, { uid: 0, gid: 0 }),
        q,
        BUILD_TIMEOUT_MS,
        onLine,
      );
      return TEST_MACHINE_IMAGE;
    })().catch((err: unknown) => {
      this.building = null;
      throw new TestMachineError('failed', `the test machine image did not build: ${message(err)}`);
    });
    return this.building;
  }

  private async rows(): Promise<ContainerRow[]> {
    const all = await this.opts.docker.json<ContainerRow[]>('GET', `/containers/json?all=1&filters=${filterQuery()}`);
    // Docker's filter is only a pre-selection: every row is checked again here.
    return all.filter((c) => isOwnTestMachine(c.Names?.[0] ?? '', c.Labels, this.opts.nodeId));
  }

  private async describe(c: ContainerRow): Promise<NodeTestMachine | null> {
    const labels = c.Labels ?? {};
    const id = labels[TEST_MACHINE_ID_LABEL];
    const runId = labels[VIBEM_LABELS.run];
    if (!id || !runId) return null;
    const names = testMachineNames(id);
    const memory = Number(labels[MEMORY_LABEL] ?? 0);
    const expires = labels[TEST_MACHINE_EXPIRES_LABEL];
    return {
      id,
      run_id: runId,
      container: names.container,
      volume: names.volume,
      image: c.Image ?? '',
      arch: await this.arch().catch(() => 'unknown'),
      status: c.State ?? 'unknown',
      memory_mb: Number.isFinite(memory) ? memory : 0,
      created_at: c.Created ? new Date(c.Created * 1000).toISOString() : null,
      expires_at: expires && !Number.isNaN(Date.parse(expires)) ? new Date(Date.parse(expires)).toISOString() : null,
    };
  }

  /** This node's test machines (of `runId`). */
  async list(runId?: string): Promise<NodeTestMachine[]> {
    const out: NodeTestMachine[] = [];
    for (const c of await this.rows()) {
      const tm = await this.describe(c);
      if (tm && (!runId || tm.run_id === runId)) out.push(tm);
    }
    return out;
  }

  /** Creates and starts test machine `input.id` (one per run); removes what it made when a step fails. */
  async create(input: TestMachineCreateInput, onLine?: (line: string) => void): Promise<NodeTestMachine> {
    if (this.creating.has(input.run_id) || (await this.list(input.run_id)).length >= TEST_MACHINES_PER_RUN) {
      throw new TestMachineError(
        'limit',
        `run ${input.run_id} already has a test machine (at most ${TEST_MACHINES_PER_RUN})`,
      );
    }
    this.creating.add(input.run_id);
    try {
      const image = await this.ensureImage(onLine);
      const names = testMachineNames(input.id);
      const labels = testMachineLabels(input, this.opts.nodeId);
      const docker = this.opts.docker;
      try {
        await docker.json('POST', '/volumes/create', { Name: names.volume, Labels: labels });
      } catch (err) {
        throw new TestMachineError('failed', `the test machine's Docker volume was not created: ${message(err)}`);
      }
      let containerId: string | undefined;
      try {
        ({ Id: containerId } = await docker.json<{ Id: string }>(
          'POST',
          `/containers/create?name=${encodeURIComponent(names.container)}`,
          testMachineBody(image, input, this.opts.nodeId),
        ));
        await docker.json('POST', `/containers/${encodeURIComponent(containerId)}/start`);
      } catch (err) {
        if (containerId) {
          await docker.json('DELETE', `/containers/${encodeURIComponent(containerId)}?force=1`).catch(() => undefined);
        }
        await this.removeVolume(names.volume).catch(() => undefined);
        throw new TestMachineError('failed', `the test machine did not start: ${message(err)}`);
      }
      const row = (await this.rows()).find((c) => c.Labels?.[TEST_MACHINE_ID_LABEL] === input.id);
      const tm = row ? await this.describe(row) : null;
      if (!tm) throw new TestMachineError('failed', 'the test machine vanished right after its start');
      return tm;
    } finally {
      this.creating.delete(input.run_id);
    }
  }

  /** The container row of test machine `id` of run `runId`; `not_found` otherwise. */
  private async find(runId: string, id: string): Promise<ContainerRow> {
    const row = (await this.rows()).find(
      (c) => c.Labels?.[TEST_MACHINE_ID_LABEL] === id && c.Labels?.[VIBEM_LABELS.run] === runId,
    );
    if (!row) throw new TestMachineError('not_found', `no test machine ${id} of run ${runId} on this node`);
    return row;
  }

  /** Runs a script as root inside test machine `id`; the script's own failure is in the result. */
  async exec(
    input: { run_id: string; id: string; script: string; timeout_s: number },
    out: NodeExecOutput,
    signal?: AbortSignal,
  ): Promise<NodeExecResult> {
    const row = await this.find(input.run_id, input.id);
    if (row.State !== 'running') {
      throw new TestMachineError('failed', `test machine ${input.id} is ${row.State ?? 'not running'}`);
    }
    const redact = this.opts.redact ?? ((s: string) => s);
    const max = this.opts.maxOutput ?? NODE_EXEC_OUTPUT_MAX;
    const sinks = {
      stdout: new LineSink('stdout', out, max, redact),
      stderr: new LineSink('stderr', out, max, redact),
    };
    const tag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const started = this.now();
    let cancelled = false;
    const docker = this.opts.docker;
    const onAbort = () => {
      cancelled = true;
      void docker
        .execFollow(row.Id, ['sh', '-c', 'kill -TERM "$(cat "/run/vibem-exec-$0.pid")"', tag], () => undefined, {
          idleMs: 30_000,
        })
        .catch(() => undefined);
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    let code: number | null = null;
    let error: string | null = null;
    let guard: NodeJS.Timeout | undefined;
    try {
      const running = docker.execFollow(
        row.Id,
        ['sh', '-c', TEST_MACHINE_EXEC_WRAPPER, 'vibem', String(input.timeout_s), tag],
        (stream, chunk) => sinks[stream].write(chunk),
        { user: '0:0', env: [`PATH=${PATH}`, 'HOME=/root', 'LANG=C.UTF-8'], stdin: Buffer.from(input.script) },
      );
      // `timeout` ends the script; this only catches a lost exec stream.
      const lost = new Promise<'lost'>((resolve) => {
        guard = setTimeout(() => resolve('lost'), (input.timeout_s + 60) * 1000);
        guard.unref?.();
      });
      const r = await Promise.race([running, lost]);
      if (r === 'lost') error = `no answer from the script ${input.timeout_s + 60} s after its start`;
      else code = r;
    } catch (err) {
      error = `the script did not run: ${message(err)}`;
    } finally {
      clearTimeout(guard);
      signal?.removeEventListener('abort', onAbort);
    }
    sinks.stdout.end();
    sinks.stderr.end();
    const timedOut = code === 124 || (code === 137 && !cancelled);
    return {
      exit_code: timedOut || cancelled ? null : code,
      signal: timedOut || cancelled ? (code === 137 ? 'SIGKILL' : 'SIGTERM') : null,
      timed_out: timedOut,
      cancelled,
      duration_ms: Math.max(0, Math.round(this.now() - started)),
      stdout_bytes: sinks.stdout.bytes,
      stderr_bytes: sinks.stderr.bytes,
      truncated: sinks.stdout.truncated || sinks.stderr.truncated,
      user: `root (test machine ${input.id})`,
      error: error ?? (timedOut ? `took longer than ${input.timeout_s} s` : cancelled ? 'cancelled' : null),
    };
  }

  /** Streams a tar archive into a path of this run's test machine. */
  async copyIn(input: { run_id: string; id: string; path: string }, tar: Readable): Promise<void> {
    const row = await this.find(input.run_id, input.id);
    if (row.State !== 'running') {
      throw new TestMachineError('failed', `test machine ${input.id} is ${row.State ?? 'not running'}`);
    }
    await this.opts.docker.putArchive(row.Id, input.path, tar);
  }

  /** Streams a path of this run's test machine as a Docker tar archive. */
  async copyOut(input: { run_id: string; id: string; path: string }): Promise<Readable> {
    const row = await this.find(input.run_id, input.id);
    if (row.State !== 'running') {
      throw new TestMachineError('failed', `test machine ${input.id} is ${row.State ?? 'not running'}`);
    }
    return this.opts.docker.getArchive(row.Id, input.path);
  }

  /** Removes a volume only after checking its labels and name again. */
  private async removeVolume(name: string): Promise<boolean> {
    const docker = this.opts.docker;
    const vol = await docker
      .json<VolumeRow>('GET', `/volumes/${encodeURIComponent(name)}`)
      .catch((err: unknown) => (notFound(err) ? null : Promise.reject(err as Error)));
    if (!vol || !isOwnTestMachine(vol.Name, vol.Labels, this.opts.nodeId)) return false;
    await docker.json('DELETE', `/volumes/${encodeURIComponent(vol.Name)}`).catch((err: unknown) => {
      if (!notFound(err)) throw err;
    });
    return true;
  }

  private async removeRows(rows: ContainerRow[]): Promise<NodeTestMachineRemoved> {
    const removed: NodeTestMachine[] = [];
    const errors: string[] = [];
    for (const row of rows) {
      const tm = await this.describe(row);
      if (!tm) continue;
      try {
        await this.opts.docker
          .json('DELETE', `/containers/${encodeURIComponent(row.Id)}?force=1`)
          .catch((err: unknown) => {
            if (!notFound(err)) throw err;
          });
        await this.removeVolume(tm.volume);
        removed.push(tm);
      } catch (err) {
        errors.push(`${tm.container}: ${message(err)}`);
      }
    }
    return { removed, errors };
  }

  /** Removes test machine `id` of `runId`, or all of the run (container and its Docker volume, nothing else). */
  async remove(runId: string, id?: string): Promise<NodeTestMachineRemoved> {
    if (id) {
      const row = await this.find(runId, id);
      return this.removeRows([row]);
    }
    return this.removeRows((await this.rows()).filter((c) => c.Labels?.[VIBEM_LABELS.run] === runId));
  }

  /**
   * Orphan reaping: removes expired test machines, those whose run is not in `activeRuns` (null = keep every run;
   * expiry only), and test-machine volumes whose container is gone. Touches nothing else.
   */
  async reap(activeRuns: ReadonlySet<string> | null): Promise<NodeTestMachineRemoved> {
    const now = this.now();
    const rows = await this.rows();
    const doomed = rows.filter((c) => {
      const labels = c.Labels ?? {};
      const expires = Date.parse(labels[TEST_MACHINE_EXPIRES_LABEL] ?? '');
      const run = labels[VIBEM_LABELS.run];
      return (!Number.isNaN(expires) && expires <= now) || (activeRuns !== null && (!run || !activeRuns.has(run)));
    });
    const result = await this.removeRows(doomed);
    // Volumes left by a container that is gone (a crash between the two removals, a manual `docker rm`).
    const left = new Set(
      rows
        .filter((r) => !doomed.includes(r))
        .map((r) => testMachineNames(r.Labels?.[TEST_MACHINE_ID_LABEL] ?? '').volume),
    );
    const vols = await this.opts.docker
      .json<{ Volumes?: VolumeRow[] | null }>('GET', `/volumes?filters=${filterQuery()}`)
      .catch(() => ({ Volumes: [] as VolumeRow[] }));
    for (const v of vols.Volumes ?? []) {
      if (!isOwnTestMachine(v.Name, v.Labels, this.opts.nodeId) || left.has(v.Name)) continue;
      // A machine being created right now has its volume before its container.
      if (this.creating.has(v.Labels?.[VIBEM_LABELS.run] ?? '')) continue;
      if (result.removed.some((r) => r.volume === v.Name)) continue;
      try {
        await this.removeVolume(v.Name);
      } catch (err) {
        result.errors.push(`${v.Name}: ${message(err)}`);
      }
    }
    return result;
  }
}
