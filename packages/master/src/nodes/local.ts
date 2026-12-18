/**
 * `VIBEM_ROLE=master+node` (SPEC §3.1, task 32): the master is also a node. After the HTTP server listens, the master
 * joins itself through the regular join flow (an internal single-use join token, so the node is registered and
 * re-registered exactly like a remote one) and runs the node agent in-process, connected to its own `/nodes/ws`
 * over loopback. Each start re-registers the node (fresh node token, old ones revoked), so no token is stored.
 */
import { hostname } from 'node:os';
import {
  MetricsCollector,
  cachedPlatforms,
  collectSystemInfo,
  hostSystemSources,
  DockerEngine,
  realProbe,
  discoverDevices,
  NodeAgent,
  nodeCapabilities,
  nodeDiskUsage,
  nodeRunStats,
  nodeHello,
  mountSourceProblem,
  closeTerminals,
  TranscriptSpool,
  type AgentState,
  type ConformanceRunner,
  type DiskReport,
  type DockerActionHandler,
  type MetricsProbe,
  type NodeAgentOptions,
  type NodeDataDir,
  type NixRunner,
  type RunControl,
  type RunExecutorOptions,
  type ToolInstaller,
  type ToolRegistry,
  type TunnelResolver,
} from '@vibem/node';
import {
  NodeName,
  type DiscoveredDevice,
  type Node,
  type NodeInventory,
  type NodeSystemInfo,
  type Runtime,
} from '@vibem/shared';
import type { NodeService } from './service.js';

export interface LocalNodeOptions {
  /** The master's internal CA (PEM): the local node's Docker trusts the built-in registry with it (task VM-292). */
  masterCa?: string;
  nodes: NodeService;
  /** Base URL of this master reachable from inside the process, e.g. `http://127.0.0.1:3100`. */
  url: string;
  /** Node name (default `$VIBEM_NODE_NAME`, else the host name). */
  name?: string;
  accountsDir?: string;
  /** Node data directory (SPEC §17.30), initialised by the caller; account wipes act on it (task 254). */
  dataDir: NodeDataDir;
  /** Process env (`VIBEM_NODE_SECRETS_INSECURE`); default `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Transcript spool directory of the local node (default: `<data dir>/spool` via server.ts). */
  spoolDir?: string;
  probe?: MetricsProbe;
  /** Inventory source (task 180); default: the local Docker engine. */
  inventory?: () => Promise<NodeInventory>;
  /** Docker action handler (task 233); default: the local Docker engine. */
  dockerActions?: DockerActionHandler;
  /** Disk measurement (task 132); default: the data dir and the local Docker engine. */
  diskUsage?: () => Promise<DiskReport>;
  /** Live run usage (tests); default: Docker stats of this node's run containers (task 277). */
  runStats?: () => Promise<Record<string, { cpu_pct: number | null; memory_mb: number }>>;
  /** Device discovery (task 518); sysfs by default, a fake in tests. */
  devices?: () => Promise<DiscoveredDevice[]>;
  /** Tunnel targets (task 158); default: run containers in the local Docker engine. */
  tunnel?: TunnelResolver;
  /** Followed container logs (task 258); default: the local Docker engine. */
  containerLogs?: NodeAgentOptions['containerLogs'];
  /** Remove leftover run containers at start (task 269; the master's own start sets it, tests leave it off). */
  reapOrphans?: boolean;
  /**
   * Container platforms through a read-only host inspection container when the master's own `/proc` has no
   * binfmt_misc (task VM-509; the master's own start sets it, tests leave it off: no containers from unit tests).
   */
  hostPlatforms?: boolean;
  /** System facts (task VM-133; tests); default: this machine. */
  system?: () => Promise<NodeSystemInfo>;
  /** Run sessions (tests): runtime and workspace of the executor (task 268). */
  runtime?: Runtime;
  /** Host runtime (task 472); default: from `VIBEM_HOST_RUNTIME` like `vibem-node run`, null = none. */
  hostRuntime?: Runtime | null;
  /** Manual run control (tests: a fake; default: Docker's when the runtime is Docker, task 184). */
  runControl?: RunControl;
  workspace?: RunExecutorOptions['workspace'];
  /** Run image inspection for version stamps (tests); default: the local Docker engine. */
  imageInfo?: RunExecutorOptions['imageInfo'];
  /** Tool updates (tests): registry and installer. */
  toolRegistry?: ToolRegistry;
  toolInstaller?: ToolInstaller;
  /** Format-drift calls after tool updates (tests: a fake, task 217). */
  conformanceRunner?: ConformanceRunner;
  /** Nix writes (tests: a fake, task 297). */
  nixRunner?: NixRunner;
  initialBackoffMs?: number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  onState?: (state: AgentState) => void;
}

export interface LocalNode {
  node: Node;
  agent: NodeAgent;
  /** Disconnects and waits (bounded) for in-flight run bookkeeping, so the data dir is quiet afterwards (task 447). */
  stop(): Promise<void>;
}

/** `$VIBEM_NODE_NAME`, else the host name; `local` when neither is a valid node name. */
export function localNodeName(env: Readonly<Record<string, string | undefined>>, host = hostname()): string {
  const valid = (s: string | undefined) => (s && NodeName.safeParse(s).success ? s.trim() : undefined);
  return valid(env.VIBEM_NODE_NAME) ?? valid(host.split('.')[0]) ?? 'local';
}

export function startLocalNode(opts: LocalNodeOptions): LocalNode {
  const name = opts.name ?? 'local';
  const join = opts.nodes.createJoinToken({ name: `local node ${name}`, expires_in_s: 60 });
  const hello = nodeHello();
  const joined = opts.nodes.join({ token: join.secret, name, hello });
  // The host runtime's facts: on macOS also its isolation gaps and the Xcode tools (VM-2167), cached.
  const hostFacts = hostSystemSources(opts.env ?? process.env, (opts.probe ?? realProbe).exec);
  const platforms = cachedPlatforms(opts.hostPlatforms ? { inspectHost: (msg) => caps.inspectHost(msg) } : {});
  const metrics = new MetricsCollector({
    // The agent lives in the master's process and container: its memory is the master's too (task VM-600).
    withMaster: true,
    ...(opts.accountsDir ? { accountsDir: opts.accountsDir } : {}),
    dataAccountsDir: `${opts.dataDir.root}/accounts`,
    ...(opts.probe ? { probe: opts.probe } : {}),
    diskUsage: opts.diskUsage ?? nodeDiskUsage(opts.dataDir),
    runStats: opts.runStats ?? nodeRunStats(joined.node.id),
    // Like `vibem-node run`: the heartbeat names the runtimes this node offers (docker, host; task 472).
    runtimes: () => caps.runs.runtimes(),
    adoptableRuns: () => caps.runs.adoptableRuns(),
    // Devices plugged into the master's machine (task 518).
    devices: opts.devices ?? (() => discoverDevices()),
    // System facts for the node page (task VM-133).
    system:
      opts.system ??
      (() =>
        collectSystemInfo({
          probe: opts.probe ?? realProbe,
          dockerInfo: () => new DockerEngine().json<Record<string, unknown>>('GET', '/info'),
          masterUrl: opts.url,
          dataDir: opts.dataDir.root,
          ...hostFacts,
          // Container platforms, native + QEMU-emulated (task VM-509), cached for 10 min.
          platforms,
        })),
  });
  // Same capabilities as `vibem-node run` (task 254).
  const caps = nodeCapabilities({
    dataDir: opts.dataDir,
    env: opts.env ?? process.env,
    masterUrl: opts.url,
    nodeId: joined.node.id,
    ...(opts.masterCa ? { masterCa: opts.masterCa } : {}),
    // Capability logs (CA install, run image, …) reach the master log too (VM-451: they were silent).
    ...(opts.log ? { log: (msg: string) => opts.log?.(`local node: ${msg}`) } : {}),
    ...(opts.inventory ? { inventory: opts.inventory } : {}),
    ...(opts.dockerActions ? { dockerActions: opts.dockerActions } : {}),
    ...(opts.tunnel ? { tunnel: opts.tunnel } : {}),
    ...(opts.containerLogs ? { containerLogs: opts.containerLogs } : {}),
    ...(opts.runtime ? { runtime: opts.runtime } : {}),
    ...(opts.hostRuntime !== undefined ? { hostRuntime: opts.hostRuntime } : {}),
    ...(opts.runControl ? { runControl: opts.runControl } : {}),
    ...(opts.workspace ? { workspace: opts.workspace } : {}),
    ...(opts.imageInfo ? { imageInfo: opts.imageInfo } : {}),
    ...(opts.toolRegistry ? { toolRegistry: opts.toolRegistry } : {}),
    ...(opts.toolInstaller ? { toolInstaller: opts.toolInstaller } : {}),
    ...(opts.conformanceRunner ? { conformanceRunner: opts.conformanceRunner } : {}),
    ...(opts.nixRunner ? { nixRunner: opts.nixRunner } : {}),
  });
  const agent = new NodeAgent({
    master: opts.url,
    token: joined.token,
    // Live sessions in every hello (task 269): the master ends the node's other active runs as lost.
    // Its deploy targets (task VM-231) too: loaded before the agent starts.
    hello: () => ({
      ...hello,
      capabilities: {
        ...hello.capabilities,
        // It runs the master's own image (task VM-448): never offered a node update.
        in_process: true,
        deploy_targets: caps.deployTargets.names(),
        // Entries it refused, with why (VM-257), e.g. a target naming this instance's own compose project.
        ...(caps.deployTargets.refused().length
          ? {
              deploy_targets_refused: caps.deployTargets
                .refused()
                .slice(0, 64)
                .map((r) => ({ name: r.name.slice(0, 64), reason: r.reason.slice(0, 500) })),
            }
          : {}),
      },
      active_runs: caps.runs.activeRuns(),
    }),
    heartbeat: () => metrics.collect(),
    // Configured mount sources (task VM-226): the run-start rules, the data dir never mountable.
    mountCheck: (source) => mountSourceProblem(source, { dataDir: opts.dataDir.root }),
    onAccountsChanged: () => metrics.invalidateAccounts(),
    ...caps,
    ...(opts.spoolDir ? { spool: new TranscriptSpool(opts.spoolDir) } : {}),
    ...(opts.initialBackoffMs !== undefined ? { initialBackoffMs: opts.initialBackoffMs } : {}),
    log: (msg) => opts.log?.(`local node: ${msg}`),
    onState: (state) => opts.onState?.(state),
  });
  caps.runs.attach(agent);
  // Run containers of the previous process are re-adopted before the agent says hello (VM-1661), then the rest reaped.
  const adopting =
    opts.reapOrphans === true
      ? caps.runs.adoptRuns().catch((err: Error) => {
          opts.log?.(`local node: re-adopting run containers failed: ${err.message}`);
          return [] as string[];
        })
      : Promise.resolve([] as string[]);
  if (opts.reapOrphans === true) {
    void adopting.then(() =>
      caps.runs.reapOrphans().catch((err: Error) => opts.log?.(`local node: orphan reaping failed: ${err.message}`)),
    );
  }
  let stopped = false;
  void caps.deployTargets
    .load()
    .catch(() => undefined)
    .then(() => adopting)
    .finally(() => {
      if (!stopped) agent.start();
    });
  return {
    node: joined.node,
    agent,
    stop: async () => {
      stopped = true;
      agent.stop();
      // Workspace terminals commit and push what was left before the node goes (task 498).
      await closeTerminals(caps.terminals, (msg) => opts.log?.(`local node: ${msg}`));
      await caps.runs.drain();
    },
  };
}

/** The loopback URL of a server listening on `address` (0.0.0.0/:: → 127.0.0.1, IPv6 bracketed). */
export function loopbackUrl(address: { address: string; port: number }): string {
  const host =
    address.address === '0.0.0.0' || address.address === '::' || address.address === ''
      ? '127.0.0.1'
      : address.address.includes(':')
        ? `[${address.address}]`
        : address.address;
  return `http://${host}:${address.port}`;
}
