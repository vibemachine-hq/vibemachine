/**
 * Docker runtime (SPEC §6.1 step 4, §17.28; task 36): one container per run, created with the run's mounts, env,
 * resource limits (memory = memory+swap, CPUs, PIDs), the image's non-root user, `no-new-privileges`, an init
 * process, never the host network, and the label contract (`vibem.managed`, `vibem.kind`, `vibem.run`, …).
 * Output is streamed from an attach made before start (stdin is written there too); `stop` sends SIGINT, waits the
 * grace period, then kills. Exited containers are removed. `reapOrphans` removes managed run containers whose run
 * is no longer active (node restart).
 */
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { PassThrough, type Duplex, type Readable } from 'node:stream';
import type {
  Runtime,
  RuntimeCapabilities,
  RuntimeExit,
  RuntimeHandle,
  RuntimeInstance,
  RuntimeGpu,
  RuntimeMount,
  RuntimeSpec,
} from '@vibem/shared';
import { egressHost, projectNetworkName, VIBEM_LABELS } from '@vibem/shared/node';
import { EGRESS_PROXY_SCRIPT } from '../egress/script.js';
import { DockerApiError, DockerEngine, FrameDecoder, tarFiles, type ContainerSummary } from './engine.js';
import { captureCloneSnapshot, dockerSnapshotSource, type CloneSnapshotOptions } from '../clone-snapshot.js';
import { streamLines } from '../lines.js';
import { FifoInput, relayArgv } from '../stdin-relay.js';

/** The label keys the runtime enforces (the full contract is `VIBEM_LABELS`, SPEC §17.28). */
export const RUN_LABELS = VIBEM_LABELS;

/** Container name of a run (`vibem-` prefix, CLAUDE.md rule 2). */
export const runContainerName = (runId: string) => `vibem-run-${runId.toLowerCase()}`;
/** Network modes a run may use (task 236): no `host`, no `container:<id>`. */
const RUN_NETWORKS = /^(?:bridge|none|vibem-[a-z0-9][a-z0-9_.-]*)$/;
/** Capabilities kept for runs that explicitly run as root (apt, chown of caches); everything else is dropped. */
export const ROOT_RUN_CAPS = ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'SETUID', 'SETGID', 'KILL'] as const;

/** Project networks (task 364): `vibem-proj-<project id>`. */
const PROJECT_NETWORK = /^vibem-proj-[a-z0-9]+$/;

/** One Docker network of a project; `others` = attached containers besides this node's own (`self`). */
interface ProjectNetwork {
  id: string;
  created: string;
  others: number;
  self: boolean;
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * One change at a time per project network (VM-3082), across all runtimes of the process: a node has several (runs,
 * chats, logins, …) on one engine.
 */
const projectNetworkSteps = new Map<string, Promise<unknown>>();
async function projectNetworkLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const prev = projectNetworkSteps.get(name) ?? Promise.resolve();
  const step = prev.catch(() => undefined).then(fn);
  projectNetworkSteps.set(name, step);
  try {
    return await step;
  } finally {
    if (projectNetworkSteps.get(name) === step) projectNetworkSteps.delete(name);
  }
}

/** The container this process runs in (Docker sets the host name to the short container id), or null on the host. */
function detectSelfContainer(): string | null {
  return existsSync('/.dockerenv') ? hostname() : null;
}

/** Internal network of a run with restricted egress (SPEC §17.26). */
export const runNetworkName = (runId: string) => `vibem-net-${runId.toLowerCase()}`;
/** Session output buffered between the container's stream and its reader before the stream pauses (task VM-592). */
const OUTPUT_HIGH_WATER = 1024 * 1024;
/** Where the egress proxy script is placed in the sidecar. */
const EGRESS_SCRIPT_PATH = '/opt/vibem-egress/proxy.mjs';
/** Label marking the egress sidecar of a run. */
export const EGRESS_ROLE_LABEL = 'vibem.role';
/** Which helper step of a run a container is (`clone`, `commit`; VM-1568): same `vibem.run` as the agent's container. */
export const STEP_LABEL = 'vibem.step';

export interface DockerRuntimeOptions {
  engine?: DockerEngine;
  /** Applied when the spec has no limits (default 2 GiB, 2 CPUs, 1024 PIDs). */
  defaultLimits?: { memoryMb: number; cpus: number; pids: number };
  /** Owner of `files` written into the container (default 1000:1000). */
  filesOwner?: { uid: number; gid: number };
  /** Image of the egress sidecar (needs `node` ≥ 22 on PATH; default: the run's image). */
  egressImage?: string;
  /** How long to wait for the egress sidecar to listen (default 15 s). */
  egressReadyMs?: number;
  /**
   * The node's own container when it runs in one (default: the host name when `/.dockerenv` exists; null = on the
   * host): attached to every project network it creates, so the node keeps reaching run ports (tunnels, task 364).
   */
  selfContainer?: string | null;
  /**
   * Delays of the extra OOM event queries after an unexplained exit 137 (task 368): under load the daemon can publish a
   * child's cgroup `oom` event after `wait` returned. Default 300 ms and 1 s more.
   */
  oomRetryMs?: readonly number[];
  /** Writes cgroup files of run containers (`memory.high`, task VM-130; fake in tests). Default: the host's cgroupfs. */
  cgroup?: CgroupWriter;
  /**
   * How a session fits a shared session container (VM-2121), default {@link sharePlan}. Tests inside runs, whose Docker
   * proxy allows no bind mounts, give the sessions dir as a named volume.
   */
  sharePlan?: (spec: RuntimeSpec) => SharePlan | string;
  log?: (msg: string) => void;
}

/** Container label carrying the run's `memory.high` in MB (task VM-130), written into its cgroup after start. */
export const MEMORY_HIGH_LABEL = 'vibem.memory_high_mb';

/** Sets cgroup v2 values of a process's cgroup. */
export interface CgroupWriter {
  setMemoryHigh(pid: number, bytes: number): Promise<void>;
}

/** The host's cgroup v2 hierarchy: `/proc/<pid>/cgroup` (`0::/system.slice/docker-<id>.scope`) → `memory.high`. */
export const hostCgroup: CgroupWriter = {
  async setMemoryHigh(pid, bytes) {
    const rel = (await readFile(`/proc/${pid}/cgroup`, 'utf8'))
      .split('\n')
      .find((l) => l.startsWith('0::'))
      ?.slice(3)
      .trim();
    if (!rel) throw new Error('no cgroup v2 path for the container (cgroup v1, or the node cannot see its process)');
    await writeFile(`/sys/fs/cgroup${rel}/memory.high`, String(bytes));
  },
};

/** Docker's refusal of `StorageOpt size` on storage drivers without project quotas (overlay2 not on xfs + pquota). */
const STORAGE_OPT_UNSUPPORTED = /storage-?opt|pquota|storage option/i;

/**
 * Storage drivers that enforce `StorageOpt size` (task 256): overlay2 on xfs (with `pquota`, else Docker refuses the
 * create), btrfs and zfs. Others — notably the containerd snapshotter (`overlayfs`) — accept the option and ignore it.
 */
export function storageQuotaDriver(info: { Driver?: unknown; DriverStatus?: unknown }): boolean {
  const status = Array.isArray(info.DriverStatus) ? (info.DriverStatus as unknown[][]) : [];
  const backing = status.find((r) => r[0] === 'Backing Filesystem')?.[1];
  if (info.Driver === 'overlay2') return backing === 'xfs';
  return info.Driver === 'btrfs' || info.Driver === 'zfs';
}

const MB = 1024 * 1024;

export class DockerRuntime implements Runtime {
  readonly name = 'docker';
  readonly capabilities: RuntimeCapabilities = {
    isolation: 'container',
    resourceLimits: true,
    networkPolicy: true,
    gpu: false,
    inspect: true,
  };
  private readonly engine: DockerEngine;
  /**
   * Whether runs get `StorageOpt size` (task 256): null = not probed yet, true = the storage driver enforces it, false =
   * it does not (or refused it once).
   */
  private storageQuota: boolean | null = null;

  constructor(private readonly opts: DockerRuntimeOptions = {}) {
    this.engine = opts.engine ?? new DockerEngine();
  }

  /** Hard disk quotas are enforced (true), not available on this storage driver (false) or not probed yet (null). */
  diskQuotaSupported(): boolean | null {
    return this.storageQuota;
  }

  /** The Engine API body of `POST /containers/create` for a spec (exported for tests). */
  createBody(input: RuntimeSpec): Record<string, unknown> {
    if (!input.image) throw new Error('docker runtime needs spec.image');
    const spec = withGpuDevices(input);
    const gpu = gpuPassthrough(spec.gpus ?? []);
    const network = spec.egress ? runNetworkName(spec.runId) : (spec.network ?? 'bridge');
    if (network === 'host') throw new Error('runs never use the host network');
    // `container:<id>` would join another container's namespaces; only plain and VibeMachine networks (task 236).
    if (!RUN_NETWORKS.test(network))
      throw new Error(`network ${network} is not allowed for runs (bridge, none, vibem-*)`);
    const root = spec.user !== undefined && /^(?:0|root)(?::|$)/.test(spec.user);
    const d = this.opts.defaultLimits ?? { memoryMb: 2048, cpus: 2, pids: 1024 };
    const memory = Math.round((spec.limits?.memoryMb ?? d.memoryMb) * MB);
    const secrets = hasSecrets(spec);
    // With a stdin relay (VM-1673) the container's own stdin carries the secrets line only; input goes through the relay.
    const stdin = spec.stdinRelay ? secrets : spec.stdin !== undefined || spec.stdinOpen === true || secrets;
    return {
      Image: spec.image,
      Cmd: spec.stdinRelay ? relayArgv(spec.stdinRelay.target, spec.argv) : [...spec.argv],
      // Docker's init (Init: true) is PID 1 and the run image's own tini entrypoint runs below it: as a subreaper it
      // still reaps zombies and stops warning on stderr (task 248). Images without tini ignore the variable.
      // Secrets never go into Env (task 252): the entrypoint reads them from the first stdin line.
      Env: Object.entries({
        TINI_SUBREAPER: '1',
        ...spec.env,
        ...gpu.env,
        ...(secrets ? { VIBEM_SECRETS_STDIN: '1' } : {}),
      }).map(([k, v]) => `${k}=${v}`),
      WorkingDir: spec.cwd,
      ...(spec.user ? { User: spec.user } : {}),
      Labels: {
        ...spec.labels,
        [RUN_LABELS.managed]: 'true',
        [RUN_LABELS.kind]: spec.labels?.[RUN_LABELS.kind] ?? 'run',
        // A run's helper containers (clone, commit; runtime ids `<run>-clone`/`<run>-commit`) keep the real run id the
        // caller labelled: a derived id is "run unknown" to the master's orphan sweeper (VM-1568).
        [RUN_LABELS.run]: runLabel(spec),
        [RUN_LABELS.createdBy]: spec.labels?.[RUN_LABELS.createdBy] ?? 'system',
        // The Engine API has no memory.high: the runtime writes it into the container's cgroup after start.
        ...(spec.limits?.memoryHighMb !== undefined
          ? { [MEMORY_HIGH_LABEL]: String(Math.round(spec.limits.memoryHighMb)) }
          : {}),
      },
      Tty: false,
      OpenStdin: stdin,
      StdinOnce: stdin,
      AttachStdin: stdin,
      AttachStdout: true,
      AttachStderr: true,
      HostConfig: {
        Memory: memory,
        // Swap on top of the memory limit only when the node allows it (`runs.swap_mb`, task VM-134).
        MemorySwap: memory + Math.max(0, Math.round(spec.limits?.swapMb ?? 0)) * MB,
        NanoCpus: Math.round((spec.limits?.cpus ?? d.cpus) * 1e9),
        PidsLimit: spec.limits?.pids ?? d.pids,
        // No core dumps (task VM-678): with the kernel's default `core_pattern` a crashing process writes core.<pid>
        // into its cwd — the checkout — and a 2.3 GB dump full of process memory was committed once.
        Ulimits: [{ Name: 'core', Soft: 0, Hard: 0 }],
        // Runs yield to the host under pressure (task VM-130): killed first by the OOM killer, lower CPU weight.
        ...(spec.limits?.oomScoreAdj !== undefined ? { OomScoreAdj: spec.limits.oomScoreAdj } : {}),
        ...(spec.limits?.cpuShares !== undefined ? { CpuShares: spec.limits.cpuShares } : {}),
        NetworkMode: network,
        // DNS servers and extra /etc/hosts entries of the node's settings (task VM-134).
        ...(spec.dns?.length ? { Dns: [...spec.dns] } : {}),
        ...(spec.extraHosts?.length ? { ExtraHosts: [...spec.extraHosts] } : {}),
        Init: true,
        // No capabilities for the image's non-root user; an explicit root run keeps only what package managers need.
        // An owner's root terminal (task 533) keeps Docker's default set so apt/dpkg/su work in its root shell.
        // Full machine access (task VM-36) is the same for agent runs the owner gave the machine to.
        ...(spec.rootShell || spec.fullAccess
          ? {}
          : {
              SecurityOpt: ['no-new-privileges'],
              CapDrop: ['ALL'],
              ...(root ? { CapAdd: [...ROOT_RUN_CAPS] } : {}),
            }),
        ShmSize: 256 * MB,
        // Hard quota of the writable layer where the storage driver supports it (task 256).
        ...(spec.limits?.diskGb && this.storageQuota === true
          ? { StorageOpt: { size: `${Math.max(1, Math.round(spec.limits.diskGb))}G` } }
          : {}),
        Mounts: (spec.mounts ?? []).map((m) => ({
          Type: m.type ?? 'bind',
          Source: m.source,
          Target: m.target,
          ReadOnly: m.readonly ?? true,
        })),
        RestartPolicy: { Name: 'no' },
        // Host devices (task 519): the device cgroup allows reads only for read-only ones; no mknod. The node is created
        // with the host's owner and mode (root:kvm 0660, root:disk, root:dialout), so the run user joins its group.
        ...(spec.devices?.length
          ? {
              Devices: spec.devices.map((d) => ({
                PathOnHost: d.path,
                PathInContainer: d.path,
                CgroupPermissions: d.readonly ? 'r' : 'rw',
              })),
              ...(deviceGroups(spec.devices, root).length ? { GroupAdd: deviceGroups(spec.devices, root) } : {}),
            }
          : {}),
        // NVIDIA GPUs (task VM-272): the nvidia container runtime injects the chosen GPUs' device nodes and driver libs.
        ...(gpu.deviceRequests.length ? { DeviceRequests: gpu.deviceRequests } : {}),
      },
    };
  }

  async start(input: RuntimeSpec): Promise<RuntimeHandle> {
    // A session of a shared session container (VM-2121): a process in it; a container of its own when it does not fit.
    if (input.share) {
      const shared = await this.startShared(input).catch((err: unknown) => {
        this.opts.log?.(
          `run ${input.runId}: the shared session container failed (${err instanceof Error ? err.message : String(err)}); ` +
            'it gets a container of its own',
        );
        return null;
      });
      if (shared) return shared;
    }
    // GPU device nodes (AMD `/dev/kfd`, task VM-272) join the devices first, so their host groups are looked up too.
    const spec = await this.withDeviceGids(withGpuDevices(input));
    const name = runContainerName(spec.runId);
    // A leftover container of the same run (crashed node) is replaced.
    await this.engine.json('DELETE', `/containers/${name}?force=1`).catch(ignoreNotFound);
    const projectNet = this.projectNetOf(spec);
    if (spec.egress) await this.startEgress(spec);
    else if (projectNet) await this.acquireProjectNetwork(projectNet, spec.labels);
    let created: { Id: string };
    const create = () =>
      this.engine.json<{ Id: string }>(
        'POST',
        `/containers/create?name=${encodeURIComponent(name)}`,
        this.createBody(spec),
      );
    try {
      if (spec.limits?.diskGb && this.storageQuota === null) {
        const info = await this.engine
          .json<{ Driver?: unknown; DriverStatus?: unknown }>('GET', '/info')
          .catch(() => null);
        this.storageQuota = info ? storageQuotaDriver(info) : false;
        if (!this.storageQuota) {
          this.opts.log?.('docker storage driver has no disk quotas (StorageOpt size); runs use the measured quota');
        }
      }
      const quota = !!spec.limits?.diskGb && this.storageQuota === true;
      try {
        created = await create();
      } catch (err) {
        if (!quota || !STORAGE_OPT_UNSUPPORTED.test(err instanceof Error ? err.message : String(err))) throw err;
        // overlay2 without xfs project quotas: remember it and fall back to the measured quota (task 132).
        this.storageQuota = false;
        this.opts.log?.('docker storage driver has no disk quotas (StorageOpt size); runs use the measured quota');
        created = await create();
      }
    } catch (err) {
      if (spec.egress) await this.removeEgress(spec.runId);
      if (projectNet) await this.releaseProjectNetwork(projectNet);
      const missing = /bind source path does not exist: (.+)/.exec(err instanceof Error ? err.message : '')?.[1];
      if (missing) throw new Error(`${MISSING_MOUNT_SOURCE} ${missing.trim()}`, { cause: err });
      throw err;
    }
    return this.startCreated(spec, created.Id);
  }

  /** Host gid per device path, looked up by {@link withDeviceGids} (kept a few minutes: udev rarely changes it). */
  private readonly deviceGidCache = new Map<string, { gid: number; at: number }>();

  /**
   * The spec with each device's host group (task 519). The node itself does not see the host's `/dev` (sysfs only), so a
   * short-lived helper container of the run's image with the same devices (read-only, no network, no capabilities)
   * stats them: Docker creates device nodes with the host's owner. A failed lookup only logs — the run then starts
   * without the group and a non-root run cannot open the device.
   */
  async withDeviceGids(spec: RuntimeSpec): Promise<RuntimeSpec> {
    const devices = spec.devices ?? [];
    const root = spec.user !== undefined && /^(?:0|root)(?::|$)/.test(spec.user);
    if (!devices.length || root || !spec.image) return spec;
    const now = Date.now();
    const known = (path: string) => {
      const hit = this.deviceGidCache.get(path);
      return hit && now - hit.at < DEVICE_GID_TTL_MS ? hit.gid : undefined;
    };
    const missing = [
      ...new Set(devices.filter((d) => d.gid === undefined && known(d.path) === undefined).map((d) => d.path)),
    ];
    if (missing.length) {
      try {
        for (const [path, gid] of await this.statDevices(spec.image, spec.runId, missing)) {
          this.deviceGidCache.set(path, { gid, at: now });
        }
      } catch (err) {
        this.opts.log?.(
          `run ${spec.runId}: device groups not found (${err instanceof Error ? err.message : String(err)})`,
        );
      }
    }
    return { ...spec, devices: devices.map((d) => (d.gid !== undefined ? d : { ...d, ...gidOf(known(d.path)) })) };
  }

  private async statDevices(image: string, runId: string, paths: string[]): Promise<Map<string, number>> {
    const name = `vibem-devstat-${runId.toLowerCase()}`;
    await this.engine.json('DELETE', `/containers/${name}?force=1`).catch(ignoreNotFound);
    const { Id } = await this.engine.json<{ Id: string }>(
      'POST',
      `/containers/create?name=${encodeURIComponent(name)}`,
      {
        Image: image,
        Entrypoint: ['stat'],
        Cmd: ['-c', '%n %g', ...paths],
        User: '65534:65534',
        Labels: { [RUN_LABELS.createdBy]: 'system' },
        HostConfig: {
          Memory: 32 * MB,
          MemorySwap: 32 * MB,
          PidsLimit: 16,
          NetworkMode: 'none',
          SecurityOpt: ['no-new-privileges'],
          CapDrop: ['ALL'],
          RestartPolicy: { Name: 'no' },
          Devices: paths.map((p) => ({ PathOnHost: p, PathInContainer: p, CgroupPermissions: 'r' })),
        },
      },
    );
    try {
      await this.engine.json('POST', `/containers/${Id}/start`);
      const res = await this.engine.json<{ StatusCode: number }>('POST', `/containers/${Id}/wait`, undefined, 30_000);
      const out = await this.engine.logs(Id);
      if (res.StatusCode !== 0) throw new Error(`stat exited ${res.StatusCode}: ${out.trim().slice(0, 300)}`);
      return parseDeviceGids(out, paths);
    } finally {
      await this.engine.json('DELETE', `/containers/${Id}?force=1`).catch(() => undefined);
    }
  }

  /** Containers this runtime started per project network (a finishing run must not remove it under a starting one). */
  private readonly netUsers = new Map<string, number>();

  private self(): string | null {
    return this.opts.selfContainer === undefined ? detectSelfContainer() : this.opts.selfContainer;
  }

  /** The project network a spec uses: its `network`, or the egress sidecar's way out (task 364). */
  private projectNetOf(spec: RuntimeSpec): string | undefined {
    if (spec.egress) {
      const project = spec.labels?.[RUN_LABELS.project];
      return project ? projectNetworkName(project) : undefined;
    }
    return spec.network && PROJECT_NETWORK.test(spec.network) ? spec.network : undefined;
  }

  /**
   * The stall snapshot of a clone container (VM-1569): its processes (`docker top`), TCP sockets (`/proc/net/tcp*` by
   * exec), networks with their endpoints and age, and how many of this node's sessions hold each network.
   */
  cloneSnapshot(id: string, opts: CloneSnapshotOptions = {}): Promise<string> {
    const ms = opts.timeoutMs ?? 5000;
    return captureCloneSnapshot(
      dockerSnapshotSource(this.engine, id, (name) => this.netUsers.get(name), ms),
      opts,
    );
  }

  /** {@link ensureProjectNetwork} and count one more user until {@link releaseProjectNetwork}. */
  async acquireProjectNetwork(name: string, labels: Record<string, string> = {}): Promise<void> {
    this.netUsers.set(name, (this.netUsers.get(name) ?? 0) + 1);
    try {
      await this.ensureProjectNetwork(name, labels);
    } catch (err) {
      await this.releaseProjectNetwork(name);
      throw err;
    }
  }

  /**
   * One user less; when none is left here and no other container is attached (besides this node's own), the network
   * is removed: Docker has only a few dozen bridge subnets (default address pools), so idle projects must not keep one.
   */
  async releaseProjectNetwork(name: string): Promise<void> {
    const left = (this.netUsers.get(name) ?? 1) - 1;
    if (left > 0) {
      this.netUsers.set(name, left);
      return;
    }
    this.netUsers.delete(name);
    await this.removeIdleProjectNetwork(name);
  }

  private async removeIdleProjectNetwork(name: string): Promise<void> {
    await projectNetworkLock(name, async () => {
      // A start that came in while this waited uses the network.
      if ((this.netUsers.get(name) ?? 0) > 0) return;
      const nets = await this.projectNetworks(name).catch(() => []);
      // A container another node started meanwhile keeps it (403 active endpoints): fine.
      for (const net of nets) if (net.others === 0) await this.removeNetwork(net).catch(() => undefined);
    });
  }

  /** The networks of exactly this name, in creation order (Docker allows several, VM-3082), with who is attached. */
  private async projectNetworks(name: string): Promise<ProjectNetwork[]> {
    const filters = encodeURIComponent(JSON.stringify({ name: [name] }));
    // The name filter also matches parts of names.
    const found = (
      await this.engine.json<{ Id: string; Name: string }[]>('GET', `/networks?filters=${filters}`)
    ).filter((n) => n.Name === name);
    const self = this.self();
    const nets: ProjectNetwork[] = [];
    for (const { Id } of found) {
      const info = await this.engine
        .json<{ Created?: string; Containers?: Record<string, unknown> | null }>('GET', `/networks/${Id}`)
        .catch((err: unknown) => {
          // Another node removed it since the list.
          if (err instanceof DockerApiError && err.status === 404) return undefined;
          throw err;
        });
      if (!info) continue;
      const attached = Object.keys(info.Containers ?? {});
      const others = attached.filter((id) => !self || !id.startsWith(self)).length;
      nets.push({ id: Id, created: info.Created ?? '', others, self: others < attached.length });
    }
    return nets.sort((a, b) => compare(a.created, b.created) || compare(a.id, b.id));
  }

  /** Removes a network, detaching this node's own container first. */
  private async removeNetwork(net: ProjectNetwork): Promise<void> {
    if (net.self) {
      await this.engine
        .json('POST', `/networks/${net.id}/disconnect`, { Container: this.self(), Force: true })
        .catch(() => undefined);
    }
    await this.engine.json('DELETE', `/networks/${net.id}`).catch(ignoreNotFound);
  }

  /**
   * Leaves one network of this name (VM-3082): engines before Docker 25 check for duplicates only best effort, so
   * two creates at once (two nodes on one engine, an older node) can both succeed, and then no container starts on the
   * name any more ("network … is ambiguous"). Every node keeps the same one: the one with the most containers, else
   * the oldest. One that other containers are attached to is never removed.
   */
  private async removeDuplicateNetworks(name: string): Promise<void> {
    try {
      const nets = await this.projectNetworks(name);
      if (nets.length < 2) return;
      const keep = nets.reduce((best, n) => (n.others > best.others ? n : best));
      for (const net of nets) {
        if (net === keep) continue;
        if (net.others > 0) {
          this.opts.log?.(`network ${name} exists twice and both are in use: ${net.id} stays until it is idle`);
          continue;
        }
        await this.removeNetwork(net);
        this.opts.log?.(`network ${name} existed twice: removed the unused ${net.id}, kept ${keep.id}`);
      }
    } catch (err) {
      this.opts.log?.(`could not check ${name} for duplicates: ${(err as Error).message}`);
    }
  }

  /**
   * A project's bridge network (task 364), created on first use (another node or a racing start may have created it:
   * fine), with this node's own container attached when it runs in one.
   */
  async ensureProjectNetwork(name: string, labels: Record<string, string> = {}): Promise<void> {
    if (!PROJECT_NETWORK.test(name)) throw new Error(`not a project network: ${name}`);
    await projectNetworkLock(name, async () => {
      await this.engine
        .json('POST', '/networks/create', {
          Name: name,
          Driver: 'bridge',
          CheckDuplicate: true,
          Labels: {
            [RUN_LABELS.managed]: 'true',
            [RUN_LABELS.kind]: 'project-network',
            ...(labels[RUN_LABELS.project] ? { [RUN_LABELS.project]: labels[RUN_LABELS.project] } : {}),
          },
        })
        .catch((err: unknown) => {
          if (!(err instanceof DockerApiError && err.status === 409)) throw err;
        });
      await this.removeDuplicateNetworks(name);
      const self = this.self();
      if (self) {
        // 403 "already exists in network" and the like are fine; a failure only costs tunnels into this project.
        await this.engine
          .json('POST', `/networks/${encodeURIComponent(name)}/connect`, { Container: self })
          .catch((err: unknown) => {
            if (!(err instanceof DockerApiError && (err.status === 403 || err.status === 409))) {
              this.opts.log?.(`could not attach ${self} to ${name}: ${(err as Error).message}`);
            }
          });
      }
    });
  }

  /**
   * Restricted egress (SPEC §17.26): an internal network for the run (no route out) and the egress sidecar on it and
   * on the project's network (outbound NAT; the default bridge without a project label). Resolves once the proxy
   * listens.
   */
  private async startEgress(spec: RuntimeSpec): Promise<void> {
    const egress = spec.egress!;
    const net = runNetworkName(spec.runId);
    const sidecar = egressHost(spec.runId);
    let acquired: string | undefined;
    await this.removeEgress(spec.runId);
    const labels = {
      [RUN_LABELS.managed]: 'true',
      [RUN_LABELS.kind]: 'run',
      [RUN_LABELS.run]: runLabel(spec),
      [RUN_LABELS.createdBy]: 'system',
      ...(spec.labels?.[RUN_LABELS.project] ? { [RUN_LABELS.project]: spec.labels[RUN_LABELS.project] } : {}),
      ...(spec.labels?.[RUN_LABELS.node] ? { [RUN_LABELS.node]: spec.labels[RUN_LABELS.node] } : {}),
      [EGRESS_ROLE_LABEL]: 'egress',
    };
    try {
      await this.engine.json('POST', '/networks/create', {
        Name: net,
        Driver: 'bridge',
        Internal: true,
        CheckDuplicate: true,
        Labels: labels,
      });
      const image = this.opts.egressImage ?? spec.image;
      if (!image) throw new Error('docker runtime needs an egress image');
      const { Id: id } = await this.engine.json<{ Id: string }>(
        'POST',
        `/containers/create?name=${encodeURIComponent(sidecar)}`,
        {
          Image: image,
          Entrypoint: ['node'],
          Cmd: [EGRESS_SCRIPT_PATH],
          Env: [
            `VIBEM_EGRESS_ALLOW=${JSON.stringify(egress.allow)}`,
            `VIBEM_EGRESS_FORWARDS=${JSON.stringify(egress.forwards ?? [])}`,
          ],
          User: '1000:1000',
          WorkingDir: '/tmp',
          Labels: labels,
          HostConfig: {
            Memory: 128 * MB,
            MemorySwap: 128 * MB,
            NanoCpus: 0.5e9,
            PidsLimit: 64,
            NetworkMode: net,
            Init: true,
            SecurityOpt: ['no-new-privileges'],
            CapDrop: ['ALL'],
            // A crashed proxy would cut the run off its registries, git and the master (task 311): Docker brings it
            // back a few times. The sidecar is removed with its run, so this never outlives the run.
            RestartPolicy: { Name: 'on-failure', MaximumRetryCount: 5 },
          },
          // More names on the run's network (task VM-580: the master certificate's name for git's read proxy).
          ...(egress.aliases?.length
            ? { NetworkingConfig: { EndpointsConfig: { [net]: { Aliases: [...egress.aliases] } } } }
            : {}),
        },
      );
      await this.engine.putArchive(
        id,
        '/',
        tarFiles({ [EGRESS_SCRIPT_PATH]: EGRESS_PROXY_SCRIPT }, { uid: 0, gid: 0 }),
      );
      // The way out: the project's network (task 364: not the default bridge shared with other projects' containers).
      const project = spec.labels?.[RUN_LABELS.project];
      const outer = project ? projectNetworkName(project) : 'bridge';
      if (project) {
        await this.acquireProjectNetwork(outer, spec.labels);
        acquired = outer;
      }
      await this.engine.json('POST', `/networks/${encodeURIComponent(outer)}/connect`, { Container: id });
      await this.engine.json('POST', `/containers/${id}/start`);
      const deadline = Date.now() + (this.opts.egressReadyMs ?? 15_000);
      for (;;) {
        const logs = await this.engine.logs(id);
        if (logs.includes('"kind":"ready"')) break;
        const state = await this.engine.json<{ State?: { Running?: boolean } }>('GET', `/containers/${id}/json`);
        if (!state.State?.Running) throw new Error(`egress proxy exited: ${logs.trim().slice(-500)}`);
        if (Date.now() > deadline) throw new Error('egress proxy did not start in time');
        await new Promise((r) => setTimeout(r, 100));
      }
    } catch (err) {
      await this.removeEgress(spec.runId);
      if (acquired) await this.releaseProjectNetwork(acquired);
      throw err;
    }
  }

  /** Whether the daemon saw an OOM kill in the container since `since` (unix seconds); false when it cannot tell. */
  private async oomEvent(id: string, since: number): Promise<boolean> {
    if (typeof this.engine.events !== 'function') return false;
    // `until` must not be in the future: the daemon then streams live events and only closes the stream when `until`
    // is reached, delaying every exit (task 283). The OOM event precedes the exit we just saw, so "now" covers it.
    const until = Number((Date.now() / 1000).toFixed(3));
    const events = await this.engine
      .events({ type: ['container'], event: ['oom'], container: [id] }, since, until)
      .catch(() => []);
    return events.some((e) => e.Action === 'oom');
  }

  /** Removes a run's egress sidecar and internal network (missing ones are fine). */
  async removeEgress(runId: string): Promise<void> {
    await this.engine.json('DELETE', `/containers/${egressHost(runId)}?force=1`).catch(() => undefined);
    await this.engine.json('DELETE', `/networks/${runNetworkName(runId)}`).catch(() => undefined);
  }

  /**
   * Writes `memory.high` into a started container's cgroup (task VM-130), best effort: Docker cannot set it, so the
   * node writes `<cgroup root>/<path of the container's init>/memory.high` — possible when the node runs as root on
   * the host (cgroup v2). Elsewhere it logs once and the run keeps only its hard limit and high OOM score.
   */
  private memoryHighWarned = false;
  private async applyMemoryHigh(runId: string, id: string, mb: number): Promise<void> {
    try {
      const info = await this.engine.json<{ State?: { Pid?: number } }>('GET', `/containers/${id}/json`);
      const pid = info.State?.Pid;
      if (!pid) throw new Error('the container has no init process');
      await (this.opts.cgroup ?? hostCgroup).setMemoryHigh(pid, Math.round(mb) * MB);
    } catch (err) {
      if (this.memoryHighWarned) return;
      this.memoryHighWarned = true;
      this.opts.log?.(
        `run ${runId}: memory.high not set (${err instanceof Error ? err.message : String(err)}); runs keep their ` +
          'hard memory limit and high OOM score',
      );
    }
  }

  private async startCreated(spec: RuntimeSpec, id: string): Promise<RuntimeHandle> {
    try {
      if (spec.files && Object.keys(spec.files).length > 0) {
        await this.engine.putArchive(id, '/', tarFiles(spec.files, this.opts.filesOwner ?? {}));
      }
      const secrets = hasSecrets(spec);
      const relay = spec.stdinRelay;
      const withStdin = relay ? secrets : spec.stdin !== undefined || spec.stdinOpen === true || secrets;
      const stream = await this.engine.attach(id, withStdin);
      const { lines, oomReported, tail } = wireOutput(stream);
      await this.engine.json('POST', `/containers/${id}/start`);
      if (spec.limits?.memoryHighMb !== undefined) await this.applyMemoryHigh(spec.runId, id, spec.limits.memoryHighMb);
      if (secrets) stream.write(secretsLine(spec.secretEnv!));
      if (relay) {
        if (secrets) stream.end();
        // Before the handle: a failure here is cleaned up below, not by the handle's exit as well.
        const input = openRelayInput(relay.dir, spec, this.opts.log);
        const handle = this.handle(
          id,
          lines,
          spec.egress ? spec.runId : undefined,
          oomReported,
          this.projectNetOf(spec),
          tail,
        );
        return withRelayInput(handle, relay.dir, spec, this.opts.log, input);
      }
      // A session with live input (steer, task 316) keeps stdin open until `endInput`.
      if (spec.stdinOpen) {
        if (spec.stdin) stream.write(spec.stdin);
      } else if (withStdin) stream.end(spec.stdin ?? '');
      const handle = this.handle(
        id,
        lines,
        spec.egress ? spec.runId : undefined,
        oomReported,
        this.projectNetOf(spec),
        tail,
      );
      if (!spec.stdinOpen) return handle;
      let open = true;
      return {
        ...handle,
        write: (data: string) => open && !stream.destroyed && stream.write(data) !== undefined,
        endInput: () => {
          if (!open) return;
          open = false;
          // Half-close: the CLI sees EOF on stdin while its output keeps streaming.
          (stream as { end: () => void }).end();
        },
      };
    } catch (err) {
      await this.engine.json('DELETE', `/containers/${id}?force=1`).catch(() => undefined);
      if (spec.egress) await this.removeEgress(spec.runId);
      const projectNet = this.projectNetOf(spec);
      if (projectNet) await this.releaseProjectNetwork(projectNet);
      throw err;
    }
  }

  private handle(
    id: string,
    lines: PassThrough,
    egressRunId?: string,
    oomReported: () => boolean = () => false,
    projectNet?: string,
    stderrTail: () => string = () => '',
  ): RuntimeHandle {
    let killedByUs = false;
    let signal: string | undefined;
    const startedAt = Math.floor(Date.now() / 1000) - 1;
    const done = (async (): Promise<RuntimeExit> => {
      const res = await this.engine.json<{ StatusCode: number }>('POST', `/containers/${id}/wait`, undefined, 0);
      // OOM kill (memory limit = memory+swap): reported so the run fails with reason `oom` (SPEC §4.7.1, tasks 131,
      // 212). `State.OOMKilled` only covers the container's main process; an agent's build or test child killed by
      // the cgroup OOM killer shows up as an `oom` event of the container.
      const state = await this.engine
        .json<{ State?: { OOMKilled?: boolean } }>('GET', `/containers/${id}/json`)
        .catch(() => undefined);
      // The run image's entrypoint counts the cgroup's `oom_kill` while the container lives and prints OOM_MARKER:
      // Docker sometimes never publishes the oom event when the container exits right after the kill (task 368).
      // Trusted only for a failed exit, so printing the marker cannot turn a successful run into a failure.
      const reported = () => res.StatusCode !== 0 && oomReported();
      let oom = state?.State?.OOMKilled === true || reported() || (await this.oomEvent(id, startedAt));
      // SIGKILL that we did not send: probably the OOM killer — its event or the marker's last frame may still be on
      // the way. (Images without the run image's entrypoint only have the event.)
      if (!oom && res.StatusCode === 137 && !killedByUs) {
        for (const ms of this.opts.oomRetryMs ?? [300, 1000]) {
          await new Promise((r) => setTimeout(r, ms));
          if ((oom = reported() || (await this.oomEvent(id, startedAt)))) break;
        }
      }
      // Pids of the run (VM-758) from the entrypoint's marker; the rest of the tail is the command's stderr.
      const { pids, rest } = splitStderrTail(stderrTail());
      const exit: RuntimeExit = {
        exitCode: res.StatusCode,
        killed: killedByUs,
        ...(signal ? { signal } : {}),
        ...(oom ? { oom: true } : {}),
        ...(pids ? { pids } : {}),
        ...(rest ? { stderrTail: rest } : {}),
      };
      await this.engine.json('DELETE', `/containers/${id}?force=1`).catch(() => undefined);
      if (egressRunId) await this.removeEgress(egressRunId);
      if (projectNet) await this.releaseProjectNetwork(projectNet).catch(() => undefined);
      return exit;
    })();
    const engine = this.engine;
    return {
      id,
      async *output() {
        // Pulled line by line (VM-1917): readline's iterator queued up to 1024 lines of any size.
        yield* streamLines(lines);
      },
      wait: () => done,
      // As the container's user (the run's), with its environment (task 439). stderr is folded in by the caller.
      exec: (argv: readonly string[]) => engine.exec(id, argv),
      async stop(graceMs: number) {
        signal = 'SIGINT';
        await engine.json('POST', `/containers/${id}/kill?signal=SIGINT`).catch(() => undefined);
        const graceful = await Promise.race([
          done.then(() => true),
          new Promise<false>((r) => setTimeout(() => r(false), graceMs).unref()),
        ]);
        if (!graceful) {
          killedByUs = true;
          signal = 'SIGKILL';
          await engine.json('POST', `/containers/${id}/kill?signal=SIGKILL`).catch(() => undefined);
        }
        return done;
      },
    };
  }

  /**
   * Re-adopts a run container a previous node process started (VM-1661, SPEC §6.1 step 4): running, or exited while
   * no node watched it (its exit code is still there). Output comes from the container's log — everything it wrote,
   * so the stderr tail keeps the entrypoint's markers — and `output()` skips the first `skipLines` lines the previous
   * process already consumed. The container's own stdin cannot be adopted: Docker closed it with the previous attach
   * (`StdinOnce`, the EOF a session's CLI needs); a session started with a stdin relay (`stdinDir`, VM-1673) takes
   * input again through it while its input is open, else the handle has no `write`. Egress sidecar and project network are released with
   * it as for a started run. Throws when the container is gone or not one of this runtime's run containers.
   */
  async adopt(
    id: string,
    opts: { skipLines?: number; stdinDir?: string } = {},
  ): Promise<RuntimeHandle & { running: boolean }> {
    const info = await this.engine.json<{
      Id: string;
      State?: { Running?: boolean; Status?: string };
      Config?: { Labels?: Record<string, string> | null };
      HostConfig?: { NetworkMode?: string };
    }>('GET', `/containers/${encodeURIComponent(id)}/json`);
    const labels = info.Config?.Labels ?? {};
    if (labels[RUN_LABELS.managed] !== 'true' || (labels[RUN_LABELS.kind] ?? 'run') !== 'run') {
      throw new Error(`container ${id} is not a VibeMachine run container`);
    }
    const runId = labels[RUN_LABELS.run] ?? '';
    const network = info.HostConfig?.NetworkMode ?? '';
    const egress = runId !== '' && network === runNetworkName(runId);
    const project = labels[RUN_LABELS.project];
    const projectNet = egress
      ? project
        ? projectNetworkName(project)
        : undefined
      : PROJECT_NETWORK.test(network)
        ? network
        : undefined;
    if (projectNet) this.netUsers.set(projectNet, (this.netUsers.get(projectNet) ?? 0) + 1);
    let stream: Readable;
    try {
      stream = await this.engine.logStream(info.Id);
    } catch (err) {
      if (projectNet) this.netUsers.set(projectNet, Math.max(0, (this.netUsers.get(projectNet) ?? 1) - 1));
      throw err;
    }
    const { lines, oomReported, tail } = wireOutput(stream);
    const plain = this.handle(info.Id, lines, egress ? runId : undefined, oomReported, projectNet, tail);
    // A session with a stdin relay whose input is still open takes input again (VM-1673).
    const handle = opts.stdinDir ? withRelayInput(plain, opts.stdinDir, { stdinOpen: true }, this.opts.log) : plain;
    const skip = Math.max(0, Math.floor(opts.skipLines ?? 0));
    return {
      ...handle,
      running: info.State?.Running === true,
      async *output() {
        let seen = 0;
        for await (const line of handle.output()) if (++seen > skip) yield line;
      },
    };
  }

  async list(): Promise<RuntimeInstance[]> {
    return this.listCreatedBefore();
  }

  /** The managed containers; with `before` (ms) only those created earlier. */
  private async listCreatedBefore(before = Infinity): Promise<RuntimeInstance[]> {
    const filters = encodeURIComponent(JSON.stringify({ label: [`${RUN_LABELS.managed}=true`] }));
    const all = await this.engine.json<ContainerSummary[]>('GET', `/containers/json?all=1&filters=${filters}`);
    const old = all.filter((c) => (c.Created ?? 0) * 1000 < before);
    return old.map((c) => ({
      id: c.Id,
      runId: c.Labels?.[RUN_LABELS.run] ?? null,
      state: c.State === 'running' || c.State === 'restarting' ? 'running' : 'exited',
      labels: c.Labels ?? {},
    }));
  }

  /** How an exited container ended (VM-2285), without touching it. */
  async exitOf(id: string): Promise<Pick<RuntimeExit, 'exitCode' | 'oom'>> {
    const { State } = await this.engine.json<{ State?: { ExitCode?: number; OOMKilled?: boolean } }>(
      'GET',
      `/containers/${encodeURIComponent(id)}/json`,
    );
    return { exitCode: State?.ExitCode ?? null, ...(State?.OOMKilled ? { oom: true } : {}) };
  }

  /** Shared session containers this process hosts sessions in (VM-2121), by share key. */
  private readonly holders = new Map<string, SharedHolder>();
  /** One holder change at a time per share key (two chats starting at once share one container). */
  private readonly holderLocks = new Map<string, Promise<unknown>>();

  private liveHolder(key: string | undefined): boolean {
    return !!key && (this.holders.get(key)?.sessions.size ?? 0) > 0;
  }

  /**
   * A session in the shared session container of `spec.share.key` (VM-2121): created with the first session (the run
   * image idling on `sleep infinity`, the sessions dir mounted instead of one session's dirs), each session a
   * `docker exec` of the image's entrypoint with the session's command, env, user and cwd (secrets over stdin as for a
   * container). Its memory and pids limits are the sum of the live sessions'; it is removed with the last one. Null when
   * the session does not fit it (see {@link sharePlan}, other files while sessions live): it gets a container of its own.
   */
  private async startShared(spec: RuntimeSpec): Promise<RuntimeHandle | null> {
    const plan = (this.opts.sharePlan ?? sharePlan)(spec);
    if (typeof plan === 'string') {
      this.opts.log?.(`run ${spec.runId}: not in the shared session container (${plan})`);
      return null;
    }
    const key = spec.share!.key;
    const prev = this.holderLocks.get(key) ?? Promise.resolve();
    const step = prev.catch(() => undefined).then(() => this.joinHolder(key, spec, plan));
    this.holderLocks.set(key, step);
    const holder = await step;
    if (!holder) return null;
    return this.execSession(holder, spec);
  }

  private async joinHolder(key: string, spec: RuntimeSpec, plan: SharePlan): Promise<SharedHolder | null> {
    let holder = this.holders.get(key);
    if (holder && holder.compat !== plan.compat) {
      if (holder.sessions.size > 0) {
        this.opts.log?.(`run ${spec.runId}: the shared session container runs with other mounts or network now`);
        return null;
      }
      await this.removeHolder(holder);
      holder = undefined;
    }
    const files = Object.entries(spec.files ?? {});
    if (
      holder &&
      holder.sessions.size > 0 &&
      files.some(([p, c]) => holder!.files.has(p) && holder!.files.get(p) !== c)
    ) {
      this.opts.log?.(`run ${spec.runId}: its session files differ from the shared session container's`);
      return null;
    }
    holder ??= await this.createHolder(key, spec, plan);
    holder.sessions.set(spec.runId, {
      memoryMb: spec.limits?.memoryMb ?? this.opts.defaultLimits?.memoryMb ?? 2048,
      pids: spec.limits?.pids ?? this.opts.defaultLimits?.pids ?? 1024,
    });
    try {
      await this.resizeHolder(holder);
      if (files.length) {
        await this.engine.putArchive(holder.id, '/', tarFiles(spec.files!, this.opts.filesOwner ?? {}));
        for (const [p, c] of files) holder.files.set(p, c);
      }
    } catch (err) {
      await this.leaveHolder(holder, spec.runId);
      throw err;
    }
    return holder;
  }

  private async createHolder(key: string, spec: RuntimeSpec, plan: SharePlan): Promise<SharedHolder> {
    const holderId = sharedHolderId(key);
    const name = runContainerName(holderId);
    await this.engine.json('DELETE', `/containers/${name}?force=1`).catch(ignoreNotFound);
    const holderSpec: RuntimeSpec = {
      runId: holderId,
      image: spec.image!,
      argv: ['sleep', 'infinity'],
      env: { VIBEM_SHARED_SESSIONS: key },
      cwd: '/',
      mounts: plan.mounts,
      ...(spec.limits ? { limits: { ...spec.limits } } : {}),
      ...(spec.dns ? { dns: spec.dns } : {}),
      ...(spec.extraHosts ? { extraHosts: spec.extraHosts } : {}),
      labels: { ...spec.labels, [RUN_LABELS.run]: holderId, [SHARE_LABEL]: key },
      ...(spec.user !== undefined ? { user: spec.user } : {}),
      ...(spec.fullAccess ? { fullAccess: true } : {}),
      ...(spec.network ? { network: spec.network } : {}),
    };
    const projectNet = this.projectNetOf(holderSpec);
    if (projectNet) await this.acquireProjectNetwork(projectNet, holderSpec.labels);
    try {
      const created = await this.engine.json<{ Id: string }>(
        'POST',
        `/containers/create?name=${encodeURIComponent(name)}`,
        this.createBody(holderSpec),
      );
      await this.engine.json('POST', `/containers/${created.Id}/start`);
      const image = await this.engine
        .json<{ Config?: { Entrypoint?: string[] | null } }>('GET', `/images/${encodeURIComponent(spec.image!)}/json`)
        .catch(() => undefined);
      const holder: SharedHolder = {
        key,
        id: created.Id,
        compat: plan.compat,
        entrypoint: execEntrypoint(image?.Config?.Entrypoint ?? []),
        files: new Map(),
        sessions: new Map(),
        ...(projectNet ? { projectNet } : {}),
        swapMb: spec.limits?.swapMb ?? 0,
      };
      this.holders.set(key, holder);
      this.opts.log?.(`shared session container ${name} started for ${key}`);
      return holder;
    } catch (err) {
      await this.engine.json('DELETE', `/containers/${name}?force=1`).catch(() => undefined);
      if (projectNet) await this.releaseProjectNetwork(projectNet).catch(() => undefined);
      throw err;
    }
  }

  /** The holder's memory and pids limits: the sum of its live sessions' (best effort when lowering). */
  private async resizeHolder(holder: SharedHolder): Promise<void> {
    const sessions = [...holder.sessions.values()];
    if (!sessions.length) return;
    const memory = Math.round(sessions.reduce((a, s) => a + s.memoryMb, 0) * MB);
    const pids = sessions.reduce((a, s) => a + s.pids, 0);
    await this.engine.json('POST', `/containers/${holder.id}/update`, {
      Memory: memory,
      MemorySwap: memory + Math.max(0, Math.round(holder.swapMb)) * MB,
      PidsLimit: pids,
    });
  }

  /** A session left the holder: its limits shrink, the last one removes it. */
  private async leaveHolder(holder: SharedHolder, runId: string): Promise<void> {
    holder.sessions.delete(runId);
    if (holder.sessions.size === 0) {
      if (this.holders.get(holder.key) === holder) await this.removeHolder(holder);
      return;
    }
    await this.resizeHolder(holder).catch(() => undefined);
  }

  private async removeHolder(holder: SharedHolder): Promise<void> {
    if (this.holders.get(holder.key) === holder) this.holders.delete(holder.key);
    await this.engine.json('DELETE', `/containers/${holder.id}?force=1`).catch(() => undefined);
    if (holder.projectNet) await this.releaseProjectNetwork(holder.projectNet).catch(() => undefined);
    this.opts.log?.(`shared session container of ${holder.key} removed (no session left)`);
  }

  /** One session in the holder: the entrypoint and command as an exec, its stop by the session's processes. */
  private async execSession(holder: SharedHolder, spec: RuntimeSpec): Promise<RuntimeHandle> {
    const secrets = hasSecrets(spec);
    const env = Object.entries({
      TINI_SUBREAPER: '1',
      ...spec.env,
      ...(secrets ? { VIBEM_SECRETS_STDIN: '1' } : {}),
    }).map(([k, v]) => `${k}=${v}`);
    let exec: { execId: string; stream: Duplex };
    try {
      exec = await this.engine.execAttach(
        holder.id,
        [...SESSION_EXEC_WRAPPER, spec.runId, ...holder.entrypoint, ...spec.argv],
        {
          env,
          ...(spec.user !== undefined ? { user: spec.user } : {}),
          workingDir: spec.cwd,
        },
      );
    } catch (err) {
      await this.leaveHolder(holder, spec.runId);
      throw err;
    }
    const { stream } = exec;
    const { lines, oomReported, tail } = wireOutput(stream);
    if (secrets) stream.write(secretsLine(spec.secretEnv!));
    if (spec.stdinOpen) {
      if (spec.stdin) stream.write(spec.stdin);
    } else stream.end(spec.stdin ?? '');
    const engine = this.engine;
    const user = spec.user;
    const run = (argv: readonly string[]) =>
      engine.exec(holder.id, argv, user !== undefined ? { user } : {}).catch(() => '');
    let killedByUs = false;
    let signal: string | undefined;
    const startedAt = Math.floor(Date.now() / 1000) - 1;
    const ended = new Promise<void>((resolve) => {
      stream.on('end', () => resolve());
      stream.on('close', () => resolve());
      stream.on('error', () => resolve());
    });
    const done = (async (): Promise<RuntimeExit> => {
      await ended;
      let state = await engine.execInspect(exec.execId).catch(() => ({ running: false, exitCode: null }));
      for (let i = 0; state.running && i < 20; i++) {
        await new Promise((r) => setTimeout(r, 100));
        state = await engine.execInspect(exec.execId).catch(() => ({ running: false, exitCode: null }));
      }
      const exitCode = state.exitCode;
      const reported = () => exitCode !== 0 && oomReported();
      let oom = reported();
      if (!oom && exitCode === 137 && !killedByUs) oom = await this.oomEvent(holder.id, startedAt);
      const { pids, rest } = splitStderrTail(tail());
      await run(['rm', '-f', `${SESSION_PID_DIR}/${spec.runId}.pid`]);
      // What it left in the background (nohup, setsid) ends with it, as in a container of its own (VM-2396). The pid file
      // is gone first: its pid may belong to another process by now.
      await run(['sh', '-c', SESSION_SIGNAL_SCRIPT, 'sh', spec.runId, 'KILL']);
      await this.leaveHolder(holder, spec.runId);
      return {
        exitCode,
        killed: killedByUs,
        ...(signal ? { signal } : {}),
        ...(oom ? { oom: true } : {}),
        ...(pids ? { pids } : {}),
        ...(rest ? { stderrTail: rest } : {}),
      };
    })();
    let open = true;
    return {
      id: holder.id,
      async *output() {
        yield* streamLines(lines);
      },
      wait: () => done,
      exec: (argv: readonly string[]) => engine.exec(holder.id, argv, user !== undefined ? { user } : {}),
      async stop(graceMs: number) {
        signal = 'SIGINT';
        await run(['sh', '-c', SESSION_SIGNAL_SCRIPT, 'sh', spec.runId, 'INT']);
        const graceful = await Promise.race([
          done.then(() => true),
          new Promise<false>((r) => setTimeout(() => r(false), graceMs).unref()),
        ]);
        if (!graceful) {
          killedByUs = true;
          signal = 'SIGKILL';
          await run(['sh', '-c', SESSION_SIGNAL_SCRIPT, 'sh', spec.runId, 'KILL']);
        }
        return done;
      },
      ...(spec.stdinOpen
        ? {
            write: (data: string) => open && !stream.destroyed && stream.write(data) !== undefined,
            endInput: () => {
              if (!open) return;
              open = false;
              (stream as { end: () => void }).end();
            },
          }
        : {}),
    };
  }

  /**
   * Removes managed run containers whose run is not active (after a node restart nothing is attached to them any
   * more). With `nodeId` only containers and networks labelled `vibem.node=<nodeId>` are candidates: other nodes or
   * masters may share this Docker daemon (task 232). Containers created at or after `before` (ms) stay: this process
   * started them while Docker was not reaped yet (VM-2494). Returns the removed containers.
   */
  async reapOrphans(activeRunIds: ReadonlySet<string>, nodeId?: string, before?: number): Promise<RuntimeInstance[]> {
    const mine = (labels: Record<string, string> | null | undefined) =>
      nodeId === undefined || labels?.[RUN_LABELS.node] === nodeId;
    // Job containers (device logins, tool installs; task 285) die with the node process that waited for them; only
    // this node's (labelled) ones — another node on the same daemon may be running its own.
    const orphans = (await this.listCreatedBefore(before)).filter(
      (c) =>
        (c.labels[RUN_LABELS.kind] === 'run' &&
          mine(c.labels) &&
          (!c.runId || !activeRunIds.has(c.runId)) &&
          // A shared session container this process hosts sessions in (VM-2121) is no orphan.
          !this.liveHolder(c.labels[SHARE_LABEL])) ||
        (c.labels[RUN_LABELS.kind] === 'job' && nodeId !== undefined && c.labels[RUN_LABELS.node] === nodeId) ||
        // Browser sessions (task 165) live as long as the node process that started them.
        (c.labels[RUN_LABELS.kind] === 'browser' && nodeId !== undefined && c.labels[RUN_LABELS.node] === nodeId) ||
        // Workspace terminals (task 481) too: their shells died with that process.
        (c.labels[RUN_LABELS.kind] === 'terminal' && nodeId !== undefined && c.labels[RUN_LABELS.node] === nodeId) ||
        // MCP sidecars of integrations (task VM-1058): the next message starts a fresh one.
        (c.labels[RUN_LABELS.kind] === 'mcp_sidecar' && nodeId !== undefined && c.labels[RUN_LABELS.node] === nodeId),
    );
    for (const c of orphans) await this.engine.json('DELETE', `/containers/${c.id}?force=1`).catch(ignoreNotFound);
    // Internal networks of restricted-egress runs (their sidecars are removed above).
    const filters = encodeURIComponent(
      JSON.stringify({ label: [`${RUN_LABELS.managed}=true`, `${EGRESS_ROLE_LABEL}=egress`] }),
    );
    const nets = await this.engine.json<{ Id: string; Labels?: Record<string, string> | null }[]>(
      'GET',
      `/networks?filters=${filters}`,
    );
    for (const n of nets) {
      const run = n.Labels?.[RUN_LABELS.run];
      if (!mine(n.Labels)) continue;
      if (!run || !activeRunIds.has(run)) await this.engine.json('DELETE', `/networks/${n.Id}`).catch(() => undefined);
    }
    // Project networks nothing uses any more (task 364): removed unless a container is still attached.
    const projectNets = await this.engine
      .json<{ Name: string }[]>(
        'GET',
        `/networks?filters=${encodeURIComponent(JSON.stringify({ label: [`${RUN_LABELS.kind}=project-network`] }))}`,
      )
      .catch(() => []);
    for (const n of projectNets) if (!this.netUsers.has(n.Name)) await this.removeIdleProjectNetwork(n.Name);
    return orphans;
  }
}

/** The `vibem.run` label of a spec's containers: the caller's explicit one, else the runtime id (VM-1568). */
export function runLabel(spec: Pick<RuntimeSpec, 'runId' | 'labels'>): string {
  return spec.labels?.[RUN_LABELS.run] || spec.runId;
}

function ignoreNotFound(err: unknown): void {
  if (err instanceof DockerApiError && err.status === 404) return;
  throw err;
}

/** Printed on stderr by the run image's entrypoint when the cgroup OOM killer killed a process (task 368). */
export const OOM_MARKER = 'vibem: oom-kill: ';

/** Printed on stderr by the run image's entrypoint after the command (VM-758): `peak=<n|-> limit=<n|max> refused=<n>`. */
export const PIDS_MARKER = 'vibem: pids: ';

/** How much of a run container's stderr the runtime keeps (markers and a crash's last lines; VM-758). */
const STDERR_TAIL_CHARS = 4096;

/**
 * Splits a stderr tail (VM-758): the entrypoint's pids marker (the last one) parsed, and the command's own stderr —
 * marker lines dropped, the last ~2 KB, trimmed; empty = nothing.
 */
export function splitStderrTail(tail: string): { pids?: NonNullable<RuntimeExit['pids']>; rest: string } {
  let pids: NonNullable<RuntimeExit['pids']> | undefined;
  const keep: string[] = [];
  for (const raw of tail.split('\n')) {
    const line = raw.replace(/\r$/, '');
    const at = line.indexOf(PIDS_MARKER);
    if (at >= 0) {
      const m = /peak=(\d+|-) limit=(\d+|max) refused=(\d+)/.exec(line.slice(at));
      if (m) {
        pids = {
          peak: m[1] === '-' ? null : Number(m[1]),
          limit: m[2] === 'max' ? null : Number(m[2]),
          refused: Number(m[3]),
        };
      }
      continue;
    }
    if (line.includes(OOM_MARKER)) continue;
    keep.push(line);
  }
  return { ...(pids ? { pids } : {}), rest: keep.join('\n').trim().slice(-2048) };
}

const hasSecrets = (spec: RuntimeSpec) => !!spec.secretEnv && Object.keys(spec.secretEnv).length > 0;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The first stdin line of a run with secrets (task 252): base64 of `export NAME='value'` lines, which the run image's
 * entrypoint decodes and evaluates before it execs the command — the values live only in the session's process env,
 * never in the container config Docker stores. Exported for tests.
 */
export function secretsLine(env: Readonly<Record<string, string>>): string {
  const script = Object.entries(env)
    .map(([k, v]) => {
      if (!ENV_NAME.test(k)) throw new Error(`invalid secret env name ${JSON.stringify(k)}`);
      return `export ${k}='${v.replaceAll("'", "'\\''")}'`;
    })
    .join('\n');
  return `${Buffer.from(script, 'utf8').toString('base64')}\n`;
}

/** How long a looked-up device gid is reused. */
const DEVICE_GID_TTL_MS = 5 * 60_000;

/** `/dev/kvm 993` lines of `stat -c '%n %g'` → path → gid (only the paths asked for). */
export function parseDeviceGids(out: string, paths: readonly string[]): Map<string, number> {
  const wanted = new Set(paths);
  const found = new Map<string, number>();
  for (const line of out.split('\n')) {
    const m = /^(\S+) (\d+)\s*$/.exec(line.trim());
    if (m && wanted.has(m[1]!)) found.set(m[1]!, Number(m[2]));
  }
  return found;
}

/** AMD's compute interface (ROCm/HSA): shared by all AMD GPUs, the render node picks the card. */
export const AMD_KFD = '/dev/kfd';

/**
 * The spec with the device nodes its GPUs need besides their render nodes (task VM-272): AMD GPUs `/dev/kfd`
 * (read-write), and each GPU's render node when the caller left it out. NVIDIA's own nodes come with `DeviceRequests`.
 */
export function withGpuDevices(spec: RuntimeSpec): RuntimeSpec {
  const gpus = spec.gpus ?? [];
  if (!gpus.length) return spec;
  const devices = [...(spec.devices ?? [])];
  const add = (path: string) => {
    if (!devices.some((d) => d.path === path)) devices.push({ path, readonly: false });
  };
  for (const g of gpus) add(g.path);
  if (gpus.some((g) => g.vendor === 'amd')) add(AMD_KFD);
  return { ...spec, devices };
}

/**
 * Docker passthrough of the run's GPUs (task VM-272). NVIDIA: one `DeviceRequests` entry for the nvidia driver with the
 * GPUs' `nvidia-smi` indexes and the `gpu` capability (what `docker run --gpus` sends), plus `NVIDIA_VISIBLE_DEVICES`
 * for images whose runtime reads only the variable. An NVIDIA GPU without an index cannot be named: the run fails
 * rather than starting without it. AMD, Intel and other GPUs need only device nodes ({@link withGpuDevices}).
 */
export function gpuPassthrough(gpus: readonly RuntimeGpu[]): {
  deviceRequests: { Driver: string; Count: number; DeviceIDs: string[]; Capabilities: string[][] }[];
  env: Record<string, string>;
} {
  const nvidia = gpus.filter((g) => g.vendor === 'nvidia');
  if (!nvidia.length) return { deviceRequests: [], env: {} };
  const missing = nvidia.find((g) => g.index === null);
  if (missing) {
    throw new Error(
      `NVIDIA GPU ${missing.path} has no nvidia-smi index on this node; it cannot be passed into the run`,
    );
  }
  const ids = [...new Set(nvidia.map((g) => String(g.index)))];
  return {
    deviceRequests: [{ Driver: 'nvidia', Count: 0, DeviceIDs: ids, Capabilities: [['gpu']] }],
    env: { NVIDIA_VISIBLE_DEVICES: ids.join(',') },
  };
}

/** Supplementary groups for the devices' host gids (none for root runs or gid 0). */
function deviceGroups(devices: readonly { gid?: number }[], root: boolean): string[] {
  if (root) return [];
  return [...new Set(devices.map((d) => d.gid).filter((g): g is number => g !== undefined && g > 0))].map(String);
}

const gidOf = (gid: number | undefined) => (gid === undefined ? {} : { gid });

/**
 * Decodes a container's multiplexed output stream (attach or log) into lines for `handle.output()` and keeps the
 * stderr tail: the run image's entrypoint reports OOM kills (task 368) and pids (VM-758) there, and the command's last
 * stderr lines are a crash's reason. Backpressure (task VM-592): while a reader consumes the lines the container's
 * stream pauses when the buffer is full; output nobody reads keeps flowing.
 */
function wireOutput(stream: Readable): {
  lines: PassThrough;
  oomReported: () => boolean;
  tail: () => string;
} {
  const lines = new PassThrough({ highWaterMark: OUTPUT_HIGH_WATER });
  let stderrTail = '';
  const decoder = new FrameDecoder((s, payload) => {
    if (s === 'stderr') stderrTail = (stderrTail + payload.toString('latin1')).slice(-STDERR_TAIL_CHARS);
    if (!lines.write(payload) && lines.listenerCount('data') + lines.listenerCount('readable') > 0) {
      stream.pause();
    }
  });
  lines.on('drain', () => stream.resume());
  stream.on('data', (c: Buffer) => decoder.push(c));
  stream.on('end', () => lines.end());
  stream.on('close', () => lines.end());
  stream.on('error', () => lines.end());
  return { lines, oomReported: () => stderrTail.includes(OOM_MARKER), tail: () => stderrTail };
}

/** Label of a shared session container (VM-2121): its share key. */
export const SHARE_LABEL = VIBEM_LABELS.share;

/** The runtime id of the shared session container of a share key (its container: `vibem-run-shared-<key>`). */
export const sharedHolderId = (key: string) => `shared-${key}`;

/** Where each session of a shared session container notes its entrypoint's pid (inside the container). */
const SESSION_PID_DIR = '/tmp/vibem-sessions';

/**
 * The exec of a session in a shared session container (VM-2121): notes its pid (for the stop), then execs the image's
 * entrypoint with the command. `$0` = the run id.
 */
const SESSION_EXEC_WRAPPER = [
  '/bin/sh',
  '-c',
  `mkdir -p ${SESSION_PID_DIR} && echo $$ > "${SESSION_PID_DIR}/$0.pid" && exec "$@"`,
] as const;

/**
 * Signals one session of a shared session container (`$1` run id, `$2` signal): its entrypoint (tini forwards INT to
 * its process group); KILL also every process of the session (its env names the run), which a killed tini would leave.
 */
export const SESSION_SIGNAL_SCRIPT = [
  'id="$1"; sig="$2"',
  `p=$(cat "${SESSION_PID_DIR}/$id.pid" 2>/dev/null)`,
  '[ -n "$p" ] && kill -s "$sig" "$p" 2>/dev/null',
  'if [ "$sig" = KILL ]; then',
  '  for d in /proc/[0-9]*; do',
  '    tr "\\000" "\\n" <"$d/environ" 2>/dev/null | grep -qx "VIBEM_RUN_ID=$id" && kill -KILL "${d#/proc/}" 2>/dev/null',
  '  done',
  'fi',
  'true',
].join('\n');

/**
 * The image's entrypoint as a session exec runs it (VM-2121): tini is not PID 1 there, so it runs as a subreaper
 * (`-s`). An image without an entrypoint runs the command directly.
 */
export function execEntrypoint(entrypoint: readonly string[]): string[] {
  if (entrypoint[0] && /(?:^|\/)tini(?:-static)?$/.test(entrypoint[0]) && !entrypoint.includes('-s')) {
    return [entrypoint[0], '-s', ...entrypoint.slice(1)];
  }
  return [...entrypoint];
}

interface SharedHolder {
  key: string;
  /** Container id. */
  id: string;
  compat: string;
  /** The image's entrypoint for a session exec. */
  entrypoint: string[];
  /** Files written into it (path → content): a session with other content at a path gets its own container. */
  files: Map<string, string>;
  /** Live sessions (run id → limits). */
  sessions: Map<string, { memoryMb: number; pids: number }>;
  projectNet?: string;
  swapMb: number;
}

export interface SharePlan {
  /** The holder's mounts: the session's own ones replaced by the sessions dir that holds them. */
  mounts: RuntimeMount[];
  /** What must match for a session to join a holder: image, user, the other mounts, network and the rest. */
  compat: string;
}

/** Start of the error for a session container whose bind mount has no source on the node (VM-2220); then the path. */
const MISSING_MOUNT_SOURCE = 'session directory incomplete: a mounted directory does not exist on the node:';

/**
 * Whether and how a session runs in a shared session container (VM-2121). Its own dirs (worktree, CLI config, meta: the
 * mounts whose target lies under `…/sessions/<run id>`) are covered by one mount of the sessions dir that holds them, at
 * the same place; every other mount must be the same for all sessions of the holder (`compat`). A string = why not:
 * restricted egress (its proxy env names the run's own sidecar), devices or GPUs, a root shell, a session mount
 * elsewhere (a Docker-in-run socket dir) or session dirs in more than one sessions dir.
 */
export function sharePlan(spec: RuntimeSpec): SharePlan | string {
  if (!spec.image) return 'no image';
  if (spec.egress) return 'restricted egress';
  if (spec.devices?.length || spec.gpus?.length) return 'devices';
  if (spec.rootShell) return 'a root shell';
  const marker = `/sessions/${spec.runId}`;
  const fixed: RuntimeMount[] = [];
  let root: { source: string; target: string } | null = null;
  for (const m of spec.mounts ?? []) {
    const at = m.target.indexOf(marker);
    const inTarget = at >= 0 && (m.target.length === at + marker.length || m.target[at + marker.length] === '/');
    if (!inTarget) {
      if (m.source.includes(marker)) return `its session mount ${m.target} lies outside the sessions dir`;
      fixed.push(m);
      continue;
    }
    const rest = m.target.slice(at + '/sessions'.length);
    if (!m.source.endsWith(rest)) return `its session mount ${m.target} has another layout on the host`;
    const dir = {
      source: m.source.slice(0, m.source.length - rest.length),
      target: m.target.slice(0, at + '/sessions'.length),
    };
    if (root && (root.source !== dir.source || root.target !== dir.target)) return 'session dirs in two sessions dirs';
    root = dir;
  }
  if (!root) return 'no session dir';
  const key = (m: RuntimeMount) => `${m.type ?? 'bind'}:${m.source}:${m.target}:${m.readonly ?? true}`;
  const compat = JSON.stringify({
    image: spec.image,
    user: spec.user ?? null,
    mounts: fixed.map(key).sort(),
    root,
    network: spec.network ?? 'bridge',
    dns: spec.dns ?? [],
    hosts: spec.extraHosts ?? [],
    full: !!spec.fullAccess,
    cpus: spec.limits?.cpus ?? null,
  });
  return { mounts: [...fixed, { source: root.source, target: root.target, readonly: false }], compat };
}

/**
 * The node's end of a session's stdin relay with the session's first message written. Throws when the relay does not
 * take it (its input was ended before, or its dir is gone): the session would start on an empty input, do nothing and
 * end as succeeded (VM-2251).
 */
function openRelayInput(dir: string, spec: Pick<RuntimeSpec, 'stdin'>, log?: (msg: string) => void): FifoInput {
  const input = new FifoInput(dir, { ...(log ? { log } : {}) });
  if (spec.stdin !== undefined && !input.write(spec.stdin)) {
    input.detach();
    throw new Error("the session's stdin relay takes no input: its first message was not delivered");
  }
  return input;
}

/**
 * A run handle whose stdin goes through the session's stdin relay (VM-1673): the prompt, then live input until
 * `endInput` for a session with `stdinOpen`. The node's end of the pipe is let go when the session ends. A relay whose
 * input was ended before gives a handle without `write`.
 */
export function withRelayInput(
  handle: RuntimeHandle,
  dir: string,
  spec: Pick<RuntimeSpec, 'stdin' | 'stdinOpen'>,
  log?: (msg: string) => void,
  input: FifoInput = openRelayInput(dir, spec, log),
): RuntimeHandle {
  void handle.wait().then(
    () => input.detach(),
    () => input.detach(),
  );
  if (!spec.stdinOpen) input.end();
  if (!input.open) return handle;
  return { ...handle, write: (data: string) => input.write(data), endInput: () => input.end() };
}
