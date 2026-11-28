// Device discovery over sysfs (task 518): a fake /sys tree with a USB stick, a serial adapter, a hub, KVM, an NVIDIA
// GPU and the Pi's VideoCore.
import { describe, expect, it } from 'vitest';
import { discoverDevices, type DeviceFs } from './devices.js';

function fakeFs(files: Record<string, string>, links: Record<string, string>): DeviceFs {
  const paths = [...Object.keys(files), ...Object.keys(links)];
  const resolve = (p: string): string => {
    for (const [from, to] of Object.entries(links)) {
      if (p === from) return to;
      if (p.startsWith(`${from}/`)) return resolve(to + p.slice(from.length));
    }
    return p;
  };
  return {
    read: (p) => Promise.resolve(files[resolve(p)]?.trim() ?? null),
    list: (p) =>
      Promise.resolve([
        ...new Set(paths.filter((x) => x.startsWith(`${p}/`)).map((x) => x.slice(p.length + 1).split('/')[0]!)),
      ]),
    real: (p) => {
      const r = resolve(p);
      return Promise.resolve(paths.some((x) => x === r || x.startsWith(`${r}/`)) || r !== p ? r : null);
    },
    exists: (p) => Promise.resolve(paths.some((x) => resolve(x) === resolve(p) || x.startsWith(`${p}/`))),
  };
}

const USB = '/sys/devices/platform/xhci/usb1';
const STICK = `${USB}/1-1`;
const SERIAL = `${USB}/1-2`;
const HUB = `${USB}/1-3`;

const files: Record<string, string> = {
  [`${USB}/idVendor`]: '1d6b',
  [`${USB}/idProduct`]: '0002',
  [`${STICK}/idVendor`]: '0781',
  [`${STICK}/idProduct`]: '5567',
  [`${STICK}/serial`]: '4C530001\n',
  [`${STICK}/manufacturer`]: 'SanDisk',
  [`${STICK}/product`]: 'Cruzer Blade',
  [`${STICK}/busnum`]: '1',
  [`${STICK}/devnum`]: '4',
  [`${STICK}/1-1:1.0/host0/target0:0:0/0:0:0:0/vendor`]: 'SanDisk ',
  [`${STICK}/1-1:1.0/host0/target0:0:0/0:0:0:0/model`]: 'Cruzer Blade    ',
  [`${STICK}/1-1:1.0/host0/target0:0:0/0:0:0:0/block/sda/size`]: '62530624',
  [`${SERIAL}/idVendor`]: '0403',
  [`${SERIAL}/idProduct`]: '6001',
  [`${SERIAL}/product`]: 'FT232R USB UART',
  [`${SERIAL}/manufacturer`]: 'FTDI',
  [`${SERIAL}/busnum`]: '1',
  [`${SERIAL}/devnum`]: '5',
  [`${SERIAL}/1-2:1.0/ttyUSB0/dev`]: '188:0',
  [`${HUB}/idVendor`]: '05e3',
  [`${HUB}/idProduct`]: '0608',
  [`${HUB}/bDeviceClass`]: '09',
  [`${HUB}/busnum`]: '1',
  [`${HUB}/devnum`]: '2',
  '/sys/devices/virtual/misc/kvm/dev': '10:232',
  '/sys/devices/pci0000:00/0000:01:00.0/vendor': '0x10de',
  '/sys/devices/pci0000:00/0000:01:00.0/device': '0x2786',
  '/sys/devices/pci0000:00/0000:01:00.0/drm/renderD128/dev': '226:128',
  '/sys/bus/pci/drivers/nvidia/bind': '',
  '/sys/devices/platform/v3d/drm/renderD129/dev': '226:129',
  '/sys/bus/platform/drivers/v3d/bind': '',
  '/sys/block/nvme0n1/size': '1953525168',
  '/sys/block/loop0/size': '0',
};
const links: Record<string, string> = {
  '/sys/bus/usb/devices/usb1': USB,
  '/sys/bus/usb/devices/1-1': STICK,
  '/sys/bus/usb/devices/1-1:1.0': `${STICK}/1-1:1.0`,
  '/sys/bus/usb/devices/1-2': SERIAL,
  '/sys/bus/usb/devices/1-3': HUB,
  '/sys/block/sda': `${STICK}/1-1:1.0/host0/target0:0:0/0:0:0:0/block/sda`,
  [`${STICK}/1-1:1.0/host0/target0:0:0/0:0:0:0/block/sda/device`]: `${STICK}/1-1:1.0/host0/target0:0:0/0:0:0:0`,
  '/sys/class/tty/ttyUSB0': `${SERIAL}/1-2:1.0/ttyUSB0`,
  [`${SERIAL}/1-2:1.0/ttyUSB0/device`]: `${SERIAL}/1-2:1.0`,
  '/sys/class/tty/tty1': '/sys/devices/virtual/tty/tty1',
  '/sys/class/misc/kvm': '/sys/devices/virtual/misc/kvm',
  '/sys/class/drm/renderD128': '/sys/devices/pci0000:00/0000:01:00.0/drm/renderD128',
  '/sys/devices/pci0000:00/0000:01:00.0/drm/renderD128/device': '/sys/devices/pci0000:00/0000:01:00.0',
  '/sys/devices/pci0000:00/0000:01:00.0/driver': '/sys/bus/pci/drivers/nvidia',
  '/sys/class/drm/renderD129': '/sys/devices/platform/v3d/drm/renderD129',
  '/sys/devices/platform/v3d/drm/renderD129/device': '/sys/devices/platform/v3d',
  '/sys/devices/platform/v3d/driver': '/sys/bus/platform/drivers/v3d',
};

describe('discoverDevices (task 518)', () => {
  it('finds the USB stick (as usb and block), the serial adapter, KVM and the PCI GPU; skips hubs and VideoCore', async () => {
    const found = await discoverDevices(fakeFs(files, links));
    expect(found).toEqual([
      {
        kind: 'usb',
        match: { vendor: '0781', product: '5567', serial: '4C530001' },
        name: 'SanDisk Cruzer Blade',
        dev_path: '/dev/bus/usb/001/004',
      },
      {
        kind: 'usb',
        match: { vendor: '0403', product: '6001', path: '1-2' },
        name: 'FTDI FT232R USB UART',
        dev_path: '/dev/bus/usb/001/005',
      },
      {
        kind: 'block',
        match: { vendor: '0781', product: '5567', serial: '4C530001' },
        name: 'SanDisk Cruzer Blade (30 GB)',
        dev_path: '/dev/sda',
        size_mb: 30533,
      },
      {
        kind: 'serial',
        match: { vendor: '0403', product: '6001', path: '1-2' },
        name: 'FTDI FT232R USB UART',
        dev_path: '/dev/ttyUSB0',
      },
      { kind: 'kvm', match: { path: '/dev/kvm' }, name: 'KVM (hardware virtualisation)', dev_path: '/dev/kvm' },
      {
        kind: 'gpu',
        match: { vendor: '10de', product: '2786', path: '0000:01:00.0' },
        name: 'NVIDIA 0x2786 (nvidia)',
        dev_path: '/dev/dri/renderD128',
      },
    ]);
  });

  it('an empty or unreadable /sys finds nothing', async () => {
    expect(await discoverDevices(fakeFs({}, {}))).toEqual([]);
  });

  it('runs on this machine without throwing', async () => {
    const found = await discoverDevices();
    expect(Array.isArray(found)).toBe(true);
    for (const d of found) expect(d.match.vendor === '1d6b').toBe(false);
  });
});
