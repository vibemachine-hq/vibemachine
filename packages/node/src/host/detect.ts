/**
 * Whether this node offers the `host` runtime (SPEC §3.4, task 467). `VIBEM_HOST_RUNTIME`: `auto` (default: when the
 * node runs as root on a systemd host — not inside a container), `on` (root required), `sudo` (a node that is not
 * root uses `sudo -n`, development), `off`.
 */
import { existsSync } from 'node:fs';

export type HostRuntimeMode = { enabled: false; why: string } | { enabled: true; sudo: boolean };

export function hostRuntimeMode(
  env: Readonly<Record<string, string | undefined>>,
  probe: { uid: () => number; systemd: () => boolean } = {
    uid: () => (typeof process.getuid === 'function' ? process.getuid() : -1),
    systemd: () => existsSync('/run/systemd/system') && existsSync('/usr/bin/systemd-run'),
  },
): HostRuntimeMode {
  const want = (env.VIBEM_HOST_RUNTIME ?? 'auto').trim().toLowerCase() || 'auto';
  if (want === 'off') return { enabled: false, why: 'VIBEM_HOST_RUNTIME=off' };
  if (!probe.systemd()) return { enabled: false, why: 'no systemd (systemd-run) on this host' };
  if (want === 'sudo') return { enabled: true, sudo: probe.uid() !== 0 };
  if (probe.uid() !== 0) {
    return { enabled: false, why: 'the node does not run as root (VIBEM_HOST_RUNTIME=sudo for development)' };
  }
  return { enabled: true, sudo: false };
}
