// `vibem admin db …` (task VM-461) against a real test master: copies, integrity, migrations, node status, secret
// scan and SQL (read, dry run, write).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
beforeAll(async () => {
  m = await startTestMaster();
});
afterAll(async () => {
  await m.close();
});

async function vibem(argv: string[]) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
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
});
