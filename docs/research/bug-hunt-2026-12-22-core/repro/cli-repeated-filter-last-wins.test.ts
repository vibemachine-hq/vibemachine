// VM-2222: `--filter status=ready --filter status=backlog` silently keeps only the last value (context.ts listQuery):
// `vibem task ls` prints the backlog tasks only, without a word. VM-854 closed this for flags (`--status a --status b`)
// and VM-912 for a flag plus --filter; two --filter of one field and operator is the path left open.
// Expected: API.md "A single-value option given twice with different values is a usage error, never 'the last one
// wins'" and VM-854 "Never silently use the last value. Apply this to every list command": both values or exit 2.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../../../../packages/cli/src/index.js';
import { fakeIO } from '../../../../packages/cli/test/io.js';
import { startTestMaster, type TestMaster } from '../../../../packages/cli/test/master.js';

let m: TestMaster;
const io = () => fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, VIBEM_PROJECT: 'shop' } });
beforeEach(async () => {
  m = await startTestMaster();
  expect(await main(['project', 'new', 'Shop'], io())).toBe(0);
  expect(await main(['task', 'add', 'Ready one'], io())).toBe(0);
  expect(await main(['task', 'add', 'Backlog one', '--backlog'], io())).toBe(0);
});
afterEach(async () => {
  await m.close();
});

describe('VM-2222 repeated --filter', () => {
  it('control: a comma list gives both', async () => {
    const o = io();
    expect(await main(['task', 'ls', '--filter', 'status=ready,backlog'], o)).toBe(0);
    expect(o.stdout.join('\n')).toContain('Ready one');
    expect(o.stdout.join('\n')).toContain('Backlog one');
  });
  it('two --filter of one field are both applied or refused, never the last one only', async () => {
    const o = io();
    const code = await main(['task', 'ls', '--filter', 'status=ready', '--filter', 'status=backlog'], o);
    const both = o.stdout.join('\n').includes('Ready one') && o.stdout.join('\n').includes('Backlog one');
    expect(code === 2 || both, `exit ${code}, printed:\n${o.stdout.join('\n')}`).toBe(true);
  });
});
