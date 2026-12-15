/**
 * VM-2019 (found by bug hunt VM-1993): a scheduled runbook (policy auto) starts its chat in a paused project: the schedule's runbook action goes
 * through RunService.startChat, and `start` skips the pause check for every interactive start, so only the schedule's
 * `start_run` action gets 409 project_paused.
 * Expected: SPEC §3 Projects (VM-939) "Paused stops only the automatic run starts: the scheduler …, OOM retries,
 * schedules and automations get 409 `project_paused`".
 */
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { memoryDb } from '../../test/db.js';
import { automaticSession, automaticStart } from '../runs/service.js';
import { ScheduleService } from './service.js';

let mdb: MasterDatabase;
let app: FastifyInstance;

beforeEach(() => {
  mdb = memoryDb();
});
afterEach(async () => {
  await app?.close();
  mdb.close();
});

describe('VM-2019 scheduled runbooks and a paused project', () => {
  it('a due scheduled runbook (auto) is refused like the schedule start_run action while the project is paused', async () => {
    const project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    mdb.repos.projects.update(project.id, { status: 'paused' } as never);
    const rb = mdb.repos.runbooks.create({
      project_id: project.id,
      name: 'Reboot',
      prompt: 'reboot the box',
      policy: 'auto',
      created_by: 'owner',
    } as never);
    // Both schedules are due (a fire that passed is kept and fired by the first tick on start).
    const due = '2026-01-01T09:00:00.000Z';
    const run = mdb.repos.schedules.create({
      project_id: project.id,
      name: 'nightly dev run',
      cron: '0 9 * * *',
      action: { kind: 'start_run', mode: 'dev' },
      next_run_at: due,
    } as never);
    const book = mdb.repos.schedules.create({
      project_id: project.id,
      name: 'weekly reboot',
      cron: '0 9 * * *',
      action: { kind: 'runbook', runbook_id: rb.id },
      next_run_at: due,
    } as never);
    const tokens = new TokenService({ repos: mdb.repos });
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
    });
    await app.ready();
    await vi.waitFor(() => {
      expect(mdb.repos.schedules.get(run.id)!.last_status).not.toBeNull();
      expect(mdb.repos.schedules.get(book.id)!.last_status).not.toBeNull();
    });
    const outcome = (id: string) => {
      const s = mdb.repos.schedules.get(id)!;
      return { status: s.last_status, error: (s.last_error ?? '').split('\n')[0]!.slice(0, 160) };
    };
    const chats = mdb.repos.runs.list({ project_id: project.id }).map((r) => `${r.mode} ${r.status}`);
    expect({ start_run: outcome(run.id), runbook: outcome(book.id), chats }).toEqual({
      start_run: { status: 'failed', error: expect.stringMatching(/project_paused|is paused/) },
      runbook: { status: 'failed', error: expect.stringMatching(/project_paused|is paused/) },
      chats: [],
    });
  });

  it("the owner's or a controller's Run now answer starts it by hand; a default answer is the schedule's", async () => {
    const project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const book = mdb.repos.schedules.create({
      project_id: project.id,
      name: 'weekly reboot',
      cron: '0 9 * * *',
      action: { kind: 'runbook', runbook_id: 'RB' },
    } as never);
    const actors: string[] = [];
    const schedules = new ScheduleService({
      repos: mdb.repos,
      runbooks: {
        get: () => undefined,
        run: (_id, _inputs, actor) => {
          actors.push(actor);
          return Promise.resolve({ id: 'R' });
        },
        ask: () => ({ id: 'I' }),
        note: () => undefined,
      },
      actions: {} as never,
    });
    for (const by of ['owner', 'controller:C1', 'auto']) {
      await schedules.onInboxAnswered({
        id: 'I',
        created_by: `schedule:${book.id}`,
        options: [
          { key: 'run', label: 'Run now' },
          { key: 'snooze', label: 'Later' },
        ],
        answer: { option: 'run', text: null, by, at: new Date().toISOString() },
      } as never);
    }
    expect(actors).toEqual(['owner', 'controller:C1', `schedule:${book.id}`]);
  });
});

describe('VM-2019 which starts a paused project refuses', () => {
  it('interactive sessions only for schedules, automations and device-triggered runbooks; never system', () => {
    for (const actor of ['schedule:S', 'automation:A', 'runbook:R']) {
      expect(automaticSession(actor), actor).toBe(true);
      expect(automaticStart(actor), actor).toBe(true);
    }
    for (const actor of ['system', 'scheduler', 'owner', 'controller:C', 'run:R']) {
      expect(automaticSession(actor), actor).toBe(false);
    }
    expect(automaticStart('system')).toBe(true);
    expect(automaticStart('owner')).toBe(false);
  });
});
