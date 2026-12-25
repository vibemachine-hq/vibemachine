// The self-test checks (SPEC §17.37, task VM-121), each against fakes.
import type { Account, Node } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { day, runChecks, type DoctorDeps, type DoctorFs } from './checks.js';

const NOW = Date.parse('2026-11-29T12:00:00Z');
const GB = 1024 ** 3;
const DAY = 86_400_000;

function fakeFs(over: Partial<DoctorFs> = {}): DoctorFs {
  return {
    statfs: () => ({ total_bytes: 100 * GB, free_bytes: 50 * GB }),
    stat: () => ({ mode: 0o40700, uid: 1000 }),
    list: () => [{ name: 'master-2026-11-28.db', mtime_ms: NOW - DAY }],
    read: () => JSON.stringify({ db: { file: 'vibemachine.db' } }),
    ...over,
  };
}

const node = (over: Partial<Node> = {}) =>
  ({
    id: 'N1',
    name: 'pi',
    status: 'ready',
    vibem_version: '1.0.0',
    last_heartbeat: { at: new Date(NOW).toISOString() },
    ...over,
  }) as unknown as Node;

const account = (over: Partial<Account> = {}) =>
  ({ id: 'A1', name: 'main', provider: 'claude', state: 'ok', nodes: ['N1'], limited_until: null, ...over }) as Account;

function deps(over: Partial<DoctorDeps> = {}): DoctorDeps {
  return {
    now: () => NOW,
    version: '1.0.0',
    dataDir: '/data',
    dbPath: '/data/vibemachine.db',
    fs: fakeFs(),
    uid: 1000,
    db: { integrity: () => 'ok', migrations: () => ({ applied: 50, known: 50, pending: [], unknown: 0 }) },
    nodes: () => [node()],
    clockSkew: () => 200,
    certs: () => [
      { name: 'ca', not_after: '2036-01-01T00:00:00Z' },
      { name: 'server', not_after: '2027-06-01T00:00:00Z' },
    ],
    accounts: () => [account()],
    gitProviders: () => Promise.resolve([{ name: 'gitea', ok: true }]),
    outboxLag: () => ({ push: 0, automations: 3 }),
    automationFailures: () => [],
    jobQueue: () => ({ queued: [], running: 1 }),
    ...over,
  };
}

const byId = async (d: DoctorDeps) => new Map((await runChecks(d)).map((c) => [c.id, c]));

describe('runChecks', () => {
  it('a healthy master and node: every check ok, no fixes', async () => {
    const checks = await runChecks(deps());
    expect(checks.map((c) => c.id)).toEqual([
      'db',
      'disk',
      'backups',
      'permissions',
      'node.connection',
      'node.version',
      'node.clock',
      'tls.ca',
      'tls.server',
      'account.A1',
      'git.gitea',
      'outbox',
      'automations',
      'jobs',
    ]);
    expect(checks.filter((c) => c.status !== 'ok')).toEqual([]);
    expect(checks.every((c) => c.fix === null)).toBe(true);
    expect(checks.find((c) => c.id === 'node.clock')).toMatchObject({ scope: 'node', node_id: 'N1', node_name: 'pi' });
  });

  it('job queue (VM-164): queued > 10 min with none running fails; > 60 min with some running warns', async () => {
    const q = (age_min: number, running: number) =>
      deps({ jobQueue: () => ({ queued: [{ id: 'J1', kind: 'gc', age_ms: age_min * 60_000 }], running }) });
    expect((await byId(q(3, 0))).get('jobs')!.status).toBe('ok');
    const stuck = (await byId(q(12, 0))).get('jobs')!;
    expect(stuck).toMatchObject({ status: 'fail', detail: '1 queued, the oldest (gc J1) for 12 min; 0 running' });
    expect(stuck.fix).toContain('job runner is stuck');
    expect((await byId(q(12, 1))).get('jobs')!.status).toBe('ok');
    expect((await byId(q(61, 1))).get('jobs')!.status).toBe('warn');
    expect((await byId(deps({ jobQueue: () => ({ queued: [], running: 0 }) }))).get('jobs')).toMatchObject({
      status: 'ok',
      detail: 'nothing waiting, 0 running',
    });
  });

  it('skips checks whose facts are not available (local doctor without DB or nodes)', async () => {
    const checks = await runChecks({ now: () => NOW, version: '1', dataDir: null });
    expect(checks).toEqual([]);
  });

  it('full disk → fail; low disk → warn', async () => {
    const full = await byId(deps({ fs: fakeFs({ statfs: () => ({ total_bytes: 100 * GB, free_bytes: 0.5 * GB }) }) }));
    expect(full.get('disk')).toMatchObject({ status: 'fail', fix: expect.stringContaining('vibem node gc') });
    const low = await byId(deps({ fs: fakeFs({ statfs: () => ({ total_bytes: 100 * GB, free_bytes: 10 * GB }) }) }));
    expect(low.get('disk')?.status).toBe('warn');
  });

  it('expired certificate → fail; expiring soon → warn', async () => {
    const m = await byId(
      deps({
        certs: () => [
          { name: 'ca', not_after: '2026-11-01T00:00:00Z' },
          { name: 'server', not_after: '2026-12-10T00:00:00Z' },
        ],
      }),
    );
    expect(m.get('tls.ca')).toMatchObject({ status: 'fail', detail: expect.stringContaining('expired') });
    expect(m.get('tls.ca')?.fix).toContain('re-join');
    expect(m.get('tls.server')).toMatchObject({ status: 'warn', fix: expect.stringContaining('Restart the master') });
  });

  it('offline node → fail with a fix; cordoned → warn; other version → warn; no clock check while offline', async () => {
    const off = await runChecks(deps({ nodes: () => [node({ status: 'unreachable', vibem_version: '0.9.0' })] }));
    expect(off.find((c) => c.id === 'node.connection')).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('unreachable'),
      fix: expect.stringContaining('docker logs vibem-node'),
    });
    expect(off.find((c) => c.id === 'node.version')?.status).toBe('warn');
    expect(off.find((c) => c.id === 'node.clock')).toBeUndefined();
    const cordoned = await byId(deps({ nodes: () => [node({ status: 'cordoned' })] }));
    expect(cordoned.get('node.connection')?.status).toBe('warn');
  });

  it('container runtime of a node without Docker that takes host runs is ok (VM-2705); Docker that went away is not', async () => {
    const hb = { at: '2026-11-30T10:00:00.000Z', docker_ok: false, runtimes: ['docker', 'host'] };
    const check = async (over: object) =>
      (await byId(deps({ nodes: () => [node({ last_heartbeat: { ...hb, ...over } as never })] }))).get('node.runtime');
    const none = await check({});
    expect(none?.status).toBe('ok');
    expect(none?.detail).toMatch(/has no Docker: its runs use the host runtime$/);
    const lost = await check({ docker_last_ok_at: hb.at });
    expect(lost?.status).toBe('fail');
    expect(lost?.detail).toMatch(/is not running \(container runs cannot start there\)$/);
  });

  it('container runtime (VM-30): docker_ok false → fail with a restart hint, true → ok, offline or unknown → no check', async () => {
    const hb = (docker_ok: boolean) => ({ at: '2026-11-30T10:00:00.000Z', docker_ok });
    const down = await byId(deps({ nodes: () => [node({ last_heartbeat: hb(false) })] }));
    expect(down.get('node.runtime')).toMatchObject({
      status: 'fail',
      node_id: 'N1',
      fix: expect.stringContaining('systemctl restart docker'),
    });
    expect((await byId(deps({ nodes: () => [node({ last_heartbeat: hb(true) })] }))).get('node.runtime')?.status).toBe(
      'ok',
    );
    const offline = await byId(deps({ nodes: () => [node({ status: 'unreachable', last_heartbeat: hb(false) })] }));
    expect(offline.has('node.runtime')).toBe(false);
    expect((await byId(deps({ nodes: () => [node({ last_heartbeat: null })] }))).has('node.runtime')).toBe(false);
  });

  it('clock skew: 10 s → warn, 2 min → fail, unknown → no check', async () => {
    expect((await byId(deps({ clockSkew: () => -10_000 }))).get('node.clock')).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining('behind'),
    });
    expect((await byId(deps({ clockSkew: () => 120_000 }))).get('node.clock')?.status).toBe('fail');
    expect((await byId(deps({ clockSkew: () => null }))).has('node.clock')).toBe(false);
  });

  it('invalid account → fail with a login hint; exhausted or a node login on no node → warn; vault credentials need no node', async () => {
    const m = await runChecks(
      deps({
        accounts: () => [
          account({ state: 'invalid' }),
          account({ id: 'A2', name: 'b', state: 'exhausted' }),
          account({ id: 'A3', name: 'c', nodes: [], secret: null }),
          // A vault credential works on every node (VM-211): no node login needed.
          account({ id: 'A4', name: 'd', nodes: [], secret: 'CLAUDE_TOKEN_MAIN' }),
        ],
      }),
    );
    expect(m.find((c) => c.id === 'account.A1')).toMatchObject({
      status: 'fail',
      fix: expect.stringContaining('Log in'),
    });
    expect(m.find((c) => c.id === 'account.A2')?.status).toBe('warn');
    expect(m.find((c) => c.id === 'account.A3')).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining('no node'),
    });
    expect(m.find((c) => c.id === 'account.A4')).toMatchObject({
      status: 'ok',
      detail: expect.stringMatching(/^ok, vault credential, usable on every node, login not proven yet/),
    });
  });

  it('a node login refused (run or login check, VM-2208): fail on its only node, warn while others work', async () => {
    const refused = { state: 'invalid', reason: 'HTTP 401: token revoked', invalid_at: null, last_ok_at: null };
    const m = await runChecks(
      deps({
        accounts: () => [
          account({ id: 'A1', name: 'solo', secret: null, node_states: { N1: refused } } as Partial<Account>),
          account({
            id: 'A2',
            name: 'two',
            secret: null,
            nodes: ['N1', 'N2'],
            node_states: { N1: refused },
          } as Partial<Account>),
        ],
      }),
    );
    expect(m.find((c) => c.id === 'account.A1')).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('token revoked'),
      fix: expect.stringContaining('vibem account login solo --node'),
    });
    expect(m.find((c) => c.id === 'account.A2')).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining('runs use it elsewhere'),
    });
  });

  it('an ok account says when its login was last proven (VM-2208)', async () => {
    const m = await runChecks(
      deps({
        accounts: () => [
          account({ id: 'A1', checked_at: new Date(NOW - 5 * 3_600_000).toISOString() }),
          account({
            id: 'A2',
            name: 'fresh',
            node_states: {
              N1: { state: 'ok', reason: null, invalid_at: null, last_ok_at: new Date(NOW - 60_000).toISOString() },
            },
          } as Partial<Account>),
        ],
      }),
    );
    expect(m.find((c) => c.id === 'account.A1')?.detail).toMatch(/login proven 5 h ago$/);
    expect(m.find((c) => c.id === 'account.A2')?.detail).toMatch(/login proven within the hour$/);
  });

  it('an account whose vault secret is gone (VM-1247): fail, or warn while node logins still work', async () => {
    const m = await runChecks(
      deps({
        accounts: () => [
          account({ id: 'A1', name: 'gone', nodes: [], secret: 'CLAUDE_SETUP_TOKEN' }),
          account({ id: 'A2', name: 'half', nodes: ['n1'], secret: 'CODEX_KEY' }),
          account({ id: 'A3', name: 'fine', nodes: [], secret: 'PRESENT' }),
        ],
        secretExists: (name) => name === 'PRESENT',
      }),
    );
    expect(m.find((c) => c.id === 'account.A1')).toMatchObject({
      status: 'fail',
      detail: 'vault secret CLAUDE_SETUP_TOKEN not found: runs on gone fail',
      fix: expect.stringContaining('vibem secret set CLAUDE_SETUP_TOKEN'),
    });
    expect(m.find((c) => c.id === 'account.A2')).toMatchObject({
      status: 'warn',
      detail: 'vault secret CODEX_KEY not found: half works only on the 1 node(s) it is logged in on',
    });
    expect(m.find((c) => c.id === 'account.A3')).toMatchObject({ status: 'ok' });
  });

  it('dates in details read as a day, not a raw ISO timestamp (VM-735)', async () => {
    expect(day('2036-11-29T02:38:59.000Z')).toBe('29 Nov 2036');
    expect(day('not a date')).toBe('not a date');
    const m = await byId(deps());
    expect(m.get('tls.ca')?.detail).toMatch(/^valid until \d{1,2} [A-Z][a-z]{2} \d{4}$/);
  });

  it('database: integrity error or pending migrations → fail; newer schema → warn', async () => {
    const broken = await byId(
      deps({
        db: { integrity: () => 'row 3 missing', migrations: () => ({ applied: 1, known: 1, pending: [], unknown: 0 }) },
      }),
    );
    expect(broken.get('db')).toMatchObject({ status: 'fail', fix: expect.stringContaining('backups') });
    const pending = await byId(
      deps({
        db: {
          integrity: () => 'ok',
          migrations: () => ({ applied: 48, known: 50, pending: ['0012_a', '0049_b'], unknown: 0 }),
        },
      }),
    );
    expect(pending.get('db')).toMatchObject({
      status: 'fail',
      detail: '2 of 50 migrations not applied (0012_a, 0049_b)',
    });
    // VM-455: a skipped older migration fails even when the row count matches (a newer build's migration applied).
    const skipped = await byId(
      deps({
        db: {
          integrity: () => 'ok',
          migrations: () => ({ applied: 49, known: 50, pending: ['0067_fts'], unknown: 1 }),
        },
      }),
    );
    expect(skipped.get('db')).toMatchObject({ status: 'fail', detail: expect.stringContaining('0067_fts') });
    const newer = await byId(
      deps({ db: { integrity: () => 'ok', migrations: () => ({ applied: 50, known: 50, pending: [], unknown: 1 }) } }),
    );
    expect(newer.get('db')).toMatchObject({ status: 'warn', detail: expect.stringContaining('1 migration this') });
  });

  it('backups: none or older than a week → warn', async () => {
    expect((await byId(deps({ fs: fakeFs({ list: () => [] }) }))).get('backups')?.status).toBe('warn');
    const old = await byId(deps({ fs: fakeFs({ list: () => [{ name: 'a.db', mtime_ms: NOW - 9 * DAY }] }) }));
    expect(old.get('backups')).toMatchObject({ status: 'warn', detail: expect.stringContaining('9 days') });
  });

  it('backups: none yet on a master younger than its first backup interval → ok (VM-1854)', async () => {
    const none = fakeFs({ list: () => [] });
    const at = (setup_at: string | null, interval_hours: number | null = 24) =>
      byId(deps({ fs: none, backupSchedule: () => ({ interval_hours, setup_at }) })).then((r) => r.get('backups'));
    expect(await at(new Date(NOW - 5 * 60_000).toISOString())).toMatchObject({
      status: 'ok',
      detail: expect.stringContaining('first scheduled one is due within 24 h'),
    });
    expect((await at(null))?.status).toBe('ok'); // before the owner setup
    expect((await at(new Date(NOW - 25 * 3_600_000).toISOString()))?.status).toBe('warn');
    expect((await at(new Date(NOW - 5 * 60_000).toISOString(), null))?.status).toBe('warn'); // scheduled backups off
  });

  it('backups: full backups count, in the configured directory (task VM-6)', async () => {
    const seen: string[] = [];
    const fs = fakeFs({
      list: (dir) => {
        seen.push(dir);
        return [
          { name: 'vibem-backup-20261203T100000000Z', mtime_ms: NOW - DAY },
          { name: 'vibem-backup-20261203T110000000Z.partial', mtime_ms: NOW },
          { name: 'notes.txt', mtime_ms: NOW },
        ];
      },
    });
    const r = await byId(deps({ fs, backupsDir: () => '/mnt/backups' }));
    expect(seen).toContain('/mnt/backups');
    expect(r.get('backups')).toMatchObject({
      status: 'ok',
      detail: expect.stringContaining('vibem-backup-20261203T100000000Z, 24 h old (1 in total)'),
    });
  });

  it('backups: one of chosen parts without the database is no backup to restore from (VM-2384)', async () => {
    const at = (names: Record<string, number>) =>
      byId(
        deps({
          fs: fakeFs({
            list: () => Object.entries(names).map(([name, age]) => ({ name, mtime_ms: NOW - age })),
            read: (p) => (p.includes('T10') ? '{"db":{}}' : p.includes('T11') ? '{"db":null}' : null),
          }),
        }),
      ).then((r) => r.get('backups'));
    const full = 'vibem-backup-20261203T100000000Z';
    const part = 'vibem-backup-20261203T110000000Z';
    const unreadable = 'vibem-backup-20261203T120000000Z';
    expect(await at({ [part]: 0, [unreadable]: 0 })).toMatchObject({
      status: 'warn',
      detail: expect.stringMatching(/^no backup with the database in .* yet \(2 without it\)$/),
    });
    expect(await at({ [full]: 9 * DAY, [part]: 0 })).toMatchObject({ status: 'warn' });
    expect(await at({ [full]: DAY, [part]: 0 })).toMatchObject({
      status: 'ok',
      detail: expect.stringContaining(`${full}, 24 h old (1 in total, 1 more without the database)`),
    });
  });

  it('permissions: world-readable or foreign owner → fail; group-readable file → warn', async () => {
    const world = await byId(
      deps({ fs: fakeFs({ stat: (p) => ({ mode: p === '/data' ? 0o40755 : 0o100600, uid: 1000 }) }) }),
    );
    expect(world.get('permissions')).toMatchObject({
      status: 'fail',
      fix: expect.stringContaining('chmod -R go-rwx /data'),
    });
    const foreign = await byId(deps({ fs: fakeFs({ stat: () => ({ mode: 0o40700, uid: 0 }) }) }));
    expect(foreign.get('permissions')?.status).toBe('fail');
    const group = await byId(
      deps({ fs: fakeFs({ stat: (p) => ({ mode: p === '/data/vibemachine.db' ? 0o100640 : 0o40700, uid: 1000 }) }) }),
    );
    expect(group.get('permissions')?.status).toBe('warn');
    const missing = await byId(deps({ fs: fakeFs({ stat: () => null }) }));
    expect(missing.get('permissions')).toMatchObject({ status: 'fail', detail: '/data does not exist' });
  });

  it('git provider down → fail; outbox lag → warn/fail; failing automations → warn', async () => {
    const m = await byId(
      deps({
        gitProviders: () => Promise.resolve([{ name: 'gitea', ok: false, error: '401 Unauthorized' }]),
        outboxLag: () => ({ push: 20_000 }),
        automationFailures: () => [{ name: 'nightly', failures: 2, last_error: 'exit 1' }],
      }),
    );
    expect(m.get('git.gitea')).toMatchObject({ status: 'fail', detail: expect.stringContaining('401') });
    expect(m.get('outbox')).toMatchObject({ status: 'fail', detail: expect.stringContaining('push 20000') });
    expect(m.get('automations')).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining('nightly: 2 failures'),
    });
    expect((await byId(deps({ outboxLag: () => ({ push: 1500 }) }))).get('outbox')?.status).toBe('warn');
  });

  it('outbox lag reads "no lag" when nothing is behind, one event in the singular (VM-415)', async () => {
    const lag = async (l: Record<string, number>) => (await byId(deps({ outboxLag: () => l }))).get('outbox');
    expect(await lag({ push: 0, automations: 0 })).toMatchObject({ status: 'ok', detail: 'no lag' });
    expect((await lag({ push: 1 }))?.detail).toBe('largest lag: push 1 event behind');
    expect((await lag({ push: 0, automations: 3 }))?.detail).toBe('largest lag: automations 3 events behind');
  });

  it('a check that throws is a fail, not an exception', async () => {
    const m = await byId(
      deps({
        fs: fakeFs({
          statfs: () => {
            throw new Error('ENOENT');
          },
        }),
      }),
    );
    expect(m.get('disk')).toMatchObject({ status: 'fail', detail: 'the check failed: ENOENT' });
  });
});

describe('runChecks (task VM-126)', () => {
  it('preview DNS: resolves → ok, off → ok, wrong or no answer → warn with the settings hint', async () => {
    const dns = (r: { off: boolean; ok: boolean; message: string }) =>
      byId(deps({ previewDns: () => Promise.resolve({ host: 'x-1.example.org', ...r }) }));
    expect((await dns({ off: false, ok: true, message: 'resolves to 10.0.1.5' })).get('preview_dns')?.status).toBe(
      'ok',
    );
    expect((await dns({ off: true, ok: false, message: 'off' })).get('preview_dns')).toMatchObject({
      status: 'ok',
      detail: expect.stringContaining('path mode'),
    });
    expect(
      (await dns({ off: false, ok: false, message: 'x-1.example.org does not resolve' })).get('preview_dns'),
    ).toMatchObject({
      status: 'warn',
      fix: expect.stringContaining('Settings → Preview DNS'),
    });
  });

  it('node tools: failed preinstalls → warn per node with the tools; none run yet → no check', async () => {
    const failing = await byId(
      deps({
        toolPreinstall: () => ({
          finished_at: '2026-11-29T10:00:00Z',
          ok: 3,
          failed: [{ name: 'gh', error: 'npm 404' }],
        }),
      }),
    );
    expect(failing.get('node.tools')).toMatchObject({
      status: 'warn',
      node_name: 'pi',
      detail: expect.stringContaining('gh (npm 404)'),
      fix: expect.stringContaining('tools.exclude.pi'),
    });
    const fine = await byId(deps({ toolPreinstall: () => ({ finished_at: 'x', ok: 4, failed: [] }) }));
    expect(fine.get('node.tools')?.status).toBe('ok');
    expect((await byId(deps({ toolPreinstall: () => null }))).has('node.tools')).toBe(false);
  });
});
