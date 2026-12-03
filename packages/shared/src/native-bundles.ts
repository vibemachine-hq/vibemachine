/**
 * Native release bundles a master serves (SPEC §3.4, task VM-590): `vibemachine-<version>-linux-<arch>.tar.gz` with a
 * `.sha256` next to it in the master's bundle directory (`VIBEM_NATIVE_BUNDLE_DIR`, default `<data dir>/bundles`).
 * The master lists them (`GET /native-bundles`); `vibem self-update` without `--to` picks one — on a master machine from
 * the directory itself, on a node through the API.
 *
 * Zod-free and without `node:fs` (the directory is read through `BundleDirReader`): exported from
 * `@vibem/shared/light` for the CLI.
 */

export interface NativeBundleInfo {
  /** The file name (`vibemachine-<version>-linux-<arch>.tar.gz`). */
  file: string;
  version: string;
  arch: string;
  /** From the `.sha256` beside it (bundles without a valid one are not listed). */
  sha256: string;
  bytes: number;
  /** The file's mtime (ISO). */
  modified_at: string;
}

/** What a bundle directory scan needs. */
export interface BundleDirReader {
  /** Entry names; [] when the directory does not exist. */
  list(dir: string): Promise<string[]>;
  /** Size and mtime (ms) of a regular file; null when it is missing or not a file. */
  stat(path: string): Promise<{ bytes: number; mtimeMs: number } | null>;
  /** File text; null when it is missing. */
  readText(path: string): Promise<string | null>;
}

/** Versions as install.sh and native-bundle.sh accept them. */
export const NATIVE_BUNDLE_VERSION_RE = /^[A-Za-z0-9.+_-]{1,100}$/;
const NAME_RE = /^vibemachine-([A-Za-z0-9.+_-]{1,100})-linux-([a-z0-9_]{1,20})\.tar\.gz$/;

/** Version and arch of a bundle file name; null when it is not one. */
export function parseNativeBundleName(file: string): { version: string; arch: string } | null {
  const m = NAME_RE.exec(file);
  return m ? { version: m[1]!, arch: m[2]! } : null;
}

export function nativeBundleName(version: string, arch: string): string {
  return `vibemachine-${version}-linux-${arch}.tar.gz`;
}

/** The first word of a `sha256sum` line, lower case; null unless it is 64 hex digits. */
export function parseSha256Line(text: string): string | null {
  const w = text.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  return /^[0-9a-f]{64}$/.test(w) ? w : null;
}

/**
 * Orders versions like semver: the part before `+` (build metadata, the commit) by its numeric dot parts, a
 * pre-release (`1.0.0-rc1`) before its release, then pre-release identifiers. Equal → 0 (the build part is ignored).
 */
export function compareBundleVersions(a: string, b: string): number {
  const split = (v: string) => {
    const core = v.split('+')[0]!;
    const dash = core.indexOf('-');
    return { main: (dash < 0 ? core : core.slice(0, dash)).split('.'), pre: dash < 0 ? null : core.slice(dash + 1) };
  };
  const cmpId = (x: string, y: string) => {
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) return Number(x) - Number(y);
    if (nx !== ny) return nx ? -1 : 1;
    return x < y ? -1 : x > y ? 1 : 0;
  };
  const va = split(a);
  const vb = split(b);
  for (let i = 0; i < Math.max(va.main.length, vb.main.length); i++) {
    const d = cmpId(va.main[i] ?? '0', vb.main[i] ?? '0');
    if (d !== 0) return Math.sign(d);
  }
  if (va.pre === null || vb.pre === null) return va.pre === vb.pre ? 0 : va.pre === null ? 1 : -1;
  const pa = va.pre.split('.');
  const pb = vb.pre.split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (pa[i] === undefined) return -1;
    if (pb[i] === undefined) return 1;
    const d = cmpId(pa[i]!, pb[i]!);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}

/** Newest first: version (see above), then the newer file. */
export function sortNativeBundles<T extends Pick<NativeBundleInfo, 'version' | 'modified_at'>>(items: T[]): T[] {
  return [...items].sort(
    (x, y) => compareBundleVersions(y.version, x.version) || Date.parse(y.modified_at) - Date.parse(x.modified_at),
  );
}

/** The bundles of a directory with a valid `.sha256` beside them, newest first. */
export async function scanNativeBundles(dir: string, fs: BundleDirReader): Promise<NativeBundleInfo[]> {
  const out: NativeBundleInfo[] = [];
  for (const file of await fs.list(dir)) {
    const name = parseNativeBundleName(file);
    if (!name) continue;
    const st = await fs.stat(`${dir}/${file}`);
    if (!st) continue;
    const sha256 = parseSha256Line((await fs.readText(`${dir}/${file}.sha256`)) ?? '');
    if (!sha256) continue;
    out.push({ file, ...name, sha256, bytes: st.bytes, modified_at: new Date(st.mtimeMs).toISOString() });
  }
  return sortNativeBundles(out);
}

export type NativeBundlePick<T> = { bundle: T; why: string } | { bundle: null; why: string };

/**
 * Which bundle self-update installs: `version` when given (exact); else `prefer` (the master's own build, for nodes)
 * when there is a bundle of it; else the newest. Only bundles of `arch`.
 */
export function pickNativeBundle<T extends Pick<NativeBundleInfo, 'version' | 'arch' | 'modified_at'>>(
  items: readonly T[],
  want: { arch: string; version?: string | undefined; prefer?: string | null | undefined },
): NativeBundlePick<T> {
  const mine = sortNativeBundles(items.filter((b) => b.arch === want.arch));
  const have = () =>
    mine.length ? `; it has ${mine.map((b) => b.version).join(', ')}` : `; it has none for linux/${want.arch}`;
  if (want.version !== undefined) {
    const b = mine.find((x) => x.version === want.version);
    return b
      ? { bundle: b, why: `version ${b.version} as asked` }
      : { bundle: null, why: `no bundle of version ${want.version} for linux/${want.arch}${have()}` };
  }
  if (want.prefer) {
    const b = mine.find((x) => x.version === want.prefer);
    if (b) return { bundle: b, why: `the master's own build ${b.version}` };
  }
  const newest = mine[0];
  if (!newest) return { bundle: null, why: `no bundle for linux/${want.arch}` };
  return {
    bundle: newest,
    why: want.prefer ? `the newest (none of the master's build ${want.prefer})` : 'the newest',
  };
}
