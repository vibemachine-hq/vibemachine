// The built-in registry on the integration core (task VM-834): the `vibemachine` adapter's registry facet passes the
// adapter contract and the registry contract against the master's real registry (VM-292), served in process — the
// facet's push login is a token the master signs, its catalog reads go through the master's own in-process client.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NoGitProvider } from '@vibem/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll } from 'vitest';
import { BuiltinGitIntegrationAdapter } from '../src/git/builtin-adapter.js';
import { RegistryTokens } from '../src/registry/builtin/auth.js';
import { BUILTIN_REGISTRY_ORIGIN, inProcessFetch, registerBuiltinRegistry } from '../src/registry/builtin/http.js';
import { RegistryStore } from '../src/registry/builtin/store.js';
import { httpRegistryCatalog } from '../src/registry/catalog.js';
import type { BuiltinRegistryDeps } from '../src/registry/facet.js';
import { contractConfig, describeIntegrationAdapterContract } from './integration-contract.js';
import { describeRegistryFacetContract } from './registry-contract.js';

let app: FastifyInstance;
let dir: string;
let tokens: RegistryTokens;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-registry-contract-'));
  tokens = new RegistryTokens({ dir: join(dir, 'registry') });
  app = Fastify();
  registerBuiltinRegistry(app, {
    store: new RegistryStore(join(dir, 'registry')),
    tokens,
    apiGrant: () => undefined,
    nodeImageRepo: () => 'vibemachine/vibemachine',
  });
  await app.ready();
});

afterAll(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

const noNetwork = () => Promise.reject(new Error('no network'));

/** The master's in-process client with `auth` as its own token ('' = none: the caller's login is used). */
const fetchWith = (auth: () => string) => inProcessFetch(() => app, auth, noNetwork);

const deps = (masterToken: () => string): BuiltinRegistryDeps => ({
  tokens,
  host: () => 'vm.example.com:3100',
  catalog: httpRegistryCatalog({ fetch: fetchWith(masterToken) }),
  origin: BUILTIN_REGISTRY_ORIGIN,
});

const masterToken = () =>
  `Bearer ${tokens.mint({ sub: 'master', repos: ['*'], actions: ['pull', 'delete'], catalog: true, ttlMs: 60_000 })}`;

const adapter = (d: BuiltinRegistryDeps | undefined) =>
  new BuiltinGitIntegrationAdapter(
    () => new NoGitProvider(),
    () => d,
  );

const cfg = () =>
  contractConfig({ name: 'vibemachine', kinds: ['registry'] }, '', {
    url: null,
    settings: { namespace: 'home' },
    auth: { method: 'none', secret: null },
  });

describeRegistryFacetContract('built-in registry (vibemachine adapter, in process)', () => {
  const good = adapter(deps(masterToken)).facets.registry(cfg());
  // A master token signed with another key: the registry refuses it like a revoked credential.
  const other = new RegistryTokens({ key: Buffer.alloc(32, 7) });
  const rejected = adapter(
    deps(() => `Bearer ${other.mint({ sub: 'x', repos: ['*'], actions: ['pull'], catalog: true, ttlMs: 60_000 })}`),
  ).facets.registry(cfg());
  return {
    facet: good,
    rejected,
    // The suite pushes with the facet's own login: the in-process client adds no token of its own.
    fetch: fetchWith(() => ''),
    secrets: [],
  };
});

// The adapter contract with the registry kind: its registry capabilities while the master serves a registry.
describeIntegrationAdapterContract('vibemachine adapter, registry kind (VM-834)', {
  setup(scenario) {
    if (scenario === 'missing_scopes' || scenario === 'unauthorized') return null; // no credential to lack or reject
    const git = {
      ...new NoGitProvider(),
      check: () =>
        Promise.resolve(
          scenario === 'ok'
            ? { ok: true, version: '2.47.0', owner: 'vibemachine' }
            : { ok: false, error: 'spawn git ENOENT' },
        ),
    };
    return {
      adapter: new BuiltinGitIntegrationAdapter(
        () => git as unknown as NoGitProvider,
        () => deps(masterToken),
      ),
      config: cfg(),
    };
  },
});
