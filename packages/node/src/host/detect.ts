/**
 * Whether this node offers the `host` runtime (SPEC §3.4, tasks 467, 468). `VIBEM_HOST_RUNTIME`: `auto` (default: when
 * the node runs as root on a systemd host — not inside a container), `on` (root required), `sudo` (a node that is not
 * root uses `sudo -n`, development), `off`.
 *
 * Run user (task 468): a root node runs host sessions as `VIBEM_HOST_RUN_USER` (default the dedicated `vibem` user,
 * `root` when the owner chooses) — never as the node host's login user, whose home the run could read otherwise. The
 * user must exist (`useradd --system --create-home vibem`); without it the runtime stays off and says why. A node that
 * is not root (`sudo`) runs them as itself, like its container runs.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';

export type HostRuntimeMode =
  | { enabled: false; why: string }
  /** `user`: `uid:gid` of the run user (absent: the session dir's owner, i.e. the node's own user). */
  | { enabled: true; sudo: boolean; user?: string };

export interface HostProbe {
  uid: () => number;
  systemd: () => boolean;
  /** `uid:gid` of a user name, null when it does not exist. */
  lookup: (name: string) => string | null;
}

const realProbe: HostProbe = {
  uid: () => (typeof process.getuid === 'function' ? process.getuid() : -1),
  systemd: () => existsSync('/run/systemd/system') && existsSync('/usr/bin/systemd-run'),
  lookup: (name) => {
    try {
      const uid = execFileSync('id', ['-u', name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      const gid = execFileSync('id', ['-g', name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      return /^\d+$/.test(uid) && /^\d+$/.test(gid) ? `${uid}:${gid}` : null;
    } catch {
      return null;
    }
  },
};

export const DEFAULT_HOST_RUN_USER = 'vibem';

export function hostRuntimeMode(
  env: Readonly<Record<string, string | undefined>>,
  probe: HostProbe = realProbe,
): HostRuntimeMode {
  const want = (env.VIBEM_HOST_RUNTIME ?? 'auto').trim().toLowerCase() || 'auto';
  if (want === 'off') return { enabled: false, why: 'VIBEM_HOST_RUNTIME=off' };
  if (!probe.systemd()) return { enabled: false, why: 'no systemd (systemd-run) on this host' };
  const root = probe.uid() === 0;
  if (!root) {
    if (want === 'sudo') return { enabled: true, sudo: true };
    return { enabled: false, why: 'the node does not run as root (VIBEM_HOST_RUNTIME=sudo for development)' };
  }
  const name = env.VIBEM_HOST_RUN_USER?.trim() || DEFAULT_HOST_RUN_USER;
  const user = name === 'root' ? '0:0' : probe.lookup(name);
  if (!user) {
    return {
      enabled: false,
      why:
        `the host run user ${name} does not exist (create it: useradd --system --create-home ${name}, or set ` +
        'VIBEM_HOST_RUN_USER)',
    };
  }
  return { enabled: true, sudo: false, user };
}

/** One line for the node's system facts (task VM-133): `root (runs as 1001:1001)`, `sudo`, `off: <why>`. */
export function describeHostRuntimeMode(mode: HostRuntimeMode): string {
  if (!mode.enabled) return `off: ${mode.why}`;
  return mode.sudo ? 'sudo' : `root${mode.user ? ` (runs as ${mode.user})` : ''}`;
}
