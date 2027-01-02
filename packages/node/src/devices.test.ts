// Device discovery over sysfs (task 518): a fake /sys tree with a USB stick, a serial adapter, a hub, KVM, an NVIDIA
// GPU and the Pi's VideoCore.
import { describe, expect, it } from 'vitest';
import { discoverDevices, hostGpuProbe, parseNvidiaSmi, type DeviceFs, type GpuProbe } from './devices.js';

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
        match: { vendor: '0781', product: '5567', serial: '4C530001', path: '1-1' },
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
        match: { vendor: '0781', product: '5567', serial: '4C530001', path: '1-1', unit: '1.0:0:0:0' },
        name: 'SanDisk Cruzer Blade (30 GB)',
        dev_path: '/dev/sda',
        size_mb: 30533,
      },
      {
        kind: 'serial',
        match: { vendor: '0403', product: '6001', path: '1-2', unit: '1.0' },
        name: 'FTDI FT232R USB UART',
        dev_path: '/dev/ttyUSB0',
      },
      { kind: 'kvm', match: { path: '/dev/kvm' }, name: 'KVM (hardware virtualisation)', dev_path: '/dev/kvm' },
      {
        kind: 'gpu',
        match: { vendor: '10de', product: '2786', path: '0000:01:00.0' },
        name: 'NVIDIA 0x2786 (nvidia)',
        dev_path: '/dev/dri/renderD128',
        // Without a probe and without the kernel module in sysfs: the driver is missing.
        gpu: {
          vendor: 'nvidia',
          model: 'NVIDIA 0x2786 (nvidia)',
          vram_mb: null,
          driver: 'nvidia',
          index: null,
          unavailable: expect.stringMatching(/NVIDIA kernel driver is not loaded/),
        },
      },
    ]);
  });

  it('says which part of its USB device a port or disk is, whatever its /dev name and SCSI host (VM-3202)', async () => {
    const units = async (tty: Record<string, string>, disks: Record<string, string>, more = {}) =>
      (
        await discoverDevices(
          fakeFs(
            {
              ...files,
              ...Object.fromEntries(Object.values({ ...tty, ...disks }).map((p) => [`${p}/uevent`, ''])),
              ...more,
            },
            {
              '/sys/bus/usb/devices/1-1': STICK,
              '/sys/bus/usb/devices/1-2': SERIAL,
              ...Object.fromEntries(Object.entries(tty).map(([n, p]) => [`/sys/class/tty/${n}/device`, p])),
              ...Object.fromEntries(Object.entries(disks).map(([n, p]) => [`/sys/block/${n}`, p])),
            },
          ),
        )
      )
        .filter((d) => d.match.unit)
        .map((d) => `${d.dev_path} ${d.match.unit}`);
    const slot = (host: number, lun: number, disk: string) =>
      `${STICK}/1-1:1.0/host${host}/target${host}:0:0/${host}:0:0:${lun}/block/${disk}`;
    // A card reader with two slots and an FT2232; ttyACM's device is the interface itself.
    expect(
      await units(
        { ttyUSB0: `${SERIAL}/1-2:1.1/ttyUSB0`, ttyUSB1: `${SERIAL}/1-2:1.0/ttyUSB1`, ttyACM0: `${SERIAL}/1-2:1.2` },
        { sdb: slot(7, 0, 'sdb'), sdc: slot(7, 1, 'sdc') },
      ),
    ).toEqual(['/dev/sdb 1.0:0:0:0', '/dev/sdc 1.0:0:0:1', '/dev/ttyACM0 1.2', '/dev/ttyUSB0 1.1', '/dev/ttyUSB1 1.0']);
    // An adapter with its ports on one interface.
    const port = (n: number) => `${SERIAL}/1-2:1.0/ttyUSB${n}`;
    expect(
      await units(
        { ttyUSB0: port(0), ttyUSB1: port(1) },
        {},
        { [`${port(0)}/port_number`]: '0', [`${port(1)}/port_number`]: '1' },
      ),
    ).toEqual(['/dev/ttyUSB0 1.0', '/dev/ttyUSB1 1.0.1']);
  });

  it('tells an Android device with USB debugging on by its ADB interface (VM-3128)', async () => {
    const iface = (n: number, ids: [string, string, string]) =>
      Object.fromEntries(
        ['bInterfaceClass', 'bInterfaceSubClass', 'bInterfaceProtocol'].map((f, i) => [
          `${STICK}/1-1:1.${n}/${f}`,
          ids[i]!,
        ]),
      );
    const adbOf = async (extra: Record<string, string>) =>
      (await discoverDevices(fakeFs({ ...files, ...extra }, links))).filter((d) => d.adb).map((d) => d.dev_path);
    expect(await adbOf({ ...iface(0, ['06', '01', '01']), ...iface(1, ['ff', '42', '01']) })).toEqual([
      '/dev/bus/usb/001/004',
    ]);
    // Fastboot is ff/42/03, file transfer alone 06/01/01.
    expect(await adbOf({ ...iface(0, ['06', '01', '01']), ...iface(1, ['ff', '42', '03']) })).toEqual([]);
  });

  it('lists a Linux USB gadget (vendor 1d6b) behind a hub, but no root hub and no hub (VM-3108)', async () => {
    const usb = (dir: string, f: Record<string, string>) =>
      Object.fromEntries(Object.entries(f).map(([k, v]) => [`${dir}/${k}`, v]));
    const GADGET = `${HUB}/1-3.2`;
    const found = await discoverDevices(
      fakeFs(
        {
          ...usb(USB, { idVendor: '1d6b', idProduct: '0002', bDeviceClass: '09', busnum: '1', devnum: '1' }),
          ...usb(HUB, { idVendor: '1d6b', idProduct: '0104', bDeviceClass: '09', busnum: '1', devnum: '2' }),
          ...usb(GADGET, {
            idVendor: '1d6b',
            idProduct: '0104',
            bDeviceClass: '00',
            serial: '0123456789',
            manufacturer: 'KNULLI CFW',
            product: 'GameKiddy_GKD_Pixel2',
            busnum: '1',
            devnum: '7',
          }),
        },
        {
          '/sys/bus/usb/devices/usb1': USB,
          '/sys/bus/usb/devices/1-3': HUB,
          '/sys/bus/usb/devices/1-3.2': GADGET,
        },
      ),
    );
    expect(found).toEqual([
      {
        kind: 'usb',
        match: { vendor: '1d6b', product: '0104', serial: '0123456789', path: '1-3.2' },
        name: 'KNULLI CFW GameKiddy_GKD_Pixel2',
        dev_path: '/dev/bus/usb/001/007',
      },
    ]);
  });

  it('an empty or unreadable /sys finds nothing', async () => {
    expect(await discoverDevices(fakeFs({}, {}))).toEqual([]);
  });

  it('runs on this machine without throwing', async () => {
    const found = await discoverDevices();
    expect(Array.isArray(found)).toBe(true);
    // Root hubs are 1d6b:0001-0003; other 1d6b devices are gadgets and may be plugged in here.
    for (const d of found) expect(`${d.match.vendor}:${d.match.product}`).not.toMatch(/^1d6b:000[123]$/);
  });
});

describe('GPU facts (task VM-189)', () => {
  const NV = '/sys/devices/pci0000:00/0000:01:00.0';
  const AMD = '/sys/devices/pci0000:00/0000:03:00.0';
  const INTEL = '/sys/devices/pci0000:00/0000:00:02.0';
  const gpuFiles = (extra: Record<string, string> = {}) => ({
    [`${NV}/vendor`]: '0x10de',
    [`${NV}/device`]: '0x2786',
    [`${NV}/drm/renderD128/dev`]: '226:128',
    '/sys/bus/pci/drivers/nvidia/bind': '',
    [`${AMD}/vendor`]: '0x1002',
    [`${AMD}/device`]: '0x744c',
    [`${AMD}/mem_info_vram_total`]: String(24 * 1024 * 1024 * 1024),
    [`${AMD}/drm/renderD129/dev`]: '226:129',
    '/sys/bus/pci/drivers/amdgpu/bind': '',
    [`${INTEL}/vendor`]: '0x8086',
    [`${INTEL}/device`]: '0x56a0',
    [`${INTEL}/drm/renderD130/dev`]: '226:130',
    '/sys/bus/pci/drivers/i915/bind': '',
    ...extra,
  });
  const gpuLinks = {
    '/sys/class/drm/renderD128': `${NV}/drm/renderD128`,
    [`${NV}/drm/renderD128/device`]: NV,
    [`${NV}/driver`]: '/sys/bus/pci/drivers/nvidia',
    '/sys/class/drm/renderD129': `${AMD}/drm/renderD129`,
    [`${AMD}/drm/renderD129/device`]: AMD,
    [`${AMD}/driver`]: '/sys/bus/pci/drivers/amdgpu',
    '/sys/class/drm/renderD130': `${INTEL}/drm/renderD130`,
    [`${INTEL}/drm/renderD130/device`]: INTEL,
    [`${INTEL}/driver`]: '/sys/bus/pci/drivers/i915',
  };
  const SMI = '0, NVIDIA GeForce RTX 4060 Ti, 16380, 550.54.14, 00000000:01:00.0\n';
  const probe = (smi: string | null, runtimes: string[] | null): GpuProbe & { calls: string[] } => {
    const calls: string[] = [];
    return {
      calls,
      run: (cmd) => (calls.push(cmd), Promise.resolve(cmd === 'nvidia-smi' ? smi : null)),
      dockerRuntimes: () => (calls.push('docker'), Promise.resolve(runtimes)),
    };
  };
  const gpus = async (files: Record<string, string>, p?: GpuProbe) =>
    (await discoverDevices(fakeFs(files, gpuLinks), '/sys', p)).filter((d) => d.kind === 'gpu').map((d) => d.gpu);

  it('parses nvidia-smi CSV', () => {
    expect(parseNvidiaSmi(`${SMI}1, Tesla T4, [N/A], [N/A], 0000:02:00.0\ngarbage`)).toEqual([
      { index: 0, name: 'NVIDIA GeForce RTX 4060 Ti', vram_mb: 16380, driver: '550.54.14', bus: '01:00.0' },
      { index: 1, name: 'Tesla T4', vram_mb: null, driver: null, bus: '02:00.0' },
    ]);
  });

  it('NVIDIA with driver and toolkit, AMD with VRAM from sysfs and /dev/kfd, Intel: all usable', async () => {
    const p = probe(SMI, ['io.containerd.runc.v2', 'nvidia', 'runc']);
    expect(
      await gpus(gpuFiles({ '/sys/module/nvidia/version': '550.54.14', '/sys/class/kfd/kfd/dev': '235:0' }), p),
    ).toEqual([
      {
        vendor: 'nvidia',
        model: 'NVIDIA GeForce RTX 4060 Ti',
        vram_mb: 16380,
        driver: 'nvidia 550.54.14',
        index: 0,
        unavailable: null,
      },
      { vendor: 'amd', model: 'AMD 0x744c (amdgpu)', vram_mb: 24576, driver: 'amdgpu', index: 0, unavailable: null },
      { vendor: 'intel', model: 'Intel 0x56a0 (i915)', vram_mb: null, driver: 'i915', index: null, unavailable: null },
    ]);
  });

  it('unavailable reasons: no NVIDIA driver, no container toolkit, no /dev/kfd', async () => {
    // Kernel module loaded but Docker has no nvidia runtime.
    const [nv1, amd] = await gpus(gpuFiles({ '/sys/module/nvidia/version': '550.54.14' }), probe(SMI, ['runc']));
    expect(nv1!.unavailable).toBe('Docker has no nvidia runtime: install nvidia-container-toolkit');
    expect(amd!.unavailable).toBe('no /dev/kfd: the ROCm kernel driver (amdkfd) is not loaded');
    // No module and no nvidia-smi (nouveau or nothing).
    const [nv2] = await gpus(gpuFiles(), probe(null, ['runc', 'nvidia']));
    expect(nv2!.unavailable).toMatch(/^the NVIDIA kernel driver is not loaded/);
    // A containerised node without nvidia-smi: the module in sysfs is enough, the model stays the PCI name.
    const [nv3] = await gpus(gpuFiles({ '/sys/module/nvidia/version': '550.54.14' }), probe(null, ['nvidia']));
    expect(nv3).toMatchObject({ model: 'NVIDIA 0x2786 (nvidia)', driver: 'nvidia 550.54.14', unavailable: null });
  });

  it('vendor tools run only when an NVIDIA GPU is present; the host probe caches them', async () => {
    const p = probe(SMI, ['nvidia']);
    const noNvidia = Object.fromEntries(
      Object.entries(gpuLinks).filter(([k]) => !k.includes('renderD128') && !k.startsWith(NV)),
    );
    await discoverDevices(fakeFs(gpuFiles(), noNvidia), '/sys', p);
    expect(p.calls).toEqual([]);
    let t = 0;
    let asked = 0;
    const host = hostGpuProbe(
      () => (asked++, Promise.resolve(['runc'])),
      1000,
      () => t,
    );
    await host.dockerRuntimes();
    await host.dockerRuntimes();
    t = 1500;
    expect(await host.dockerRuntimes()).toEqual(['runc']);
    expect(asked).toBe(2);
  });
});
