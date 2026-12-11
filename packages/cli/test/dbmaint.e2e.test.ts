// `vibem admin db …` (task VM-461) against a real test master: copies, integrity, migrations, node status, secret
// scan and SQL (read, dry run, write).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

// A fresh master per test: the checks count what exists (VM-1528).
let m: TestMaster;
beforeEach(async () => {
  m = await startTestMaster();
});
afterEach(async () => {
  await m.close();
});

async function vibem(argv: string[], token = m.owner) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: token } });
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}

describe('vibem admin db (VM-461)', () => {
  it('backup, backups, integrity, migrations', async () => {
    const b = await vibem(['admin', 'db', 'backup', '--reason', 'before a repair']);
    expect(b.code, b.err.join('\n')).toBe(0);
    expect(b.out[0]).toMatch(/^copied to .*vibemachine\.db\.bak-\d{8}T\d{9}Z \(/);
    const list = await vibem(['admin', 'db', 'backups']);
    expect(list.out).toHaveLength(1);
    expect((await vibem(['admin', 'db', 'integrity'])).out).toEqual(['ok']);
    const mig = await vibem(['admin', 'db', 'migrations']);
    expect(mig.out[0]).toMatch(/^(\d+) of \1 applied$/);
    const apply = await vibem(['admin', 'db', 'migrations', '--apply']);
    expect(apply.code).toBe(1);
    expect(apply.err.join('\n')).toContain('no pending migrations');
  });

  it('node status, secret scan and SQL', async () => {
    const n = m.db.repos.nodes.create({ name: 'deck', url: 'http://deck', arch: 'amd64' } as never);
    m.db.repos.nodes.update(n.id, { status: 'draining' } as never);
    expect((await vibem(['admin', 'db', 'node-status', 'deck', 'ready'])).code).toBe(2);
    const fixed = await vibem(['admin', 'db', 'node-status', 'deck', 'ready', '--reason', 'left draining']);
    expect(fixed.code, fixed.err.join('\n')).toBe(0);
    expect(fixed.out[0]).toBe('node deck: status draining → ready (left draining)');
    expect(fixed.out[1]).toMatch(/^copy first: /);

    const scan = await vibem(['admin', 'db', 'scan-secrets']);
    expect(scan.code).toBe(0);
    expect(scan.out[0]).toMatch(/^\d+ values in \d+ tables scanned$/);

    const read = await vibem(['admin', 'db', 'sql', "SELECT name, status FROM nodes WHERE name = 'deck'"]);
    expect(read.out).toEqual(['name\tstatus', 'deck\tready']);
    const update = "UPDATE nodes SET status = 'cordoned' WHERE name = 'deck'";
    expect((await vibem(['admin', 'db', 'sql', update])).code).toBe(1);
    expect((await vibem(['admin', 'db', 'sql', update, '--dry-run'])).code).toBe(2);
    expect((await vibem(['admin', 'db', 'sql', update, '--write', '--dry-run'])).out).toEqual([
      'dry run (rolled back): 1 row(s) would change',
    ]);
    const write = await vibem(['admin', 'db', 'sql', update, '--write']);
    expect(write.out[0]).toBe('1 row(s) changed');
    expect(m.db.repos.nodes.get(n.id)?.status).toBe('cordoned');
  });

  it('stats (VM-1135): numbers for the owner and both controllers, no SQL; not for a run', async () => {
    const project = m.db.repos.projects.create({ slug: 'dbs', name: 'DB stats' });
    const run = m.db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
    } as never);
    const owner = await vibem(['admin', 'db', 'stats']);
    expect(owner.code, owner.err.join('\n')).toBe(0);
    expect(owner.out[0]).toMatch(/^:memory: {2}\d+ (B|KB|MB) {2}WAL 0 B {2}journal memory$/);
    expect(owner.out).toContain('growing with use (retention):');
    expect(
      owner.out.some((l) => /^ {2}events {2}\d+ rows .*activity log; \d+ days \[activity.retention_days\]$/.test(l)),
    ).toBe(true);
    expect(owner.out.some((l) => l.includes('[history.retention_days]'))).toBe(true);
    // Query timing (VM-1136): the statements of this master so far, then a reset.
    expect(owner.out.some((l) => /^slowest statements by total time since .* \(\d+ distinct\):$/.test(l))).toBe(true);
    expect(owner.out.some((l) => /^ {2}(read|write) {2}\d+× {2}total /.test(l))).toBe(true);
    const reset = await vibem(['admin', 'db', 'reset-queries']);
    expect(reset.code, reset.err.join('\n')).toBe(0);
    expect(reset.out[0]).toMatch(/^query timing reset at \d{4}-/);
    for (const scope of ['controller:global', `controller:${project.id}`]) {
      const token = m.tokens.create({ scope }).secret;
      const json = await vibem(['admin', 'db', 'stats', '--range', '7d', '--json'], token);
      expect(json.code, json.err.join('\n')).toBe(0);
      expect(JSON.parse(json.out.join('\n'))).toMatchObject({ file: ':memory:', history: { range: '7d', by: '15m' } });
      // Statistics only: the SQL console stays closed to controllers.
      expect((await vibem(['admin', 'db', 'sql', 'SELECT 1'], token)).code).not.toBe(0);
      expect((await vibem(['admin', 'db', 'reset-queries'], token)).code).not.toBe(0);
    }
    const runToken = m.tokens.create({ scope: `run:${run.id}` }).secret;
    expect((await vibem(['admin', 'db', 'stats'], runToken)).code).not.toBe(0);
    expect((await vibem(['admin', 'db', 'stats', '--range', '1y'])).code).toBe(2);
  });
});
