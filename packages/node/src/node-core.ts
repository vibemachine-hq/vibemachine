/**
 * What every node measures and does by itself, built in one place (task VM-2453): the heartbeat's metrics with run
 * peaks, GPU use and facts, the host's pending OS updates and container platforms, the capabilities, and load shedding.
 * `vibem-node run` and the in-process node of a `master+node` master both build their agent from {@link nodeCore}, so a
 * part added here reaches both; {@link nodeCapabilities} does the same for what the master asks of a node (task 254).
 */
import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { DiscoveredDevice, NodeOsUpdates, NodeSystemInfo } from '@vibem/shared';
import type { NodeAgentOptions } from './agent.js';
import {
  nodeCapabilities,
  nodeDiskUsage,
  nodeDockerLeftovers,
  nodeRunStats,
  type NodeCapabilitiesInput,
  type NodeCapabilityOptions,
} from './capabilities.js';
import { networkBrowser } from './mdns.js';
import { discoverDevices, hostGpuProbe, realDeviceFs } from './devices.js';
import type { DiskReport } from './disk.js';
import { DockerEngine } from './docker/engine.js';
import { DockerRuntime } from './docker/runtime.js';
import { nodeGpuUsage, type GpuUsageReport } from './gpu-usage.js';
import { RUN_BASE_IMAGE } from './images.js';
import { MetricsCollector, realProbe, type MetricsProbe } from './metrics.js';
import { mountSourceProblem, mountSourceProblems } from './node-mounts.js';
import { HostMountSources, MountPresence } from './host-mounts.js';
import { cachedPlatforms } from './platforms.js';
import { RunImageState } from './run-image-state.js';
import { RunPeaks } from './run-peaks.js';
import { LoadShedder, SHED_INTERVAL_MS } from './shedding.js';
import { collectSystemInfo, hostSystemSources } from './system-info.js';
import { containerUpdateRunner, hostUpdateRunner, UpdateChecker } from './updates.js';

/** The node runs inside a container: it sees its host only through read-only mounts in throwaway containers. */
export function inContainer(): boolean {
  return existsSync('/.dockerenv') || existsSync('/run/.containerenv');
}

export interface NodeCoreInput {
  /** The node's capabilities; the run peaks and the run image state are added here. */
  capabilities: Omit<NodeCapabilitiesInput, 'runPeaks' | 'runImageState'> & { nodeId: string };
  /** URL of the master as this node reaches it (system facts). */
  masterUrl: string;
  /** Legacy accounts directory (`$VIBEM_NODE_ACCOUNTS_DIR`). */
  accountsDir?: string;
  /** The agent lives in the master's process and container: its memory is the master's too (task VM-600). */
  withMaster?: boolean;
  /**
   * Read the host's facts a container cannot see (pending OS updates, container platforms), through throwaway
   * containers where needed; default true. Tests of the in-process node leave it off: no containers from unit tests.
   */
  hostInspection?: boolean;
  /** Overrides for tests; defaults: this machine and the local Docker engine. */
  probe?: MetricsProbe;
  diskUsage?: () => Promise<DiskReport>;
  /** Live run usage; gets the node's run peaks to record what it measures. */
  runStats?: (peaks: RunPeaks) => Promise<Record<string, { cpu_pct: number | null; memory_mb: number }>>;
  gpuUsage?: () => Promise<GpuUsageReport>;
  devices?: () => Promise<DiscoveredDevice[]>;
  osUpdates?: () => NodeOsUpdates | null;
  system?: () => Promise<NodeSystemInfo>;
}

export interface NodeCore {
  caps: NodeCapabilityOptions;
  /** The agent options every node has: the capabilities, heartbeats and mount checks. */
  agent: NodeCapabilityOptions &
    Required<Pick<NodeAgentOptions, 'heartbeat' | 'quickHeartbeat' | 'mountCheck' | 'onAccountsChanged'>>;
  /** Starts load shedding (VM-1048); the returned function stops it. */
  startShedding(): () => void;
}

export function nodeCore(input: NodeCoreInput): NodeCore {
  const { dataDir, env, nodeId, log } = input.capabilities;
  const probe = input.probe ?? realProbe;
  const inspect = input.hostInspection !== false;
  const gpuProbe = hostGpuProbe(() =>
    new DockerEngine()
      .json<{ Runtimes?: Record<string, unknown> }>('GET', '/info')
      .then((i) => Object.keys(i.Runtimes ?? {})),
  );
  // The image helper containers start on: the one runs last resolved, else the node's own (task VM-314).
  const runImageState = new RunImageState(
    env.VIBEM_RUN_IMAGE?.trim() || RUN_BASE_IMAGE,
    join(dataDir.path('runtime'), 'run-image'),
    log,
  );
  // Pending OS updates of the host (task VM-37): read-only, every 6 h; a containerised node reads the host through a
  // read-only mount in a throwaway container.
  const checker = new UpdateChecker({
    containerised: inContainer(),
    onHost: hostUpdateRunner(),
    inContainer: containerUpdateRunner(new DockerRuntime({ engine: new DockerEngine({ timeoutMs: 180_000 }) }), () =>
      runImageState.current(),
    ),
    ...(log ? { log } : {}),
  });
  const osUpdates = input.osUpdates ?? (inspect ? () => checker.current() : undefined);
  // Peak memory per run (task VM-441): the heartbeat's run stats record it, the run's exit reports it.
  const runPeaks = new RunPeaks();
  const { runStats } = input;
  // Container platforms, native + QEMU-emulated (task VM-509): own binfmt_misc, else the host's through a read-only
  // inspection container; cached for 10 min.
  const platforms = cachedPlatforms({
    ...(env.VIBEM_BINFMT_DIR ? { binfmtDir: env.VIBEM_BINFMT_DIR } : {}),
    ...(inspect ? { inspectHost: (msg) => caps.inspectHost(msg) } : {}),
  });
  // The host runtime's facts: on macOS also its isolation gaps and the Xcode tools (VM-2167), cached.
  const hostFacts = hostSystemSources(env, probe.exec);
  const leftovers = nodeDockerLeftovers();
  const metrics = new MetricsCollector({
    probe,
    ...(input.withMaster ? { withMaster: true } : {}),
    ...(input.accountsDir ? { accountsDir: input.accountsDir } : {}),
    dataAccountsDir: `${dataDir.root}/accounts`,
    diskUsage: input.diskUsage ?? nodeDiskUsage(dataDir, leftovers),
    ...(log ? { log } : {}),
    runStats: runStats ? () => runStats(runPeaks) : nodeRunStats(nodeId, runPeaks),
    // GPU use and VRAM per run (task VM-191); vendor tools only run when a GPU of theirs is present.
    gpuUsage: input.gpuUsage ?? nodeGpuUsage(new DockerEngine({ timeoutMs: 15_000 }), nodeId),
    // The runtimes this node offers (docker, host; task 472).
    runtimes: () => caps.runs.runtimes(),
    // Runs a node update need not drain (VM-1661).
    adoptableRuns: () => caps.runs.adoptableRuns(),
    // Devices (task 518) with GPU facts (task VM-189): nvidia-smi and Docker's runtimes, cached; only asked when an
    // NVIDIA GPU is present.
    devices: input.devices ?? (() => discoverDevices(realDeviceFs, '/sys', gpuProbe)),
    // Possible test devices on the network (task VM-3128); `VIBEM_NODE_MDNS=0`: this node does not ask.
    ...(inspect && env.VIBEM_NODE_MDNS?.trim() !== '0' ? { network: networkBrowser() } : {}),
    // System facts for the node page and `vibem node show` (task VM-133), once a minute.
    system:
      input.system ??
      (() =>
        collectSystemInfo({
          probe,
          dockerInfo: () => new DockerEngine().json<Record<string, unknown>>('GET', '/info'),
          masterUrl: input.masterUrl,
          dataDir: dataDir.root,
          ...hostFacts,
          ...(osUpdates ? { updates: osUpdates } : {}),
          platforms,
        })),
  });
  // Docker resolves mount sources on its host: a containerised node looks them up there (task VM-3074).
  const hostMounts =
    inspect && inContainer() && input.capabilities.runtime === undefined
      ? new HostMountSources({
          docker: new DockerEngine({ timeoutMs: 60_000 }),
          selfContainer: hostname(),
          privateDirs: [dataDir.root, env.VIBEM_DATA_DIR?.trim() || '/data'],
          nodeId,
          ...(log ? { log } : {}),
        })
      : undefined;
  const mountView = hostMounts && ((sources: readonly string[]) => hostMounts.view(sources));
  const presence =
    mountView && new MountPresence((sources) => mountSourceProblems(sources, mountView, dataDir.root), log);
  const caps: NodeCapabilityOptions = nodeCapabilities({
    leftovers,
    ...input.capabilities,
    runPeaks,
    runImageState,
    ...(mountView ? { mountView } : {}),
  });
  return {
    caps,
    agent: {
      ...caps,
      heartbeat: () => metrics.collect(),
      // A stalled collection on an overloaded host still sends fresh load/RAM (VM-1043).
      quickHeartbeat: () => metrics.quick(),
      // Configured mount sources (task VM-226): the run-start rules, the data dir never mountable.
      mountCheck: (source) =>
        presence ? presence.problem(source) : mountSourceProblem(source, { dataDir: dataDir.root }),
      onAccountsChanged: () => metrics.invalidateAccounts(),
    },
    startShedding: () => {
      // Sustained overload halves the newest run's CPU limit until the load drops.
      const shedder = new LoadShedder({
        target: caps.runs,
        sample: () => {
          const [load] = probe.loadavg();
          const cores = probe.cpuTimes().length;
          return load !== undefined && cores ? { load, cores } : null;
        },
        ...(log ? { log } : {}),
      });
      const timer = setInterval(() => void shedder.tick(), SHED_INTERVAL_MS);
      timer.unref();
      return () => clearInterval(timer);
    },
  };
}
