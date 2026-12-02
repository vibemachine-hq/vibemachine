/**
 * System facts of a node (task VM-133, SPEC §3.3): hostname, OS and kernel, uptime, CPU model, swap, real mounts,
 * Docker (version, storage driver, root dir, cgroup, rootless, runtimes), host runtime (systemd, the host-runtime mode, whether the
 * node is containerised), addresses, the master URL and the data dir. Collected at most once a minute by the metrics
 * collector and sent as heartbeat `system`. Nothing secret goes in: no environment, the master URL without userinfo.
 */
import { existsSync } from 'node:fs';
import { arch, cpus, hostname, networkInterfaces, release, uptime } from 'node:os';
import { PROTOCOL_VERSION, VERSION, type NodeOsUpdates, type NodePlatforms, type NodeSystemInfo } from '@vibem/shared';
import type { MetricsProbe } from './metrics.js';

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
  /** OS facts (tests). */
  os?: {
    hostname(): string;
    release(): string;
    arch(): string;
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

export async function collectSystemInfo(src: SystemInfoSources): Promise<NodeSystemInfo> {
  const os = src.os ?? realOs;
  const read = (p: string) => src.probe.readFile(p).catch(() => null);
  const run = (cmd: string, args: string[]) => src.probe.exec(cmd, args, 3000).catch(() => null);
  const [osRelease, meminfo, mountsText, docker, systemctl, platforms] = await Promise.all([
    read('/etc/os-release'),
    read('/proc/meminfo'),
    read('/proc/mounts'),
    src.dockerInfo().catch(() => null),
    run('systemctl', ['--version']),
    src.platforms?.().catch(() => null) ?? null,
  ]);
  const prettyName = /^PRETTY_NAME="?([^"\n]*)"?$/m.exec(osRelease ?? '')?.[1] ?? null;
  const kb = (key: string) => {
    const m = new RegExp(`^${key}:\\s+(\\d+) kB$`, 'm').exec(meminfo ?? '');
    return m ? Number(m[1]) / 1024 : null;
  };
  const swapTotal = kb('SwapTotal');
  const swapFree = kb('SwapFree');
  const mounts: NodeSystemInfo['mounts'] = [];
  const seen = new Set<string>();
  for (const line of (mountsText ?? '').split('\n')) {
    const [dev, path, fs] = line.split(' ');
    if (!dev || !path || !fs || !REAL_FS.has(fs) || seen.has(dev) || mounts.length >= 50) continue;
    // Bind mounts of the same device (a containerised node sees many) are listed once.
    seen.add(dev);
    const space = await src.probe.disk(path.replace(/\\040/g, ' ')).catch(() => null);
    if (!space) continue;
    mounts.push({ path, fs, total_mb: Math.round(space.total / MB), free_mb: Math.round(space.free / MB) });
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
  return {
    collected_at: new Date((src.now ?? Date.now)()).toISOString(),
    hostname: os.hostname(),
    os: { name: prettyName, kernel: os.release(), arch: os.arch() },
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
      in_container: os.inContainer(),
    },
    network: { addresses, master_url: safeUrl(src.masterUrl) },
    vibem: { version: VERSION, protocol: PROTOCOL_VERSION, data_dir: src.dataDir ?? null },
    ...((u) => (u ? { updates: u } : {}))(src.updates?.() ?? null),
    ...(platforms ? { platforms } : {}),
  };
}
