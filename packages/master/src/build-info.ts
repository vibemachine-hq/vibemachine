/**
 * The master's build stamp (task 371): `dist/build-info.json`, written by `scripts/build-info.mjs` at `pnpm build` (in
 * images from the `VIBEM_BUILD_*` build args). Absent when running from sources (tests, `tsx`): version from the
 * constants, the rest null. `VIBEM_IMAGE` (set by compose to the image tag) names the image.
 *
 * A release image is the main build of the tagged commit under its `vX.Y.Z` tag, not rebuilt (VM-1589): its stamp
 * names the nightly it was published as (`X.Y.Z-nightly.YYYYMMDD`). When `VIBEM_IMAGE` names the tag `vX.Y.Z` of that
 * nightly's version (the same `X.Y.Z`), the master reports the release: version `X.Y.Z`, `release` true.
 */
import { readFileSync } from 'node:fs';
import { imageTag, VERSION } from '@vibem/shared';

export interface BuildInfo {
  version: string;
  commit: string | null;
  dirty: boolean | null;
  built_at: string | null;
  image: string | null;
  /** The commit is tagged `v<version>` (a stable release, VM-438); null = unknown. */
  release?: boolean | null;
}

const RELEASE_TAG = /^v(\d+\.\d+\.\d+)(-rc\.\d+)?$/;
const NIGHTLY_STAMP = /^(\d+\.\d+\.\d+)-nightly\.\d{8}(?:\.[1-9]\d*)?$/;

/**
 * The release a nightly stamp runs as (VM-1589): `vX.Y.Z` or `vX.Y.Z-rc.N` of `image` when the stamp is the nightly
 * `X.Y.Z-nightly.YYYYMMDD[.N]` of the same `X.Y.Z`; else null (any other stamp, tag or a local image).
 */
export function releaseOfImage(version: string, image: string | null): string | null {
  const tag = RELEASE_TAG.exec(imageTag(image) ?? '');
  const nightly = NIGHTLY_STAMP.exec(version);
  return tag && nightly && tag[1] === nightly[1] ? `${tag[1]}${tag[2] ?? ''}` : null;
}

export function loadBuildInfo(
  env: Record<string, string | undefined> = process.env,
  file: URL = new URL('./build-info.json', import.meta.url),
): BuildInfo {
  let raw: Partial<Record<keyof BuildInfo, unknown>> = {};
  try {
    raw = JSON.parse(readFileSync(file, 'utf8')) as typeof raw;
  } catch {
    // Not built (sources) or unreadable: the defaults below.
  }
  const str = (v: unknown) => (typeof v === 'string' && v.length > 0 && v.length <= 200 ? v : null);
  const version = str(raw.version) ?? VERSION;
  const image = str(env.VIBEM_IMAGE?.trim());
  const release = releaseOfImage(version, image);
  return {
    version: release ?? version,
    commit: str(raw.commit),
    dirty: typeof raw.dirty === 'boolean' ? raw.dirty : null,
    built_at: str(raw.built_at),
    image,
    release: release ? true : typeof raw.release === 'boolean' ? raw.release : null,
  };
}
