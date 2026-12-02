import { mountSourceProblem } from './node-mounts.js';
import { RunPeaks } from './run-peaks.js';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { parseArgs } from 'node:util';
import type { DiscoveredDevice, NodeInventory } from '@vibem/shared';
import { discoverDevices, hostGpuProbe, realDeviceFs } from './devices.js';
import { DockerEngine } from './docker/engine.js';
import { collectSystemInfo } from './system-info.js';
import { containerUpdateRunner, hostUpdateRunner, UpdateChecker } from './updates.js';
import { DockerRuntime } from './docker/runtime.js';
import { RUN_BASE_IMAGE } from './images.js';
import { describeHostRuntimeMode, hostRuntimeMode } from './host/detect.js';
import { NodeAgent, pinnedWebSocketFactory, type NodeAgentOptions, type WebSocketFactory } from './agent.js';
import type { DockerActionHandler } from './docker/actions.js';
import { nodeCapabilities, nodeDiskUsage, nodeRunStats } from './capabilities.js';
import type { DiskReport } from './disk.js';
import {
  assertConfigWritable,
  assertDirWritable,
  loadNodeConfig,
  nodeConfigPath,
  nodeSpoolDir,
  saveNodeConfig,
} from './config.js';
import { TranscriptSpool } from './spool.js';
import { fakeRunMode, loadFakeRunMode, ReplayRuntime, replayTools, replayWorkspace } from './test-runtime.js';
import { closeTerminals } from './terminals.js';
import { cliBundleSource, NodeDataDir, nodeDataDirPath } from './data-dir.js';
import type { TunnelResolver } from './tunnel.js';
import { nodeHello } from './hello.js';
import { JoinError, joinMaster, pinMasterCa } from './join.js';
import { MetricsCollector, realProbe } from './metrics.js';
import { MasterWatchdog, type WatchdogHttp } from './watchdog.js';
import type { PushTransport } from '@vibem/shared/webpush';

export interface NodeMainIO {
  env: Readonly<Record<string, string | undefined>>;
  out(line: string): void;
  err(line: string): void;
  fetch?: typeof fetch;
  connect?: WebSocketFactory;
  /** Resolves when the daemon should stop (SIGTERM/SIGINT in production). */
  stopSignal?: Promise<void>;
  /** Inventory source (task 180); default: the local Docker engine. */
  inventory?: () => Promise<NodeInventory>;
  /** Docker action handler (tests); default: the local Docker engine. */
  dockerActions?: DockerActionHandler;
  /** Tunnel targets (tests); default: run containers in Docker (task 158). */
  tunnel?: TunnelResolver;
  /** Followed container logs (tests); default: the local Docker engine (task 258). */
  containerLogs?: NodeAgentOptions['containerLogs'];
  /** Disk measurement (tests); default: the data dir and the local Docker engine (task 132). */
  diskUsage?: () => Promise<DiskReport>;
  /** Live run usage (tests); default: Docker stats of this node's run containers (task 277). */
  runStats?: () => Promise<Record<string, { cpu_pct: number | null; memory_mb: number }>>;
  /** Device discovery (task 518); sysfs by default, a fake in tests. */
  devices?: () => Promise<DiscoveredDevice[]>;
  /** Called with the running agent (tests). */
  onAgent?: (agent: NodeAgent) => void;
  /** Master-down watchdog (task VM-144): HTTP for ntfy/Telegram, Web Push transport and check interval (tests). */
  watchdog?: { http?: WatchdogHttp; pushTransport?: PushTransport; tickMs?: number; now?: () => number };
}

const USAGE = [
  'usage: vibem-node <command> [options]',
  '',
  '  join --master <url> [--token <join token>] [--ca-sha256 <fingerprint>] [--name <name>]',
  '        join the master (token also from $VIBEM_JOIN_TOKEN); stores the node token in $VIBEM_NODE_CONFIG',
  '        or ~/.config/vibemachine/node.json (0600). An https:// master needs the CA fingerprint printed with the',
  '        join token (also $VIBEM_JOIN_CA_SHA256): the node pins that CA',
  '  run   connect to the master and send heartbeats until stopped (systemd/compose service)',
];

/** `vibem-node join|run`; returns the exit code (0 ok, 1 error, 2 usage). */
export async function nodeMain(argv: readonly string[], io: NodeMainIO): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    for (const l of USAGE) io.out(l);
    return cmd ? 0 : 2;
  }
  const configPath = nodeConfigPath(io.env);
  if (cmd === 'join') {
    let values;
    try {
      ({ values } = parseArgs({
        args: [...rest],
        options: {
          master: { type: 'string' },
          token: { type: 'string' },
          name: { type: 'string' },
          'ca-sha256': { type: 'string' },
        },
        strict: true,
      }));
    } catch (err) {
      io.err(`vibem-node: ${(err as Error).message}`);
      return 2;
    }
    const token = values.token ?? io.env.VIBEM_JOIN_TOKEN;
    if (!values.master || !token) {
      io.err('vibem-node: join needs --master <url> and --token <join token> (or $VIBEM_JOIN_TOKEN)');
      return 2;
    }
    const name = values.name ?? hostname().split('.')[0] ?? 'node';
    const caSha256 = values['ca-sha256'] ?? io.env.VIBEM_JOIN_CA_SHA256;
    const https = /^https:/i.test(values.master);
    if (https && !caSha256) {
      io.err(
        'vibem-node: an https:// master needs --ca-sha256 <fingerprint> (printed by `vibem node token create`); ' +
          'the node does not trust a certificate on first sight',
      );
      return 2;
    }
    try {
      await assertConfigWritable(configPath);
    } catch (err) {
      io.err(
        `vibem-node: cannot write the node config ${configPath}: ${(err as Error).message} ` +
          `(the node runs as uid ${process.getuid?.() ?? '?'}: give it that directory; the join token is not used yet)`,
      );
      return 1;
    }
    // The data dir and the spool too (task VM-293): `run` needs them, and a node that crashes there after the join has
    // used up its single-use token. Named with the fix: a volume the node's user does not own is the usual cause.
    for (const [what, dir] of [
      ['data dir', nodeDataDirPath(io.env)],
      ['transcript spool', nodeSpoolDir(io.env)],
    ] as const) {
      try {
        await assertDirWritable(dir);
      } catch (err) {
        io.err(
          `vibem-node: cannot write the node ${what} ${dir}: ${(err as Error).message} ` +
            `(the node runs as uid ${process.getuid?.() ?? '?'}: give it that directory; the join token is not used yet)`,
        );
        return 1;
      }
    }
    try {
      const ca = https ? await pinMasterCa(values.master, caSha256!) : undefined;
      const joined = await joinMaster({
        ...(ca ? { ca } : {}),
        master: values.master,
        joinToken: token,
        name,
        hello: nodeHello(),
        ...(io.fetch ? { fetch: io.fetch } : {}),
      });
      await saveNodeConfig(configPath, {
        master: values.master.replace(/\/+$/, ''),
        name: joined.node.name,
        node_id: joined.node.id,
        token: joined.token,
        ...(ca ? { ca } : {}),
      });
      io.out(`joined ${joined.node.name}  ${joined.node.id}  (config ${configPath})`);
      return 0;
    } catch (err) {
      io.err(
        `vibem-node: join failed: ${err instanceof JoinError ? `${err.code}: ${err.message}` : (err as Error).message}`,
      );
      return 1;
    }
  }
  if (cmd === 'run') {
    const cfg = await loadNodeConfig(configPath);
    if (!cfg) {
      io.err(`vibem-node: no node config at ${configPath}; run \`vibem-node join\` first`);
      return 1;
    }
    const spoolProblem = await spoolUnwritable(io.env);
    if (spoolProblem) {
      io.err(spoolProblem);
      return 1;
    }
    // Test-only replay mode (task VM-266): sessions replay a recorded transcript; refused without VIBEM_TESTING=1.
    const fake = fakeRunMode(io.env);
    if (fake instanceof Error) {
      io.err(`vibem-node: ${fake.message}`);
      return 1;
    }
    let replay: Partial<Parameters<typeof nodeCapabilities>[0]> = {};
    if (fake) {
      const mode = await loadFakeRunMode(fake).catch((err: Error) => err);
      if (mode instanceof Error) {
        io.err(`vibem-node: cannot read the replay transcript ${fake.file}: ${mode.message}`);
        return 1;
      }
      io.err(
        `${new Date().toISOString()} TEST MODE: runs replay ${fake.file} (VIBEM_TEST_FAKE_RUNTIME); nothing really runs`,
      );
      replay = {
        runtime: new ReplayRuntime(mode),
        workspace: replayWorkspace(join(nodeDataDirPath(io.env), 'workspaces')),
        toolRegistry: replayTools.registry,
        toolInstaller: replayTools.installer,
        imageInfo: () => Promise.reject(new Error('replay mode: no images')),
        hostRuntime: null,
      };
    }
    // Node data directory (SPEC §17.30, task 210): tools, accounts, configs; sessions mount it (task 42).
    const dataDir = new NodeDataDir(nodeDataDirPath(io.env));
    await dataDir.init();
    io.err(`${new Date().toISOString()} data dir ${dataDir.root}`);
    // Sessions get this node's vibem CLI, not the run image's build (task 302).
    const cli = await dataDir.installCli(cliBundleSource(io.env)).catch((err: unknown) => {
      io.err(`${new Date().toISOString()} vibem CLI bundle not installed: ${String(err)}`);
      return undefined;
    });
    if (cli) io.err(`${new Date().toISOString()} vibem CLI bundle ${cli}`);
    const gpuProbe = hostGpuProbe(() =>
      new DockerEngine()
        .json<{ Runtimes?: Record<string, unknown> }>('GET', '/info')
        .then((i) => Object.keys(i.Runtimes ?? {})),
    );
    // Pending OS updates of the host (task VM-37): read-only, every 6 h; a containerised node reads the host through a
    // read-only mount in a throwaway container.
    const containerised = existsSync('/.dockerenv') || existsSync('/run/.containerenv');
    const updates = new UpdateChecker({
      containerised,
      onHost: hostUpdateRunner(),
      inContainer: containerUpdateRunner(
        new DockerRuntime({ engine: new DockerEngine({ timeoutMs: 180_000 }) }),
        io.env.VIBEM_RUN_IMAGE?.trim() || RUN_BASE_IMAGE,
      ),
      log: (msg) => io.err(`${new Date().toISOString()} ${msg}`),
    });
    // Peak memory per run (task VM-441): the heartbeat's run stats record it, the run's exit reports it.
    const runPeaks = new RunPeaks();
    const metrics = new MetricsCollector({
      ...(io.env.VIBEM_NODE_ACCOUNTS_DIR ? { accountsDir: io.env.VIBEM_NODE_ACCOUNTS_DIR } : {}),
      dataAccountsDir: `${dataDir.root}/accounts`,
      diskUsage: io.diskUsage ?? nodeDiskUsage(dataDir),
      runStats: io.runStats ?? nodeRunStats(cfg.node_id, runPeaks),
      runtimes: () => caps.runs.runtimes(),
      // GPU facts (task VM-189): nvidia-smi and Docker's runtimes, cached; only asked when an NVIDIA GPU is present.
      devices: io.devices ?? (() => discoverDevices(realDeviceFs, '/sys', gpuProbe)),
      // System facts for the node page and `vibem node show` (task VM-133), once a minute.
      system: () =>
        collectSystemInfo({
          probe: realProbe,
          dockerInfo: () => new DockerEngine().json<Record<string, unknown>>('GET', '/info'),
          masterUrl: cfg.master,
          dataDir: dataDir.root,
          hostRuntime: describeHostRuntimeMode(hostRuntimeMode(io.env)),
          updates: () => updates.current(),
        }),
    });
    const caps = nodeCapabilities({
      ...replay,
      dataDir,
      runPeaks,
      env: io.env,
      log: (msg) => io.err(`${new Date().toISOString()} ${msg}`),
      masterUrl: runMasterUrl(cfg),
      nodeId: cfg.node_id,
      ...(cfg.ca ? { masterCa: cfg.ca } : {}),
      ...(io.inventory ? { inventory: io.inventory } : {}),
      ...(io.dockerActions ? { dockerActions: io.dockerActions } : {}),
      ...(io.tunnel ? { tunnel: io.tunnel } : {}),
      ...(io.containerLogs ? { containerLogs: io.containerLogs } : {}),
    });
    // Master-down watchdog (task VM-144): alerts on its own when the master stays unreachable.
    const log = (msg: string) => io.err(`${new Date().toISOString()} ${msg}`);
    const watchdog = new MasterWatchdog({
      dir: dataDir.path('watchdog'),
      master: cfg.master,
      nodeName: () => cfg.name,
      log,
      ...(io.watchdog?.http ? { http: io.watchdog.http } : {}),
      ...(io.watchdog?.pushTransport ? { pushTransport: io.watchdog.pushTransport } : {}),
      ...(io.watchdog?.tickMs ? { tickMs: io.watchdog.tickMs } : {}),
      ...(io.watchdog?.now ? { now: io.watchdog.now } : {}),
    });
    await watchdog.load();
    watchdog.start();
    // Node deploy targets (task VM-231): the hello advertises their names.
    const targets = await caps.deployTargets.load().catch(() => undefined);
    if (targets?.targets.size) log(`deploy targets: ${caps.deployTargets.names().join(', ')}`);
    const agent = new NodeAgent({
      master: cfg.master,
      token: cfg.token,
      hello: () =>
        nodeHello({ active_runs: caps.runs.activeRuns() }, caps.deployTargets.names(), caps.deployTargets.refused()),
      heartbeat: () => metrics.collect(),
      // Configured mount sources (task VM-226): the run-start rules, the data dir never mountable.
      mountCheck: (source) => mountSourceProblem(source, { dataDir: dataDir.root }),
      onAccountsChanged: () => metrics.invalidateAccounts(),
      spool: new TranscriptSpool(nodeSpoolDir(io.env)),
      // Inventory, Docker actions, tunnel (task 158), account wipes and the secrets policy (task 214) — shared with
      // the in-process node of a master+node master (task 254).
      ...caps,
      ...(io.connect ? { connect: io.connect } : cfg.ca ? { connect: pinnedWebSocketFactory(cfg.ca) } : {}),
      ...(cfg.ca ? { masterCa: cfg.ca } : {}),
      watchdog,
      log: (msg) => {
        if (/^(disconnected|connect failed|master refused)/.test(msg)) watchdog.noteReason(msg);
        log(msg);
      },
      onState: (state) => {
        watchdog.onState(state);
        io.err(`${new Date().toISOString()} state ${state}`);
      },
    });
    caps.runs.attach(agent);
    // Nothing is live after a (re)start: leftover run containers are orphans (task 269).
    // `VIBEM_NODE_REAP_ORPHANS=0` keeps them (tests on a host with other VibeMachine runs).
    if (io.env.VIBEM_NODE_REAP_ORPHANS?.trim() !== '0') {
      void caps.runs.reapOrphans().catch((err: Error) => io.err(`orphan reaping failed: ${err.message}`));
    }
    agent.start();
    io.onAgent?.(agent);
    // This timer is deliberately *not* unref'd: it keeps the daemon alive while the master is unreachable. Node's
    // WebSocket (undici) does not hold the event loop during a failing handshake, so without it the process ended
    // with "unsettled top-level await" (exit 13) on the first failed connect (task 30, testing session 11).
    let check: NodeJS.Timeout | undefined;
    const incompatible = new Promise<void>((resolve) => {
      check = setInterval(() => {
        if (agent.state === 'incompatible') resolve();
      }, 500);
    });
    try {
      await Promise.race([io.stopSignal ?? new Promise<void>(() => undefined), incompatible]);
    } finally {
      clearInterval(check);
    }
    const code = agent.state === 'incompatible' ? 1 : 0;
    agent.stop();
    watchdog.stop();
    // Workspace terminals commit and push what was left before the node goes (task 498).
    await closeTerminals(caps.terminals, (msg) => io.err(msg));
    await caps.runs.drain();
    return code;
  }
  io.err(`vibem-node: unknown command ${cmd}`);
  for (const l of USAGE) io.err(l);
  return 2;
}

/**
 * The master URL run sessions use (`VIBEM_API`): with the internal CA (task 260) the same port over plain HTTP — the
 * CLI in a session does not know the private CA and may reach the master by a name outside its certificate; session
 * secrets travel over the node channel, which is TLS. `VIBEM_RUN_MASTER_URL` still overrides it.
 */
export function runMasterUrl(cfg: { master: string; ca?: string }): string {
  return cfg.ca ? cfg.master.replace(/^https:/i, 'http:') : cfg.master;
}

/** Why the transcript spool cannot be written (task VM-297), or null. Fails the node loudly instead of losing events. */
async function spoolUnwritable(env: Readonly<Record<string, string | undefined>>): Promise<string | null> {
  const dir = nodeSpoolDir(env);
  try {
    await assertDirWritable(dir);
    return null;
  } catch (err) {
    return (
      `vibem-node: cannot write the transcript spool ${dir}: ${(err as Error).message} — set HOME to a writable ` +
      'directory (the node container uses -e HOME=/data) or VIBEM_NODE_SPOOL_DIR'
    );
  }
}
