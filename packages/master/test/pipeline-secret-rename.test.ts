/**
 * A renamed vault secret and pipelines on an older version (task VM-2296): a run reads its definition at the version it
 * was created with, so a waiting run, a rerun and a pipeline put back to an older version still name the secret by its
 * former name. The name resolves through the `secret.renamed` event.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PipelineRun } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';
import { shellTarget, type ShellTarget } from './pipeline-targets.js';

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
    // It is not reported as missing, and the renamed secret counts as used.
    expect((await call('GET', `/pipelines/${id}`, owner)).body['missing_secrets']).toEqual([]);
    const secrets = (await call('GET', '/secrets', owner)).body['items'] as { name: string; used_by: object[] }[];
    expect(secrets.find((x) => x.name === 'SHOP_TOKEN')?.used_by).toMatchObject([{ kind: 'pipeline', id }]);
    const run = (await call('POST', '/pipelines/deploy/run?project=shop', owner, {})).body as unknown as PipelineRun;
    await ended(run.id);
    const after = db.repos.pipelineRuns.get(run.id)!;
    expect({ status: after.status, error: after.error }).toEqual({ status: 'succeeded', error: null });
  });

  it('a new secret under the former name is the one used; the project scope is that of the renamed secret', async () => {
    expect((await add('approval: false')).status).toBe(201);
    const first = (await call('POST', '/pipelines/deploy/run?project=shop', owner, {})).body as unknown as PipelineRun;
    await ended(first.id);
    const rerun = async () => {
      const again = await call('POST', `/pipeline-runs/${first.id}/rerun`, owner, { from_step: 'up' });
      expect(again.status, JSON.stringify(again.body)).toBe(202);
      await ended(String(again.body['id']));
      return db.repos.pipelineRuns.get(String(again.body['id']))!;
    };
    expect((await call('PATCH', '/secrets/WEB_TOKEN', owner, { name: 'SHOP_TOKEN' })).status).toBe(200);
    const other = db.repos.projects.create({ slug: 'other', name: 'Other' });
    const scoped = { name: 'SHOP_TOKEN', value: VALUE, project_ids: [other.id] };
    expect((await call('POST', '/secrets', owner, scoped)).status).toBe(201);
    expect((await rerun()).error).toContain('is not allowed for this project');
    // A value of another length: the step's length check fails when it is the one used.
    const taken = { name: 'WEB_TOKEN', value: 'another-longer-secret-value-0002' }; // secret-scan: allow (fake)
    expect((await call('POST', '/secrets', owner, taken)).status).toBe(201);
    const run = await rerun();
    expect(run.status).toBe('failed');
    expect(run.error).not.toMatch(/not found|not allowed/);
  });

  it('control: a new run after the rename uses the new name', async () => {
    expect((await add('approval: false')).status).toBe(201);
    expect((await call('PATCH', '/secrets/WEB_TOKEN', owner, { name: 'SHOP_TOKEN' })).status).toBe(200);
    const run = (await call('POST', '/pipelines/deploy/run?project=shop', owner, {})).body as unknown as PipelineRun;
    await ended(run.id);
    expect(db.repos.pipelineRuns.get(run.id)!).toMatchObject({ status: 'succeeded', error: null });
  });
});
