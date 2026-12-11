/**
 * Test-only knobs of the node update (task VM-466, cluster tests; refused without `VIBEM_TESTING=1`, like the replay
 * runtime of VM-266):
 *
 * - `VIBEM_TEST_PROTOCOL=<n>` makes the node say protocol `n` in its hello — an "old" node the master cordons and closes
 *   with 4426 — until it was updated (the marker below exists);
 * - `VIBEM_TEST_FAKE_SELF_UPDATE=1` replaces the container swap: the node writes what it was asked to pull to
 *   `<data dir>/test-self-update.json` (never the password) and answers like the real updater. The test then starts the
 *   container again, as the update helper would start the new one, and the node comes back on its real protocol.
 * - `VIBEM_TEST_ARCH=<arch>` makes the hello claim another architecture (task VM-531).
 * - `VIBEM_TEST_BUILD_COMMIT=<sha>` makes the hello claim that build commit until it was updated (the marker exists): a
 *   node behind the master that `follow_master` updates by itself (task VM-1593).
 * - `VIBEM_TEST_FAIL_SMOKE=1` makes the update smoke's hello run fail once updated; the fake restore (`finish(false)`)
 *   removes the marker, so the node claims its old build again after its restart (task VM-1593).
 */
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NodeSelfUpdateMessage, NodeSelfUpdateResult } from '@vibem/shared';

export const TEST_UPDATE_MARKER = 'test-self-update.json';

export interface TestUpdateKnobs {
  /** The protocol the hello claims; null = the real one. */
  protocol: () => number | null;
  /** The fake updater; null = the real one. */
  selfUpdate: ((input: Omit<NodeSelfUpdateMessage, 'type' | 'request_id'>) => Promise<NodeSelfUpdateResult>) | null;
  /** The architecture the hello claims; null = the real one (VM-531). */
  arch: string | null;
  /** The build commit the hello claims; null = the real one (VM-1593). */
  buildCommit: () => string | null;
  /** The update smoke's hello run fails (once updated) and the fake restore goes back to the old build (VM-1593). */
  failSmoke: boolean;
  /** The fake `node.update_finish`: `ok` = nothing to remove; else back to the old build (the marker goes). */
  finish: (ok: boolean) => { action: 'nothing' | 'restoring'; container: string; detail: string };
}

/** The knobs from the env, or an Error when one is set without `VIBEM_TESTING=1`. */
export function testUpdateKnobs(env: NodeJS.ProcessEnv, dataDir: string): TestUpdateKnobs | Error {
  const proto = env.VIBEM_TEST_PROTOCOL?.trim();
  const fake = env.VIBEM_TEST_FAKE_SELF_UPDATE?.trim() === '1';
  const arch = env.VIBEM_TEST_ARCH?.trim() || null;
  const commit = env.VIBEM_TEST_BUILD_COMMIT?.trim() || null;
  const failSmoke = env.VIBEM_TEST_FAIL_SMOKE?.trim() === '1';
  if ((proto || fake || arch || commit || failSmoke) && env.VIBEM_TESTING !== '1') {
    return new Error(
      'VIBEM_TEST_PROTOCOL / VIBEM_TEST_FAKE_SELF_UPDATE / VIBEM_TEST_ARCH / VIBEM_TEST_BUILD_COMMIT / ' +
        'VIBEM_TEST_FAIL_SMOKE are test knobs; they are refused without VIBEM_TESTING=1 — unset them on a real node',
    );
  }
  if (commit && !/^[0-9a-f]{7,40}$/.test(commit)) return new Error(`VIBEM_TEST_BUILD_COMMIT: not a commit: ${commit}`);
  if (arch && !/^[a-z0-9]{1,20}$/.test(arch)) return new Error(`VIBEM_TEST_ARCH: not an architecture: ${arch}`);
  const marker = join(dataDir, TEST_UPDATE_MARKER);
  const n = proto ? Number(proto) : NaN;
  return {
    protocol: () => (Number.isInteger(n) && n > 0 && !existsSync(marker) ? n : null),
    selfUpdate: fake
      ? (input) => {
          const { password, ...rest } = input;
          writeFileSync(marker, JSON.stringify({ ...rest, password_set: !!password }, null, 2));
          return Promise.resolve({
            container: 'test-node',
            from_image: 'test-old',
            to_image: input.image,
            helper: 'test-fake-helper',
          });
        }
      : null,
    arch,
    buildCommit: () => (commit && !existsSync(marker) ? commit : null),
    failSmoke,
    finish: (ok) => {
      if (ok || !failSmoke) return { action: 'nothing', container: 'test-node', detail: 'test mode: no containers' };
      rmSync(marker, { force: true });
      return { action: 'restoring', container: 'test-node', detail: 'test mode: back to the old build on restart' };
    },
  };
}
