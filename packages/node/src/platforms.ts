/**
 * The container platforms a node runs (task VM-509): its native one plus the foreign ones the host emulates through
 * QEMU user binfmt (`qemu-user-binfmt`, `qemu-user-static`, `qemu-openrc`; docs/INSTALL-NODE.md). Reported in the
 * heartbeat's system facts (`system.platforms`), shown on the node page, in `vibem node show` and in the run context,
 * so a run knows whether `docker run --platform linux/amd64 …` works on its node instead of guessing.
 *
 * Where the answer comes from, in order:
 * 1. the node's own `/proc/sys/fs/binfmt_misc` (a node on the host; `VIBEM_BINFMT_DIR` overrides the path);
 * 2. a read-only host inspection container (task VM-136: the host's `/` at `/host`) for a node in a container, whose
 *    own `/proc` has no binfmt_misc mounted;
 * 3. otherwise unknown, with why.
 *
 * Only entries with the `F` (fix binary) flag count: the kernel opens their interpreter at registration, so it also
 * works inside containers, which do not have the host's `/usr/bin/qemu-*`. The node never registers binfmt itself
 * (CLAUDE.md rule 4: production, run and node images stay native; emulation is for test containers only).
 */
import { readdir, readFile } from 'node:fs/promises';
import { arch } from 'node:os';
import { join } from 'node:path';
import type { NodePlatforms, ProbeCommand, ProbeExecResult } from '@vibem/shared';
import { HOST_ROOT } from './host-inspect.js';
import { dockerArch } from './image-build.js';

/** Where the kernel shows binfmt_misc entries. */
export const BINFMT_DIR = '/proc/sys/fs/binfmt_misc';
/** How long a platform answer is kept (binfmt changes only when the owner installs or removes QEMU). */
export const PLATFORMS_EVERY_MS = 10 * 60_000;

/** QEMU's CPU names (binfmt entry `qemu-<cpu>`) → Docker platforms. */
export const QEMU_PLATFORMS: Readonly<Record<string, string>> = {
  x86_64: 'linux/amd64',
  aarch64: 'linux/arm64',
  arm: 'linux/arm/v7',
  i386: 'linux/386',
  riscv64: 'linux/riscv64',
  ppc64le: 'linux/ppc64le',
  s390x: 'linux/s390x',
  mips64el: 'linux/mips64le',
  loongarch64: 'linux/loong64',
};

/** The node's own platform, `linux/<docker arch>`. */
export function nativePlatform(nodeArch: string = arch()): string {
  const a = dockerArch(nodeArch);
  return a === 'arm' ? 'linux/arm/v7' : a === 'ia32' ? 'linux/386' : `linux/${a}`;
}

export interface BinfmtEntry {
  name: string;
  /** The entry file: `enabled`, `interpreter …`, `flags: …`, … */
  text: string;
}

/** The QEMU CPU of an entry: from its name (`qemu-x86_64`) or its interpreter (`qemu-x86_64-static`, `x86_64-binfmt-P`). */
function qemuCpu(entry: BinfmtEntry): string | null {
  const byName = /^qemu-([a-z0-9_]+)$/.exec(entry.name)?.[1];
  if (byName) return byName;
  const interp = /^interpreter\s+(\S+)/m.exec(entry.text)?.[1]?.split('/').pop() ?? '';
  return /^qemu-([a-z0-9_]+?)(?:-static)?$/.exec(interp)?.[1] ?? /^([a-z0-9_]+)-binfmt-P$/.exec(interp)?.[1] ?? null;
}

/**
 * Emulated platforms from the binfmt_misc `status` and entries: enabled QEMU entries with the `F` flag for a platform
 * other than the native one. `note` names what is off (binfmt disabled, entries without `F`) or that none is there.
 */
export function platformsFromBinfmt(
  status: string | null,
  entries: readonly BinfmtEntry[],
  native: string,
): { emulated: string[]; note: string | null } {
  if (status !== null && status.trim() !== 'enabled') {
    return { emulated: [], note: 'binfmt_misc is disabled on the host (/proc/sys/fs/binfmt_misc/status)' };
  }
  const emulated = new Set<string>();
  const noFix: string[] = [];
  for (const entry of entries) {
    const cpu = qemuCpu(entry);
    const platform = cpu ? QEMU_PLATFORMS[cpu] : undefined;
    if (!platform || platform === native) continue;
    if (entry.text.split('\n')[0]?.trim() !== 'enabled') continue;
    const flags = /^flags:\s*(\S*)/m.exec(entry.text)?.[1] ?? '';
    if (flags.includes('F')) emulated.add(platform);
    else noFix.push(entry.name);
  }
  const list = [...emulated].sort();
  const notes: string[] = [];
  if (noFix.length) {
    notes.push(
      `${noFix.join(', ')} registered without the F flag: not usable in containers (install qemu-user-static or qemu-user-binfmt)`,
    );
  }
  if (!list.length && !noFix.length) notes.push('no QEMU binfmt entries: foreign-architecture containers do not run');
  return { emulated: list, note: notes.length ? notes.join('; ').slice(0, 500) : null };
}

/** Reads `status` and the entries of a binfmt_misc directory; null when it is not mounted (no `status`). */
export async function readBinfmtDir(dir: string): Promise<{ status: string; entries: BinfmtEntry[] } | null> {
  const status = await readFile(join(dir, 'status'), 'utf8').catch(() => null);
  if (status === null) return null;
  const names = await readdir(dir).catch(() => [] as string[]);
  const entries: BinfmtEntry[] = [];
  for (const name of names.sort()) {
    if (name === 'status' || name === 'register') continue;
    const text = await readFile(join(dir, name), 'utf8').catch(() => null);
    if (text !== null) entries.push({ name, text });
  }
  return { status, entries };
}

/** The host inspection script: `status <value>`, then per entry `== <name>` and its first lines (or `nobinfmt`). */
export const BINFMT_INSPECT_SCRIPT = [
  `d=${HOST_ROOT}${BINFMT_DIR}`,
  '[ -r "$d/status" ] || { echo nobinfmt; exit 0; }',
  'echo "status $(cat "$d/status")"',
  'for f in "$d"/*; do n=${f##*/}; case "$n" in status|register) continue;; esac; echo "== $n"; head -n 4 "$f" 2>/dev/null; done',
].join('\n');

/** Parses {@link BINFMT_INSPECT_SCRIPT}'s output; null when the host has no binfmt_misc mounted. */
export function parseBinfmtInspect(stdout: string): { status: string; entries: BinfmtEntry[] } | null {
  const lines = stdout.split('\n');
  if (lines.some((l) => l.trim() === 'nobinfmt')) return null;
  let status: string | null = null;
  const entries: BinfmtEntry[] = [];
  for (const line of lines) {
    const s = /^status (.*)$/.exec(line);
    if (s && status === null && !entries.length) {
      status = s[1]!.trim();
      continue;
    }
    const e = /^== (.+)$/.exec(line);
    if (e) entries.push({ name: e[1]!.trim(), text: '' });
    else if (entries.length && line.trim()) entries[entries.length - 1]!.text += `${line}\n`;
  }
  return status === null ? null : { status, entries };
}

export interface PlatformProbeOptions {
  /** The node's binfmt_misc directory (default {@link BINFMT_DIR}; `VIBEM_BINFMT_DIR` for tests). */
  binfmtDir?: string;
  /** A read-only host inspection (task VM-136); absent = only the node's own `/proc` is read. */
  inspectHost?: (msg: { command: ProbeCommand; timeout_s: number }) => Promise<ProbeExecResult>;
  arch?: string;
  now?: () => number;
}

/** Probes once: own binfmt_misc, else the host's through an inspection container, else unknown. */
export async function probePlatforms(opts: PlatformProbeOptions = {}): Promise<NodePlatforms> {
  const native = nativePlatform(opts.arch);
  const checked_at = new Date((opts.now ?? Date.now)()).toISOString();
  const own = await readBinfmtDir(opts.binfmtDir ?? BINFMT_DIR);
  if (own) return { checked_at, native, source: 'binfmt', ...platformsFromBinfmt(own.status, own.entries, native) };
  if (opts.inspectHost) {
    let why: string;
    try {
      const r = await opts.inspectHost({ command: { script: BINFMT_INSPECT_SCRIPT }, timeout_s: 30 });
      if (r.ok) {
        const host = parseBinfmtInspect(r.stdout);
        if (host)
          return {
            checked_at,
            native,
            source: 'host-inspect',
            ...platformsFromBinfmt(host.status, host.entries, native),
          };
        return {
          checked_at,
          native,
          emulated: [],
          source: 'host-inspect',
          note: 'binfmt_misc is not mounted on the host: foreign-architecture containers do not run',
        };
      }
      why = r.error ?? (r.stderr.trim() || `exit ${r.exit_code ?? '?'}`);
    } catch (err) {
      why = err instanceof Error ? err.message : String(err);
    }
    return { checked_at, native, emulated: [], source: 'unknown', note: `host not inspected: ${why}`.slice(0, 500) };
  }
  return {
    checked_at,
    native,
    emulated: [],
    source: 'unknown',
    note: 'binfmt_misc is not visible to the node and no host inspection is available',
  };
}

/**
 * A cached {@link probePlatforms}: the first call probes, later calls answer the last result and re-probe in the
 * background every {@link PLATFORMS_EVERY_MS}. Never throws.
 */
export function cachedPlatforms(
  opts: PlatformProbeOptions & { everyMs?: number } = {},
): () => Promise<NodePlatforms | null> {
  let last: NodePlatforms | null = null;
  let at = -Infinity;
  let inflight: Promise<void> | undefined;
  const now = opts.now ?? Date.now;
  const refresh = () =>
    (inflight ??= probePlatforms(opts)
      .then((p) => void (last = p))
      .catch(() => undefined)
      .finally(() => (inflight = undefined)));
  return async () => {
    if (now() - at >= (opts.everyMs ?? PLATFORMS_EVERY_MS)) {
      at = now();
      const running = refresh();
      if (!last) await running;
    }
    return last;
  };
}
