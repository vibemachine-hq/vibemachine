// `vibem-master doctor` (task VM-122): the self-test of a data dir with no master running — healthy, corrupt or
// missing database, stored nodes and accounts, TLS files; never writes to the database.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DoctorReport } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runAdmin } from '../admin.js';
import { createMasterDatabase } from '../db/index.js';
import { NodeTls } from '../tls/node-tls.js';
import { runLocalDoctor } from './local.js';

let dir: string;
const env = () => ({ VIBEM_DATA_DIR: dir, VIBEM_ROLE: 'master' });

function seed(): void {
  const db = createMasterDatabase({ path: join(dir, 'vibemachine.db') });
  db.repos.accounts.create({ provider: 'codex', name: 'work', kind: 'subscription', state: 'invalid' });
  const node = db.repos.nodes.create({ name: 'pi', arch: 'arm64' } as never);
  db.repos.nodes.update(node.id, { status: 'unreachable' });
  db.close();
  new NodeTls({ dir: join(dir, 'tls'), local: () => ({ dns: ['localhost'], ips: ['127.0.0.1'] }) }).ensure();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-local-doctor-'));
  chmodSync(dir, 0o700);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function doctor(args: string[] = []) {
  const lines: string[] = [];
  const { code, report } = await runLocalDoctor(args, { out: (l) => lines.push(l), env: env() });
  return { code, report, text: lines.join('\n') };
}

describe('vibem-master doctor', () => {
  it('reads the stored database read-only: integrity, migrations, nodes and accounts; TLS from the files', async () => {
    seed();
    const db = join(dir, 'vibemachine.db');
    const before = statSync(db).mtimeMs;
    const { code, report, text } = await doctor();
    const status = (id: string) => report.checks.find((c) => c.id === id)?.status;
    expect(status('db')).toBe('ok');
    expect(status('disk')).not.toBeUndefined();
    expect(status('tls.ca')).toBe('ok');
    expect(status('tls.server')).toBe('ok');
    expect(status('node.connection')).toBe('fail');
    expect(report.checks.find((c) => c.id.startsWith('account.'))).toMatchObject({ status: 'fail' });
    expect(code).toBe(1);
    expect(text).toContain('FAIL  pi · Node connection: pi is unreachable');
    expect(text).toContain('      fix: ');
    expect(text).toMatch(/self-test FAILED: 2 failing/);
    expect(statSync(db).mtimeMs).toBe(before);
  });

  it('a corrupt database is a fail with a restore hint, and the other checks still run', async () => {
    mkdirSync(join(dir, 'backups'), { mode: 0o700 });
    writeFileSync(join(dir, 'vibemachine.db'), 'this is not a database'.repeat(100), { mode: 0o600 });
    const { code, report } = await doctor();
    expect(report.checks[0]).toMatchObject({ id: 'db', status: 'fail', fix: expect.stringContaining('backups') });
    expect(report.checks.some((c) => c.id === 'disk')).toBe(true);
    expect(code).toBe(1);
  });

  it('a missing database is a fail pointing at VIBEM_DATA_DIR', async () => {
    const { report } = await doctor();
    expect(report.checks[0]).toMatchObject({
      id: 'db',
      status: 'fail',
      detail: expect.stringContaining('no database file'),
      fix: expect.stringContaining('VIBEM_DATA_DIR'),
    });
  });

  it('runs next to a running master holding the database open (WAL)', async () => {
    seed();
    const live = createMasterDatabase({ path: join(dir, 'vibemachine.db') });
    try {
      const { report } = await doctor();
      expect(report.checks.find((c) => c.id === 'db')?.status).toBe('ok');
    } finally {
      live.close();
    }
  });

  it('--json prints the report; as an admin command it exits 1 on a fail and 64 on an unknown option', async () => {
    seed();
    const out: string[] = [];
    const err: string[] = [];
    const io = {
      out: (l: string) => out.push(l),
      err: (l: string) => err.push(l),
      env: env(),
      readStdin: async () => '',
    };
    expect(await runAdmin(['doctor', '--json'], io)).toBe(1);
    const report = JSON.parse(out.join('\n')) as DoctorReport;
    expect(report).toMatchObject({ trigger: 'manual', status: 'fail' });
    expect(await runAdmin(['doctor', '--repair'], io)).toBe(64);
    expect(err.join('\n')).toContain('unknown option --repair');
    expect(readFileSync(join(dir, 'vibemachine.db')).length).toBeGreaterThan(0);
  });

  it('--fix (VM-30): makes the data dir private again, lists what it cannot fix, and checks again', async () => {
    seed();
    mkdirSync(join(dir, 'secrets'), { mode: 0o700 });
    writeFileSync(join(dir, 'secrets', 'key'), 'x', { mode: 0o600 });
    chmodSync(join(dir, 'secrets', 'key'), 0o644);
    chmodSync(join(dir, 'secrets'), 0o755);
    chmodSync(join(dir, 'vibemachine.db'), 0o644);
    const before = await doctor();
    expect(before.report.checks.find((c) => c.id === 'permissions')?.status).toBe('fail');
    const { report, text } = await doctor(['--fix']);
    expect(text).toMatch(/fixed: Data dir permissions: removed group\/other access from \d+ paths/);
    expect(text).toMatch(/not fixable here: Node connection \(pi\) — Check the machine/);
    expect(report.checks.find((c) => c.id === 'permissions')?.status).toBe('ok');
    expect(statSync(join(dir, 'secrets', 'key')).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'secrets')).mode & 0o777).toBe(0o700);
    // Nothing left to fix: the second --fix changes nothing.
    expect((await doctor(['--fix'])).text).not.toContain('fixed:');
  });
});
