/**
 * The storage behind the fake cloud registries of the registry adapter tests (fake Harbor VM-835, fake GHCR and
 * Docker Hub VM-836): the master's **real built-in registry** (VM-292) in process, so pushes, digests, sizes and
 * deletes are real. `reg` reads and writes as the registry's owner; `forward` passes a client's `/v2/` call through
 * with a token limited to `actions` (the fake decides who the caller is and what it may do).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { RegistryTokens, type RegistryAction } from '../src/registry/builtin/auth.js';
import { BUILTIN_REGISTRY_ORIGIN, inProcessFetch, registerBuiltinRegistry } from '../src/registry/builtin/http.js';
import { RegistryStore } from '../src/registry/builtin/store.js';
import { MANIFEST_ACCEPT } from '../src/registry/tags.js';

export interface RegistryBackend {
  /** `GET|PUT|DELETE /v2/<path>` as the owner. */
  reg(path: string, init?: RequestInit): Promise<Response>;
  /** A client's `/v2/…` request (`u`), passed through with a token for `actions` on every repository. */
  forward(u: URL, init: RequestInit, actions: readonly RegistryAction[]): Promise<Response>;
  /** Digest, size (manifest + config + layers) and the config's `created` of `name:ref`; null when absent. */
  image(name: string, ref: string): Promise<{ digest: string; size: number; created: string | null } | null>;
  /** Repositories under `prefix` (from the catalog). */
  repositories(prefix: string): Promise<string[]>;
  tags(name: string): Promise<string[]>;
  close(): Promise<void>;
}

const none = () => Promise.reject(new Error('no network'));

export async function startRegistryBackend(): Promise<RegistryBackend> {
  const dir = mkdtempSync(join(tmpdir(), 'vibem-fake-registry-'));
  const tokens = new RegistryTokens({ dir: join(dir, 'registry') });
  const app: FastifyInstance = Fastify();
  registerBuiltinRegistry(app, {
    store: new RegistryStore(join(dir, 'registry')),
    tokens,
    apiGrant: () => undefined,
    nodeImageRepo: () => 'vibemachine/vibemachine',
  });
  await app.ready();
  const owner = inProcessFetch(
    () => app,
    () =>
      `Bearer ${tokens.mint({ sub: 'fake', repos: ['*'], actions: ['pull', 'push', 'delete'], catalog: true, ttlMs: 60_000 })}`,
    none,
  );
  const reg = (path: string, init: RequestInit = {}) => owner(`${BUILTIN_REGISTRY_ORIGIN}/v2/${path}`, init);
  return {
    reg,
    forward(u, init, actions) {
      const scoped = inProcessFetch(
        () => app,
        () => `Bearer ${tokens.mint({ sub: 'client', repos: ['*'], actions: [...actions], ttlMs: 60_000 })}`,
        none,
      );
      const h: Record<string, string> = {};
      new Headers(init.headers).forEach((v, k) => {
        if (k !== 'authorization') h[k] = v;
      });
      return scoped(`${BUILTIN_REGISTRY_ORIGIN}${u.pathname}${u.search}`, { ...init, headers: h });
    },
    async image(name, ref) {
      const res = await reg(`${name}/manifests/${ref}`, { headers: { accept: MANIFEST_ACCEPT } });
      if (res.status !== 200) {
        await res.body?.cancel();
        return null;
      }
      const text = await res.text();
      const m = JSON.parse(text) as { config?: { digest: string; size: number }; layers?: { size: number }[] };
      let created: string | null = null;
      if (m.config) {
        const c = await reg(`${name}/blobs/${m.config.digest}`);
        created = ((await c.json()) as { created?: string }).created ?? null;
      }
      const size = text.length + (m.config?.size ?? 0) + (m.layers ?? []).reduce((s, l) => s + l.size, 0);
      return { digest: res.headers.get('docker-content-digest')!, size, created };
    },
    async repositories(prefix) {
      const cat = (await (await reg('_catalog?n=1000')).json()) as { repositories: string[] };
      return cat.repositories.filter((r) => r.startsWith(prefix));
    },
    async tags(name) {
      const res = await reg(`${name}/tags/list`);
      if (res.status !== 200) {
        await res.body?.cancel();
        return [];
      }
      return ((await res.json()) as { tags: string[] | null }).tags ?? [];
    },
    async close() {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
