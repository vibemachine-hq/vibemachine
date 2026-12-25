/**
 * What a provisioning probe reports about its machine (SPEC §17.36, task 503): OS, CPU/RAM, filesystems and block
 * devices, GPUs, KVM, desktop session, SSH, container runtimes, network. Every source sits behind `ProbeHost` (a fake
 * in tests); a missing tool leaves its field empty — the provisioning plan (task 421) decides what to install.
 */
import { execFile } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import * as os from 'node:os';
import type { ProbeInventory } from '@vibem/shared';

export interface ProbeHost {
  readFile(path: string): Promise<string | null>;
  exists(path: string): Promise<boolean>;
  /** Runs a tool; never throws (missing tool / failure → `code` null or non-zero). */
  run(cmd: string, args: readonly string[]): Promise<{ code: number | null; stdout: string }>;
  hostname(): string;
  arch(): string;
  kernel(): string;
  cpus(): { model: string }[];
  networkInterfaces(): NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  now(): number;
}

export const realProbeHost: ProbeHost = {
  readFile: (p) => readFile(p, 'utf8').catch(() => null),
  exists: (p) =>
    access(p).then(
      () => true,
      () => false,
    ),
  run: (cmd, args) =>
    new Promise((resolve) => {
      execFile(
        cmd,
        [...args],
        { timeout: 15_000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } },
        (err, stdout) => {
          const code = err
            ? typeof (err as { code?: unknown }).code === 'number'
              ? (err as { code: number }).code
              : null
            : 0;
          resolve({ code, stdout: String(stdout ?? '') });
        },
      );
    }),
  hostname: () => os.hostname(),
  arch: () => os.arch(),
  kernel: () => os.release(),
  cpus: () => os.cpus(),
  networkInterfaces: () => os.networkInterfaces(),
  now: () => Date.now(),
};

export function probeArch(nodeArch: string): 'arm64' | 'amd64' {
  return nodeArch === 'arm64' ? 'arm64' : 'amd64';
}

/** `KEY=value` lines of os-release (quotes removed). */
export function parseOsRelease(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]!] = m[2]!.replace(/^["']|["']$/g, '');
  }
  return out;
}

const gb = (bytes: number) => Math.round((bytes / 1024 ** 3) * 10) / 10;
const clip = (s: string, n = 200) => s.slice(0, n);

/** `df -PT -B1` output → mounted filesystems (pseudo filesystems excluded by the caller's `-x` flags). */
export function parseDf(text: string): ProbeInventory['filesystems'] {
  const out: ProbeInventory['filesystems'] = [];
  for (const line of text.split('\n').slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 7) continue;
    const [, fs, size, , avail] = f;
    const mount = f.slice(6).join(' ');
    out.push({ mount: clip(mount), fs: clip(fs!), size_gb: gb(Number(size)), free_gb: gb(Number(avail)) });
  }
  return out.slice(0, 64);
}

interface LsblkDev {
  name?: string;
  type?: string;
  size?: number | string;
  mountpoint?: string | null;
  mountpoints?: (string | null)[];
  model?: string | null;
  children?: LsblkDev[];
}

/** `lsblk -J -b -o NAME,TYPE,SIZE,MOUNTPOINT,MODEL` → flat list (disks, then their partitions). */
export function parseLsblk(text: string): ProbeInventory['block_devices'] {
  let doc: { blockdevices?: LsblkDev[] };
  try {
    doc = JSON.parse(text) as { blockdevices?: LsblkDev[] };
  } catch {
    return [];
  }
  const out: ProbeInventory['block_devices'] = [];
  const walk = (d: LsblkDev) => {
    if (!d.name || d.type === 'loop' || d.type === 'rom') return;
    const mount = d.mountpoint ?? d.mountpoints?.find((m) => m) ?? null;
    out.push({
      name: clip(d.name),
      type: clip(d.type ?? ''),
      size_gb: gb(Number(d.size ?? 0)),
      mount: mount ? clip(mount) : null,
      model: d.model?.trim() ? clip(d.model.trim()) : null,
    });
    for (const c of d.children ?? []) walk(c);
  };
  for (const d of doc.blockdevices ?? []) walk(d);
  return out.slice(0, 128);
}

/** `lspci -mm` → display controllers (VGA, 3D, display). */
export function parseLspci(text: string): ProbeInventory['gpus'] {
  const out: ProbeInventory['gpus'] = [];
  for (const line of text.split('\n')) {
    const fields = [...line.matchAll(/"([^"]*)"/g)].map((m) => m[1]!);
    if (fields.length < 3) continue;
    if (!/VGA|3D|Display/i.test(fields[0]!)) continue;
    out.push({ vendor: clip(fields[1]!), model: clip(fields[2]!) });
  }
  return out.slice(0, 16);
}

const firstLine = (s: string) => s.split('\n')[0]?.trim() ?? '';

export async function collectInventory(host: ProbeHost): Promise<ProbeInventory> {
  const notes: string[] = [];
  const osr = parseOsRelease((await host.readFile('/etc/os-release')) ?? '');
  if (!osr.ID) notes.push('/etc/os-release is missing or empty');
  const meminfo = (await host.readFile('/proc/meminfo')) ?? '';
  const kb = (key: string) => Number(new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(meminfo)?.[1] ?? 0);
  const df = await host.run('df', [
    '-PT',
    '-B1',
    '-x',
    'tmpfs',
    '-x',
    'devtmpfs',
    '-x',
    'overlay',
    '-x',
    'squashfs',
    '-x',
    'efivarfs',
  ]);
  // One broken mount (a stale network folder, a dead FUSE helper, a failing disk) makes df exit 1 after it printed all
  // the others (VM-2435). A df that was stopped may leave half a line: only whole ones count.
  const filesystems = parseDf(df.stdout.slice(0, df.stdout.lastIndexOf('\n') + 1));
  if (df.code !== 0) {
    notes.push(
      filesystems.length
        ? 'df failed on a mount: the filesystem list may be incomplete'
        : 'df failed or is not available: no filesystem list',
    );
  }
  const lsblk = await host.run('lsblk', ['-J', '-b', '-o', 'NAME,TYPE,SIZE,MOUNTPOINT,MODEL']);
  if (lsblk.code !== 0) notes.push('lsblk is not available: no block device list');
  const lspci = await host.run('lspci', ['-mm']);
  const version = async (cmd: string, args: string[] = ['--version']) => {
    const r = await host.run(cmd, args);
    return r.code === 0 && r.stdout.trim() ? clip(firstLine(r.stdout)) : null;
  };
  const active = async (unit: string) => (await host.run('systemctl', ['is-active', unit])).stdout.trim() === 'active';
  const nvidia = (await host.readFile('/proc/driver/nvidia/version')) ?? '';
  const cpus = host.cpus();
  const network: ProbeInventory['network'] = [];
  for (const [name, list] of Object.entries(host.networkInterfaces())) {
    const addresses = (list ?? []).filter((a) => !a.internal).map((a) => a.address);
    if (addresses.length) network.push({ name: clip(name), addresses: addresses.slice(0, 16) });
  }
  return {
    collected_at: new Date(host.now()).toISOString(),
    hostname: clip(host.hostname()),
    arch: probeArch(host.arch()),
    kernel: clip(host.kernel()),
    os: {
      id: clip(osr.ID ?? ''),
      id_like: (osr.ID_LIKE ?? '').split(/\s+/).filter(Boolean).slice(0, 10),
      name: clip(osr.PRETTY_NAME ?? osr.NAME ?? ''),
      version: clip(osr.VERSION_ID ?? ''),
    },
    cpu: { count: cpus.length, model: clip(cpus[0]?.model?.trim() ?? '') },
    memory_mb: Math.round(kb('MemTotal') / 1024),
    swap_mb: Math.round(kb('SwapTotal') / 1024),
    filesystems,
    block_devices: lsblk.code === 0 ? parseLsblk(lsblk.stdout) : [],
    gpus: lspci.code === 0 ? parseLspci(lspci.stdout) : [],
    nvidia_driver: /Kernel Module\s+([\d.]+)/.exec(nvidia)?.[1] ?? null,
    kvm: await host.exists('/dev/kvm'),
    desktop: await active('display-manager.service'),
    ssh: (await active('ssh.service')) || (await active('sshd.service')),
    runtimes: { docker: await version('docker'), podman: await version('podman'), nix: await version('nix') },
    network: network.slice(0, 32),
    notes,
  };
}
