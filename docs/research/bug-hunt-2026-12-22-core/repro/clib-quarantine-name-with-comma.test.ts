// VM-2222: `vibem test quarantine <file> <name>` looks the record up with `filter[name]=<name>`; the list API splits a
// filter value at its commas ("any of"), so a test whose name has a comma is never found, neither to quarantine it nor
// to lift the quarantine. Expected: the record `vibem test flakes` lists is found by its file and name (VM-1669).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../../../../packages/cli/src/index.js';
import { fakeIO } from '../../../../packages/cli/test/io.js';
import { startTestMaster, type TestMaster } from '../../../../packages/cli/test/master.js';

let m: TestMaster;
beforeAll(async () => {
  m = await startTestMaster();
  m.db.repos.projects.create({ slug: 'shop', name: 'Shop' });
});
afterAll(async () => {
  await m.close();
});

async function vibem(argv: string[]) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, VIBEM_PROJECT: 'shop' } });
  const code = await main(argv, io);
  return { code, out: io.stdout.join('\n'), err: io.stderr.join('\n') };
}

const FILE = 'packages/web/src/cart.test.ts';

describe('vibem test quarantine', () => {
  it('control: a test without a comma in its name is quarantined', async () => {
    expect((await vibem(['test', 'flaky', FILE, 'cart > adds an item'])).code).toBe(0);
    const q = await vibem(['test', 'quarantine', FILE, 'cart > adds an item']);
    expect(q.err).toBe('');
    expect(q.out).toContain('quarantined');
  });

  it('a test with a comma in its name is quarantined too', async () => {
    const name = 'cart > adds, changes and removes an item';
    expect((await vibem(['test', 'flaky', FILE, name])).code).toBe(0);
    expect((await vibem(['test', 'flakes'])).out).toContain(name);
    const q = await vibem(['test', 'quarantine', FILE, name]);
    expect(q.err).toBe('');
    expect(q.out).toContain('quarantined');
  });
});
