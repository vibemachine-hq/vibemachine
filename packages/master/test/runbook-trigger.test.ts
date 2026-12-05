/**
 * Runbook trigger "device came online" (task VM-31): a runbook with `trigger {kind: device_online, device}` starts
 * (policy auto) or asks to start (policy ask) when a matching device its project may use comes online — at most once
 * per online episode. Tested with fake device events: the service directly and a node heartbeat through the app.
 */
import type { Device, DiscoveredDevice, InboxItem, Node, Project, Run, Runbook } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { EventBus } from '../src/events/index.js';
import { RunbookService, triggerMatches } from '../src/runbooks/service.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
beforeEach(() => {
  db = memoryDb();
});
afterEach(() => db.close());

const TV: DiscoveredDevice = {
  kind: 'usb',
  match: { vendor: '18d1', product: '4ee7', serial: 'TCL0001' },
  name: 'Android TV (adb)',
  dev_path: '/dev/bus/usb/001/004',
};

describe('triggerMatches', () => {
  const d = { label: 'TCL TV', name: 'Android TV (adb)', match: { vendor: '18d1', product: '4ee7', serial: 'X1' } };
  it('matches the label, the discovered name and vendor:product[:serial], case-insensitive', () => {
    for (const device of ['tcl tv', ' TCL TV ', 'android tv (adb)', '18D1:4EE7', '18d1:4ee7:x1']) {
      expect(triggerMatches({ kind: 'device_online', device }, d), device).toBe(true);
    }
    for (const device of ['tcl', '18d1', '18d1:4ee7:x2', 'Android TV']) {
      expect(triggerMatches({ kind: 'device_online', device }, d), device).toBe(false);
    }
    // An empty label is no wildcard.
    expect(triggerMatches({ kind: 'device_online', device: 'x' }, { ...d, label: '', match: {} })).toBe(false);
  });
});

describe('RunbookService device trigger', () => {
  let project: Project;
  let node: Node;
  let started: string[];
  let asked: { id: string; projectId: string; title: string; context: string; options: string[] }[];
  let notes: { itemId: string; text: string }[];
  let service: RunbookService;

  beforeEach(() => {
    project = db.repos.projects.create({ slug: 'tv', name: 'TV', kind: 'workshop' } as never);
    node = db.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    started = [];
    asked = [];
    notes = [];
    service = new RunbookService({
      repos: db.repos,
      events: new EventBus({ repos: db.repos }),
      startChat: async (p, body, actor) => {
        started.push(body.text);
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
      ask: (projectId, input, actor) => {
        const item = db.repos.inbox.create({
          type: 'question',
          project_id: projectId,
          title: input.title,
          context: input.context,
          options: input.options,
          blocking: false,
          created_by: actor,
        } as never) as InboxItem;
        asked.push({ id: item.id, projectId, ...input, options: input.options.map((o) => o.key) });
        return item;
      },
      note: (itemId, text) => notes.push({ itemId, text }),
    });
  });

  const device = (patch: Partial<Device> = {}): Device => {
    const d = db.repos.devices.create({
      node_id: node.id,
      kind: TV.kind,
      match: TV.match,
      name: TV.name,
      dev_path: TV.dev_path,
      last_seen_at: new Date().toISOString(),
      connected: true,
      gpu: null,
    });
    return db.repos.devices.update(d.id, { label: 'TCL TV', all_projects: true, ...patch }) ?? d;
  };
  const triggered = () => db.repos.events.list({ types: ['runbook.triggered'] });
  const create = (policy: 'ask' | 'auto', deviceRef = 'tcl tv'): Runbook =>
    service.create(
      'tv',
      {
        name: `Debloat ${policy}`,
        prompt: 'Remove {{packages}}.',
        inputs: [{ name: 'packages', default: 'com.tcl.ads' }],
        policy,
        trigger: { kind: 'device_online', device: deviceRef },
      },
      'owner',
    );

  it('auto: starts once per online episode and again after the device went offline', async () => {
    const rb = create('auto');
    expect(rb.trigger).toEqual({ kind: 'device_online', device: 'tcl tv' });
    const d = device();
    await service.onDeviceConnected(d.id);
    await service.onDeviceConnected(d.id); // the same episode (a replayed or duplicate event)
    expect(started).toHaveLength(1);
    expect(started[0]).toMatch(/^The device "TCL TV" came online on pi\.\n\nRun the runbook "Debloat auto"/);
    expect(started[0]).toContain('Remove com.tcl.ads.');
    expect(db.repos.runbooks.get(rb.id)!.last_run_id).not.toBeNull();
    expect(triggered()).toHaveLength(1);
    expect(triggered()[0]).toMatchObject({
      actor: `runbook:${rb.id}`,
      project_id: project.id,
      data: { outcome: 'started', device: { id: d.id, name: 'TCL TV', node: 'pi' } },
    });

    service.onDeviceDisconnected(d.id);
    await service.onDeviceConnected(d.id);
    expect(started).toHaveLength(2);
  });

  it('ask: one non-blocking question; a new episode while it is open is a note; Run now starts it', async () => {
    const rb = create('ask', '18d1:4ee7');
    const d = device();
    await service.onDeviceConnected(d.id);
    expect(started).toHaveLength(0);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      projectId: project.id,
      title: 'Run runbook Debloat ask now?',
      options: ['run', 'skip'],
    });
    expect(asked[0]!.context).toContain('The device "TCL TV" came online on pi.');

    service.onDeviceDisconnected(d.id);
    await service.onDeviceConnected(d.id);
    expect(asked).toHaveLength(1);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.itemId).toBe(asked[0]!.id);
    expect(
      triggered()
        .map((e) => (e.data as { outcome: string }).outcome)
        .sort(),
    ).toEqual(['asked', 'asked_again']);

    const item = db.repos.inbox.get(asked[0]!.id)!;
    await service.onInboxAnswered({ ...item, answer: { option: 'run', by: 'owner' } as never });
    expect(started).toHaveLength(1);
    expect(started[0]).toContain('Run the runbook "Debloat ask"');
    expect(db.repos.runbooks.get(rb.id)!.last_run_id).not.toBeNull();

    await service.onInboxAnswered({ ...item, answer: { option: 'skip', by: 'owner' } as never });
    expect(started).toHaveLength(1);
    expect(db.repos.events.list({ types: ['runbook.skipped'] })).toHaveLength(1);
    // Other questions are not a runbook's.
    await service.onInboxAnswered({ ...item, created_by: 'owner', answer: { option: 'run', by: 'owner' } as never });
    expect(started).toHaveLength(1);
  });

  it('ignores other devices, devices the project may not use, disconnected devices and runbooks without trigger', async () => {
    service.create(
      'tv',
      { name: 'Other', prompt: 'x', policy: 'auto', trigger: { kind: 'device_online', device: 'other tv' } },
      'owner',
    );
    service.create('tv', { name: 'Plain', prompt: 'x', policy: 'auto' }, 'owner');
    await service.onDeviceConnected(device().id);
    expect(started).toHaveLength(0);

    create('auto'); // "tcl tv"
    await service.onDeviceConnected(device({ all_projects: false, allowed_projects: [] }).id);
    await service.onDeviceConnected(device({ connected: false }).id);
    await service.onDeviceConnected('01KAAAAAAAAAAAAAAAAAAAAAAA');
    expect(started).toHaveLength(0);
    await service.onDeviceConnected(device({ all_projects: false, allowed_projects: [project.id] }).id);
    expect(started).toHaveLength(1);
  });

  it('refuses a trigger while an input has no default; a removed trigger stops firing', async () => {
    const trigger = { kind: 'device_online' as const, device: 'tcl tv' };
    expect(() =>
      service.create('tv', { name: 'Bad', prompt: 'at {{ip}}', inputs: [{ name: 'ip' }], trigger }, 'owner'),
    ).toThrow(
      expect.objectContaining({ statusCode: 400, message: expect.stringMatching(/default for every input \(ip\)/) }),
    );
    const rb = service.create('tv', { name: 'Ok', prompt: 'at {{ip}}', inputs: [{ name: 'ip' }] }, 'owner');
    expect(() => service.patch(rb.id, { trigger }, undefined, 'owner')).toThrow(/default for every input/);
    service.patch(
      rb.id,
      { inputs: [{ name: 'ip', default: '10.0.1.5' }], trigger, policy: 'auto' },
      undefined,
      'owner',
    );
    expect(() => service.patch(rb.id, { inputs: [{ name: 'ip' }] }, undefined, 'owner')).toThrow(/default/);
    expect(service.patch(rb.id, { trigger: null }, undefined, 'owner').trigger).toBeNull();
    await service.onDeviceConnected(device().id);
    expect(started).toHaveLength(0);
  });
});

describe('device trigger through the app (a node heartbeat)', () => {
  let app: FastifyInstance;
  let owner: string;
  let node: Node;

  beforeEach(async () => {
    const tokens = new TokenService({ repos: db.repos });
    db.repos.projects.create({ slug: 'tv', name: 'TV' });
    owner = tokens.create({ scope: 'owner' }).secret;
    app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
    await app.ready();
    node = db.repos.nodes.create({ name: 'pi', arch: 'arm64' });
  });
  afterEach(async () => {
    await app.close();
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
  const heartbeat = (devices: DiscoveredDevice[]) =>
    (app.nodes as unknown as { onHeartbeat(id: string, hb: object): void }).onHeartbeat(node.id, {
      at: new Date().toISOString(),
      cpus: 4,
      devices,
    });
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const questions = () => db.repos.inbox.list({ status: 'open' }).filter((i) => i.created_by.startsWith('runbook:'));

  it('a device coming online asks once per episode; the answer goes back to the runbook', async () => {
    const created = await call('POST', '/projects/tv/runbooks', {
      name: 'Debloat TV',
      prompt: 'Remove the ad apps.',
      trigger: { kind: 'device_online', device: 'TCL TV' },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.trigger).toEqual({ kind: 'device_online', device: 'TCL TV' });
    const rb = created.body as unknown as Runbook;

    heartbeat([TV]); // a new device: no label yet, the project may not use it
    await settle();
    expect(questions()).toHaveLength(0);
    const dev = db.repos.devices.list(node.id)[0]!;
    expect((await call('PATCH', `/nodes/pi/devices/${dev.id}`, { label: 'TCL TV', all_projects: true })).status).toBe(
      200,
    );
    heartbeat([]); // unplugged
    heartbeat([TV]); // back: a new online episode
    await settle();
    heartbeat([TV]); // the same episode
    await settle();
    const open = questions();
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      title: 'Run runbook Debloat TV now?',
      blocking: false,
      created_by: `runbook:${rb.id}`,
    });

    // This master has no runner: Run now records the answer and says in the thread why nothing started.
    const answered = await call('POST', `/inbox/${open[0]!.id}/answer`, { option: 'run' });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    await settle();
    const thread = JSON.stringify(db.repos.inbox.get(open[0]!.id)!.thread);
    expect(thread).toContain('Runbook start failed: no node can take the run');
    expect(db.repos.events.list({ types: ['runbook.triggered'] })[0]!.data).toMatchObject({ outcome: 'failed' });
  });
});
