import type { DeviceKind, DeviceMatch } from '@vibem/shared';

/** The identity of a device on its node: its serial number, and its port when it has none or shares it (VM-3109). */
export function deviceKey(kind: DeviceKind, m: DeviceMatch): string {
  const serial = m.serial ? [`s:${m.serial}`] : [];
  const port = !m.serial || m.serial_shared ? [`p:${m.path ?? ''}`] : [];
  return [kind, m.vendor ?? '', m.product ?? '', ...serial, ...port].join('|');
}

/** What the functions (USB device, disk, serial port) of all devices with one serial number have in common. */
export function serialKey(m: DeviceMatch): string | null {
  return m.serial ? [m.vendor ?? '', m.product ?? '', m.serial].join('|') : null;
}
