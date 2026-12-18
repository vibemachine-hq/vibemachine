import { mountSourceProblem } from './node-mounts.js';
import { RunPeaks } from './run-peaks.js';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { parseArgs } from 'node:util';
import type { DiscoveredDevice, NodeInventory } from '@vibem/shared';
import { discoverDevices, hostGpuProbe, realDeviceFs } from './devices.js';
import { nodeGpuUsage, type GpuUsageReport } from './gpu-usage.js';
import { DockerEngine } from './docker/engine.js';
import { cachedPlatforms } from './platforms.js';
import { collectSystemInfo, hostSystemSources } from './system-info.js';
import { containerUpdateRunner, hostUpdateRunner, UpdateChecker } from './updates.js';
import { DockerRuntime } from './docker/runtime.js';
import { RUN_BASE_IMAGE } from './images.js';
import { RunImageState } from './run-image-state.js';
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
import {
  fakeRunMode,
  loadFakeRunMode,
  ReplayRuntime,
  replayTools,
  replayWorkspace,
  scriptedRuntime,
  scriptedTools,
} from './test-runtime.js';
import { closeTerminals } from './terminals.js';
import { cliBundleSource, NodeDataDir, nodeDataDirPath } from './data-dir.js';
import type { TunnelResolver } from './tunnel.js';
import { nodeHello } from './hello.js';
import { startHeapSiteWatch } from './heap-sites.js';
import { installCrashRecorder, installFatalReports, markCleanExit, notePreviousExit } from './restart-cause.js';
import { JoinError, joinMaster, pinMasterCa } from './join.js';
import { MetricsCollector, realProbe } from './metrics.js';
import { LoadShedder, SHED_INTERVAL_MS } from './shedding.js';
import { MasterWatchdog, type WatchdogHttp } from './watchdog.js';
import { checkNodeHealth, NodeHealthWriter, nodeHealthPath } from './health.js';
import { publicPlan, SelfRemover, type SelfRemovePlan } from './self-remove.js';
import { SelfUpdater } from './self-update.js';
import { testUpdateKnobs } from './test-update.js';
import type { RunExecutor } from './runs.js';
import { NodeLogBuffer } from './node-log.js';
import type { PushTransport } from '@vibem/shared/webpush';

export interface NodeMainIO {
  env: Readonly<Record<string, string | undefined>>;
  out(line: string): void;
  err(line: string): void;
  fetch?: typeof fetch;
  connect?: WebSocketFactory;
  /** Resolves when the daemon should stop (SIGTERM/SIGINT in production). */
  stopSignal?: Promise<void>;
  /** Record uncaught errors for the next start before the process dies (task VM-528; the binary sets it, tests not). */
  recordCrashes?: boolean;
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
  /** GPU usage measurement (task VM-191; tests). */
  gpuUsage?: () => Promise<GpuUsageReport>;
  /** Docker reachability for the health file (tests); default: the local Docker engine (task VM-454). */
  dockerPing?: () => Promise<void>;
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
  '  health  exit 0 when the running agent is healthy (connected or reconnecting for at most 5 min, Docker',
  '        reachable), else 1; reads the health file `run` keeps ($VIBEM_NODE_HEALTH_FILE or next to the node config)',
];

/** `vibem-node join|run`; returns the exit code (0 ok, 1 error, 2 usage). */
export async function nodeMain(argv: readonly string[], io: NodeMainIO): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    for (const l of USAGE) io.out(l);
    return cmd ? 0 : 2;
  }
  const configPath = nodeConfigPath(io.env);
  if (cmd === 'health') {
    if (rest.length) {
      io.err('vibem-node: health takes no arguments');
      return 2;
    }
    const verdict = await checkNodeHealth(nodeHealthPath(io.env), Date.now());
    if (verdict.ok) io.out(verdict.detail);
    else io.err(verdict.detail);
    return verdict.ok ? 0 : 1;
  }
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
    // The node's own log (task VM-470): everything it writes to stderr from here on also goes into a redacted rolling
    // buffer that the master keeps and shows (Logs tab, `vibem node logs`).
    const nodeLog = new NodeLogBuffer({ secrets: [cfg.token] });
    const writeErr = io.err.bind(io);
    io = {
      ...io,
      err: (line) => {
        nodeLog.push(line);
        writeErr(line);
      },
    };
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
    if (fake && 'scripted' in fake) {
      // Scripted replay (task VM-1546): mock provider CLIs as node child processes in real, cloned session workspaces.
      io.err(
        `${new Date().toISOString()} TEST MODE: runs play scripted mock sessions (VIBEM_TEST_FAKE_RUNTIME=scripted); ` +
          'no provider is called',
      );
      replay = {
        runtime: scriptedRuntime(join(nodeDataDirPath(io.env), 'scripted'), io.env),
        sessionsInProcess: true,
        toolRegistry: scriptedTools.registry,
        toolInstaller: scriptedTools.installer,
        imageInfo: () => Promise.reject(new Error('scripted replay mode: no images')),
        hostRuntime: null,
      };
    } else if (fake) {
      const mode = await loadFakeRunMode(fake).catch((err: Error) => err);
      if (mode instanceof Error) {
        io.err(`vibem-node: cannot read the replay transcript ${fake.file}: ${mode.message}`);
        return 1;
      }
      io.err(
        `${new Date().toISOString()} TEST MODE: runs replay ${fake.file} (VIBEM_TEST_FAKE_RUNTIME); nothing really runs`,
      );
      replay = {
        // Sessions on disk (VM-1661): a restarted node re-adopts them like run containers.
        // `VIBEM_TEST_FAKE_RUNTIME_ADOPT=0` keeps them in memory: runs that are not adopted, like host runs.
        runtime: new ReplayRuntime(
          mode,
          io.env.VIBEM_TEST_FAKE_RUNTIME_ADOPT === '0' ? undefined : join(nodeDataDirPath(io.env), 'replay'),
        ),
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
    // The image helper containers start on: the one runs last resolved, else the node's own (task VM-314).
    const runImageState = new RunImageState(
      io.env.VIBEM_RUN_IMAGE?.trim() || RUN_BASE_IMAGE,
      join(dataDir.path('runtime'), 'run-image'),
      (msg) => io.err(`${new Date().toISOString()} ${msg}`),
    );
    const updates = new UpdateChecker({
      containerised,
      onHost: hostUpdateRunner(),
      inContainer: containerUpdateRunner(new DockerRuntime({ engine: new DockerEngine({ timeoutMs: 180_000 }) }), () =>
        runImageState.current(),
      ),
      log: (msg) => io.err(`${new Date().toISOString()} ${msg}`),
    });
    // Peak memory per run (task VM-441): the heartbeat's run stats record it, the run's exit reports it.
    const runPeaks = new RunPeaks();
    // Container platforms, native + QEMU-emulated (task VM-509): own binfmt_misc, else the host's through a read-only
    // inspection container; cached for 10 min.
    const platforms = cachedPlatforms({
      ...(io.env.VIBEM_BINFMT_DIR ? { binfmtDir: io.env.VIBEM_BINFMT_DIR } : {}),
      inspectHost: (msg) => caps.inspectHost(msg),
    });
    // The host runtime's facts: on macOS also its isolation gaps and the Xcode tools (VM-2167), cached.
    const hostFacts = hostSystemSources(io.env, realProbe.exec);
    const metrics = new MetricsCollector({
      ...(io.env.VIBEM_NODE_ACCOUNTS_DIR ? { accountsDir: io.env.VIBEM_NODE_ACCOUNTS_DIR } : {}),
      dataAccountsDir: `${dataDir.root}/accounts`,
      diskUsage: io.diskUsage ?? nodeDiskUsage(dataDir),
      runStats: io.runStats ?? nodeRunStats(cfg.node_id, runPeaks),
      // GPU use and VRAM per run (task VM-191); vendor tools only run when a GPU of theirs is present.
      gpuUsage: io.gpuUsage ?? nodeGpuUsage(new DockerEngine({ timeoutMs: 15_000 }), cfg.node_id),
      runtimes: () => caps.runs.runtimes(),
      // Runs a node update need not drain (VM-1661).
      adoptableRuns: () => caps.runs.adoptableRuns(),
      // GPU facts (task VM-189): nvidia-smi and Docker's runtimes, cached; only asked when an NVIDIA GPU is present.
      devices: io.devices ?? (() => discoverDevices(realDeviceFs, '/sys', gpuProbe)),
      // System facts for the node page and `vibem node show` (task VM-133), once a minute.
      system: () =>
        collectSystemInfo({
          probe: realProbe,
          dockerInfo: () => new DockerEngine().json<Record<string, unknown>>('GET', '/info'),
          masterUrl: cfg.master,
          dataDir: dataDir.root,
          ...hostFacts,
          updates: () => updates.current(),
          platforms,
        }),
    });
    const caps = nodeCapabilities({
      ...replay,
      dataDir,
      runPeaks,
      runImageState,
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
    // Why the previous process ended (task VM-528): logged and sent with the first hello, so lost runs say why.
    const processDir = dataDir.path('process');
    let previousExit = notePreviousExit(processDir);
    if (previousExit) log(`node restarted: ${previousExit.detail}`);
    const takePreviousExit = () => {
      const exit = previousExit!;
      previousExit = null;
      return exit;
    };
    const uninstallCrashRecorder = io.recordCrashes ? installCrashRecorder(processDir, log) : () => undefined;
    // A fatal runtime error (V8 out of heap) leaves a diagnostic report for the next start (task VM-602).
    if (io.recordCrashes) installFatalReports(processDir, io.env);
    // The report names no retainer: the live heap by allocation site is written near the limit instead (VM-1917).
    const stopHeapSites = io.recordCrashes
      ? startHeapSiteWatch({ dir: processDir, log, env: io.env })
      : () => undefined;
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
    // Local health for the image's HEALTHCHECK (task VM-454): `vibem-node health` reads this file.
    const health = new NodeHealthWriter({
      path: nodeHealthPath(io.env),
      dockerPing: fake
        ? null
        : (io.dockerPing ??
          (() => new DockerEngine({ timeoutMs: 5000 }).json('GET', '/version').then(() => undefined))),
      log,
    });
    void health.start();
    // Node deploy targets (task VM-231): the hello advertises their names.
    const targets = await caps.deployTargets.load().catch(() => undefined);
    if (targets?.targets.size) log(`deploy targets: ${caps.deployTargets.names().join(', ')}`);
    // Removal with a wipe (task VM-275): the plan answers the master; the teardown starts after the answer went out.
    const remover = new SelfRemover({
      dataDir: dataDir.root,
      extraPaths: [configPath, nodeSpoolDir(io.env), nodeHealthPath(io.env)],
      selfContainer: containerised ? hostname() : null,
      docker: new DockerEngine(),
      dockerSocket: (io.env.DOCKER_HOST ?? '').replace(/^unix:\/\//, '') || '/var/run/docker.sock',
      log,
    });
    // Self-update (task VM-439): a helper container of the new image swaps this container.
    const realUpdater = new SelfUpdater({
      selfContainer: containerised ? hostname() : null,
      docker: new DockerEngine(),
      dockerSocket: (io.env.DOCKER_HOST ?? '').replace(/^unix:\/\//, '') || '/var/run/docker.sock',
      log,
    });
    // Test-only update knobs (task VM-466): an old protocol in the hello, a fake container swap.
    const knobs = testUpdateKnobs(io.env, dataDir.root);
    if (knobs instanceof Error) {
      io.err(`vibem-node: ${knobs.message}`);
      return 1;
    }
    if (knobs.protocol() !== null || knobs.selfUpdate || knobs.arch || knobs.buildCommit() || knobs.failSmoke) {
      io.err(
        `${new Date().toISOString()} TEST MODE: node update knobs (protocol ${knobs.protocol() ?? 'real'}, arch ` +
          `${knobs.arch ?? 'real'}, build ${knobs.buildCommit() ?? 'real'}${knobs.failSmoke ? ', failing smoke' : ''})`,
      );
    }
    const updater = knobs.selfUpdate
      ? {
          start: knobs.selfUpdate,
          finish: (ok: boolean) => Promise.resolve(knobs.finish(ok)),
        }
      : realUpdater;
    // An update the master offered when it refused this node's protocol (task VM-448): the node exits only after the
    // images are pulled and the helper started (it then replaces this container).
    let offered: Promise<void> | null = null;
    let removal: { plan: SelfRemovePlan; wipe: boolean } | null = null;
    let removed: () => void = () => undefined;
    const removeRequested = new Promise<void>((resolve) => (removed = resolve));
    const agent = new NodeAgent({
      master: cfg.master,
      token: cfg.token,
      hello: () =>
        nodeHello(
          {
            active_runs: caps.runs.activeRuns(),
            ...(knobs.protocol() !== null ? { proto: knobs.protocol()! } : {}),
            ...(knobs.arch ? { arch: knobs.arch } : {}),
            ...(knobs.buildCommit() !== null ? { build_commit: knobs.buildCommit()! } : {}),
            // Only the first hello of this process: a later one is a reconnect, not a restart.
            ...(previousExit ? { previous_exit: takePreviousExit() } : {}),
          },
          caps.deployTargets.names(),
          caps.deployTargets.refused(),
        ),
      heartbeat: () => metrics.collect(),
      // A stalled collection on an overloaded host still sends fresh load/RAM (VM-1043).
      quickHeartbeat: () => metrics.quick(),
      // Configured mount sources (task VM-226): the run-start rules, the data dir never mountable.
      mountCheck: (source) => mountSourceProblem(source, { dataDir: dataDir.root }),
      onAccountsChanged: () => metrics.invalidateAccounts(),
      spool: new TranscriptSpool(nodeSpoolDir(io.env)),
      // Inventory, Docker actions, tunnel (task 158), account wipes and the secrets policy (task 214) — shared with
      // the in-process node of a master+node master (task 254).
      ...caps,
      ...(io.connect ? { connect: io.connect } : cfg.ca ? { connect: pinnedWebSocketFactory(cfg.ca) } : {}),
      watchdog,
      nodeLog,
      selfUpdate: (input) => updater.start(input),
      updateFinish: (ok) => updater.finish(ok),
      // VM-1593 test knob: the update smoke's hello run fails once the node was updated.
      ...(knobs.failSmoke
        ? {
            smokeRun: async () => ({
              ok: false,
              runtime: 'replay',
              image: null,
              exit_code: 1,
              output: [],
              duration_ms: 0,
              error: 'test mode: VIBEM_TEST_FAIL_SMOKE',
            }),
          }
        : {}),
      onUpdateOffer: (offer) => {
        if (offered) return;
        offered = updater
          .start({
            image: offer.image,
            registry: offer.registry,
            username: offer.username,
            password: offer.password,
            run_image: offer.run_image ?? null,
            run_image_local: offer.run_image_local ?? null,
            ...(offer.keep_old ? { keep_old: true } : {}),
          })
          .then(
            (r) => log(`update offer: helper ${r.helper} replaces ${r.container} with ${r.to_image}`),
            (err: Error) => {
              log(`update offer failed: ${err.message}`);
              offered = null;
            },
          );
      },
      removeSelf: async ({ wipe }) => {
        if (removal) return publicPlan(removal.plan);
        const plan = await remover.plan(wipe);
        removal = { plan, wipe };
        log(`node removed by the master${wipe ? ' with a wipe' : ''}: stopping in a moment`);
        // The answer goes out when this resolves; the master then closes the channel. Start a little later.
        setTimeout(removed, REMOVE_GRACE_MS);
        return publicPlan(plan);
      },
      log: (msg) => {
        if (/^(disconnected|connect failed|master refused)/.test(msg)) watchdog.noteReason(msg);
        log(msg);
      },
      onState: (state) => {
        watchdog.onState(state);
        health.onState(state);
        io.err(`${new Date().toISOString()} state ${state}`);
      },
    });
    caps.runs.attach(agent);
    // Docker run containers of the previous node process whose runs could go on are re-adopted first (VM-1661), before
    // the agent connects: `hello` lists them, so the master keeps them running.
    const adopted = await caps.runs.adoptRuns().catch((err: Error) => {
      io.err(`re-adopting run containers failed: ${err.message}`);
      return [] as string[];
    });
    if (adopted.length) log(`re-adopted ${adopted.length} run(s) of the previous node process: ${adopted.join(', ')}`);
    // Nothing else is live after a (re)start: other leftover run containers are orphans (task 269).
    // `VIBEM_NODE_REAP_ORPHANS=0` keeps them (tests on a host with other VibeMachine runs).
    if (io.env.VIBEM_NODE_REAP_ORPHANS?.trim() !== '0') {
      void caps.runs.reapOrphans().catch((err: Error) => io.err(`orphan reaping failed: ${err.message}`));
    }
    // Test machines (task VM-534): expired ones go on start and every minute, also while the master is unreachable.
    const reapTestMachines = () =>
      void caps.testMachines
        .reap(null)
        .then((r) => {
          for (const tm of r.removed) io.err(`${new Date().toISOString()} test machine ${tm.id} expired: removed`);
        })
        .catch(() => undefined);
    reapTestMachines();
    const tmReaper = setInterval(reapTestMachines, 60_000);
    tmReaper.unref();
    // Load shedding (VM-1048): sustained overload halves the newest run's CPU limit until the load drops.
    const shedder = new LoadShedder({
      target: caps.runs,
      sample: () => {
        const q = metrics.quick();
        return q.load?.[0] !== undefined && q.cpus ? { load: q.load[0], cores: q.cpus } : null;
      },
      log,
    });
    const shedTimer = setInterval(() => void shedder.tick(), SHED_INTERVAL_MS);
    shedTimer.unref();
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
      await Promise.race([io.stopSignal ?? new Promise<void>(() => undefined), incompatible, removeRequested]);
    } finally {
      clearInterval(check);
      clearInterval(tmReaper);
      clearInterval(shedTimer);
    }
    if (removal) {
      const { plan, wipe } = removal as { plan: SelfRemovePlan; wipe: boolean };
      agent.stop();
      watchdog.stop();
      await health.stop();
      await removeNode(caps.runs, remover, plan, wipe, log);
      uninstallCrashRecorder();
      stopHeapSites();
      markCleanExit(processDir);
      return 0;
    }
    if (offered) await offered;
    const code = agent.state === 'incompatible' ? 1 : 0;
    agent.stop();
    watchdog.stop();
    await health.stop();
    // Workspace terminals commit and push what was left before the node goes (task 498).
    await closeTerminals(caps.terminals, (msg) => io.err(msg));
    await caps.runs.drain();
    uninstallCrashRecorder();
    stopHeapSites();
    markCleanExit(processDir);
    return code;
  }
  io.err(`vibem-node: unknown command ${cmd}`);
  for (const l of USAGE) io.err(l);
  return 2;
}

/**
 * The master URL run sessions use (`VIBEM_API`): the node's own (task VM-34). With the internal CA (task 260) that is
 * https, and sessions get the CA (`VIBEM_CA_FILE`, pinned by the vibem CLI without a host-name check, so a name outside
 * the certificate works) — run tokens no longer cross the LAN in clear. `VIBEM_RUN_MASTER_URL` still overrides it.
 */
export function runMasterUrl(cfg: { master: string; ca?: string }): string {
  return cfg.master;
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

/** Time between answering `node.remove` and starting the teardown (the master stores the answer and hangs up). */
const REMOVE_GRACE_MS = 1500;

/**
 * The teardown of a removed node (task VM-275): its runs are killed and their containers reaped, the data dir, config
 * and spool deleted (with a wipe), then its own container removed — which ends this process when it is in one.
 */
export async function removeNode(
  runs: Pick<RunExecutor, 'activeRuns' | 'stop' | 'reapOrphans' | 'drain'>,
  remover: Pick<SelfRemover, 'wipe' | 'removeContainer'>,
  plan: SelfRemovePlan,
  wipe: boolean,
  log: (msg: string) => void,
): Promise<void> {
  const active = runs.activeRuns();
  if (active.length) log(`node removal: stopping ${active.length} run(s)`);
  await Promise.all(active.map((id) => runs.stop(id, 'the node was removed', true).catch(() => false)));
  await runs.reapOrphans().catch((err: Error) => log(`node removal: reaping run containers failed: ${err.message}`));
  await runs.drain();
  if (wipe) {
    const errors = await remover.wipe();
    log(`node removal: data ${errors.length ? `wiped with ${errors.length} error(s)` : 'wiped'} (${plan.data_dir})`);
  }
  await remover.removeContainer(plan);
  log('node removal: done; the node exits');
}
