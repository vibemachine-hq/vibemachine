/**
 * Test-only knobs of the node update (task VM-466, cluster tests; refused without `VIBEM_TESTING=1`, like the replay
 * runtime of VM-266):
 *
 * - `VIBEM_TEST_PROTOCOL=<n>` makes the node say protocol `n` in its hello — an "old" node the master cordons and closes
 *   with 4426 — until it was updated (the marker below exists);
 * - `VIBEM_TEST_FAKE_SELF_UPDATE=1` replaces the container swap: the node writes what it was asked to pull to
 *   `<data dir>/test-self-update.json` (never the password) and answers like the real updater. The test then starts the
 *   container again, as the update helper would start the new one, and the node comes back on its real protocol.
 * - `VIBEM_TEST_ARCH=<arch>` makes the hello claim another architecture (task VM-531: the only node of an arch, so no
 *   other node can build its images);
 * - `VIBEM_TEST_FAKE_IMAGE_BUILD=1` replaces `image.build` (the cluster nodes have no Docker): it answers a pushed
 *   `<image>:<version>-<arch>` without building or pushing anything.
 */
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NodeImageBuildResult, NodeSelfUpdateMessage, NodeSelfUpdateResult } from '@vibem/shared';
import type { ImageBuildContext, ImageBuildInput } from './image-build.js';

export const TEST_UPDATE_MARKER = 'test-self-update.json';

export interface TestUpdateKnobs {
  /** The protocol the hello claims; null = the real one. */
  protocol: () => number | null;
  /** The fake updater; null = the real one. */
  selfUpdate: ((input: Omit<NodeSelfUpdateMessage, 'type' | 'request_id'>) => Promise<NodeSelfUpdateResult>) | null;
  /** The architecture the hello claims; null = the real one (VM-531). */
  arch: string | null;
  /** The fake image build; null = the real one (VM-531). */
  imageBuild: ((input: ImageBuildInput, ctx: ImageBuildContext) => Promise<NodeImageBuildResult>) | null;
}

/** The knobs from the env, or an Error when one is set without `VIBEM_TESTING=1`. */
export function testUpdateKnobs(env: NodeJS.ProcessEnv, dataDir: string): TestUpdateKnobs | Error {
  const proto = env.VIBEM_TEST_PROTOCOL?.trim();
  const fake = env.VIBEM_TEST_FAKE_SELF_UPDATE?.trim() === '1';
  const arch = env.VIBEM_TEST_ARCH?.trim() || null;
  const fakeBuild = env.VIBEM_TEST_FAKE_IMAGE_BUILD?.trim() === '1';
  if ((proto || fake || arch || fakeBuild) && env.VIBEM_TESTING !== '1') {
    return new Error(
      'VIBEM_TEST_PROTOCOL / VIBEM_TEST_FAKE_SELF_UPDATE / VIBEM_TEST_ARCH / VIBEM_TEST_FAKE_IMAGE_BUILD are test ' +
        'knobs; they are refused without VIBEM_TESTING=1 — unset them on a real node',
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
    imageBuild: fakeBuild
      ? (input, ctx) => {
          const image = `${input.image}:${input.version}-${arch ?? 'amd64'}`;
          ctx.progress(50, [`TEST MODE: fake image build of ${image} (VIBEM_TEST_FAKE_IMAGE_BUILD)`]);
          return Promise.resolve({
            image,
            arch: arch ?? 'amd64',
            pushed: input.push,
            digest: input.push ? `sha256:${'0'.repeat(64)}` : null,
            manifest: { status: 'not_requested', image: null, reason: null },
            build_ms: 1,
            push_ms: input.push ? 1 : null,
          });
        }
      : null,
  };
}
