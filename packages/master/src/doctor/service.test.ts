// The self-test service (task VM-121): report, persistence, inbox items once per failure episode, schedule.
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import type { Node } from '@vibem/shared';
import { HealthEvents, nodeOfflineKey } from '../inbox/health-events.js';
import { HEALTH_REOPEN_COOLDOWN_MS } from '../inbox/health.js';
import { DOCTOR_CHECKS, nodeConnection, type DoctorCheckDef, type DoctorDeps } from './checks.js';
import { DoctorService } from './service.js';

const NOW = Date.parse('2026-11-29T12:00:00Z');

function setup(opts: { dataDir?: string | null; version?: string } = {}) {
  let now = NOW;
  const statuses: Record<string, 'ok' | 'warn' | 'fail'> = { disk: 'ok', tls: 'ok' };
  const checks: DoctorCheckDef[] = ['disk', 'tls'].map((id) => ({
    id,
    title: id,
    run: () => [
      { id, title: id, status: statuses[id]!, detail: `${id} detail`, fix: statuses[id] === 'ok' ? null : `fix ${id}` },
    ],
  }));
  const db = memoryDb();
  dbs.push(db);
  const items = () =>
    db.repos.inbox
      .list({ type: 'health' })
      .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  const events: { type: string; summary?: string }[] = [];
  const deps: DoctorDeps = { now: () => now, version: opts.version ?? '2.0.0', dataDir: opts.dataDir ?? null };
  const make = () =>
    new DoctorService({
      deps,
      checks,
      repos: db.repos,
      events: { publish: (e: { type: string; summary?: string }) => events.push(e) } as never,
      tickMs: 3_600_000,
      startDelayMs: 0,
    });
  return {
    make,
    statuses,
    items,
    events,
    deps,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const dirs: string[] = [];
const dbs: MasterDatabase[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const d of dbs.splice(0)) d.close();
});

describe('DoctorService', () => {
  it('runs the checks into a report with the worst status and counts, and publishes doctor.completed', async () => {
    const t = setup();
    t.statuses.tls = 'warn';
    const svc = t.make();
    expect(svc.state()).toEqual({ report: null, running: false, watched_at: null });
    const { report } = await svc.run('manual', 'owner');
    expect(report).toMatchObject({
      trigger: 'manual',
      vibem_version: '2.0.0',
      status: 'warn',
      counts: { ok: 1, warn: 1, fail: 0 },
    });
    expect(report!.checks.map((c) => [c.id, c.status, c.scope])).toEqual([
      ['disk', 'ok', 'master'],
      ['tls', 'warn', 'master'],
    ]);
    expect(t.events.at(-1)).toMatchObject({ type: 'doctor.completed', summary: expect.stringContaining('1 warning,') });
    expect(t.items()).toEqual([]); // warnings raise no inbox items
  });

  it('a failing check raises one urgent health item per episode; recovery resolves it (VM-125)', async () => {
    const t = setup();
    const svc = t.make();
    t.statuses.disk = 'fail';
    await svc.run('manual');
    expect(t.items()).toEqual([
      expect.objectContaining({
        type: 'health',
        title: 'Self-test: disk failed',
        context: expect.stringContaining('fix disk'),
        urgency: 'urgent',
        status: 'open',
        dedup_key: 'doctor:disk',
      }),
    ]);
    await svc.run('daily'); // still failing: no second item
    expect(t.items()).toHaveLength(1);
    t.advance(25 * 60_000);
    t.statuses.disk = 'ok';
    await svc.run('daily');
    expect(t.items()[0]).toMatchObject({ status: 'resolved' });
    expect(t.items()[0]!.context).toMatch(/Recovered after .+: the self-test passes again\./);
    t.statuses.disk = 'fail';
    t.statuses.tls = 'fail';
    await svc.run('daily'); // disk back within the cool-down reopens its item (VM-1619), a first one of tls
    const rows = () =>
      t
        .items()
        .map((i) => `${i.title}: ${i.status}`)
        .sort();
    expect(rows()).toEqual(['Self-test: disk failed (2×): open', 'Self-test: tls failed: open']);
    t.advance(60_000);
    t.statuses.disk = 'ok';
    await svc.run('daily');
    t.advance(HEALTH_REOPEN_COOLDOWN_MS);
    t.statuses.disk = 'fail';
    await svc.run('daily'); // after a quiet cool-down: a new episode
    expect(rows()).toEqual([
      'Self-test: disk failed (2×): resolved',
      'Self-test: disk failed: open',
      'Self-test: tls failed: open',
    ]);
  });

  it('keeps the last report in <data dir>/doctor.json (0600) across restarts; episodes survive the restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vibem-doctor-'));
    dirs.push(dir);
    const t = setup({ dataDir: dir });
    t.statuses.disk = 'fail';
    await t.make().run('manual');
    expect(statSync(join(dir, 'doctor.json')).mode & 0o777).toBe(0o600);
    const again = t.make();
    expect(again.state().report).toMatchObject({ status: 'fail', trigger: 'manual' });
    await again.run('daily');
    expect(t.items()).toHaveLength(1);
  });

  it('the first scheduled look waits startDelayMs; a run still in flight at stop records nothing', async () => {
    const t = setup();
    const delayed = new DoctorService({ deps: t.deps, checks: [], startDelayMs: 50, tickMs: 3_600_000 });
    delayed.start();
    expect(delayed.state().running).toBe(false);
    await new Promise((r) => setTimeout(r, 80));
    await delayed.idle();
    expect(delayed.state().report?.trigger).toBe('first');
    delayed.stop();
    let release!: () => void;
    const slow = new DoctorService({
      deps: t.deps,
      checks: [{ id: 'slow', title: 'slow', run: () => new Promise((r) => (release = () => r([]))) }],
      startDelayMs: 0,
    });
    slow.start();
    slow.stop();
    release();
    await slow.idle();
    expect(slow.state().report).toBeNull();
  });

  it('the activity summary counts warnings in the singular and plural (VM-415)', async () => {
    const t = setup();
    const svc = t.make();
    t.statuses.disk = 'warn';
    await svc.run('manual');
    t.statuses.tls = 'warn';
    await svc.run('upgrade');
    expect(t.events.filter((e) => e.type === 'doctor.completed').map((e) => e.summary)).toEqual([
      'self-test (manual): 0 failing, 1 warning, 1 ok',
      'self-test (upgrade): 0 failing, 2 warnings, 0 ok',
    ]);
  });

  it('concurrent runs share one execution', async () => {
    const t = setup();
    const svc = t.make();
    const [a, b] = await Promise.all([svc.run('manual'), svc.run('manual')]);
    expect(a.report).toBe(b.report);
    expect(t.events.filter((e) => e.type === 'doctor.completed')).toHaveLength(1);
  });

  it('schedule: runs at start without a report, then daily; after an upgrade it runs at start', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vibem-doctor-'));
    dirs.push(dir);
    const t = setup({ dataDir: dir });
    const svc = t.make();
    svc.start();
    await svc.idle();
    expect(svc.state().report?.trigger).toBe('first');
    // A fresh install's first self-test is no upgrade; one warning is singular (VM-415).
    expect(t.events.find((e) => e.type === 'doctor.completed')?.summary).toBe(
      'self-test (first start): 0 failing, 0 warnings, 2 ok',
    );
    svc.stop();
    // Same version, fresh report: nothing due at the next start.
    const same = t.make();
    same.start();
    await same.idle();
    expect(t.events.filter((e) => e.type === 'doctor.completed')).toHaveLength(1);
    same.stop();
    // A day later: daily run.
    t.advance(86_400_000);
    const later = t.make();
    later.start();
    await later.idle();
    expect(later.state().report?.trigger).toBe('daily');
    later.stop();
    // Another version on the same data dir: an upgrade run right away.
    const upgraded = setup({ dataDir: dir, version: '2.1.0' }).make();
    upgraded.start();
    await upgraded.idle();
    expect(upgraded.state().report).toMatchObject({ trigger: 'upgrade', vibem_version: '2.1.0' });
    upgraded.stop();
  });

  it('a node going offline while the self-test runs keeps its item open; Diagnostics shows the live state (VM-352)', async () => {
    const db = memoryDb(NOW);
    dbs.push(db);
    let now = NOW;
    let node = { id: 'N1', name: 'pi5', status: 'ready', last_heartbeat: null } as unknown as Node;
    const deps: DoctorDeps = { now: () => now, version: '2.0.0', dataDir: null, nodes: () => [node] };
    const health = new HealthEvents({ repos: db.repos, now: () => now });
    const offline = () => {
      node = { ...node, status: 'unreachable' };
      health.onEvent({ type: 'node.status', data: node });
    };
    // The node check reads the list (ready), then the node stops heartbeating while slower checks still run.
    const checks: DoctorCheckDef[] = [
      { id: 'node', title: 'Nodes', run: ({ nodes }) => nodes!().map((n) => nodeConnection(n)) },
      {
        id: 'slow',
        title: 'Slow',
        run: async () => {
          now += 5_000;
          offline();
          return [{ id: 'slow', title: 'Slow', status: 'ok', detail: 'fine', fix: null }];
        },
      },
    ];
    const svc = new DoctorService({ deps, checks, repos: db.repos, tickMs: 3_600_000, startDelayMs: 0 });
    const openItems = () => db.repos.inbox.list({ status: 'open', type: 'health' });
    const { report } = await svc.run('upgrade');
    // The report's own reading said ready, but the item raised after the checks started stays open.
    expect(openItems().map((i) => [i.dedup_key, i.title])).toEqual([[nodeOfflineKey('N1'), 'Node pi5 is offline']]);
    expect(db.repos.inbox.list({ status: 'resolved', type: 'health' })).toEqual([]);
    // Diagnostics (the served state) agrees with the Nodes pages: the node is offline.
    const conn = report!.checks.find((c) => c.id === 'node.connection')!;
    expect(conn).toMatchObject({ status: 'fail', node_id: 'N1', node_name: 'pi5', scope: 'node' });
    expect(conn.detail).toContain('pi5 is unreachable');
    expect(report).toMatchObject({ status: 'fail', counts: { ok: 1, warn: 0, fail: 1 } });
    // A later self-test while still offline: the same one item (no second one for the outage).
    now += 60_000;
    await svc.run('manual');
    expect(openItems()).toHaveLength(1);
    // Back ready: the item resolves (by the node event), and the report shows the node ready again.
    now += 60_000;
    node = { ...node, status: 'ready' };
    expect(health.onEvent({ type: 'node.status', data: node })).toMatchObject({ status: 'resolved' });
    expect(openItems()).toEqual([]);
    expect(svc.state().report!.checks.find((c) => c.id === 'node.connection')).toMatchObject({ status: 'ok' });
  });

  it('an item opened before the checks started still resolves when the check passes (VM-352)', async () => {
    const t = setup();
    t.statuses.disk = 'fail';
    const svc = t.make();
    await svc.run('manual');
    expect(t.items().map((i) => i.status)).toEqual(['open']);
    t.statuses.disk = 'ok';
    t.advance(60_000);
    await svc.run('manual');
    expect(t.items().map((i) => i.status)).toEqual(['resolved']);
  });

  it("the health watch's newer results replace the report's older ones in the served state (VM-605)", async () => {
    const t = setup();
    const svc = t.make();
    await svc.run('upgrade');
    expect(svc.state()).toMatchObject({ report: { status: 'ok' }, watched_at: null });
    // A tick older than the report changes nothing.
    svc.recordWatch([{ ...check('disk', 'fail'), detail: 'old reading' }], NOW - 1);
    expect(svc.state().report!.checks.find((c) => c.id === 'disk')).toMatchObject({ status: 'ok' });
    // A newer tick: its result shows, marked with when it was read; a result the report lacks is added.
    t.advance(120_000);
    svc.recordWatch([check('disk', 'fail'), check('outbox', 'warn')], NOW + 120_000);
    const { report, watched_at } = svc.state();
    expect(watched_at).toBe(new Date(NOW + 120_000).toISOString());
    expect(report!.checks.map((c) => [c.id, c.status, c.checked_at ?? null])).toEqual([
      ['disk', 'fail', new Date(NOW + 120_000).toISOString()],
      ['tls', 'ok', null],
      ['outbox', 'warn', new Date(NOW + 120_000).toISOString()],
    ]);
    expect(report).toMatchObject({ status: 'fail', counts: { ok: 1, warn: 1, fail: 1 }, trigger: 'upgrade' });
    // An unchanged reading keeps the report's own result (no "updated" mark).
    svc.recordWatch([check('disk', 'ok')], NOW + 240_000);
    expect(svc.state().report!.checks[0]!.checked_at).toBeUndefined();
    // The next full run is newer than the tick: its own results again.
    t.advance(60_000);
    t.statuses.disk = 'ok';
    svc.recordWatch([check('disk', 'fail')], NOW + 180_000);
    await svc.run('manual');
    expect(svc.state().report!.checks.find((c) => c.id === 'disk')).toMatchObject({ status: 'ok' });
  });

  it('Docker going down after an ok self-test shows at once: node.runtime fails from the heartbeat (VM-605)', async () => {
    let now = NOW;
    const hb = { at: new Date(NOW).toISOString(), docker_ok: true };
    let node = { id: 'N1', name: 'audit-live', status: 'ready', last_heartbeat: hb } as unknown as Node;
    const deps: DoctorDeps = { now: () => now, version: '2.0.0', dataDir: null, nodes: () => [node] };
    const checks = DOCTOR_CHECKS.filter((c) => c.id === 'node');
    const svc = new DoctorService({ deps, checks, tickMs: 3_600_000, startDelayMs: 0 });
    await svc.run('upgrade');
    const runtime = () => svc.state().report!.checks.find((c) => c.id === 'node.runtime');
    expect(runtime()).toMatchObject({ status: 'ok', detail: 'Docker on audit-live is running' });
    expect(runtime()!.checked_at).toBeUndefined();
    now += 60_000;
    const at = new Date(now).toISOString();
    node = { ...node, last_heartbeat: { ...hb, at, docker_ok: false } } as unknown as Node;
    expect(runtime()).toMatchObject({ status: 'fail', checked_at: at, node_id: 'N1' });
    expect(runtime()!.detail).toContain('not running');
    expect(svc.state().report).toMatchObject({ status: 'fail', counts: { fail: 1 } });
    // A report run before the node reported Docker at all still shows the failure.
    node = { ...node, last_heartbeat: { at } } as unknown as Node;
    await svc.run('manual');
    expect(runtime()).toBeUndefined();
    node = { ...node, last_heartbeat: { at, docker_ok: false } } as unknown as Node;
    expect(runtime()).toMatchObject({ status: 'fail', scope: 'node', node_name: 'audit-live', checked_at: at });
  });
});

function check(id: string, status: 'ok' | 'warn' | 'fail') {
  return {
    id,
    title: id,
    scope: 'master' as const,
    node_id: null,
    node_name: null,
    status,
    detail: `${id} detail`,
    fix: status === 'ok' ? null : `fix ${id}`,
  };
}
