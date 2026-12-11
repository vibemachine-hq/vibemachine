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
 */
import { existsSync, writeFileSync } from 'node:fs';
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
}

/** The knobs from the env, or an Error when one is set without `VIBEM_TESTING=1`. */
export function testUpdateKnobs(env: NodeJS.ProcessEnv, dataDir: string): TestUpdateKnobs | Error {
  const proto = env.VIBEM_TEST_PROTOCOL?.trim();
  const fake = env.VIBEM_TEST_FAKE_SELF_UPDATE?.trim() === '1';
  const arch = env.VIBEM_TEST_ARCH?.trim() || null;
  if ((proto || fake || arch) && env.VIBEM_TESTING !== '1') {
    return new Error(
      'VIBEM_TEST_PROTOCOL / VIBEM_TEST_FAKE_SELF_UPDATE / VIBEM_TEST_ARCH are test knobs; they are refused without ' +
        'VIBEM_TESTING=1 — unset them on a real node',
    );
  }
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
  };
}
