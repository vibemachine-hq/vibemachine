/**
 * The node's build stamp (task VM-438): `dist/build-info.json`, written by `scripts/build-info.mjs` at `pnpm build` (in
 * images from the `VIBEM_BUILD_*` build args). The hello carries the commit so the master can tell whether the node
 * runs its auto-update target. Absent when running from sources (tests, `tsx`): null.
 */
import { readFileSync } from 'node:fs';

const STAMP = new URL('./build-info.json', import.meta.url);
let cached: string | null | undefined;

/** The commit of the build stamp at `file` (default: this build's, read once); null when unknown. */
export function nodeBuildCommit(file?: URL): string | null {
  if (!file && cached !== undefined) return cached;
  let commit: string | null = null;
  try {
    const raw = JSON.parse(readFileSync(file ?? STAMP, 'utf8')) as { commit?: unknown };
    commit = typeof raw.commit === 'string' && /^[0-9a-f]{7,40}$/.test(raw.commit) ? raw.commit : null;
  } catch {
    // Not built (sources) or unreadable.
  }
  if (!file) cached = commit;
  return commit;
}
