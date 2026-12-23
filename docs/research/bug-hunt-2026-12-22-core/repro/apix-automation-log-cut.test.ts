/**
 * VM-2222 (apix-automation-log-cut): `GET /automations/:id/executions` reads the newest 500 executions and filters and
 * pages only these: older ones do not exist for the caller, `next_cursor` is null, and `filter[status]=failed` finds no
 * failure once 500 events were skipped or succeeded after it.
 * Expected: the whole log (API.md: "each execution is logged", list conventions: `next_cursor` is null on the last
 * page only; nothing deletes executions: dbmaint/stats.ts "retention: none").
 */
import type { AutomationExecution } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let rule: string;

beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
  rule = db.repos.automations.create({
    project_id: null,
    name: 'note',
    when: { events: ['run.ended'] },
    then: { kind: 'inbox', title: 'A run ended' },
  }).id;
});
afterEach(async () => {
  await app.close();
  db.close();
});

/** One failed execution, then `n` skipped ones (the rule was at its hourly limit). */
function log(n: number): string {
  const at = (i: number) => new Date(Date.parse('2026-12-01T10:00:00.000Z') + i * 1000).toISOString();
  const claim = (seq: number, status?: 'skipped') =>
    db.repos.automations.claim({
      automation_id: rule,
      event_seq: seq,
      event_type: 'run.ended',
      project_id: null,
      at: at(seq),
      ...(status ? { status } : {}),
    })!;
  const failed = claim(1);
  db.repos.automations.finish(failed.id, 'failed', { error: 'boom' });
  for (let i = 2; i < n + 2; i++) claim(i, 'skipped');
  return failed.id;
}
async function executions(qs: string): Promise<{ items: AutomationExecution[]; next_cursor: string | null }> {
  const url = `/api/v1/automations/${rule}/executions?${qs}`;
  const res = await app.inject({ url, headers: { authorization: `Bearer ${owner}` } });
  expect(res.statusCode).toBe(200);
  return res.json();
}

it('control: finds the failure behind 400 skipped events', async () => {
  const failed = log(400);
  expect((await executions('filter[status]=failed')).items.map((e) => e.id)).toEqual([failed]);
});

it('finds the failure behind 600 skipped events', async () => {
  const failed = log(600);
  expect((await executions('filter[status]=failed')).items.map((e) => e.id)).toEqual([failed]);
});

it('pages through the whole log', async () => {
  log(600);
  let n = 0;
  let cursor: string | null = '';
  while (cursor !== null) {
    const page = await executions(`limit=200${cursor ? `&cursor=${cursor}` : ''}`);
    n += page.items.length;
    cursor = page.next_cursor;
  }
  expect(n).toBe(601);
});
