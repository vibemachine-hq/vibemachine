import type { DeviceKind, DeviceMatch } from '@vibem/shared';

/** The identity of a device on its node. */
export function deviceKey(kind: DeviceKind, m: DeviceMatch): string {
  return [kind, m.vendor ?? '', m.product ?? '', m.serial ? `s:${m.serial}` : `p:${m.path ?? ''}`].join('|');
}
