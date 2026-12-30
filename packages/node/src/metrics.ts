/**
 * Node metrics collector (SPEC §3.3 heartbeat, task 31): CPU utilisation, load, RAM, disk, temperature, throttling,
 * Docker health, installed CLIs and logged-in accounts. Every OS access goes through {@link MetricsProbe}, so unit
 * tests use a fake; the real probe works on the Pi (vcgencmd, rpi hwmon) and on any Linux/x86 host (thermal zones,
 * hwmon). Expensive facts (CLI versions, accounts) are cached for `slowEveryMs`, the rest is read every heartbeat.
 */
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { readdir, readFile, statfs } from 'node:fs/promises';
import { request } from 'node:http';
import { cpus, freemem, homedir, loadavg, totalmem } from 'node:os';
import { join } from 'node:path';
import { getHeapStatistics } from 'node:v8';
import type {
  DiscoveredDevice,
  NetworkFinding,
  NodeHeartbeat,
  NodeMemoryPressure,
  NodeSystemInfo,
} from '@vibem/shared';
import type { DiskReport } from './disk.js';
import type { GpuUsageReport } from './gpu-usage.js';
import { heapLiveBytes } from './heap-live.js';

const MB = 1024 * 1024;

/** CPU time counters of one core (as `os.cpus()[i].times`). */
export interface CpuTimes {
  user: number;
  nice: number;
  sys: number;
  idle: number;
  irq: number;
}

/** The OS as the collector sees it. */
export interface MetricsProbe {
  cpuTimes(): CpuTimes[];
  loadavg(): number[];
  memory(): { total: number; free: number };
  /** Bytes of the filesystem holding `path`. */
  disk(path: string): Promise<{ total: number; free: number }>;
  readFile(path: string): Promise<string>;
  readdir(path: string): Promise<string[]>;
  /** stdout of a command (rejects on failure or after `timeoutMs`). */
  exec(cmd: string, args: string[], timeoutMs: number): Promise<string>;
  /** Docker Engine `/_ping` answered OK. */
  dockerPing(): Promise<boolean>;
  /**
   * `/proc/pressure/memory` (VM-1317), read synchronously (procfs, no I/O wait) so the quick heartbeat of an overloaded
   * host carries it too; undefined when unreadable (a kernel without PSI). Absent = not reported.
   */
  memoryPressure?(): string | undefined;
  /** The agent process's resident memory in bytes (default `process.memoryUsage().rss`). */
  rss?(): number;
  /** The agent's V8 heap in bytes (default `v8.getHeapStatistics()`; task VM-592). */
  heap?(): { used: number; limit: number };
  /**
   * The V8 heap in use after the last major GC, bytes (task VM-726; default the process-wide `gc` observer of
   * `heap-live.ts`, none when `heap` is faked); undefined before the first major GC.
   */
  heapLive?(): number | undefined;
  /**
   * The container size in MB the entrypoint sized the heap for (task VM-686; default `VIBEM_HEAP_SIZED_FOR_MB`),
   * undefined when the heap was not sized from the container limit.
   */
  heapSizedForMb?(): number | undefined;
}

/** `VIBEM_HEAP_SIZED_FOR_MB` the entrypoint exported (task VM-686), when it is a positive number. */
function heapSizedForMb(): number | undefined {
  const v = Number(process.env.VIBEM_HEAP_SIZED_FOR_MB);
  return Number.isFinite(v) && v > 0 ? v : undefined;
}

/** cgroup v2 files of the agent's own cgroup (the node container's, task VM-551). */
const CGROUP = '/sys/fs/cgroup';

export interface MetricsOptions {
  probe?: MetricsProbe;
  /** Filesystem reported as `disk` (default `/`). */
  root?: string;
  /** Legacy directory of account credentials: `<dir>/<provider>/<name>/` (default `~/.config/vibemachine/accounts`). */
  accountsDir?: string;
  /**
   * The node data dir's `accounts/` (SPEC §17.30, task 41): `<dir>/<account>/<provider>/<credential file>` is reported
   * as `<provider>/<account>`; the master maps it to the account's `nodes[]`.
   */
  dataAccountsDir?: string;
  /** Home of the legacy default (`~/.config/vibemachine/accounts`). */
  home?: string;
  /** How long CLI versions and accounts are cached (default 5 min). */
  slowEveryMs?: number;
  /** Run ids the runtime currently runs on this node (until the runtime exists: none). */
  runningRuns?: () => string[];
  /** Running runs a restarted node process re-adopts (VM-1661). */
  adoptableRuns?: () => string[];
  /** Run runtimes the node offers (task 467); absent = not reported (the master assumes docker). */
  runtimes?: () => ('docker' | 'host')[];
  /** VibeMachine disk usage (task 132); measured in the background at most every `diskEveryMs` (default 60 s). */
  diskUsage?: () => Promise<DiskReport>;
  diskEveryMs?: number;
  log?: (msg: string) => void;
  /** Live CPU/memory per run (task 277); measured in the background at most every `statsEveryMs` (default 30 s). */
  runStats?: () => Promise<Record<string, { cpu_pct: number | null; memory_mb: number }>>;
  statsEveryMs?: number;
  /**
   * GPU utilisation/VRAM per GPU and VRAM per run (task VM-191); measured in the background at most every `gpuEveryMs`
   * (default 30 s).
   */
  gpuUsage?: () => Promise<GpuUsageReport>;
  gpuEveryMs?: number;
  /** Devices plugged into the node (task 518): sysfs discovery, at most every `devicesEveryMs` (default 10 s). */
  devices?: () => Promise<DiscoveredDevice[]>;
  devicesEveryMs?: number;
  /** What announces itself on the network (task VM-3128), asked in the background once a minute. */
  network?: () => Promise<NetworkFinding[]>;
  /** System facts (task VM-133), collected in the background at most every `systemEveryMs` (default 60 s). */
  system?: () => Promise<NodeSystemInfo>;
  systemEveryMs?: number;
  /**
   * The agent runs inside the master's process and container (`VIBEM_ROLE=master+node`, task VM-600): its memory is
   * reported with `with_master`, so the master words the warning for the shared container.
   */
  withMaster?: boolean;
  now?: () => number;
}

/** CLIs reported in `clis` (name → first line of `--version`). */
export const REPORTED_CLIS = ['claude', 'codex', 'git', 'docker'] as const;

/**
 * The subscription plan in a login's credential file (VM-970), or null: Claude Code's `.credentials.json`
 * `claudeAiOauth.subscriptionType` (`pro`, `max`, `team`, `enterprise`) with `rateLimitTier` telling Max 5x from 20x;
 * Codex's `auth.json` id token claim `https://api.openai.com/auth`.`chatgpt_plan_type` (`plus`, `pro`, …). Only these
 * fields are read; no token leaves the function.
 */
export function planOfLogin(provider: string, text: string): string | null {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  const clean = (v: unknown) =>
    typeof v === 'string' && /^[a-z0-9_]{1,32}$/.test(v.toLowerCase()) ? v.toLowerCase() : null;
  if (provider === 'claude') {
    const o = (doc as { claudeAiOauth?: { subscriptionType?: unknown; rateLimitTier?: unknown } }).claudeAiOauth;
    const type = clean(o?.subscriptionType);
    if (!type) return null;
    if (type !== 'max') return type;
    const tier = typeof o?.rateLimitTier === 'string' ? o.rateLimitTier : '';
    return /20x/.test(tier) ? 'max_20x' : /5x/.test(tier) ? 'max_5x' : 'max';
  }
  if (provider === 'codex') {
    const token = (doc as { tokens?: { id_token?: unknown } }).tokens?.id_token;
    if (typeof token !== 'string') return null;
    const part = token.split('.')[1];
    if (!part) return null;
    try {
      const claims = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
      const auth = claims['https://api.openai.com/auth'] as { chatgpt_plan_type?: unknown } | undefined;
      return clean(auth?.chatgpt_plan_type);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Credential files that mean "logged in" per provider: their existence is the login; of the content only the plan
 * fields are read ({@link planOfLogin}, VM-970).
 */
export const CREDENTIAL_FILES: Record<string, string[]> = {
  claude: ['.credentials.json', '.claude/.credentials.json'],
  codex: ['auth.json', '.codex/auth.json'],
};

const round1 = (n: number) => Math.round(n * 10) / 10;

export const realProbe: MetricsProbe = {
  cpuTimes: () => cpus().map((c) => c.times),
  loadavg: () => loadavg(),
  memory: () => ({ total: totalmem(), free: freemem() }),
  async disk(path) {
    const fs = await statfs(path);
    return { total: fs.blocks * fs.bsize, free: fs.bavail * fs.bsize };
  },
  readFile: (path) => readFile(path, 'utf8'),
  readdir: (path) => readdir(path),
  memoryPressure() {
    try {
      return readFileSync('/proc/pressure/memory', 'utf8');
    } catch {
      return undefined; // no PSI (kernel without it or booted with psi=0)
    }
  },
  exec: (cmd, args, timeoutMs) =>
    new Promise((resolve, reject) => {
      execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 }, (err, stdout) =>
        err ? reject(err) : resolve(stdout),
      );
    }),
  dockerPing: () =>
    new Promise((resolve) => {
      const socketPath = (process.env.DOCKER_HOST ?? '').replace(/^unix:\/\//, '') || '/var/run/docker.sock';
      const req = request({ socketPath, path: '/_ping', method: 'GET', timeout: 2000 }, (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      });
      req.on('timeout', () => req.destroy());
      req.on('error', () => resolve(false));
      req.end();
    }),
};

/**
 * Parses `/proc/pressure/memory` (VM-1317): `some avg10=1.50 avg60=0.80 avg300=0.20 total=123` and the same for
 * `full` (absent on some kernels → null). Undefined without a valid `some` line.
 */
export function parseMemoryPressure(text: string | undefined): NodeMemoryPressure | undefined {
  if (!text) return undefined;
  const line = (kind: 'some' | 'full') => {
    const m = new RegExp(`^${kind}\\s+avg10=([\\d.]+)\\s+avg60=([\\d.]+)`, 'm').exec(text);
    if (!m) return null;
    const avg10 = Number(m[1]);
    const avg60 = Number(m[2]);
    if (!Number.isFinite(avg10) || !Number.isFinite(avg60)) return null;
    const clamp = (n: number) => Math.min(100, Math.max(0, n));
    return { avg10: clamp(avg10), avg60: clamp(avg60) };
  };
  const some = line('some');
  if (!some) return undefined;
  const full = line('full');
  return {
    some_avg10: some.avg10,
    some_avg60: some.avg60,
    full_avg10: full?.avg10 ?? null,
    full_avg60: full?.avg60 ?? null,
  };
}

export class MetricsCollector {
  private readonly probe: MetricsProbe;
  private prevCpu: CpuTimes[] | undefined;
  private slow:
    { at: number; clis: Record<string, string>; accounts: string[]; plans: Record<string, string> } | undefined;
  private slowGeneration = 0;
  private diskReport: DiskReport | undefined;
  private diskStarted: number | undefined;
  private diskInflight: Promise<void> | undefined;
  /** The last measurement failed (logged). */
  private diskFailed = false;
  private stats: Record<string, { cpu_pct: number | null; memory_mb: number }> | undefined;
  private statsStarted: number | undefined;
  private statsInflight: Promise<void> | undefined;
  private gpu: GpuUsageReport | undefined;
  private gpuStarted: number | undefined;
  private gpuInflight: Promise<void> | undefined;
  private networkFound: NetworkFinding[] | undefined;
  private networkStarted: number | undefined;
  private networkInflight: Promise<void> | undefined;
  private deviceList: { at: number; devices: DiscoveredDevice[] } | undefined;
  private systemInfo: NodeSystemInfo | undefined;
  private systemStarted: number | undefined;
  private systemInflight: Promise<void> | undefined;

  constructor(private readonly opts: MetricsOptions = {}) {
    this.probe = opts.probe ?? realProbe;
    this.prevCpu = this.probe.cpuTimes();
  }

  /** Drops the cached CLI/account facts so the next heartbeat rescans them (after a login or wipe, task 281). */
  invalidateAccounts(): void {
    this.slow = undefined;
    this.slowGeneration++;
  }

  /**
   * The cheap part of a heartbeat (VM-1043): load, CPU, RAM and the running runs — `/proc` reads only, no Docker, disk
   * or CLI calls, so it answers on an overloaded host while {@link collect} stalls.
   */
  quick(): Pick<NodeHeartbeat, 'cpu' | 'cpus' | 'load' | 'ram' | 'running_runs' | 'memory_pressure'> {
    const mem = this.probe.memory();
    const load = this.probe.loadavg().map((l) => Math.round(l * 100) / 100);
    const pressure = this.memoryPressure();
    return {
      cpu: this.cpuPercent(load),
      cpus: this.probe.cpuTimes().length,
      load,
      ram: { total_mb: Math.round(mem.total / MB), free_mb: Math.round(mem.free / MB) },
      ...(pressure ? { memory_pressure: pressure } : {}),
      running_runs: this.opts.runningRuns?.() ?? [],
      ...(this.opts.adoptableRuns ? { adoptable_runs: this.opts.adoptableRuns() } : {}),
    };
  }

  /** The node's memory PSI (VM-1317), undefined without PSI or a probe for it. */
  private memoryPressure(): NodeMemoryPressure | undefined {
    try {
      return parseMemoryPressure(this.probe.memoryPressure?.());
    } catch {
      return undefined;
    }
  }

  async collect(): Promise<NodeHeartbeat> {
    const now = (this.opts.now ?? Date.now)();
    const mem = this.probe.memory();
    const load = this.probe.loadavg().map((l) => Math.round(l * 100) / 100);
    const generation = this.slowGeneration;
    const [disk, temperature, throttling, docker, cached] = await Promise.all([
      this.probe.disk(this.opts.root ?? '/').catch(() => undefined),
      this.temperature(),
      this.throttling(),
      this.probe.dockerPing().catch(() => false),
      this.slowFacts(now),
    ]);
    // Invalidated while collecting (a login ended mid-heartbeat): rescan rather than send the stale list.
    const slow = generation === this.slowGeneration ? cached : await this.slowFacts(now);
    const hb: NodeHeartbeat = {
      at: new Date(now).toISOString(),
      cpu: this.cpuPercent(load),
      cpus: this.probe.cpuTimes().length,
      load,
      ram: { total_mb: Math.round(mem.total / MB), free_mb: Math.round(mem.free / MB) },
      temperature,
      throttling,
      running_runs: this.opts.runningRuns?.() ?? [],
      ...(this.opts.adoptableRuns ? { adoptable_runs: this.opts.adoptableRuns() } : {}),
      docker_ok: docker,
      ...(this.opts.runtimes ? { runtimes: this.opts.runtimes() } : {}),
      clis: slow.clis,
      accounts: slow.accounts,
      ...(Object.keys(slow.plans).length ? { account_plans: slow.plans } : {}),
    };
    const pressure = this.memoryPressure();
    if (pressure) hb.memory_pressure = pressure;
    if (disk) hb.disk = { total_mb: Math.round(disk.total / MB), free_mb: Math.round(disk.free / MB) };
    this.refreshDiskUsage(now);
    if (this.diskReport) {
      const { runs, ...usage } = this.diskReport;
      hb.disk_usage = usage;
      hb.run_disk_mb = runs;
    }
    this.refreshRunStats(now);
    if (this.stats) hb.run_stats = this.stats;
    this.refreshGpuUsage(now);
    if (this.gpu && this.gpu.gpus.length > 0) {
      hb.gpu_usage = this.gpu.gpus;
      hb.run_vram_mb = this.gpu.runs;
    }
    const devices = await this.discovered(now);
    if (devices) hb.devices = devices;
    this.refreshNetwork(now);
    if (this.networkFound) hb.network = this.networkFound;
    this.refreshSystem(now);
    if (this.systemInfo) hb.system = this.systemInfo;
    hb.agent_memory = await this.agentMemory();
    return hb;
  }

  /**
   * The node agent's own memory (task VM-551): see {@link processMemory}; with `with_master` when the agent runs inside
   * the master's process. A node killed for memory leaves no log: this tells beforehand.
   */
  private async agentMemory(): Promise<NonNullable<NodeHeartbeat['agent_memory']>> {
    return { ...(await processMemory(this.probe)), ...(this.opts.withMaster ? { with_master: true } : {}) };
  }

  /** Starts a background collection of the system facts when the last one is older than `systemEveryMs`. */
  private refreshSystem(now: number): void {
    const collect = this.opts.system;
    if (!collect || this.systemInflight) return;
    if (this.systemStarted !== undefined && now - this.systemStarted < (this.opts.systemEveryMs ?? 60_000)) return;
    this.systemStarted = now;
    this.systemInflight = collect()
      .then((info) => void (this.systemInfo = info))
      .catch(() => undefined)
      .finally(() => (this.systemInflight = undefined));
  }

  /** Resolves when a running system-facts collection finished (tests). */
  async systemSettled(): Promise<void> {
    await this.systemInflight;
  }

  private refreshNetwork(now: number): void {
    const browse = this.opts.network;
    if (!browse || this.networkInflight) return;
    if (this.networkStarted !== undefined && now - this.networkStarted < 60_000) return;
    this.networkStarted = now;
    this.networkInflight = browse()
      .then((found) => void (this.networkFound = found))
      .catch(() => undefined)
      .finally(() => (this.networkInflight = undefined));
  }

  /** Resolves when a running look at the network finished (tests). */
  async networkSettled(): Promise<void> {
    await this.networkInflight;
  }

  /** The discovered devices, rescanned at most every `devicesEveryMs`; a failing scan keeps the last list. */
  private async discovered(now: number): Promise<DiscoveredDevice[] | undefined> {
    if (!this.opts.devices) return undefined;
    if (!this.deviceList || now - this.deviceList.at >= (this.opts.devicesEveryMs ?? 10_000)) {
      try {
        this.deviceList = { at: now, devices: await this.opts.devices() };
      } catch {
        // keep the previous list
      }
    }
    return this.deviceList?.devices;
  }

  /** Waits for a running GPU measurement (tests). */
  async gpuSettled(): Promise<void> {
    await this.gpuInflight;
  }

  /** Like {@link refreshRunStats} for GPU use (task VM-191); a failed measurement keeps the last one. */
  private refreshGpuUsage(now: number): void {
    const measure = this.opts.gpuUsage;
    if (!measure || this.gpuInflight) return;
    if (this.gpuStarted !== undefined && now - this.gpuStarted < (this.opts.gpuEveryMs ?? 30_000)) return;
    this.gpuStarted = now;
    this.gpuInflight = measure()
      .then((r) => {
        this.gpu = r;
      })
      .catch(() => undefined)
      .finally(() => {
        this.gpuInflight = undefined;
      });
  }

  /** Waits for a running run stats measurement (tests). */
  async statsSettled(): Promise<void> {
    await this.statsInflight;
  }

  /** Like {@link refreshDiskUsage} for live run usage: the heartbeat carries the latest finished measurement. */
  private refreshRunStats(now: number): void {
    const measure = this.opts.runStats;
    if (!measure || this.statsInflight) return;
    if (this.statsStarted !== undefined && now - this.statsStarted < (this.opts.statsEveryMs ?? 30_000)) return;
    this.statsStarted = now;
    this.statsInflight = measure()
      .then((r) => {
        this.stats = r;
      })
      .catch(() => undefined)
      .finally(() => {
        this.statsInflight = undefined;
      });
  }

  /** Waits for a running disk measurement (tests). */
  async diskSettled(): Promise<void> {
    await this.diskInflight;
  }

  /**
   * Starts a disk measurement when the last one is older than `diskEveryMs`; the heartbeat carries the latest finished
   * one, so a slow `du` on a big workspace never delays heartbeats. A failed one changes nothing and is logged once,
   * until one succeeds again (VM-2433).
   */
  private refreshDiskUsage(now: number): void {
    const measure = this.opts.diskUsage;
    if (!measure || this.diskInflight) return;
    if (this.diskStarted !== undefined && now - this.diskStarted < (this.opts.diskEveryMs ?? 60_000)) return;
    this.diskStarted = now;
    this.diskInflight = measure()
      .then((r) => {
        this.diskReport = r;
        this.diskFailed = false;
      })
      .catch((err: unknown) => {
        if (this.diskFailed) return;
        this.diskFailed = true;
        const kept = this.diskReport ? `the one of ${this.diskReport.measured_at} stays` : 'none so far';
        this.opts.log?.(`disk usage not measured (${kept}): ${(err as Error)?.message ?? String(err)}`);
      })
      .finally(() => {
        this.diskInflight = undefined;
      });
  }

  /** Busy share of all cores since the previous heartbeat (0–100); the load average before the first delta. */
  private cpuPercent(load: number[]): number {
    const cur = this.probe.cpuTimes();
    const prev = this.prevCpu;
    this.prevCpu = cur;
    let busy = 0;
    let total = 0;
    if (prev && prev.length === cur.length) {
      cur.forEach((c, i) => {
        const p = prev[i]!;
        const idle = c.idle - p.idle;
        const all = c.user - p.user + (c.nice - p.nice) + (c.sys - p.sys) + (c.irq - p.irq) + idle;
        busy += all - idle;
        total += all;
      });
    }
    if (total > 0) return Math.min(100, Math.max(0, round1((busy / total) * 100)));
    const cores = Math.max(1, cur.length);
    return Math.min(100, Math.round(((load[0] ?? 0) / cores) * 100));
  }

  /**
   * SoC/CPU temperature in °C: the hottest CPU-like thermal zone (`cpu-thermal`, `x86_pkg_temp`, `soc`, …), else a
   * CPU hwmon sensor (`cpu_thermal`, `coretemp`, `k10temp`), else thermal zone 0; null when none is readable.
   */
  private async temperature(): Promise<number | null> {
    const readMilli = async (path: string) => {
      const v = Number((await this.probe.readFile(path)).trim());
      return Number.isFinite(v) ? v / 1000 : undefined;
    };
    const cpuLike = /cpu|soc|pkg|x86|core|k10|zen|tctl/i;
    const zones = await this.probe.readdir('/sys/class/thermal').catch(() => [] as string[]);
    const temps: number[] = [];
    let fallback: number | undefined;
    for (const z of zones.filter((x) => x.startsWith('thermal_zone')).sort()) {
      const t = await readMilli(`/sys/class/thermal/${z}/temp`).catch(() => undefined);
      if (t === undefined) continue;
      fallback ??= t;
      const type = await this.probe.readFile(`/sys/class/thermal/${z}/type`).catch(() => '');
      if (cpuLike.test(type)) temps.push(t);
    }
    if (temps.length === 0) {
      const mons = await this.probe.readdir('/sys/class/hwmon').catch(() => [] as string[]);
      for (const h of mons.sort()) {
        const name = (await this.probe.readFile(`/sys/class/hwmon/${h}/name`).catch(() => '')).trim();
        if (!/^(cpu_thermal|coretemp|k10temp|zenpower|soc_thermal)$/.test(name)) continue;
        const t = await readMilli(`/sys/class/hwmon/${h}/temp1_input`).catch(() => undefined);
        if (t !== undefined) temps.push(t);
      }
    }
    const t = temps.length ? Math.max(...temps) : fallback;
    return t === undefined ? null : round1(t);
  }

  /**
   * Raspberry Pi throttling flags as `vcgencmd get_throttled` prints them (`0x0` = fine). Without access to
   * vcgencmd (the node user is not in the `video` group) the `rpi_volt` hwmon gives the under-voltage bit (`0x1`).
   * null on other hardware.
   */
  private async throttling(): Promise<string | null> {
    try {
      const out = await this.probe.exec('vcgencmd', ['get_throttled'], 2000);
      const m = /throttled=(0x[0-9a-f]+)/i.exec(out);
      if (m) return m[1]!.toLowerCase();
    } catch {
      // not a Pi, or no access
    }
    const mons = await this.probe.readdir('/sys/class/hwmon').catch(() => [] as string[]);
    for (const h of mons) {
      const name = (await this.probe.readFile(`/sys/class/hwmon/${h}/name`).catch(() => '')).trim();
      if (name !== 'rpi_volt') continue;
      const alarm = (await this.probe.readFile(`/sys/class/hwmon/${h}/in0_lcrit_alarm`).catch(() => '')).trim();
      if (alarm === '0' || alarm === '1') return alarm === '1' ? '0x1' : '0x0';
    }
    return null;
  }

  private async slowFacts(
    now: number,
  ): Promise<{ clis: Record<string, string>; accounts: string[]; plans: Record<string, string> }> {
    if (this.slow && now - this.slow.at < (this.opts.slowEveryMs ?? 5 * 60_000)) return this.slow;
    const generation = this.slowGeneration;
    const [clis, logins] = await Promise.all([this.clis(), this.accounts()]);
    const facts = { at: now, clis, accounts: logins.found, plans: logins.plans };
    if (generation === this.slowGeneration) this.slow = facts; // not cached when invalidated meanwhile
    return facts;
  }

  /** Installed CLIs: name → version (first line of `--version`, e.g. `2.1.325 (Claude Code)`). */
  private async clis(): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    await Promise.all(
      REPORTED_CLIS.map(async (cli) => {
        try {
          const v = (await this.probe.exec(cli, ['--version'], 5000)).split('\n')[0]!.trim();
          if (v) out[cli] = v.slice(0, 120);
        } catch {
          // not installed
        }
      }),
    );
    return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
  }

  /**
   * Logged-in accounts as `<provider>/<name>`: every `<dataAccountsDir>/<account>/<provider>/` and legacy
   * `<accountsDir>/<provider>/<name>/` holding the provider's credential file. The node user's own `~/.claude` /
   * `~/.codex` are not accounts (they are never mounted into sessions, SPEC §17.30).
   */
  private async accounts(): Promise<{ found: string[]; plans: Record<string, string> }> {
    const home = this.opts.home ?? homedir();
    const dir = this.opts.accountsDir ?? join(home, '.config', 'vibemachine', 'accounts');
    const exists = (path: string) =>
      this.probe.readdir(join(path, '..')).then(
        (names) => names.includes(path.split('/').pop()!),
        () => false,
      );
    const plans: Record<string, string> = {};
    const hasLogin = async (path: string, provider: string, key: string) => {
      for (const f of CREDENTIAL_FILES[provider] ?? []) {
        if (!(await exists(join(path, f)))) continue;
        // The plan of the login (VM-970); a file it cannot read still counts as a login.
        const plan = planOfLogin(provider, await this.probe.readFile(join(path, f)).catch(() => ''));
        if (plan) plans[key] = plan;
        return true;
      }
      return false;
    };
    const found: string[] = [];
    if (this.opts.dataAccountsDir) {
      const ids = await this.probe.readdir(this.opts.dataAccountsDir).catch(() => [] as string[]);
      for (const id of ids.sort()) {
        for (const provider of Object.keys(CREDENTIAL_FILES)) {
          const key = `${provider}/${id}`;
          if (await hasLogin(join(this.opts.dataAccountsDir, id, provider), provider, key)) found.push(key);
        }
      }
    }
    for (const provider of Object.keys(CREDENTIAL_FILES)) {
      const names = await this.probe.readdir(join(dir, provider)).catch(() => [] as string[]);
      for (const name of names.sort()) {
        const key = `${provider}/${name}`;
        if (await hasLogin(join(dir, provider, name), provider, key)) found.push(key);
      }
    }
    return { found: [...new Set(found)], plans };
  }
}

/** One heartbeat with a fresh collector (CPU from the load average): the `join` hello and simple callers. */
export async function basicHeartbeat(root = '/'): Promise<NodeHeartbeat> {
  return new MetricsCollector({ root }).collect();
}

/**
 * What a cgroup v2 uses that the kernel cannot reclaim (task VM-600): anonymous memory, shmem/tmpfs, unreclaimable
 * kernel memory (stacks, page tables, percpu, vmalloc, unreclaimable slab) and socket buffers, from `memory.stat`.
 * File cache — active and inactive — is left out: the kernel drops it before it kills anything (SQLite pages and logs
 * of a master+node container kept raising the warning as `memory.current - inactive_file`). Without the `anon` key
 * (old kernels) `memory.current` minus both file LRUs; null without `memory.current`.
 */
export function unreclaimableBytes(current: number | null, stat: string): number | null {
  const v: Record<string, number> = {};
  for (const m of stat.matchAll(/^(\w+) (\d+)$/gm)) v[m[1]!] = Number(m[2]);
  const n = (k: string) => v[k] ?? 0;
  if (v.anon === undefined) {
    return current === null ? null : Math.max(0, current - n('active_file') - n('inactive_file'));
  }
  const kernel =
    v.kernel !== undefined
      ? Math.max(0, v.kernel - n('slab_reclaimable'))
      : n('kernel_stack') +
        n('pagetables') +
        n('sec_pagetables') +
        n('percpu') +
        n('vmalloc') +
        n('slab_unreclaimable');
  const used = n('anon') + n('shmem') + kernel + n('sock');
  return current === null ? used : Math.min(used, current);
}

/**
 * A cgroup v2's file cache (task VM-687): `memory.stat` `file`, else active + inactive file LRUs; null when the stat
 * has neither (no cgroup v2).
 */
export function fileCacheBytes(stat: string): number | null {
  const v: Record<string, number> = {};
  for (const m of stat.matchAll(/^(\w+) (\d+)$/gm)) v[m[1]!] = Number(m[2]);
  if (v.file !== undefined) return v.file;
  if (v.active_file === undefined && v.inactive_file === undefined) return null;
  return (v.active_file ?? 0) + (v.inactive_file ?? 0);
}

/** This process's memory as a heartbeat's `agent_memory` reports it (without `with_master`). */
export type ProcessMemory = Omit<NonNullable<NodeHeartbeat['agent_memory']>, 'with_master'>;

/**
 * This process's memory (tasks VM-551/592/687/726; the master's own history uses it too, VM-723): RSS, V8 heap used
 * and limit, the live heap after the last major GC, its cgroup's use the kernel cannot reclaim (see
 * {@link unreclaimableBytes}), file cache, peak and limit (cgroup v2 at `/sys/fs/cgroup`; null without one).
 */
export async function processMemory(
  probe: Pick<MetricsProbe, 'readFile' | 'rss' | 'heap' | 'heapLive' | 'heapSizedForMb'>,
): Promise<ProcessMemory> {
  const rss = probe.rss ? probe.rss() : process.memoryUsage().rss;
  // The V8 heap has a limit of its own (VM-592: the agent died of a heap OOM far below its container limit).
  const heap = probe.heap ? probe.heap() : v8Heap();
  // Garbage excluded (VM-726): what is left after the last major GC.
  const live = probe.heapLive ? probe.heapLive() : probe.heap ? undefined : heapLiveBytes();
  const num = async (file: string): Promise<number | null> => {
    try {
      const raw = (await probe.readFile(`${CGROUP}/${file}`)).trim();
      return /^\d+$/.test(raw) ? Number(raw) : null;
    } catch {
      return null;
    }
  };
  const [current, peak, max, stat] = await Promise.all([
    num('memory.current'),
    num('memory.peak'),
    num('memory.max'),
    probe.readFile(`${CGROUP}/memory.stat`).catch(() => ''),
  ]);
  const mb = (b: number | null) => (b === null ? null : Math.round(b / MB));
  const sizedFor = probe.heapSizedForMb ? probe.heapSizedForMb() : heapSizedForMb();
  return {
    rss_mb: Math.round(rss / MB),
    heap_used_mb: Math.round(heap.used / MB),
    heap_limit_mb: Math.round(heap.limit / MB),
    ...(live !== undefined ? { heap_live_mb: Math.round(live / MB) } : {}),
    ...(sizedFor !== undefined ? { heap_sized_for_mb: sizedFor } : {}),
    used_mb: mb(unreclaimableBytes(current, stat)),
    file_mb: mb(fileCacheBytes(stat)),
    peak_mb: mb(peak),
    limit_mb: mb(max),
  };
}

/** Used heap and the heap limit of this process (task VM-592). */
function v8Heap(): { used: number; limit: number } {
  const h = getHeapStatistics();
  return { used: h.used_heap_size, limit: h.heap_size_limit };
}
