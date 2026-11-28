/**
 * Device discovery on a node (task 518, SPEC §4.8): what is plugged in, read from sysfs — the node container sees the
 * host's `/sys` (read-only) even without the host's `/dev`. Reported in every heartbeat; the master registers devices
 * per node and the owner decides what runs may use.
 * - `usb`: USB devices (no root hubs or hubs), `/dev/bus/usb/BBB/DDD`;
 * - `block`: disks attached over USB (sticks, card readers, external drives), `/dev/sdX`;
 * - `serial`: `ttyUSB*` / `ttyACM*` (USB serial adapters, boards);
 * - `kvm`: `/dev/kvm` when the kvm module is loaded;
 * - `gpu`: DRM render nodes of PCI GPUs (`/dev/dri/renderD*`; the Pi's VideoCore is not offered, SPEC §4.8).
 * Identity (`match`) is vendor:product:serial, else vendor:product + the USB port — never the `/dev` name.
 */
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { DiscoveredDevice, DeviceMatch } from '@vibem/shared';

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

/** USB device directories in /sys/bus/usb/devices: `1-1`, `1-1.4.2` (not roots `usb1` or interfaces `1-1:1.0`). */
const USB_DEVICE = /^\d+-\d+(\.\d+)*$/;
const ROOT_HUB_VENDOR = '1d6b';
const HUB_CLASS = '09';
const GPU_VENDORS: Record<string, string> = { '0x10de': 'NVIDIA', '0x1002': 'AMD', '0x8086': 'Intel' };
/** Render nodes of SoC GPUs that are not offered as compute GPUs (Pi VideoCore). */
const SOC_DRIVERS = new Set(['v3d', 'vc4']);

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

/** The USB device a sysfs device path hangs off (walking up to the directory with `idVendor`). */
async function usbAncestor(fs: DeviceFs, path: string): Promise<UsbInfo | null> {
  for (let dir = path; dir !== '/' && dir !== '.' && dir.length > 1; dir = dirname(dir)) {
    const base = dir.split('/').pop() ?? '';
    if (USB_DEVICE.test(base) && (await fs.exists(join(dir, 'idVendor')))) return usbInfo(fs, dir);
  }
  return null;
}

function usbMatch(u: UsbInfo): DeviceMatch {
  return u.serial
    ? { vendor: u.vendor, product: u.product, serial: u.serial }
    : { vendor: u.vendor, product: u.product, path: u.port };
}

function sizeLabel(mb: number): string {
  return mb >= 1024 ? `${Math.round(mb / 1024)} GB` : `${mb} MB`;
}

/** Everything discoverable under `sys` (default `/sys`), in a stable order. */
export async function discoverDevices(fs: DeviceFs = realDeviceFs, sys = '/sys'): Promise<DiscoveredDevice[]> {
  const out: DiscoveredDevice[] = [];

  // USB devices (the raw device: libusb tools, adb, programmers).
  const usbRoot = join(sys, 'bus/usb/devices');
  for (const entry of (await fs.list(usbRoot)).filter((e) => USB_DEVICE.test(e)).sort()) {
    const dir = (await fs.real(join(usbRoot, entry))) ?? join(usbRoot, entry);
    const u = await usbInfo(fs, dir);
    if (!u || u.vendor === ROOT_HUB_VENDOR) continue;
    if ((await fs.read(join(dir, 'bDeviceClass'))) === HUB_CLASS) continue;
    const pad = (n: string | null) => (n ?? '').padStart(3, '0');
    out.push({
      kind: 'usb',
      match: usbMatch(u),
      name: u.name,
      dev_path: u.busnum && u.devnum ? `/dev/bus/usb/${pad(u.busnum)}/${pad(u.devnum)}` : null,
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
      match: usbMatch(u),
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
    if (!u) continue;
    out.push({ kind: 'serial', match: usbMatch(u), name: u.name, dev_path: `/dev/${tty}` });
  }

  // KVM.
  if (await fs.exists(join(sys, 'class/misc/kvm'))) {
    out.push({ kind: 'kvm', match: { path: '/dev/kvm' }, name: 'KVM (hardware virtualisation)', dev_path: '/dev/kvm' });
  }

  // PCI GPUs (render nodes).
  for (const node of (await fs.list(join(sys, 'class/drm'))).sort()) {
    if (!/^renderD\d+$/.test(node)) continue;
    const device = await fs.real(join(sys, 'class/drm', node, 'device'));
    if (!device) continue;
    const driver = (await fs.real(join(device, 'driver')))?.split('/').pop() ?? '';
    if (SOC_DRIVERS.has(driver)) continue;
    const vendor = await fs.read(join(device, 'vendor'));
    const product = await fs.read(join(device, 'device'));
    if (!vendor) continue;
    out.push({
      kind: 'gpu',
      match: {
        vendor: vendor.replace(/^0x/, ''),
        product: (product ?? '').replace(/^0x/, ''),
        path: device.split('/').pop() ?? node,
      },
      name: `${GPU_VENDORS[vendor] ?? `GPU ${vendor}`} ${product ?? ''}${driver ? ` (${driver})` : ''}`
        .replace(/\s+/g, ' ')
        .trim(),
      dev_path: `/dev/dri/${node}`,
    });
  }
  return out;
}
