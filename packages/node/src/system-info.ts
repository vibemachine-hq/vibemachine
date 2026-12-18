/**
 * System facts of a node (task VM-133, SPEC §3.3): hostname, OS and kernel, uptime, CPU model, swap, real mounts,
 * Docker (version, storage driver, root dir, cgroup, rootless, runtimes), host runtime (systemd, the host-runtime mode, whether the
 * node is containerised), addresses, the master URL and the data dir. Collected at most once a minute by the metrics
 * collector and sent as heartbeat `system`. Nothing secret goes in: no environment, the master URL without userinfo.
 */
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { arch, cpus, hostname, networkInterfaces, platform, release, uptime } from 'node:os';
import type { NodeMacos, NodeOsUpdates, NodePlatforms, NodeSystemInfo } from '@vibem/shared';
import { PROTOCOL_VERSION, VERSION } from '@vibem/shared/node';
import type { MetricsProbe } from './metrics.js';
import { describeHostRuntimeMode, hostRuntimeMode } from './host/detect.js';
import { DARWIN_NODE_GAPS } from './host/darwin.js';
import { cachedMacos } from './macos.js';

const MB = 1024 * 1024;
/** Filesystems worth showing (real storage, not tmpfs/proc/overlay/squashfs). */
const REAL_FS = new Set([
  'ext4',
  'ext3',
  'xfs',
  'btrfs',
  'zfs',
  'vfat',
  'exfat',
  'ntfs',
  'ntfs3',
  'f2fs',
  'nfs',
  'nfs4',
]);

export interface SystemInfoSources {
  probe: Pick<MetricsProbe, 'readFile' | 'exec' | 'disk'>;
  /** Docker `GET /info`, or null when Docker cannot be asked. */
  dockerInfo: () => Promise<Record<string, unknown> | null>;
  masterUrl?: string | null;
  dataDir?: string | null;
  /** Pending OS updates of the host (task VM-37): the last result of the update checker, null before the first. */
  updates?: () => NodeOsUpdates | null;
  /** Container platforms, native + emulated (task VM-509): a cached probe (`cachedPlatforms` of platforms.ts). */
  platforms?: () => Promise<NodePlatforms | null>;
  /** The host runtime mode (`root`, `sudo`, `off: <why>`); the node never runs sudo just to find out. */
  hostRuntime?: string | null;
  /** What the host runtime cannot enforce (task VM-2167: the macOS host runtime); absent = nothing to report. */
  isolationGaps?: readonly string[] | null;
  /** macOS and Xcode facts (task VM-2167), asked on darwin only: a cached probe (`cachedMacos` of macos.ts). */
  macos?: () => Promise<NodeMacos | null>;
  /** Whether a mount point is a directory (null: unknown); a file bind mount is no meaningful disk name (VM-611). */
  isDirectory?: (path: string) => Promise<boolean | null>;
  /** OS facts (tests). */
  os?: {
    hostname(): string;
    release(): string;
    arch(): string;
    /** `process.platform` (default `linux`). */
    platform?(): string;
    uptime(): number;
    cpus(): { model: string }[];
    interfaces(): Record<string, { address: string; internal: boolean }[] | undefined>;
    inContainer(): boolean;
  };
  now?: () => number;
}

const realOs: NonNullable<SystemInfoSources['os']> = {
  hostname,
  release,
  arch,
  platform,
  uptime,
  cpus,
  interfaces: () => networkInterfaces() as never,
  inContainer: () => existsSync('/.dockerenv') || existsSync('/run/.containerenv'),
};

/** The URL without `user:password@`, query or fragment. */
export function safeUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    u.username = '';
    u.password = '';
    u.search = '';
    u.hash = '';
    return u.toString().replace(/\/$/, '');
  } catch {
    return null;
  }
}

/**
 * The host runtime's line, its isolation gaps and (on macOS) the cached macOS/Xcode probe (task VM-2167), for
 * {@link collectSystemInfo}; built once per node process (the probe's cache lives in it).
 */
export function hostSystemSources(
  env: Readonly<Record<string, string | undefined>>,
  exec: MetricsProbe['exec'],
  platform: NodeJS.Platform = process.platform,
): Pick<SystemInfoSources, 'hostRuntime' | 'isolationGaps' | 'macos'> {
  const mode = hostRuntimeMode(env);
  return {
    hostRuntime: describeHostRuntimeMode(mode),
    ...(mode.enabled && mode.darwin ? { isolationGaps: DARWIN_NODE_GAPS } : {}),
    ...(platform === 'darwin' ? { macos: cachedMacos(exec) } : {}),
  };
}

export async function collectSystemInfo(src: SystemInfoSources): Promise<NodeSystemInfo> {
  const os = src.os ?? realOs;
  const read = (p: string) => src.probe.readFile(p).catch(() => null);
  const run = (cmd: string, args: string[]) => src.probe.exec(cmd, args, 3000).catch(() => null);
  const darwin = (os.platform?.() ?? 'linux') === 'darwin';
  const [osRelease, meminfo, mountsText, docker, systemctl, platforms, macos] = await Promise.all([
    read('/etc/os-release'),
    read('/proc/meminfo'),
    read('/proc/mounts'),
    src.dockerInfo().catch(() => null),
    run('systemctl', ['--version']),
    src.platforms?.().catch(() => null) ?? null,
    (darwin ? src.macos?.().catch(() => null) : null) ?? null,
  ]);
  const prettyName = /^PRETTY_NAME="?([^"\n]*)"?$/m.exec(osRelease ?? '')?.[1] ?? null;
  const kb = (key: string) => {
    const m = new RegExp(`^${key}:\\s+(\\d+) kB$`, 'm').exec(meminfo ?? '');
    return m ? Number(m[1]) / 1024 : null;
  };
  const swapTotal = kb('SwapTotal');
  const swapFree = kb('SwapFree');
  const mounts: NodeSystemInfo['mounts'] = [];
  // Bind mounts of the same device (a containerised node sees many) are listed once, under the most telling mount
  // point (VM-611): '/', else the one holding the data dir, else the shortest directory. File bind mounts
  // (`/usr/sbin/docker-init`, `/etc/hostname`) never name a device; one seen only through them is no storage the
  // node uses and is left out.
  const byDev = new Map<string, { path: string; fs: string }[]>();
  for (const line of (mountsText ?? '').split('\n')) {
    const [dev, path, fs] = line.split(' ');
    if (!dev || !path || !fs || !REAL_FS.has(fs)) continue;
    const list = byDev.get(dev);
    if (list) list.push({ path, fs });
    else if (byDev.size < 50) byDev.set(dev, [{ path, fs }]);
  }
  const isDirectory =
    src.isDirectory ??
    ((p: string) =>
      stat(p).then(
        (s) => s.isDirectory(),
        () => null,
      ));
  const dataDir = src.dataDir ?? null;
  const holdsDataDir = (p: string) => !!dataDir && (p === '/' || dataDir === p || dataDir.startsWith(`${p}/`));
  for (const list of byDev.values()) {
    const ranked = await Promise.all(
      list.map(async (m, i) => {
        const real = m.path.replace(/\\040/g, ' ');
        const dir = await isDirectory(real).catch(() => null);
        const rank = m.path === '/' ? 0 : dir === false ? 4 : holdsDataDir(real) ? 1 : dir === null ? 3 : 2;
        // The data dir's own mount beats a parent mount of the same device (longest prefix first).
        const len = rank === 1 ? -m.path.length : m.path.length;
        return { ...m, real, rank, len, i };
      }),
    );
    ranked.sort((a, b) => a.rank - b.rank || a.len - b.len || a.i - b.i);
    const best = ranked[0]!;
    if (best.rank === 4) continue;
    const space = await src.probe.disk(best.real).catch(() => null);
    if (!space) continue;
    mounts.push({
      path: best.path,
      fs: best.fs,
      total_mb: Math.round(space.total / MB),
      free_mb: Math.round(space.free / MB),
    });
  }
  const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
  const security = Array.isArray(docker?.SecurityOptions) ? (docker.SecurityOptions as unknown[]).map(String) : [];
  const addresses: NodeSystemInfo['network']['addresses'] = [];
  for (const [iface, list] of Object.entries(os.interfaces())) {
    for (const a of list ?? []) {
      if (!a.internal && !iface.startsWith('veth') && addresses.length < 50)
        addresses.push({ iface, address: a.address });
    }
  }
  // A node in a container (VM-1394) sees the image's os-release and the container id as its host name; the Docker it
  // runs on knows the host's (`Name`, `OperatingSystem`). The container's values stay the fallback.
  const inContainer = os.inContainer();
  const hostName = (inContainer ? str(docker?.Name) : null) ?? os.hostname();
  const osName =
    (inContainer ? str(docker?.OperatingSystem) : null) ??
    prettyName ??
    (darwin && macos?.version ? `macOS ${macos.version}` : null);
  return {
    collected_at: new Date((src.now ?? Date.now)()).toISOString(),
    hostname: hostName,
    os: { name: osName, kernel: os.release(), arch: os.arch(), platform: os.platform?.() ?? 'linux' },
    uptime_s: Math.round(os.uptime()),
    cpu: { model: os.cpus()[0]?.model?.trim() || null, cores: os.cpus().length },
    swap:
      swapTotal !== null && swapFree !== null
        ? { total_mb: Math.round(swapTotal), free_mb: Math.round(swapFree) }
        : null,
    mounts,
    docker: docker
      ? {
          version: str(docker.ServerVersion),
          storage_driver: str(docker.Driver),
          root_dir: str(docker.DockerRootDir),
          cgroup_version: str(docker.CgroupVersion),
          cgroup_driver: str(docker.CgroupDriver),
          rootless: security.some((o) => o.includes('rootless')),
          runtimes: Object.keys((docker.Runtimes as Record<string, unknown> | undefined) ?? {}).slice(0, 20),
        }
      : null,
    host: {
      systemd: systemctl?.split('\n')[0]?.trim() || null,
      host_runtime: src.hostRuntime ?? null,
      in_container: inContainer,
      ...(src.isolationGaps?.length ? { isolation_gaps: [...src.isolationGaps] } : {}),
    },
    network: { addresses, master_url: safeUrl(src.masterUrl) },
    vibem: { version: VERSION, protocol: PROTOCOL_VERSION, data_dir: src.dataDir ?? null },
    ...((u) => (u ? { updates: u } : {}))(src.updates?.() ?? null),
    ...(platforms ? { platforms } : {}),
    ...(macos ? { macos } : {}),
  };
}
