// A real master for CLI e2e tests: in-memory DB, fake git provider, listening on a free test port (3101–3119).
import type { NixpkgsSource } from '../../master/src/packages/nixpkgs.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExtensionRegistry, type IntegrationAdapter } from '@vibem/shared';
import { buildApp } from '../../master/src/app.js';
import { TokenService } from '../../master/src/auth/tokens.js';
import type { MasterDatabase } from '../../master/src/db/index.js';
import { loadEnv } from '../../master/src/env.js';
import { createLogger } from '../../master/src/logger.js';
import type { MasterLogRing } from '../../master/src/observability/master-log.js';
import { Redactor } from '../../master/src/redact.js';
import type { PipelineTargets } from '../../master/src/pipelines/targets.js';
import { FakeGitProvider } from '../../master/src/git/index.js';
import { memoryDb } from '../../master/test/db.js';
import { listenOnTestPort } from '../../master/test/ports.js';

/** First-run setup code of every test master (task 239). */
export const TEST_SETUP_CODE = 'TEST-SETUP-CODE-0001';

export interface TestMaster {
  url: string;
  app: Awaited<ReturnType<typeof buildApp>>;
  db: MasterDatabase;
  tokens: TokenService;
  /** An owner token. */
  owner: string;
  /** The git host of its projects (not used with `providers`). */
  git: FakeGitProvider;
  close(): Promise<void>;
}

export async function startTestMaster(
  opts: {
    nixpkgsSource?: NixpkgsSource;
    /** A provider registry (fake `builtin` as the default) instead of one fixed provider (git providers, task 412). */
    providers?: boolean;
    /** Integration adapters (fakes) the master knows (task VM-817). */
    adapters?: IntegrationAdapter[];
    /** Pipeline step targets (fakes, task VM-988). */
    pipelineTargets?: PipelineTargets;
    /** The master log's ring (VM-892); the test pushes lines into it. */
    logRing?: MasterLogRing;
    /**
     * Start of the database's fake clock (default 2026-11-24). Tests whose entries age against the real clock (memory
     * facts' review, VM-1764) pass `Date.now()`.
     */
    clockStart?: number;
  } = {},
): Promise<TestMaster> {
  const db = memoryDb(opts.clockStart);
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner', name: 'test owner' }).secret;
  // Files the master writes (artifacts) go to a throwaway data dir, never into the repo.
  const dataDir = await mkdtemp(join(tmpdir(), 'vibem-cli-master-'));
  const git = new FakeGitProvider();
  const app = await buildApp({
    env: loadEnv({
      VIBEM_ROLE: 'master',
      VIBEM_SETUP_CODE: TEST_SETUP_CODE,
      VIBEM_DATA_DIR: dataDir,
      ...(opts.providers ? { VIBEM_GIT_PROVIDER: 'builtin' } : {}),
    }),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens,
    // Database maintenance copies (task VM-461) into the throwaway data dir.
    dbMaintenanceDir: join(dataDir, 'backups'),
    ...(opts.pipelineTargets ? { pipelineTargets: opts.pipelineTargets } : {}),
    ...(opts.logRing ? { logRing: opts.logRing } : {}),
    ...(opts.providers
      ? {
          extensions: withAdapters(
            new ExtensionRegistry().registerBuiltin('git', Object.assign(new FakeGitProvider(), { name: 'builtin' })),
            opts.adapters,
          ),
        }
      : {
          git,
          ...(opts.adapters ? { extensions: withAdapters(new ExtensionRegistry(), opts.adapters) } : {}),
        }),
    // Never the real channels.nixos.org from tests (task 304).
    nixpkgsSource: opts.nixpkgsSource ?? {
      current: () => Promise.reject(new Error('no nixpkgs source in tests')),
      release: () => Promise.resolve(null),
      packages: () => Promise.reject(new Error('no nixpkgs source in tests')),
    },
  });
  // Test files run in parallel workers: two may pick the same free port, so try the next one on a clash (wrapping
  // around to 3101, VM-730). A failed setup releases what it built.
  let port: number;
  try {
    port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
  } catch (err) {
    await app.close();
    db.close();
    await rm(dataDir, { recursive: true, force: true });
    throw err;
  }
  return {
    url: `http://127.0.0.1:${port}`,
    app,
    db,
    tokens,
    owner,
    git,
    close: async () => {
      await app.close();
      db.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

function withAdapters(registry: ExtensionRegistry, adapters: IntegrationAdapter[] = []): ExtensionRegistry {
  for (const a of adapters) registry.register('adapter', a);
  return registry;
}
