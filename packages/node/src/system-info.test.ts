// System facts of a node (task VM-133): parsed from fake /proc, os-release, Docker info and OS facts; no secrets.
import { describe, expect, it } from 'vitest';
import { collectSystemInfo, safeUrl } from './system-info.js';
import { MetricsCollector } from './metrics.js';

const files: Record<string, string> = {
  '/etc/os-release': 'NAME="Debian GNU/Linux"\nPRETTY_NAME="Debian GNU/Linux 13 (trixie)"\nID=debian\n',
  '/proc/meminfo': 'MemTotal:        8062000 kB\nSwapTotal:       2097148 kB\nSwapFree:        1048576 kB\n',
  '/proc/mounts': [
    '/dev/nvme0n1p2 / ext4 rw,noatime 0 0',
    'proc /proc proc rw 0 0',
    'tmpfs /run tmpfs rw 0 0',
    '/dev/nvme0n1p2 /etc/hosts ext4 rw 0 0',
    '/dev/nvme0n1p1 /boot/firmware vfat rw 0 0',
    'overlay /var/lib/docker/overlay2/x/merged overlay rw 0 0',
  ].join('\n'),
};

const sources = (docker: Record<string, unknown> | null) => ({
  probe: {
    readFile: (p: string) => (p in files ? Promise.resolve(files[p]!) : Promise.reject(new Error('ENOENT'))),
    exec: (cmd: string) =>
      cmd === 'systemctl' ? Promise.resolve('systemd 257 (257.7-1)\n+PAM +AUDIT\n') : Promise.reject(new Error('nope')),
    disk: (p: string) =>
      Promise.resolve(
        p === '/'
          ? { total: 467968 * 1024 * 1024, free: 300000 * 1024 * 1024 }
          : { total: 512 * 1024 * 1024, free: 400 * 1024 * 1024 },
      ),
  },
  dockerInfo: () => Promise.resolve(docker),
  masterUrl: 'https://admin:s3cret@10.0.1.5:3200/?token=vbm_abc#x',
  dataDir: '/var/lib/vibemachine',
  hostRuntime: 'root (runs as 1001:1001)',
  now: () => Date.UTC(2026, 10, 30, 12),
  os: {
    hostname: () => 'pi5',
    release: () => '6.12.47+rpt-rpi-2712',
    arch: () => 'arm64',
    uptime: () => 86_400.4,
    cpus: () => Array.from({ length: 4 }, () => ({ model: 'Cortex-A76 ' })),
    interfaces: () => ({
      lo: [{ address: '127.0.0.1', internal: true }],
      eth0: [{ address: '10.0.1.20', internal: false }],
      veth123: [{ address: '172.17.0.1', internal: false }],
    }),
    inContainer: () => false,
  },
});

describe('collectSystemInfo (task VM-133)', () => {
  it('collects hardware, OS, mounts, Docker, host runtime, network and VibeMachine facts', async () => {
    const info = await collectSystemInfo(
      sources({
        ServerVersion: '28.5.1',
        Driver: 'overlayfs',
        DockerRootDir: '/var/lib/docker',
        CgroupVersion: '2',
        CgroupDriver: 'systemd',
        SecurityOptions: ['name=seccomp,profile=builtin', 'name=cgroupns'],
        Runtimes: { runc: {}, 'io.containerd.runc.v2': {} },
      }),
    );
    expect(info).toMatchObject({
      collected_at: '2026-11-30T12:00:00.000Z',
      hostname: 'pi5',
      os: { name: 'Debian GNU/Linux 13 (trixie)', kernel: '6.12.47+rpt-rpi-2712', arch: 'arm64' },
      uptime_s: 86400,
      cpu: { model: 'Cortex-A76', cores: 4 },
      swap: { total_mb: 2048, free_mb: 1024 },
      mounts: [
        { path: '/', fs: 'ext4', total_mb: 467968, free_mb: 300000 },
        { path: '/boot/firmware', fs: 'vfat', total_mb: 512, free_mb: 400 },
      ],
      docker: {
        version: '28.5.1',
        storage_driver: 'overlayfs',
        root_dir: '/var/lib/docker',
        cgroup_version: '2',
        cgroup_driver: 'systemd',
        rootless: false,
        runtimes: ['runc', 'io.containerd.runc.v2'],
      },
      host: { systemd: 'systemd 257 (257.7-1)', host_runtime: 'root (runs as 1001:1001)', in_container: false },
      network: { addresses: [{ iface: 'eth0', address: '10.0.1.20' }], master_url: 'https://10.0.1.5:3200' },
      vibem: { version: expect.any(String), protocol: expect.any(Number), data_dir: '/var/lib/vibemachine' },
    });
  });

  it('a node in a container reports the host’s name and OS from Docker, not the image’s (VM-1394)', async () => {
    const docker = { Name: 'deck-host', OperatingSystem: 'Ubuntu 24.04.5 LTS', ServerVersion: '29.1.0' };
    const base = sources(docker);
    const contained = { ...base, os: { ...base.os!, hostname: () => 'fcd36e3e7680', inContainer: () => true } };
    expect(await collectSystemInfo(contained)).toMatchObject({
      hostname: 'deck-host',
      os: { name: 'Ubuntu 24.04.5 LTS' },
      host: { in_container: true },
    });
    // Without Docker's answer, the container's own values stay.
    expect(await collectSystemInfo({ ...contained, dockerInfo: () => Promise.resolve(null) })).toMatchObject({
      hostname: 'fcd36e3e7680',
      os: { name: 'Debian GNU/Linux 13 (trixie)' },
    });
    // A node on the host keeps its own values even when Docker answers.
    expect(await collectSystemInfo(sources(docker))).toMatchObject({
      hostname: 'pi5',
      os: { name: 'Debian GNU/Linux 13 (trixie)' },
    });
  });

  it('names a device by a directory mount, not a file bind mount listed first (VM-611)', async () => {
    const mountsOf = async (
      lines: string[],
      dirs: Record<string, boolean | null>,
      dataDir = '/var/lib/vibemachine',
    ) => {
      const base = sources(null);
      const disked: string[] = [];
      const info = await collectSystemInfo({
        ...base,
        dataDir,
        probe: {
          ...base.probe,
          readFile: (p: string) => (p === '/proc/mounts' ? Promise.resolve(lines.join('\n')) : base.probe.readFile(p)),
          disk: (p: string) => (disked.push(p), Promise.resolve({ total: 1024 * 1024, free: 1024 * 1024 })),
        },
        isDirectory: async (p) => dirs[p] ?? true,
      });
      return { paths: info.mounts.map((m) => m.path), disked };
    };
    // A containerised node: the root device shows up first at the docker-init file bind mount.
    const container = [
      'overlay / overlay rw 0 0',
      '/dev/nvme0n1p2 /usr/sbin/docker-init ext4 ro 0 0',
      '/dev/nvme0n1p2 /nix ext4 rw 0 0',
      '/dev/nvme0n1p2 /etc/hostname ext4 rw 0 0',
      '/dev/nvme0n1p2 /var/lib/vibemachine ext4 rw 0 0',
      '/dev/sda1 /mnt/backup\\040disk btrfs rw 0 0',
    ];
    const files = { '/usr/sbin/docker-init': false, '/etc/hostname': false };
    expect(await mountsOf(container, files)).toEqual({
      paths: ['/var/lib/vibemachine', '/mnt/backup\\040disk'],
      disked: ['/var/lib/vibemachine', '/mnt/backup disk'],
    });
    // No mount holds the data dir: the shortest directory.
    expect((await mountsOf(container, files, '/data')).paths[0]).toBe('/nix');
    // '/' wins whenever the device has it.
    expect((await mountsOf(['/dev/sda2 /etc/hosts ext4 rw 0 0', '/dev/sda2 / ext4 rw 0 0'], {})).paths).toEqual(['/']);
    // Seen only through file bind mounts (the host root behind docker-init): left out.
    expect(
      (
        await mountsOf(['/dev/sda2 /usr/sbin/docker-init ext4 ro 0 0', '/dev/sdb1 /data xfs rw 0 0'], {
          '/usr/sbin/docker-init': false,
        })
      ).paths,
    ).toEqual(['/data']);
  });

  it('carries the container platforms when probed (task VM-509); a failing probe leaves them out', async () => {
    const platforms = {
      checked_at: '2026-11-30T12:00:00.000Z',
      native: 'linux/arm64',
      emulated: ['linux/amd64'],
      source: 'binfmt' as const,
      note: null,
    };
    expect((await collectSystemInfo({ ...sources(null), platforms: async () => platforms })).platforms).toEqual(
      platforms,
    );
    const failing = await collectSystemInfo({ ...sources(null), platforms: () => Promise.reject(new Error('x')) });
    expect(failing.platforms).toBeUndefined();
  });

  it('never carries secrets; missing sources are null', async () => {
    const info = await collectSystemInfo(sources(null));
    const text = JSON.stringify(info);
    expect(text).not.toMatch(/s3cret|vbm_|token|admin/);
    expect(info.docker).toBeNull();
    expect(safeUrl('not a url')).toBeNull();
    expect(safeUrl('http://u:p@m:3100/api')).toBe('http://m:3100/api');
  });

  it('the metrics collector sends it with the heartbeat, refreshed at most once a minute', async () => {
    let t = 0;
    let calls = 0;
    const m = new MetricsCollector({
      now: () => t,
      system: () => (calls++, collectSystemInfo(sources(null))),
    });
    expect((await m.collect()).system).toBeUndefined(); // collected in the background
    await m.systemSettled();
    expect((await m.collect()).system?.hostname).toBe('pi5');
    t = 30_000;
    await m.collect();
    t = 61_000;
    await m.collect();
    await m.systemSettled();
    expect(calls).toBe(2);
  });
});

describe('macOS facts (VM-2167)', () => {
  it('a Mac node reports its platform, macOS version, Xcode tools and the host runtime gaps', async () => {
    const base = sources(null);
    const macos = {
      version: '15.2',
      xcode: '16.2',
      xcode_build: '16C5032a',
      xcrun: true,
      sdks: ['iphoneos18.2', 'macosx15.2'],
      simulators: 4,
    };
    const info = await collectSystemInfo({
      ...base,
      probe: { ...base.probe, readFile: () => Promise.reject(new Error('ENOENT')) },
      os: { ...base.os, platform: () => 'darwin', release: () => '24.2.0' },
      isolationGaps: ['no cgroups: memory, CPU and process limits are not enforced'],
      macos: () => Promise.resolve(macos),
    });
    expect(info.os).toEqual({ name: 'macOS 15.2', kernel: '24.2.0', arch: 'arm64', platform: 'darwin' });
    expect(info.macos).toEqual(macos);
    expect(info.host.isolation_gaps).toEqual(['no cgroups: memory, CPU and process limits are not enforced']);
    expect(info.mounts).toEqual([]);
  });

  it('a Linux node asks no macOS probe and reports platform linux', async () => {
    let asked = false;
    const info = await collectSystemInfo({
      ...sources(null),
      macos: () => {
        asked = true;
        return Promise.resolve(null);
      },
    });
    expect(asked).toBe(false);
    expect(info.os.platform).toBe('linux');
    expect(info.macos).toBeUndefined();
    expect(info.host.isolation_gaps).toBeUndefined();
  });
});
