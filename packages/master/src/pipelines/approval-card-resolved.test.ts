/**
 * VM-2017 (found by VM-1993): a pipeline run's approval card resolved without an answer (the owner's or a controller's Resolve, a bulk
 * resolve) leaves the run `waiting_approval` for ever; with `concurrency: skip` every later run is then skipped.
 * Expected: SPEC §17.45.4 Approval "only the owner answers; approved → it runs, anything else → `rejected`"
 * (API.md approve-request: rejected/dismissed both refuse).
 */
import type { PipelineRun } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { memoryDb } from '../../test/db.js';
import { shellTarget } from '../../test/pipeline-targets.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let ctl: string;
let dir: string;

beforeEach(async () => {
  db = memoryDb();
  dir = mkdtempSync(join(tmpdir(), 'vibem-pipe-approval-'));
  const tokens = new TokenService({ repos: db.repos });
  const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  owner = tokens.create({ scope: 'owner' }).secret;
  ctl = tokens.create({ scope: `controller:${shop.id}` }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    pipelineTargets: { node: shellTarget(dir) },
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
const ticks = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

describe('VM-2017 pipeline approval card resolved without an answer', () => {
  it('a dismissed approval card rejects the run, and the next run of a skip pipeline is not skipped', async () => {
    const added = await call('POST', '/pipelines', owner, {
      project: 'shop',
      yaml: `
name: careful
approval: true
triggers: [{type: manual}]
rules: {concurrency: skip}
steps: [{name: a, target: {node: {}}, run: 'echo deploy'}]`,
    });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    // The controller starts it: the run waits for the owner's card.
    const first = (await call('POST', '/pipelines/careful/run?project=shop', ctl, {})).body as unknown as PipelineRun;
    expect(first.status).toBe('waiting_approval');
    const card = db.repos.inbox.list({ status: 'open', type: 'approval' }).find((i) => i.gate === 'pipeline')!;
    expect(card).toBeDefined();
    // The waiting run names its card (VM-2727), an ended one none.
    const cardOf = async () => (await call('GET', `/pipeline-runs/${first.id}`, owner)).body.approval_item_id;
    expect(await cardOf()).toBe(card.id);
    // The card is dismissed (resolved without an answer) instead of answered.
    const resolved = await call('POST', `/inbox/${card.id}/resolve`, owner, {});
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
    await ticks();
    const after = db.repos.pipelineRuns.get(first.id)!;
    expect(await cardOf()).toBeNull();
    // The next start of the pipeline (concurrency skip).
    const second = (await call('POST', '/pipelines/careful/run?project=shop', ctl, {})).body as unknown as PipelineRun;
    expect({ first: after.status, second: second.status, second_error: second.error ?? null }).toEqual({
      first: 'rejected',
      second: 'waiting_approval',
      second_error: null,
    });
  });
});
