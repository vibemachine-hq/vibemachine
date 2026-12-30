/** What the Builds page and the task attachments say about builds (task VM-3140, SPEC §17.47), without React. */
import type { Build, BuildFacts } from '@vibem/shared';

type Named = Pick<Build, 'number' | 'build_version'>;

/** The package's own version, else the build's number. */
export const buildName = (b: Named): string => b.build_version ?? `#${b.number}`;

export interface BuildPackageGroup {
  name: string;
  /** Newest first. */
  builds: Build[];
  /** By the newest build in each. */
  channels: string[];
}

/** Builds per package, the package with the newest build first. */
export function groupPackages(builds: readonly Build[]): BuildPackageGroup[] {
  const groups = new Map<string, Build[]>();
  const newestFirst = [...builds].sort((a, b) => b.created_at.localeCompare(a.created_at) || b.number - a.number);
  for (const b of newestFirst) groups.set(b.package, [...(groups.get(b.package) ?? []), b]);
  return [...groups].map(([name, list]) => ({
    name,
    builds: list.sort((a, b) => b.number - a.number),
    channels: [...new Set(list.map((b) => b.channel))],
  }));
}

/** Builds a package shows before "Show all". */
export const SHOWN_BUILDS = 5;

/** The newest builds, plus the recommended ones and the one a link names wherever they stand. */
export function shownBuilds(builds: readonly Build[], linked: string | null): Build[] {
  return builds.filter((b, i) => i < SHOWN_BUILDS || b.recommended || b.id === linked);
}

/** The build that loses the mark when `b` is recommended in `channel`. */
export function replacedBy(b: Build, channel: string, siblings: readonly Build[]): Build | null {
  return (
    siblings.find((s) => s.id !== b.id && s.package === b.package && s.recommended && s.channel === channel) ?? null
  );
}

/** What the file says about itself, as short parts. */
export function factParts(f: BuildFacts): string[] {
  return [
    f.name,
    f.version_code !== undefined ? `version code ${f.version_code}` : null,
    f.min_sdk !== undefined ? `Android SDK ${f.min_sdk} or newer` : null,
    f.abis?.length ? f.abis.join(', ') : null,
    f.architecture ?? null,
    f.requires ? `needs ${f.requires}` : null,
  ].filter((p): p is string => !!p);
}

/** How many ids fit the `artifact` filter of `GET /builds` (4000 characters). */
const IDS_PER_CALL = 100;

export function idChunks(ids: readonly string[]): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += IDS_PER_CALL) out.push(ids.slice(i, i + IDS_PER_CALL));
  return out;
}
