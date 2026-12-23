// VM-2222: the garbage collection of the built-in registry breaks a push that is going on. An upload that began over an
// hour ago counts as abandoned although data still arrives (only the time of its state file, the start, counts): 404
// BLOB_UPLOAD_UNKNOWN. A layer the push found in the registry (docker then skips it) goes with the old image that had
// it: the manifest is refused with 400 MANIFEST_BLOB_UNKNOWN.
// Expected: SPEC §17.40 "older than 1 h, so a running push is safe" and "abandoned uploads go".
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { RegistryStore } from '../../../../packages/master/src/registry/builtin/store.js';

const NAME = 'vibemachine/shop-web';
let dir: string;
let store: RegistryStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-gitx-upload-'));
  store = new RegistryStore(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A layer whose upload began `minutes` ago; its last bytes arrived just now, when the cleanup ran. */
async function push(minutes: number): Promise<number> {
  const parts = ['first half ', 'second half'];
  const up = await store.startUpload(NAME);
  const began = new Date(Date.now() - minutes * 60_000);
  utimesSync(join(dir, 'uploads', `${up.uuid}.json`), began, began);
  await store.append(NAME, up.uuid, Readable.from([Buffer.from(parts[0]!)]));
  await store.collect();
  await store.append(NAME, up.uuid, Readable.from([Buffer.from(parts[1]!)]));
  return store.finish(NAME, up.uuid, `sha256:${createHash('sha256').update(parts.join('')).digest('hex')}`);
}

it('control: a cleanup during a push that began 50 minutes ago', async () => {
  expect(await push(50)).toBe(22);
});

it('a cleanup during a push that began 70 minutes ago leaves it alone', async () => {
  await expect(push(70)).resolves.toBe(22);
});

it('a layer the running push found in the registry is still there for its manifest', async () => {
  const digest = (b: string) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
  const blob = async (b: string) => {
    const up = await store.startUpload(NAME);
    await store.append(NAME, up.uuid, Readable.from([Buffer.from(b)]));
    await store.finish(NAME, up.uuid, digest(b));
  };
  const type = 'application/vnd.oci.image.manifest.v1+json';
  const manifest = (config: string) =>
    Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: type,
        config: { digest: digest(config), size: config.length },
        layers: [{ digest: digest('shared layer'), size: 12 }],
      }),
    );
  await blob('shared layer');
  await blob('config 1');
  const old = await store.putManifest(NAME, 'v1', manifest('config 1'), type);
  const past = new Date(Date.now() - 24 * 3600_000);
  for (const f of readdirSync(dir, { recursive: true }) as string[]) utimesSync(join(dir, f), past, past);
  // The push of v4 asks for the layer (HEAD) and skips it, uploads its config; meanwhile the cleanup deletes v1.
  expect(await store.blobSize(NAME, digest('shared layer'))).toBe(12);
  await blob('config 4');
  await store.deleteManifest(NAME, old);
  await store.collect();
  await expect(store.putManifest(NAME, 'v4', manifest('config 4'), type)).resolves.toMatch(/^sha256:/);
});
