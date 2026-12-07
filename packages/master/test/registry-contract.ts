/**
 * Registry contract suite (SPEC §17.44.9, task VM-834): what every `registry` facet must do, on top of the adapter
 * contract (`integration-contract.ts`). The suite pushes a tiny image with the facet's push login (config + one layer
 * + manifest, through the distribution API's auth flow), then checks that the facet
 *  - names its address (`host` without scheme, `origin` http(s)) and a namespace;
 *  - lists the repository (`repositories(<ns>/)`), its tag, and the tag's manifest (the digest of the pushed bytes,
 *    config + layer size — or with the manifest's own bytes, as Harbor counts — and the config's `created`); an unknown tag is null, an unknown repository has no tags;
 *  - deletes the manifest by digest (the tag is gone afterwards) — or answers `unsupported` when the registry cannot;
 *  - fails with `unauthorized` under a rejected credential (when the provider has one);
 *  - never puts a credential in a result, an error or a console line.
 * Subjects: the built-in registry (in process), `oci` on registry:2 and the Gitea/Forgejo packages — replayed from
 * recorded fixtures in the gate and live against containers from `scripts/it-services.mjs`.
 */
import { createHash } from 'node:crypto';
import type { RegistryFacet, RegistryLogin } from '@vibem/shared';
import { describe, expect, it, vi } from 'vitest';
import type { FetchLike } from '../src/git/fetch.js';
import { CatalogError } from '../src/registry/catalog.js';
import { registryClient } from '../src/registry/tags.js';

export interface RegistryContractSubject {
  facet: RegistryFacet;
  /** The same registry with a rejected credential; null = the provider has none (anonymous or token-less). */
  rejected: RegistryFacet | null;
  /** How the suite reaches the registry to push its image (recorded or live). */
  fetch: FetchLike;
  /** Credential values that must never show up anywhere. */
  secrets: readonly string[];
  /** Repository name under the namespace the suite pushes to (default `vibem-contract-run`). */
  repository?: string;
  /** After the checks, e.g. a replayed fixture verifying every exchange was used, or a recording being saved. */
  done?: () => void | Promise<void>;
}

/** The suite's image: fixed bytes, so a replayed push sends exactly what was recorded. */
export const CONTRACT_IMAGE = (() => {
  const config = JSON.stringify({
    architecture: 'amd64',
    os: 'linux',
    created: '2026-12-07T00:00:00Z',
    config: {},
    rootfs: { type: 'layers', diff_ids: [] },
  });
  const layer = 'vibem registry contract layer\n';
  const sha = (s: string) => `sha256:${createHash('sha256').update(s).digest('hex')}`;
  const manifest = JSON.stringify({
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.manifest.v1+json',
    config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: sha(config), size: config.length },
    layers: [{ mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest: sha(layer), size: layer.length }],
  });
  return {
    config,
    layer,
    manifest,
    digest: sha(manifest),
    configDigest: sha(config),
    layerDigest: sha(layer),
    size: config.length + layer.length,
    created: '2026-12-07T00:00:00Z',
  };
})();

/** Pushes {@link CONTRACT_IMAGE} as `<origin>/<name>:<tag>` with `login` (POST upload, PUT with digest, manifest). */
export async function pushContractImage(
  fetchFn: FetchLike,
  origin: string,
  name: string,
  tag: string,
  login: RegistryLogin,
): Promise<void> {
  const request = registryClient({ fetch: fetchFn });
  const auth = { name, actions: 'pull,push', username: login.username, password: login.password };
  const blob = async (digest: string, body: string) => {
    const head = await request({ ...auth, url: `${origin}/v2/${name}/blobs/${digest}`, method: 'HEAD' });
    await head.body?.cancel();
    if (head.status === 200) return;
    const start = await request({ ...auth, url: `${origin}/v2/${name}/blobs/uploads/`, method: 'POST' });
    await start.body?.cancel();
    const location = start.headers.get('location');
    if (start.status !== 202 || !location) throw new Error(`starting an upload answered ${start.status}`);
    const url = new URL(location, origin);
    url.searchParams.set('digest', digest);
    const put = await request({
      ...auth,
      url: url.toString(),
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream' },
      body: new TextEncoder().encode(body),
    });
    const text = await put.text();
    if (put.status !== 201) throw new Error(`uploading ${digest} answered ${put.status}: ${text.slice(0, 200)}`);
  };
  await blob(CONTRACT_IMAGE.configDigest, CONTRACT_IMAGE.config);
  await blob(CONTRACT_IMAGE.layerDigest, CONTRACT_IMAGE.layer);
  const res = await request({
    ...auth,
    url: `${origin}/v2/${name}/manifests/${tag}`,
    method: 'PUT',
    headers: { 'content-type': 'application/vnd.oci.image.manifest.v1+json' },
    body: new TextEncoder().encode(CONTRACT_IMAGE.manifest),
  });
  const text = await res.text();
  if (res.status !== 201) throw new Error(`pushing the manifest answered ${res.status}: ${text.slice(0, 200)}`);
}

/** Every form a credential travels in (plain, URL-encoded, base64). */
function forms(secrets: readonly string[]): string[] {
  return secrets
    .filter((s) => s.length >= 4)
    .flatMap((s) => [s, encodeURIComponent(s), Buffer.from(s).toString('base64')]);
}

/** Registers the registry contract for one facet. `setup` runs once; the checks run in order on its registry. */
export function describeRegistryFacetContract(
  label: string,
  setup: () => RegistryContractSubject | Promise<RegistryContractSubject>,
): void {
  describe(`registry contract: ${label} (VM-834)`, () => {
    it('pushes, lists, reads, deletes; refuses a rejected login; never leaks a credential', async () => {
      const s = await setup();
      const lines: string[] = [];
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
        vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' '))),
      );
      const seen: string[] = [];
      const keep = <T>(v: T): T => (seen.push(JSON.stringify(v) ?? ''), v);
      try {
        const { facet } = s;
        // Address and namespace.
        expect(facet.host).toMatch(/^[A-Za-z0-9.[\]:-]+$/);
        expect(facet.origin).toMatch(/^https?:\/\/[^/]+$/);
        expect(facet.namespace, 'a registry integration names its namespace').toBeTruthy();
        const ns = facet.namespace!.toLowerCase();
        const name = `${ns}/${s.repository ?? 'vibem-contract-run'}`;

        // Logins: a push login carries a credential; a pull-only one is the read credential or anonymous.
        const push = keep(facet.login({ sub: 'contract', repos: ['vibem-contract-*'], ttlMs: 600_000 }));
        expect(push.password, 'a push login has a credential').toBeTruthy();
        keep(facet.login({ sub: 'contract', repos: ['vibem-contract-*'], ttlMs: 600_000, pullOnly: true }));

        await pushContractImage(s.fetch, facet.origin, name, 'c1', push);

        // Catalog, tags, manifest.
        const repos = keep(await facet.repositories(`${ns}/`));
        expect(repos).toContain(name);
        expect(repos.every((r) => r.startsWith(`${ns}/`))).toBe(true);
        expect(keep(await facet.tags(name))).toContain('c1');
        const m = keep(await facet.manifest(name, 'c1'));
        expect(m).toEqual({
          digest: CONTRACT_IMAGE.digest,
          size_bytes: expect.any(Number),
          created: CONTRACT_IMAGE.created,
        });
        // Config + layers; Harbor's artifact size counts the manifest itself too (VM-835).
        expect([CONTRACT_IMAGE.size, CONTRACT_IMAGE.size + CONTRACT_IMAGE.manifest.length]).toContain(m!.size_bytes);
        expect(keep(await facet.manifest(name, 'never-pushed'))).toBeNull();
        expect(keep(await facet.tags(`${ns}/vibem-contract-never`))).toEqual([]);

        // Delete by digest: the tag is gone (or the registry says it cannot delete).
        try {
          await facet.remove(name, CONTRACT_IMAGE.digest);
          expect(keep(await facet.manifest(name, 'c1')), 'the deleted manifest is gone').toBeNull();
        } catch (err) {
          expect(err).toBeInstanceOf(CatalogError);
          expect((err as CatalogError).reason).toBe('unsupported');
          seen.push((err as Error).message);
        }

        // A rejected credential.
        if (s.rejected) {
          const err = await s.rejected.repositories(`${ns}/`).then(
            () => null,
            (e: unknown) => e,
          );
          expect(err, 'a rejected login fails').toBeInstanceOf(CatalogError);
          expect((err as CatalogError).reason).toBe('unauthorized');
          expect((err as Error).message.length).toBeLessThan(300);
          seen.push((err as Error).message);
        }
      } finally {
        spies.forEach((sp) => sp.mockRestore());
      }
      const text = [...seen, ...lines].join('\n');
      // The push login is the facet's credential: it may only appear in what login() returned.
      const leaks = forms(s.secrets).filter((f) =>
        seen
          .slice(2)
          .concat(lines)
          .some((t) => t.includes(f)),
      );
      expect(
        leaks.map((f) => `${f.slice(0, 2)}… (${f.length})`),
        'no credential in results, errors or logs',
      ).toEqual([]);
      expect(text.length).toBeGreaterThan(0);
      await s.done?.();
    });
  });
}
