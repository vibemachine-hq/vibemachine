/**
 * Device discovery on a node (task 518, SPEC §4.8): what is plugged in, read from sysfs — the node container sees the
 * host's `/sys` (read-only) even without the host's `/dev`. Reported in every heartbeat; the master registers devices
 * per node and the owner decides what runs may use.
 * - `usb`: USB devices (no root hubs or hubs), `/dev/bus/usb/BBB/DDD`;
 * - `block`: disks attached over USB (sticks, card readers, external drives), `/dev/sdX`;
 * - `serial`: `ttyUSB*` / `ttyACM*` (USB serial adapters, boards);
 * - `kvm`: `/dev/kvm` when the kvm module is loaded;
 * - `gpu`: DRM render nodes of PCI GPUs (`/dev/dri/renderD*`; the Pi's VideoCore is not offered, SPEC §4.8), with vendor,
 *   model, VRAM, driver, index and why runs cannot use it (`nvidia-smi`, Docker runtimes, `/sys/class/kfd`; task VM-189).
 * Identity (`match`) is vendor:product:serial, else vendor:product + the USB port — never the `/dev` name. The port is
 * always reported: several devices may have the same placeholder serial (VM-3109; the master tells them apart). So is
 * the part of the device a disk or serial port is (`unit`, VM-3202): one adapter may have several of them.
 */
import { execFile } from 'node:child_process';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { dirname, join } from 'node:path';
import type { DiscoveredDevice, DeviceMatch, GpuInfo } from '@vibem/shared';

/** Vendor tools and the container runtime, for GPU facts (task VM-189; fakes in unit tests). */
export interface GpuProbe {
  /** Stdout of a vendor tool (`nvidia-smi`, `rocm-smi`), or null when it is missing or fails. */
  run(cmd: string, args: readonly string[]): Promise<string | null>;
  /** Docker's runtimes (`GET /info` `Runtimes`: `runc`, `nvidia`, …), or null when Docker cannot be asked. */
  dockerRuntimes(): Promise<string[] | null>;
}

interface NvidiaGpu {
  index: number;
  name: string;
  vram_mb: number | null;
  driver: string | null;
  /** PCI bus id without the domain, lower case (`01:00.0`). */
  bus: string;
}

/** `nvidia-smi --query-gpu=…` (null when nvidia-smi is missing or fails: no driver, or a node container without it). */
async function nvidiaGpus(probe: GpuProbe): Promise<NvidiaGpu[] | null> {
  const out = await probe
    .run('nvidia-smi', [
      '--query-gpu=index,name,memory.total,driver_version,pci.bus_id',
      '--format=csv,noheader,nounits',
    ])
    .catch(() => null);
  if (out === null) return null;
  return parseNvidiaSmi(out);
}

/** Parses `nvidia-smi --query-gpu=index,name,memory.total,driver_version,pci.bus_id --format=csv,noheader,nounits`. */
export function parseNvidiaSmi(out: string): NvidiaGpu[] {
  const gpus: NvidiaGpu[] = [];
  for (const line of out.split('\n')) {
    const f = line.split(',').map((x) => x.trim());
    if (f.length < 5 || !/^\d+$/.test(f[0]!)) continue;
    const vram = Number(f[2]);
    gpus.push({
      index: Number(f[0]),
      name: f[1]!,
      vram_mb: Number.isFinite(vram) && vram > 0 ? Math.round(vram) : null,
      driver: f[3] && f[3] !== '[N/A]' ? f[3] : null,
      bus: pciBus(f[4]!),
    });
  }
  return gpus;
}

/** `00000000:01:00.0` / `0000:01:00.0` → `01:00.0`. */
const pciBus = (id: string) => id.toLowerCase().split(':').slice(-2).join(':');

const VENDOR_IDS: Record<string, GpuInfo['vendor']> = { '0x10de': 'nvidia', '0x1002': 'amd', '0x8086': 'intel' };

async function gpuInfo(
  fs: DeviceFs,
  g: {
    vendor: string;
    device: string;
    driver: string;
    pci: string;
    name: string;
    nvidia: NvidiaGpu[] | null;
    runtimes: string[] | null;
    kfd: boolean;
    /** `/sys/module/nvidia/version`, null when the module is not loaded. */
    nvidiaModule: string | null;
    probed: boolean;
  },
): Promise<GpuInfo> {
  const vendor = VENDOR_IDS[g.vendor] ?? 'other';
  const sysVram = Number(await fs.read(join(g.device, 'mem_info_vram_total')));
  const base: GpuInfo = {
    vendor,
    model: g.name,
    vram_mb: Number.isFinite(sysVram) && sysVram > 0 ? Math.round(sysVram / 1024 / 1024) : null,
    driver: g.driver || null,
    index: null,
    unavailable: null,
  };
  if (vendor === 'nvidia') {
    const smi = g.nvidia?.find((n) => n.bus === pciBus(g.pci));
    if (smi) Object.assign(base, { model: smi.name, vram_mb: smi.vram_mb, index: smi.index });
    // The kernel module's version is in sysfs, which a containerised node sees too (nvidia-smi it may not have).
    const version = smi?.driver ?? g.nvidiaModule;
    if (version) base.driver = `nvidia ${version}`;
    if (!g.nvidiaModule && !smi) {
      base.unavailable = 'the NVIDIA kernel driver is not loaded (nouveau or no driver): install the NVIDIA driver';
    } else if (g.probed && g.runtimes !== null && !g.runtimes.includes('nvidia')) {
      base.unavailable = 'Docker has no nvidia runtime: install nvidia-container-toolkit';
    }
  } else if (vendor === 'amd' && !g.kfd) {
    base.unavailable = 'no /dev/kfd: the ROCm kernel driver (amdkfd) is not loaded';
  }
  return base;
}

export interface DeviceFs {
  /** File content (trimmed), or null when it does not exist / cannot be read. */
  read(path: string): Promise<string | null>;
  list(path: string): Promise<string[]>;
  /** Resolved symlink target, or null. */
  real(path: string): Promise<string | null>;
  exists(path: string): Promise<boolean>;
}

export const realDeviceFs: DeviceFs = {
  read: (p) =>
    readFile(p, 'utf8').then(
      (s) => s.trim(),
      () => null,
    ),
  list: (p) => readdir(p).catch(() => []),
  real: (p) => realpath(p).catch(() => null),
  exists: (p) =>
    stat(p).then(
      () => true,
      () => false,
    ),
};

/**
 * USB device directories in /sys/bus/usb/devices: `1-1`, `1-1.4.2` (not roots `usb1` or interfaces `1-1:1.0`).
 * Root hubs are told apart by this name only: their vendor 1d6b is also the default of Linux USB gadgets (VM-3108).
 */
const USB_DEVICE = /^\d+-\d+(\.\d+)*$/;
const HUB_CLASS = '09';
const GPU_VENDORS: Record<string, string> = { '0x10de': 'NVIDIA', '0x1002': 'AMD', '0x8086': 'Intel' };
/** Render nodes of SoC GPUs that are not offered as compute GPUs (Pi VideoCore). */
const SOC_DRIVERS = new Set(['v3d', 'vc4']);

const execFileP = promisify(execFile);

const clean = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();

interface UsbInfo {
  vendor: string;
  product: string;
  serial: string | null;
  port: string;
  name: string;
  busnum: string | null;
  devnum: string | null;
}

async function usbInfo(fs: DeviceFs, dir: string): Promise<UsbInfo | null> {
  const [vendor, product, serial, manufacturer, productName, busnum, devnum] = await Promise.all(
    ['idVendor', 'idProduct', 'serial', 'manufacturer', 'product', 'busnum', 'devnum'].map((f) =>
      fs.read(join(dir, f)),
    ),
  );
  if (!vendor || !product) return null;
  const name = clean(`${clean(manufacturer)} ${clean(productName)}`) || `USB ${vendor}:${product}`;
  return {
    vendor,
    product,
    serial: clean(serial) || null,
    port: dir.split('/').pop() ?? dir,
    name,
    busnum: busnum ?? null,
    devnum: devnum ?? null,
  };
}

/** Whether one of the device's interfaces is ADB's: vendor specific (ff), subclass 42, protocol 1. */
async function speaksAdb(fs: DeviceFs, dir: string, port: string): Promise<boolean> {
  for (const entry of await fs.list(dir)) {
    if (!entry.startsWith(`${port}:`)) continue;
    const ids = ['bInterfaceClass', 'bInterfaceSubClass', 'bInterfaceProtocol'].map((f) =>
      fs.read(join(dir, entry, f)),
    );
    if ((await Promise.all(ids)).join('/') === 'ff/42/01') return true;
  }
  return false;
}

/** The USB device a sysfs device path hangs off (walking up to the directory with `idVendor`). */
async function usbAncestor(fs: DeviceFs, path: string): Promise<UsbInfo | null> {
  for (let dir = path; dir !== '/' && dir !== '.' && dir.length > 1; dir = dirname(dir)) {
    const base = dir.split('/').pop() ?? '';
    if (USB_DEVICE.test(base) && (await fs.exists(join(dir, 'idVendor')))) return usbInfo(fs, dir);
  }
  return null;
}

function usbMatch(u: UsbInfo): DeviceMatch {
  return { vendor: u.vendor, product: u.product, ...(u.serial ? { serial: u.serial } : {}), path: u.port };
}

/**
 * The part of its USB device a disk or serial port is (VM-3202), from its sysfs path: the interface after the port
 * (`1-2:1.1` → `1.1`), for a disk also its channel, target and LUN. The SCSI host number is left out: it changes with
 * every plug.
 */
function usbUnit(path: string): string | undefined {
  const parts = path.split('/');
  const iface = parts.map((p) => /^\d+-[\d.]+:(\d+\.\d+)$/.exec(p)?.[1]).findLast(Boolean);
  const lun = parts.map((p) => /^\d+:(\d+:\d+:\d+)$/.exec(p)?.[1]).findLast(Boolean);
  return iface && lun ? `${iface}:${lun}` : iface;
}

const withUnit = (match: DeviceMatch, unit: string | undefined): DeviceMatch => (unit ? { ...match, unit } : match);

function sizeLabel(mb: number): string {
  return mb >= 1024 ? `${Math.round(mb / 1024)} GB` : `${mb} MB`;
}

/**
 * The node's real vendor tools and Docker (task VM-189): `nvidia-smi` (5 s timeout) and the Docker daemon's runtimes,
 * each cached for `ttlMs` (default 10 min) — discovery runs with every heartbeat.
 */
export function hostGpuProbe(
  docker: () => Promise<string[] | null>,
  ttlMs = 10 * 60_000,
  now: () => number = Date.now,
): GpuProbe {
  const cache = new Map<string, { at: number; value: Promise<unknown> }>();
  const cached = <T>(key: string, load: () => Promise<T>): Promise<T> => {
    const hit = cache.get(key);
    if (hit && now() - hit.at < ttlMs) return hit.value as Promise<T>;
    const value = load();
    cache.set(key, { at: now(), value });
    return value;
  };
  return {
    run: (cmd, args) =>
      cached(`${cmd} ${args.join(' ')}`, () =>
        execFileP(cmd, [...args], { timeout: 5000 }).then(
          (r) => r.stdout,
          () => null,
        ),
      ),
    dockerRuntimes: () => cached('docker', () => docker().catch(() => null)),
  };
}

/** Everything discoverable under `sys` (default `/sys`), in a stable order. */
export async function discoverDevices(
  fs: DeviceFs = realDeviceFs,
  sys = '/sys',
  gpu?: GpuProbe,
): Promise<DiscoveredDevice[]> {
  const out: DiscoveredDevice[] = [];

  // USB devices (the raw device: libusb tools, adb, programmers).
  const usbRoot = join(sys, 'bus/usb/devices');
  for (const entry of (await fs.list(usbRoot)).filter((e) => USB_DEVICE.test(e)).sort()) {
    const dir = (await fs.real(join(usbRoot, entry))) ?? join(usbRoot, entry);
    const u = await usbInfo(fs, dir);
    if (!u) continue;
    if ((await fs.read(join(dir, 'bDeviceClass'))) === HUB_CLASS) continue;
    const pad = (n: string | null) => (n ?? '').padStart(3, '0');
    const adb = await speaksAdb(fs, dir, u.port);
    out.push({
      kind: 'usb',
      match: usbMatch(u),
      name: u.name,
      dev_path: u.busnum && u.devnum ? `/dev/bus/usb/${pad(u.busnum)}/${pad(u.devnum)}` : null,
      ...(adb ? { adb } : {}),
    });
  }

  // Disks attached over USB.
  for (const disk of (await fs.list(join(sys, 'block'))).sort()) {
    if (!/^sd[a-z]+$/.test(disk)) continue;
    const real = await fs.real(join(sys, 'block', disk));
    if (!real || !real.includes('/usb')) continue;
    const u = await usbAncestor(fs, real);
    if (!u) continue;
    const sectors = Number(await fs.read(join(sys, 'block', disk, 'size'))) || 0;
    const size_mb = Math.round((sectors * 512) / 1024 / 1024);
    const model = clean(
      `${clean(await fs.read(join(real, 'device/vendor')))} ${clean(await fs.read(join(real, 'device/model')))}`,
    );
    out.push({
      kind: 'block',
      match: withUnit(usbMatch(u), usbUnit(real)),
      name: `${model || u.name}${size_mb ? ` (${sizeLabel(size_mb)})` : ''}`,
      dev_path: `/dev/${disk}`,
      ...(size_mb ? { size_mb } : {}),
    });
  }

  // USB serial adapters and boards.
  for (const tty of (await fs.list(join(sys, 'class/tty'))).sort()) {
    if (!/^tty(USB|ACM)\d+$/.test(tty)) continue;
    const real = await fs.real(join(sys, 'class/tty', tty, 'device'));
    const u = real ? await usbAncestor(fs, real) : null;
    if (!real || !u) continue;
    // Some adapters have all their ports on one interface; the driver numbers them.
    const number = await fs.read(join(real, 'port_number'));
    const unit = usbUnit(real);
    const match = withUnit(usbMatch(u), unit && Number(number) > 0 ? `${unit}.${number}` : unit);
    out.push({ kind: 'serial', match, name: u.name, dev_path: `/dev/${tty}` });
  }

  // KVM.
  if (await fs.exists(join(sys, 'class/misc/kvm'))) {
    out.push({ kind: 'kvm', match: { path: '/dev/kvm' }, name: 'KVM (hardware virtualisation)', dev_path: '/dev/kvm' });
  }

  // PCI GPUs (render nodes), with what the vendor tools know (task VM-189).
  // Vendor tools only run when an NVIDIA GPU is there (the Pi and most nodes never call them).
  let tools: Promise<{ nvidia: NvidiaGpu[] | null; runtimes: string[] | null }> | undefined;
  const nvidiaTools = () =>
    (tools ??= gpu
      ? Promise.all([nvidiaGpus(gpu), gpu.dockerRuntimes().catch(() => null)]).then(([nvidia, runtimes]) => ({
          nvidia,
          runtimes,
        }))
      : Promise.resolve({ nvidia: null, runtimes: null }));
  const kfd = await fs.exists(join(sys, 'class/kfd'));
  const nvidiaModule = await fs.read(join(sys, 'module/nvidia/version'));
  let amdIndex = 0;
  for (const node of (await fs.list(join(sys, 'class/drm'))).sort()) {
    if (!/^renderD\d+$/.test(node)) continue;
    const device = await fs.real(join(sys, 'class/drm', node, 'device'));
    if (!device) continue;
    const driver = (await fs.real(join(device, 'driver')))?.split('/').pop() ?? '';
    if (SOC_DRIVERS.has(driver)) continue;
    const vendor = await fs.read(join(device, 'vendor'));
    const product = await fs.read(join(device, 'device'));
    if (!vendor) continue;
    const pci = device.split('/').pop() ?? node;
    const name = `${GPU_VENDORS[vendor] ?? `GPU ${vendor}`} ${product ?? ''}${driver ? ` (${driver})` : ''}`
      .replace(/\s+/g, ' ')
      .trim();
    const { nvidia, runtimes } = vendor === '0x10de' ? await nvidiaTools() : { nvidia: null, runtimes: null };
    const info = await gpuInfo(fs, {
      vendor,
      device,
      driver,
      pci,
      name,
      nvidia,
      runtimes,
      kfd,
      nvidiaModule,
      probed: !!gpu,
    });
    if (info.vendor === 'amd') info.index ??= amdIndex++;
    out.push({
      kind: 'gpu',
      match: { vendor: vendor.replace(/^0x/, ''), product: (product ?? '').replace(/^0x/, ''), path: pci },
      name,
      dev_path: `/dev/dri/${node}`,
      gpu: info,
    });
  }
  return out;
}
