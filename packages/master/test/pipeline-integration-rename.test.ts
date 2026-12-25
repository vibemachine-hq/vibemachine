/**
 * A renamed integration and the pipeline steps that name it (task VM-2953): the steps follow the rename, and a step
 * that still has the former name (a pipeline put back to an older version) is saved, checked and pinned like a run
 * resolves it, through the `integration.renamed` event.
 */
import { randomBytes } from 'node:crypto';
import type { PipelineStep } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { PipelineService } from '../src/pipelines/service.js';
import { SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';

const FINGERPRINT = `SHA256:${'A'.repeat(43)}`;
let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let id: string;

const call = async (method: string, url: string, payload?: object) => {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  expect(res.statusCode, `${method} ${url}: ${res.body}`).toBeLessThan(300);
  return res.json() as Record<string, unknown>;
};
const addDocker = (name: string, host: string) =>
  call('POST', '/integrations', {
    name,
    provider: 'docker',
    settings: { docker_host: `ssh://deploy@${host}` },
    auth: { method: 'ssh_key', secret: { value: 'not-a-real-key-0001' } }, // secret-scan: allow (fake)
  });
const names = () => {
  const p = db.repos.pipelines.get(id)!;
  return [...p.steps, ...p.rollback_steps].map((s) => s.target.docker?.integration ?? s.target.git?.integration);
};

beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    vault: new SecretVault({ repos: db.repos, key: randomBytes(32) }),
    // The dry-run's key exchange never leaves the test.
    pipelineSsh: { keyscan: (host) => Promise.reject(new Error(`${host} is unreachable`)) },
  });
  await app.ready();
  await addDocker('box', '192.0.2.10');
  await addDocker('spare', '192.0.2.11');
  const made = await call('POST', '/pipelines', {
    project: 'shop',
    yaml: `
name: deploy
steps:
  - {name: up, target: {docker: {integration: box, host_key: "${FINGERPRINT}"}}, run: docker ps}
  - {name: other, target: {docker: {integration: spare}}, run: docker ps}
  - {name: ci, target: {git: {action: check_ci, integration: repo_host, ref: main}}}
rollback_steps:
  - {name: back, target: {docker: {integration: Box}}, run: docker ps}`,
  });
  id = made.id as string;
});
afterEach(async () => {
  await app.close();
  db.close();
});

it('the steps follow the rename in a new version; a new integration may take the old name', async () => {
  const before = db.repos.pipelines.get(id)!.version;
  await call('PATCH', '/integrations/box', { name: 'dock-main' });
  expect(names()).toEqual(['dock-main', 'spare', 'repo_host', 'dock-main']);
  expect(db.repos.pipelines.get(id)!.version).toBe(before + 1);
  await addDocker('box', '192.0.2.12');
  expect(names()).toEqual(['dock-main', 'spare', 'repo_host', 'dock-main']);
});

it('an integration lists the pipelines that name it, also by a former name; a role in a git step is none (VM-2562)', async () => {
  const label = 'pipeline deploy (shop)';
  const old = db.repos.pipelines.get(id)!;
  const usedBy = async (ref: string) =>
    ((await call('GET', `/integrations/${ref}`)).used_by as { label: string }[]).map((u) => u.label);
  expect(await usedBy('box')).toEqual([label]);
  await addDocker('free', '192.0.2.13');
  expect(await usedBy('free')).toEqual([]);
  await call('PATCH', '/integrations/box', { name: 'dock-main' });
  await call('PATCH', `/pipelines/${id}`, { steps: old.steps, rollback_steps: old.rollback_steps });
  expect(await usedBy('dock-main')).toEqual([label]);
  const { items } = (await call('GET', '/integrations')) as { items: { name: string; used_by: unknown[] }[] };
  expect(
    items
      .filter((i) => i.used_by.length)
      .map((i) => i.name)
      .sort(),
  ).toEqual(['dock-main', 'spare']);
});

it('a step with the former name can be saved, is health-checked and keeps its host key', async () => {
  const old = db.repos.pipelines.get(id)!;
  await call('PATCH', '/integrations/box', { name: 'dock-main' });
  const { steps, rollback_steps } = old as { steps: PipelineStep[]; rollback_steps: PipelineStep[] };
  await call('PATCH', `/pipelines/${id}`, { steps, rollback_steps });
  expect(names()).toEqual(['box', 'spare', 'repo_host', 'Box']);
  const plan = JSON.stringify(await call('POST', `/pipelines/${id}/test`, {}));
  expect(plan).toContain('"check":"integration box"');
  const service = new PipelineService({ repos: db.repos } as never);
  expect(service.hostKeyPin(id, '192.0.2.10', 22)).toEqual({ fingerprint: FINGERPRINT, key: null });
});
