/**
 * Repro (VM-1223 bug hunt, pipelines): a `$VIBEM_OUTPUT` line that is not `key=value` is reported in the step log as
 * `output line ignored (expected key=value): <first 80 characters>`. The line is cut **before** it is redacted, so a
 * secret that straddles character 80 is no longer the whole value the RunRedactor knows: its first part is stored in
 * the step log in clear.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PipelineRunDetail } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { SecretVault } from '../../../../packages/master/src/secrets/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { shellTarget } from '../../../../packages/master/test/pipeline-targets.js';

// 40 characters, no well-known token shape (the master's pattern redaction does not catch it). secret-scan: allow
const SECRET = 'q7Lm2Xv9Rt4Wz8Kp3Nd6Hs1Fy5Jc0BgTe7Ua2Vo'; // secret-scan: allow (fake)

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let dir: string;

beforeEach(async () => {
  db = memoryDb();
  dir = mkdtempSync(join(tmpdir(), 'vibem-repro-pipe-'));
  const tokens = new TokenService({ repos: db.repos });
  const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  owner = tokens.create({ scope: 'owner' }).secret;
  const vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
  vault.put({ name: 'API_KEY', value: SECRET, project_ids: [shop.id] });
  const target = shellTarget(dir);
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    vault,
    pipelineTargets: { node: target },
  });
  await app.ready();
});
afterEach(async () => {
  await app.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const call = async (method: string, url: string, payload?: object) => {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
};

it('an ignored $VIBEM_OUTPUT line never shows part of a secret in the step log', async () => {
  // 62 characters of prefix, then the secret: the 80-character cut falls inside it.
  const created = await call('POST', '/pipelines', {
    project: 'shop',
    yaml: `
name: build
secrets: [{env: KEY, secret: API_KEY}]
steps:
  - name: build
    target: {node: {}}
    run: |
      printf 'curl -s https://api.example.com/v1/build --header "X-Api-Key: %s"\\n' "$KEY" >> "$VIBEM_OUTPUT"
`,
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const started = await call('POST', '/pipelines/build/run?project=shop', {});
  expect(started.status, JSON.stringify(started.body)).toBe(202);
  const id = started.body['id'] as string;
  let run: PipelineRunDetail;
  const deadline = Date.now() + 10_000;
  for (;;) {
    run = (await call('GET', `/pipeline-runs/${id}`)).body as unknown as PipelineRunDetail;
    if (['succeeded', 'failed'].includes(run.status)) break;
    if (Date.now() > deadline) throw new Error(`still ${run.status}`);
    await new Promise((r) => setTimeout(r, 20));
  }
  const log = run.logs['build'] ?? '';
  expect(log).toContain('output line ignored');
  expect(log).not.toContain(SECRET);
  // The first half of the secret must not be there either.
  expect(log).not.toContain(SECRET.slice(0, 12));
});
