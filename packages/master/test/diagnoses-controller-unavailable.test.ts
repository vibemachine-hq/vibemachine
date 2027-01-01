// VM-2045 (found while fixing VM-2018): a failure diagnosis request to the project controller was lost when the
// controller could not take it now (its session queued or starting: 409 controller_starting; a fresh session refused:
// no node). DiagnosisService recorded it as sent and only logged the error. Now it is held in the controller queue
// (`controller_pending`) and goes in once a controller session runs, like a fired follow-up (VM-2018).
import type { Project, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { EventBus } from '../src/events/bus.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase | undefined;
let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  mdb?.close();
  app = undefined;
  mdb = undefined;
});

const ticks = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

it('a diagnosis request while the project controller session is queued is held for it, not dropped', async () => {
  mdb = memoryDb();
  const lines: string[] = [];
  const tokens = new TokenService({ repos: mdb.repos });
  const bus = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const project: Project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'warn' }, { write: (line: string) => void lines.push(line) }),
    db: mdb,
    tokens,
    events: bus,
  });
  await app.ready();
  // The project controller's session was just started and is not running yet.
  mdb.repos.runs.create({
    project_id: project.id,
    mode: 'controller',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'queued',
  } as never);
  // A dev run fails: its diagnosis goes to the project controller.
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  const ended = mdb.repos.runs.update(run.id, { status: 'failed', reason: 'agent exited with code 1' }) as Run;
  bus.publish({
    type: 'run.ended',
    actor: 'system',
    project_id: project.id,
    run_id: run.id,
    summary: 'run failed: agent exited with code 1',
    data: { run: ended, reason: 'agent exited with code 1' } as never,
  });
  await ticks();
  const diagnoses = mdb.repos.diagnoses.list(project.id);
  expect(diagnoses.map((d) => d.status)).toEqual(['sent']);
  // It waits as a card of the controller's chat (VM-3159).
  const held = mdb.repos.controllerEvents.listQueued(project.id);
  expect(held).toHaveLength(1);
  expect(held[0]).toMatchObject({ kind: 'diagnosis', state: 'new' });
  expect(held[0]!.text).toContain(`Failure diagnosis ${diagnoses[0]!.id}`);
  const failed = lines
    .map((l) => JSON.parse(l) as { msg?: string })
    .filter((l) => l.msg === 'failure diagnosis failed');
  expect(failed).toEqual([]);
});
