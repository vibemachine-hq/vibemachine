/**
 * VM-2222: renaming a vault secret rewrites the pipelines that name it as a new version (VM-2190), but a pipeline run
 * reads its definition at the version it was created with: a run that waits (approval, window, queue) and every rerun of
 * an earlier run then fail with "secret <old name> not found", although the secret exists under its new name. So does
 * a new run after the pipeline was put back to its version from before the rename.
 * Expected: API.md PATCH /secrets/:name "every reference follows in the same transaction: … pipeline secret refs
 * (VM-2190)"; DECISIONS 2026-11-30 (VM-105) old names resolve through the newest `secret.renamed` event.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PipelineRun } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { SecretVault } from '../../../../packages/master/src/secrets/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { shellTarget, type ShellTarget } from '../../../../packages/master/test/pipeline-targets.js';

const VALUE = 'deploy-secret-value-0001'; // secret-scan: allow (fake)
let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let ctl: string;
let dir: string;
let target: ShellTarget;

beforeEach(async () => {
  db = memoryDb();
  dir = mkdtempSync(join(tmpdir(), 'vibem-integ-rename-'));
  target = shellTarget(dir);
  const tokens = new TokenService({ repos: db.repos });
  const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  owner = tokens.create({ scope: 'owner' }).secret;
  ctl = tokens.create({ scope: `controller:${shop.id}` }).secret;
  const vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
  vault.put({ name: 'WEB_TOKEN', value: VALUE, project_ids: [shop.id] });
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

const call = async (method: string, url: string, token: string, payload?: object) => {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${token}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
};
const ended = (id: string) =>
  expect
    .poll(() => db.repos.pipelineRuns.get(id)?.status, { timeout: 10_000, interval: 20 })
    .toMatch(/succeeded|failed|cancelled|rejected/);
const add = (extra: string) =>
  call('POST', '/pipelines', owner, {
    project: 'shop',
    yaml: `
name: deploy
${extra}
secrets: [{env: TOKEN, secret: WEB_TOKEN}]
steps: [{name: up, target: {node: {}}, run: 'test "\${#TOKEN}" = ${VALUE.length}'}]`,
  });

describe('a secret rename and pipeline runs', () => {
  it('a run waiting for its approval when the secret is renamed still runs', async () => {
    expect((await add('approval: true')).status).toBe(201);
    const run = (await call('POST', '/pipelines/deploy/run?project=shop', ctl, {})).body as unknown as PipelineRun;
    expect(run.status).toBe('waiting_approval');
    expect((await call('PATCH', '/secrets/WEB_TOKEN', owner, { name: 'SHOP_TOKEN' })).status).toBe(200);
    const card = db.repos.inbox.list({ status: 'open', type: 'approval' }).find((i) => i.gate === 'pipeline')!;
    expect((await call('POST', `/inbox/${card.id}/answer`, owner, { option: 'approve' })).status).toBe(200);
    await ended(run.id);
    const after = db.repos.pipelineRuns.get(run.id)!;
    expect({ status: after.status, error: after.error }).toEqual({ status: 'succeeded', error: null });
  });

  it('a rerun of a run from before the rename still runs', async () => {
    expect((await add('approval: false')).status).toBe(201);
    const first = (await call('POST', '/pipelines/deploy/run?project=shop', owner, {})).body as unknown as PipelineRun;
    await ended(first.id);
    expect(db.repos.pipelineRuns.get(first.id)!).toMatchObject({ status: 'succeeded', error: null });
    expect((await call('PATCH', '/secrets/WEB_TOKEN', owner, { name: 'SHOP_TOKEN' })).status).toBe(200);
    const again = await call('POST', `/pipeline-runs/${first.id}/rerun`, owner, { from_step: 'up' });
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    await ended(String(again.body.id));
    const after = db.repos.pipelineRuns.get(String(again.body.id))!;
    expect({ status: after.status, error: after.error }).toEqual({ status: 'succeeded', error: null });
  });

  it('a pipeline reverted to its version from before the rename still finds the secret', async () => {
    const made = await add('approval: false');
    expect((await call('PATCH', '/secrets/WEB_TOKEN', owner, { name: 'SHOP_TOKEN' })).status).toBe(200);
    const id = (made.body as { id?: string }).id ?? db.repos.pipelines.list()[0]!.id;
    const back = await call('POST', '/history/revert', owner, { entity: 'pipeline', id, version: 1 });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    const run = (await call('POST', '/pipelines/deploy/run?project=shop', owner, {})).body as unknown as PipelineRun;
    await ended(run.id);
    const after = db.repos.pipelineRuns.get(run.id)!;
    expect({ status: after.status, error: after.error }).toEqual({ status: 'succeeded', error: null });
  });

  it('control: a new run after the rename uses the new name', async () => {
    expect((await add('approval: false')).status).toBe(201);
    expect((await call('PATCH', '/secrets/WEB_TOKEN', owner, { name: 'SHOP_TOKEN' })).status).toBe(200);
    const run = (await call('POST', '/pipelines/deploy/run?project=shop', owner, {})).body as unknown as PipelineRun;
    await ended(run.id);
    expect(db.repos.pipelineRuns.get(run.id)!).toMatchObject({ status: 'succeeded', error: null });
  });
});
