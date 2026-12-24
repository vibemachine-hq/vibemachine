/**
 * Runbooks (task 456): saved per project by the owner or its controller, run on demand as a chat whose first message
 * is the prompt with the inputs filled in; the newest run's end is recorded (`runbook.finished`) and its summary is
 * tagged `runbook`, `runbook:<name>`.
 */
import { runbookMessage, runbookTag, type Run, type Runbook } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { EventBus } from '../src/events/index.js';
import { MemoryService } from '../src/memory/index.js';
import { RunbookService } from '../src/runbooks/service.js';
import { RunSummaries } from '../src/runs/summary.js';
import { TaskService } from '../src/tasks/index.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
beforeEach(() => {
  db = memoryDb();
});
afterEach(() => db.close());

const steps = 'Connect to the TV at {{ip}} with adb.\nUninstall {{packages}}.\nReboot.';

describe('runbookMessage', () => {
  const rb = {
    name: 'Debloat TV',
    prompt: steps,
    inputs: [{ name: 'ip' }, { name: 'packages', default: 'com.tcl.ads' }],
    expected_result: 'No ad apps left after the reboot.',
    requires: { tools: ['adb'], devices: ['TCL TV'] },
  };

  it('fills inputs (defaults for missing ones) and adds inputs, needs and the expected result', () => {
    const msg = runbookMessage(rb, { ip: '10.0.1.50' });
    expect(msg).toContain('Run the runbook "Debloat TV".');
    expect(msg).toContain('Connect to the TV at 10.0.1.50 with adb.\nUninstall com.tcl.ads.');
    expect(msg).toContain('- ip = 10.0.1.50');
    expect(msg).toContain('Needs: adb, TCL TV.');
    expect(msg).toContain('Expected result: No ad apps left after the reboot.');
  });

  it('refuses a missing required input and unknown ones', () => {
    expect(() => runbookMessage(rb, {})).toThrow('input ip is required');
    expect(() => runbookMessage(rb, { ip: 'x', port: '5555' })).toThrow('unknown input: port');
    expect(() => runbookMessage({ ...rb, inputs: [{ name: 'a' }, { name: 'b' }] }, {})).toThrow(
      'inputs a, b are required',
    );
  });

  it('tags summaries with a slug of the name', () => {
    expect(runbookTag('Debloat TV')).toBe('runbook:debloat-tv');
    expect(runbookTag('Зняти показники!')).toBe('runbook:зняти-показники');
  });
});

describe('RunbookService', () => {
  const setup = () => {
    const events = new EventBus({ repos: db.repos });
    const project = db.repos.projects.create({ slug: 'tv', name: 'TV', kind: 'workshop' } as never);
    const started: string[] = [];
    const reserved: unknown[] = [];
    const service = new RunbookService({
      repos: db.repos,
      events,
      startChat: async (p, body, actor, opts) => {
        started.push(body.text);
        reserved.push(opts?.services);
        return db.repos.runs.create({
          project_id: p.id,
          mode: 'chat',
          provider: 'claude',
          model: 'm',
          effort: 'low',
          status: 'queued',
          task_ids: [],
          created_by: actor,
        } as never) as Run;
      },
    });
    return { events, project, started, reserved, service };
  };

  it('runs as a chat with the filled prompt, remembers the run and records its end', async () => {
    const { project, started, service } = setup();
    const rb = service.create(
      'tv',
      { name: 'Debloat TV', prompt: steps, inputs: [{ name: 'ip' }, { name: 'packages', default: 'a' }] },
      'owner',
    );
    expect(rb).toMatchObject({ project_id: project.id, policy: 'ask', requires: { tools: [], devices: [] } });
    expect(() => service.create('tv', { name: 'Debloat TV', prompt: 'x' }, 'owner')).toThrow(/already has/);
    await expect(service.run(rb.id, {}, 'owner')).rejects.toMatchObject({ statusCode: 400 });
    const run = await service.run(rb.id, { inputs: { ip: '10.0.0.7' } }, 'owner');
    expect(started[0]).toContain('Connect to the TV at 10.0.0.7');
    expect(db.repos.runbooks.get(rb.id)).toMatchObject({ last_run_id: run.id, last_run_at: null });
    expect(service.tagsFor(run)).toEqual(['runbook', 'runbook:debloat-tv']);
    service.onRunEnded({ ...run, status: 'stopped', reason: 'chat ended' });
    expect(db.repos.runbooks.get(rb.id)!.last_run_at).not.toBeNull();
    // A run is no edit: an open edit stays valid (VM-2578).
    expect(db.repos.runbooks.get(rb.id)!.version).toBe(rb.version);
    const finished = db.repos.events.list({ types: ['runbook.finished'] });
    expect(finished).toHaveLength(1);
    expect(finished[0]!.summary).toBe('runbook Debloat TV: stopped (chat ended)');
    // Another run's end is not this runbook's.
    service.onRunEnded({ id: '01KAAAAAAAAAAAAAAAAAAAAAAA', status: 'failed', reason: null });
    expect(db.repos.events.list({ types: ['runbook.finished'] })).toHaveLength(1);
  });

  it('test services it requires are reserved for its run; patch keeps, null drops them (VM-860)', async () => {
    const { reserved, service } = setup();
    const rb = service.create(
      'tv',
      {
        name: 'Heavy suites',
        prompt: 'Run the GitLab suite',
        requires: { resources: { memory_mb: 6144, pids: 4096 } },
      },
      'owner',
    );
    expect(rb.requires).toEqual({ tools: [], devices: [], resources: { memory_mb: 6144, pids: 4096 } });
    await service.run(rb.id, {}, 'owner');
    expect(reserved[0]).toEqual({ reservation: { memory_mb: 6144, pids: 4096 }, source: 'runbook Heavy suites' });
    const kept = service.patch(rb.id, { requires: { tools: ['docker'] } }, undefined, 'owner');
    expect(kept.requires).toEqual({ tools: ['docker'], devices: [], resources: { memory_mb: 6144, pids: 4096 } });
    const dropped = service.patch(rb.id, { requires: { resources: null } }, undefined, 'owner');
    expect(dropped.requires).toEqual({ tools: ['docker'], devices: [] });
    await service.run(rb.id, {}, 'owner');
    expect(reserved[1]).toBeUndefined();
  });

  it('a rename is refused for a taken name and publishes runbook.renamed (task VM-103)', () => {
    const { project, service } = setup();
    const rb = service.create('tv', { name: 'Debloat TV', prompt: 'x' }, 'owner');
    service.create('tv', { name: 'Reboot', prompt: 'y' }, 'owner');
    expect(() => service.patch(rb.id, { name: 'Reboot' }, undefined, 'owner')).toThrow(/already has/);
    expect(service.patch(rb.id, { name: 'Debloat the TV' }, undefined, 'owner').name).toBe('Debloat the TV');
    service.patch(rb.id, { prompt: 'z' }, undefined, 'owner'); // no rename
    const renamed = db.repos.events.list({ type: 'runbook.renamed' });
    expect(renamed).toHaveLength(1);
    expect(renamed[0]).toMatchObject({
      project_id: project.id,
      data: { runbook_id: rb.id, from: 'Debloat TV', name: 'Debloat the TV' },
    });
  });

  it('refuses steps with a placeholder that is no declared input (task 460)', () => {
    const { service } = setup();
    expect(() =>
      service.create('tv', { name: 'Bad', prompt: 'use {{nope}} and {{ip}}', inputs: [{ name: 'ip' }] }, 'owner'),
    ).toThrow(
      expect.objectContaining({ statusCode: 400, message: 'the steps use {{nope}} but the runbook has no such input' }),
    );
    const rb = service.create('tv', { name: 'Good', prompt: 'ping {{ip}}', inputs: [{ name: 'ip' }] }, 'owner');
    expect(() => service.patch(rb.id, { inputs: [] }, undefined, 'owner')).toThrow(/\{\{ip\}\}/);
    expect(() => service.patch(rb.id, { prompt: 'ping {{host}}' }, undefined, 'owner')).toThrow(/\{\{host\}\}/);
    expect(
      service.patch(rb.id, { prompt: 'ping {{host}}', inputs: [{ name: 'host' }] }, undefined, 'owner').prompt,
    ).toBe('ping {{host}}');
  });

  it("the run's generated summary carries the runbook tags", async () => {
    const { service } = setup();
    const rb = service.create('tv', { name: 'Reboot', prompt: 'reboot it' }, 'owner');
    const run = await service.run(rb.id, {}, 'owner');
    db.repos.runs.update(run.id, { status: 'succeeded', started_at: new Date().toISOString() } as never);
    const summaries = new RunSummaries({
      repos: db.repos,
      memory: new MemoryService({ db }),
      tasks: new TaskService({ db }),
      extraTags: (r) => service.tagsFor(r),
    });
    const { summary } = summaries.afterRun(db.repos.runs.get(run.id) as Run);
    expect(summary?.tags).toEqual(expect.arrayContaining(['runbook', 'runbook:reboot']));
  });
});

describe('runbooks API (task 456)', () => {
  let app: FastifyInstance;
  let owner: string;
  let ctlTv: string;
  let ctlOther: string;

  beforeEach(async () => {
    const tokens = new TokenService({ repos: db.repos });
    const tv = db.repos.projects.create({ slug: 'tv', name: 'TV' });
    const other = db.repos.projects.create({ slug: 'other', name: 'Other' });
    owner = tokens.create({ scope: 'owner' }).secret;
    ctlTv = tokens.create({ scope: `controller:${tv.id}` }).secret;
    ctlOther = tokens.create({ scope: `controller:${other.id}` }).secret;
    app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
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

  it('CRUD by the owner and the project controller; other projects get 403; run validates inputs', async () => {
    const body = {
      name: 'Debloat TV',
      prompt: steps,
      inputs: [{ name: 'ip' }, { name: 'packages', default: 'a' }],
      requires: { tools: ['adb'] },
    };
    expect((await call('POST', '/projects/tv/runbooks', ctlOther, body)).status).toBe(403);
    expect((await call('POST', '/projects/tv/runbooks', ctlTv, { ...body, inputs: [{ name: 'IP' }] })).status).toBe(
      400,
    );
    const created = await call('POST', '/projects/tv/runbooks', ctlTv, body);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const rb = created.body as unknown as Runbook;
    expect(rb).toMatchObject({
      created_by: expect.stringMatching(/^controller:/),
      requires: { tools: ['adb'], devices: [] },
    });
    expect((await call('POST', '/projects/tv/runbooks', owner, body)).status).toBe(409);
    expect(((await call('GET', '/projects/tv/runbooks', owner)).body.items as unknown[]).length).toBe(1);
    expect((await call('GET', `/runbooks/${rb.id}`, ctlOther)).status).toBe(403);
    expect((await call('PATCH', `/runbooks/${rb.id}`, ctlTv, { policy: 'auto' })).body.policy).toBe('auto');
    const missing = await call('POST', `/runbooks/${rb.id}/run`, owner, {});
    expect(missing.status).toBe(400);
    expect(JSON.stringify(missing.body)).toContain('input ip is required');
    expect((await call('POST', `/runbooks/${rb.id}/run`, ctlOther, { inputs: { ip: '1' } })).status).toBe(403);
    expect((await call('DELETE', `/runbooks/${rb.id}`, ctlTv)).status).toBe(200);
    expect((await call('GET', `/runbooks/${rb.id}`, owner)).status).toBe(404);
  });
});
