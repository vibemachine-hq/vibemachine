// Garbage collection of the built-in registry (VM-2444): it starts from the tags, so images nothing names any more go
// with their layers, and it leaves everything a running push has sent or was told to skip.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RegistryStore } from './store.js';

const NAME = 'vibemachine/shop-web';
const IMAGE = 'application/vnd.oci.image.manifest.v1+json';
const INDEX = 'application/vnd.oci.image.index.v1+json';
const sha = (b: string | Buffer) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
let dir: string;
let store: RegistryStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-registry-store-'));
  store = new RegistryStore(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Everything stored so far was last used `minutes` ago. */
function age(minutes: number): void {
  const past = new Date(Date.now() - minutes * 60_000);
  for (const f of readdirSync(dir, { recursive: true }) as string[]) utimesSync(join(dir, f), past, past);
}
async function blob(content: string): Promise<void> {
  const up = await store.startUpload(NAME);
  await store.append(NAME, up.uuid, Readable.from([Buffer.from(content)]));
  await store.finish(NAME, up.uuid, sha(content));
}
const imageOf = (...blobs: string[]) => {
  const [config, ...layers] = blobs.map((b) => ({ digest: sha(b), size: b.length }));
  return Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: IMAGE, config, layers }));
};
/** Pushes an image of one config and one layer; without a tag by its digest. */
async function image(version: string, tag?: string): Promise<string> {
  await blob(`config ${version}`);
  await blob(`layer ${version}`);
  const body = imageOf(`config ${version}`, `layer ${version}`);
  return store.putManifest(NAME, tag ?? sha(body), body, IMAGE);
}
const index = (tag: string, ...digests: string[]) =>
  store.putManifest(
    NAME,
    tag,
    Buffer.from(JSON.stringify({ schemaVersion: 2, manifests: digests.map((digest) => ({ digest })) })),
    INDEX,
  );
const hasLayer = async (version: string) =>
  (await store.blobSize(NAME, sha(`layer ${version}`), { renewed: false })) !== null;

describe('what no tag needs goes', () => {
  it('the images of a deleted index go, those of a tagged one stay', async () => {
    const shared = await image('shared');
    const old = await index('v1', await image('one'), shared);
    await index('v2', await image('two'), shared);
    age(120);
    await store.deleteManifest(NAME, old);
    expect((await store.collect()).blobs).toBe(4); // the index, its own image, config and layer
    expect([await hasLayer('one'), await hasLayer('two'), await hasLayer('shared')]).toEqual([false, true, true]);
    expect(await store.manifest(NAME, shared)).not.toBeNull();
  });

  it('the former image of a moved tag goes an hour after it lost the tag', async () => {
    const former = await image('one', 'latest');
    age(120);
    await image('two', 'latest');
    expect((await store.collect()).blobs).toBe(0);
    expect(await store.manifest(NAME, former)).not.toBeNull();
    age(120);
    expect((await store.collect()).blobs).toBe(3);
    expect([await hasLayer('one'), await hasLayer('two')]).toEqual([false, true]);
    expect(await store.manifest(NAME, former)).toBeNull();
  });

  it('a store that cannot be read is not taken for an empty one', async () => {
    await image('one', 'v1');
    age(120);
    const tags = join(dir, 'repositories', NAME, '_manifests', 'tags');
    // A folder where a tag file belongs: reading it fails with EISDIR, for root too.
    rmSync(join(tags, 'v1'));
    mkdirSync(join(tags, 'v1'));
    await expect(store.collect()).rejects.toThrow('EISDIR');
    expect(await hasLayer('one')).toBe(true);
  });
});

describe('a running push is safe', () => {
  /** A layer whose upload began `minutes` ago; its last bytes arrived just now, when the cleanup ran. */
  async function push(minutes: number): Promise<number> {
    const up = await store.startUpload(NAME);
    age(minutes);
    await store.append(NAME, up.uuid, Readable.from([Buffer.from('first half ')]));
    await store.collect();
    await store.append(NAME, up.uuid, Readable.from([Buffer.from('second half')]));
    return store.finish(NAME, up.uuid, sha('first half second half'));
  }

  it('an upload that began over an hour ago and still gets data goes on', async () => {
    expect(await push(50)).toBe(22);
    expect(await push(70)).toBe(22);
  });

  it('an upload without data for an hour goes, unless a request is still sending it', async () => {
    const gone = await store.startUpload(NAME);
    const open = await store.startUpload(NAME);
    const body = new PassThrough();
    const sending = store.append(NAME, open.uuid, body);
    age(70);
    await store.collect();
    await expect(store.upload(NAME, gone.uuid)).rejects.toThrow('unknown upload');
    body.end('late');
    expect((await sending).size).toBe(4);
    expect(await store.finish(NAME, open.uuid, sha('late'))).toBe(4);
  });

  it('the layers and images a push sent before its long upload stay until that ends', async () => {
    const amd64 = await image('amd64');
    await blob('config arm64');
    const up = await store.startUpload(NAME);
    age(70);
    await store.append(NAME, up.uuid, Readable.from([Buffer.from('layer arm64')]));
    await store.collect();
    await store.finish(NAME, up.uuid, sha('layer arm64'));
    const body = imageOf('config arm64', 'layer arm64');
    const arm64 = await store.putManifest(NAME, sha(body), body, IMAGE);
    await expect(index('v1', amd64, arm64)).resolves.toMatch(/^sha256:/);
  });

  it('a layer the push found, mounted or sent again stays for its manifest', async () => {
    const old = await image('one', 'v1');
    for (const use of [
      () => store.blobSize(NAME, sha('layer one')),
      () => blob('layer one'),
      () => store.mount('vibemachine/shop-api', sha('layer one'), NAME),
    ]) {
      await image('one', 'v1');
      age(24 * 60);
      await use();
      await store.deleteManifest(NAME, old);
      await store.collect();
      const file = sha('layer one').slice(7);
      expect(statSync(join(dir, 'blobs', 'sha256', file.slice(0, 2), file)).size).toBe(9);
    }
    await blob('config two');
    const body = imageOf('config two', 'layer one');
    await expect(store.putManifest(NAME, 'v2', body, IMAGE)).resolves.toMatch(/^sha256:/);
  });
});
