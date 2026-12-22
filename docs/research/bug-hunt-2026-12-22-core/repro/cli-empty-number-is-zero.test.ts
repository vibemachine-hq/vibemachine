// VM-2222: an empty value of a number option counts as 0 (context.ts int(): Number('') === 0): `vibem node set board
// --max-runs "$MAX"` with MAX unset sets max_runs 0, so the node takes no run any more; exit 0, no warning.
// Expected: context.ts int() "must be an integer" -> usage error (exit 2), as for `--max-runs abc`.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../../../../packages/cli/src/index.js';
import { fakeIO } from '../../../../packages/cli/test/io.js';
import { startTestMaster, type TestMaster } from '../../../../packages/cli/test/master.js';

let m: TestMaster;
const io = () => fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, VIBEM_PROJECT: 'shop' } });
beforeEach(async () => {
  m = await startTestMaster();
  expect(await main(['project', 'new', 'Shop'], io())).toBe(0);
  expect(await main(['task', 'add', 'One'], io())).toBe(0);
});
afterEach(async () => {
  await m.close();
});

describe('VM-2222 empty number', () => {
  it('control: a word is refused', async () => {
    expect(await main(['task', 'set', 'SHO-1', '--attempts', 'abc', '-m', 'reset the count'], io())).toBe(2);
  });
  it('an empty value is refused, not 0', async () => {
    expect(await main(['task', 'set', 'SHO-1', '--attempts', '', '-m', 'reset the count'], io())).toBe(2);
  });
  it('an empty --limit of a list is refused as before', async () => {
    expect(await main(['task', 'ls', '--limit', ''], io())).toBe(2);
  });
});
