/**
 * macOS facts of a Mac node (task VM-2167): the macOS version and the Xcode tools — `xcodebuild -version`, whether
 * `xcrun` works, the SDKs and how many simulators are available — so the owner sees what a Mac node can build and
 * placement can target it (`os=darwin`, `xcode=<version>` labels). Asked at most every 10 minutes: `simctl` wakes
 * the CoreSimulator service.
 */
import type { NodeMacos } from '@vibem/shared';

export type MacExec = (cmd: string, args: string[], timeoutMs: number) => Promise<string>;

/** `Xcode 16.2\nBuild version 16C5032a` → `16.2`, `16C5032a`. */
export function parseXcodeVersion(out: string): { version: string | null; build: string | null } {
  return {
    version: /^Xcode\s+(\S+)/m.exec(out)?.[1] ?? null,
    build: /^Build version\s+(\S+)/m.exec(out)?.[1] ?? null,
  };
}

/** The `-sdk <name>` entries of `xcodebuild -showsdks`. */
export function parseSdks(out: string): string[] {
  return [...new Set([...out.matchAll(/-sdk\s+(\S+)/g)].map((m) => m[1]!))].slice(0, 50);
}

/** Devices of `xcrun simctl list devices available` (lines with a UDID and a state). */
export function countSimulators(out: string): number {
  return out.split('\n').filter((l) => /\([0-9A-F-]{36}\)\s+\((Booted|Shutdown|Shutting Down|Booting)\)/i.test(l))
    .length;
}

export async function probeMacos(exec: MacExec): Promise<NodeMacos> {
  const run = (cmd: string, args: string[], timeoutMs = 10_000) => exec(cmd, args, timeoutMs).catch(() => null);
  const [version, xcode, xcrun] = await Promise.all([
    run('sw_vers', ['-productVersion']),
    run('xcodebuild', ['-version']),
    run('xcrun', ['--version']),
  ]);
  const x = parseXcodeVersion(xcode ?? '');
  // SDKs and simulators only with Xcode itself (the Command Line Tools have neither).
  const [sdks, sims] = x.version
    ? await Promise.all([
        run('xcodebuild', ['-showsdks']),
        run('xcrun', ['simctl', 'list', 'devices', 'available'], 30_000),
      ])
    : [null, null];
  return {
    version: version?.trim() || null,
    xcode: x.version,
    xcode_build: x.build,
    xcrun: xcrun !== null,
    sdks: parseSdks(sdks ?? ''),
    simulators: sims === null ? null : countSimulators(sims),
  };
}

export const MACOS_EVERY_MS = 10 * 60_000;

/** {@link probeMacos} at most every `everyMs`; the first call waits for the probe, later ones get the last result. */
export function cachedMacos(
  exec: MacExec,
  opts: { everyMs?: number; now?: () => number } = {},
): () => Promise<NodeMacos | null> {
  let last: NodeMacos | null = null;
  let at = -Infinity;
  let inflight: Promise<void> | undefined;
  const now = opts.now ?? Date.now;
  return async () => {
    if (now() - at >= (opts.everyMs ?? MACOS_EVERY_MS)) {
      at = now();
      const running = (inflight ??= probeMacos(exec)
        .then((m) => void (last = m))
        .catch(() => undefined)
        .finally(() => (inflight = undefined)));
      if (!last) await running;
    }
    return last;
  };
}
