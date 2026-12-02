/**
 * Pending OS updates of the node's host (task VM-37, SPEC §17.36 "re-check & update"; owner decision: check and report
 * only, no standing root on nodes). A read-only shell script asks the host's package manager what is upgradable —
 * `apt list --upgradable` from the host's own package lists (no `apt update`: that needs root; Debian's daily apt timer
 * keeps them fresh), `dnf -C check-update`, `apk version -l '<'` — and whether Debian wants a reboot. A node on the host
 * runs it directly; a containerised node runs it in a throwaway, network-less, memory-capped run-image container with
 * the host's `/` mounted read-only at `/host` (apt only: the run image is Debian). At most every
 * {@link UPDATE_CHECK_INTERVAL_MS}; the result rides in the heartbeat's `system.updates`.
 */
import { execFile } from 'node:child_process';
import type { NodeOsUpdates, Runtime } from '@vibem/shared';

export const UPDATE_CHECK_INTERVAL_MS = 6 * 3600_000;

/** `sh -c UPDATE_SCRIPT sh <root>`: root '' = this machine, '/host' = a read-only mount of the host. */
export const UPDATE_SCRIPT = `R="$1"
if [ -e "$R/var/run/reboot-required" ] || [ -e "$R/run/reboot-required" ]; then echo "@reboot yes"
elif [ -d "$R/var/lib/dpkg" ]; then echo "@reboot no"; fi
if [ -d "$R/var/lib/dpkg" ] && command -v apt >/dev/null 2>&1; then
  echo "@manager apt"
  if [ -n "$R" ]; then
    apt -o Dir="$R" -o Dir::State::status="$R/var/lib/dpkg/status" -o Dir::Cache::pkgcache= -o Dir::Cache::srcpkgcache= list --upgradable 2>/dev/null
  else
    apt -o Dir::Cache::pkgcache= -o Dir::Cache::srcpkgcache= list --upgradable 2>/dev/null
  fi
elif [ -x "$R/usr/bin/dnf" ]; then
  echo "@manager dnf"
  if [ -n "$R" ]; then echo "@unsupported dnf hosts are not read from a container"; else dnf -q -C check-update 2>/dev/null; fi
elif [ -x "$R/sbin/apk" ]; then
  echo "@manager apk"
  if [ -n "$R" ]; then echo "@unsupported apk hosts are not read from a container"; else apk version -l '<' 2>/dev/null; fi
fi
true
`;

const MAX_PACKAGES = 200;

/** Parses the script's output into `system.updates`. */
export function parseUpdateOutput(text: string, source: 'host' | 'container', checkedAt: string): NodeOsUpdates {
  let manager: NodeOsUpdates['manager'] = null;
  let reboot: boolean | null = null;
  let error: string | undefined;
  const packages: NodeOsUpdates['packages'] = [];
  let security = 0;
  let count = 0;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('@reboot ')) {
      reboot = line.endsWith('yes');
      continue;
    }
    if (line.startsWith('@manager ')) {
      const m = line.slice(9);
      manager = m === 'apt' || m === 'dnf' || m === 'apk' ? m : null;
      continue;
    }
    if (line.startsWith('@unsupported ')) {
      error = line.slice(13).slice(0, 500);
      continue;
    }
    let pkg: { name: string; from: string | null; to: string; security: boolean } | null = null;
    if (manager === 'apt') {
      // bash/bookworm-security 5.2.15-2+b8 arm64 [upgradable from: 5.2.15-2+b7]
      const m = /^([^/\s]+)\/(\S+)\s+(\S+)\s+\S+(?:\s+\[upgradable from: ([^\]]+)\])?/.exec(line);
      if (m) pkg = { name: m[1]!, from: m[4] ?? null, to: m[3]!, security: /-security\b/.test(m[2]!) };
    } else if (manager === 'dnf') {
      // kernel.x86_64   6.11.4-301.fc41   updates
      const m = /^(\S+)\.\S+\s+(\S+)\s+\S+$/.exec(line);
      if (m && !line.startsWith('Obsoleting')) pkg = { name: m[1]!, from: null, to: m[2]!, security: false };
    } else if (manager === 'apk') {
      // busybox-1.36.1-r28 < 1.36.1-r29
      const m = /^(.+)-([^-]+-r\d+)\s+<\s+(\S+)$/.exec(line);
      if (m) pkg = { name: m[1]!, from: m[2]!, to: m[3]!, security: false };
    }
    if (!pkg) continue;
    count++;
    if (pkg.security) security++;
    if (packages.length < MAX_PACKAGES) packages.push({ name: pkg.name, from: pkg.from, to: pkg.to });
  }
  return {
    checked_at: checkedAt,
    manager,
    source,
    count,
    security,
    packages,
    reboot_required: reboot,
    ...(error ? { error } : {}),
  };
}

export interface UpdateCheckerOptions {
  /** Runs the script on the host (`sh -c script sh ''`) and resolves with its stdout. */
  onHost?: (script: string) => Promise<string>;
  /** Runs the script in a throwaway container with the host's `/` read-only at `/host`. */
  inContainer?: (script: string) => Promise<string>;
  /** The node runs inside a container (then only `inContainer` can see the host). */
  containerised: boolean;
  now?: () => number;
  log?: (msg: string) => void;
}

/** Checks at most every 6 h; `current()` returns the last result (null before the first check finished). */
export class UpdateChecker {
  private last: NodeOsUpdates | null = null;
  private lastAt = -Infinity;
  private running: Promise<void> | null = null;

  constructor(private readonly opts: UpdateCheckerOptions) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /** The last result; starts a new check in the background when the last one is due. */
  current(): NodeOsUpdates | null {
    if (!this.running && this.now() - this.lastAt >= UPDATE_CHECK_INTERVAL_MS) {
      this.lastAt = this.now();
      this.running = this.check().finally(() => (this.running = null));
    }
    return this.last;
  }

  /** Runs a check now (tests await it). */
  async check(): Promise<void> {
    const at = new Date(this.now()).toISOString();
    const runner = this.opts.containerised ? this.opts.inContainer : this.opts.onHost;
    const source = this.opts.containerised ? 'container' : 'host';
    if (!runner) {
      this.last = unavailable(at, 'the node runs in a container without Docker access to read the host');
      return;
    }
    try {
      this.last = parseUpdateOutput(await runner(UPDATE_SCRIPT), source, at);
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      this.opts.log?.(`update check failed: ${msg}`);
      this.last = unavailable(at, `the check failed: ${msg}`);
    }
  }
}

function unavailable(at: string, error: string): NodeOsUpdates {
  return {
    checked_at: at,
    manager: null,
    source: 'unavailable',
    count: 0,
    security: 0,
    packages: [],
    reboot_required: null,
    error,
  };
}

/**
 * The container runner (containerised nodes): a throwaway run-image container, network-less, 128 MB, the host's `/`
 * read-only at `/host`, as the image's non-root user (package lists and the dpkg status are world-readable).
 */
export function containerUpdateRunner(
  runtime: Pick<Runtime, 'start'>,
  /** The run image, or how to get the current one (task VM-314: the image runs last resolved). */
  image: string | (() => string),
  timeoutMs = 120_000,
): (script: string) => Promise<string> {
  return async (script) => {
    const ref = typeof image === 'function' ? image() : image;
    const handle = await runtime
      .start({
        runId: `updates-${Date.now().toString(36)}`,
        image: ref,
        argv: ['sh', '-c', script, 'sh', '/host'],
        env: {},
        cwd: '/',
        mounts: [{ source: '/', target: '/host', readonly: true }],
        limits: { memoryMb: 128, cpus: 0.5, pids: 64 },
        labels: { 'vibem.kind': 'job' },
        network: 'none',
      })
      .catch((err: Error) => {
        // A fresh node has no run image of its own (VM-314): the first run pulls the master's, the check then uses it.
        if (/no such image/i.test(err.message)) {
          throw new Error(`the run image ${ref} is not on this node yet (the first run pulls the master's)`, {
            cause: err,
          });
        }
        throw err;
      });
    const timer = setTimeout(() => void handle.stop(0).catch(() => undefined), timeoutMs);
    try {
      const lines: string[] = [];
      for await (const l of handle.output()) lines.push(l);
      const exit = await handle.wait();
      if (exit.killed) throw new Error(`the check took longer than ${Math.round(timeoutMs / 1000)} s`);
      return lines.join('\n');
    } finally {
      clearTimeout(timer);
    }
  };
}

/** The host runner (a node on the host): `sh -c script sh ''`. */
export function hostUpdateRunner(timeoutMs = 120_000): (script: string) => Promise<string> {
  return (script) =>
    new Promise((resolve, reject) =>
      execFile('sh', ['-c', script, 'sh', ''], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) =>
        err && !stdout ? reject(err) : resolve(stdout),
      ),
    );
}
