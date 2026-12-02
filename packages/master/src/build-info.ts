/**
 * The master's build stamp (task 371): `dist/build-info.json`, written by `scripts/build-info.mjs` at `pnpm build` (in
 * images from the `VIBEM_BUILD_*` build args). Absent when running from sources (tests, `tsx`): version from the
 * constants, the rest null. `VIBEM_IMAGE` (set by compose to the image tag) names the image.
 */
import { readFileSync } from 'node:fs';
import { VERSION } from '@vibem/shared';

export interface BuildInfo {
  version: string;
  commit: string | null;
  dirty: boolean | null;
  built_at: string | null;
  image: string | null;
  /** The commit is tagged `v<version>` (a stable release, VM-438); null = unknown. */
  release?: boolean | null;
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
  return {
    version: str(raw.version) ?? VERSION,
    commit: str(raw.commit),
    dirty: typeof raw.dirty === 'boolean' ? raw.dirty : null,
    built_at: str(raw.built_at),
    image: str(env.VIBEM_IMAGE?.trim()),
    release: typeof raw.release === 'boolean' ? raw.release : null,
  };
}
