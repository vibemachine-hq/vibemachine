// VM-2222: an empty value of a number option counts as 0 (context.ts int(): Number('') === 0): `vibem node set board
// --max-runs "$MAX"` with MAX unset sets max_runs 0, so the node takes no run any more; exit 0, no warning. The same in
// the options that call Number() themselves (`node set --allocatable memory_mb=`, `runbook set --reserve-memory ""`).
// Expected: context.ts int() "must be an integer" -> usage error (exit 2), as for `--max-runs abc`; parseNodeSettingText
// (shared, node settings) refuses an empty number already.
import type { FetchLike } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../../../../packages/cli/src/index.js';
import { fakeIO } from '../../../../packages/cli/test/io.js';
import { startTestMaster, type TestMaster } from '../../../../packages/cli/test/master.js';

describe('VM-2222 empty number against a real master', () => {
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

  it('control: a word is refused', async () => {
    expect(await main(['task', 'set', 'SHO-1', '--attempts', 'abc', '-m', 'reset the count'], io())).toBe(2);
  });
  it('an empty value is refused, not 0', async () => {
    expect(await main(['task', 'set', 'SHO-1', '--attempts', '', '-m', 'reset the count'], io())).toBe(2);
  });
  it("an empty --max-runs is refused and the node's limit stays", async () => {
    const n = m.db.repos.nodes.create({ name: 'board', arch: 'arm64', capacity: { max_runs: 3 } } as never);
    const code = await main(['node', 'set', 'board', '--max-runs', ''], io());
    // While the bug is there: 0, so placement refuses every run on it (placement.ts "at its run limit").
    expect(m.db.repos.nodes.get(n.id)?.capacity.max_runs).toBe(3);
    expect(code).toBe(2);
  });
  it('an empty --limit of a list is refused as before', async () => {
    expect(await main(['task', 'ls', '--limit', ''], io())).toBe(2);
  });
});

describe('VM-2222 empty number: what the CLI sends', () => {
  const env = { VIBEM_API: 'http://127.0.0.1:3119', VIBEM_TOKEN: 'fake', VIBEM_PROJECT: 'shop' }; // secret-scan: allow (fake)
  /** Runs one command against a master that accepts everything; the bodies it was sent. */
  async function send(argv: string[]): Promise<{ code: number; bodies: string[] }> {
    const bodies: string[] = [];
    const fetch = ((_url: string, init?: { method?: string; body?: string }) => {
      if (init?.method && init.method !== 'GET') bodies.push(init.body ?? '');
      return Promise.resolve({
        ok: true,
        status: 200,
        statusText: '',
        headers: new Headers(),
        text: () => Promise.resolve(JSON.stringify({ id: '01MAAAAAAAAAAAAAAAAAAAAAAA', items: [] })),
      });
    }) as unknown as FetchLike;
    return { code: await main([...argv, '--json'], fakeIO({ env, fetch })), bodies };
  }
  // [command line up to the value, a good value, what an empty one does while the bug is there]
  const cases: [string[], string, string][] = [
    [['node', 'set', 'board', '--max-runs'], '3', 'max_runs 0: placement refuses every run'],
    [['node', 'set', 'board', '--allocatable'], 'memory_mb=4096', 'allocatable memory 0'],
    [['node', 'gc', 'board', '--apply', '--target-mb'], '5000', 'target_mb 0: frees all it may'],
    [['registry', 'cleanup', '--yes', '--keep'], '2', 'keep 0: every version of the project images goes'],
    [['runbook', 'set', '01MAAAAAAAAAAAAAAAAAAAAAAA', '--reserve-memory'], '512', 'a reservation of 0 MB'],
    [['account', 'set', 'codex', '--priority'], '3', 'priority 0'],
  ];
  for (const [argv, good, now] of cases) {
    it(`${argv.slice(0, 2).join(' ')} ${argv.at(-1)}: an empty number is refused (now: ${now})`, async () => {
      const control = await send([...argv, good]);
      expect(control.code).toBe(0);
      expect(control.bodies).toHaveLength(1);
      const r = await send([...argv, good.includes('=') ? good.replace(/=.*/, '=') : '']);
      expect(r, `sent ${r.bodies.join(' ')}`).toEqual({ code: 2, bodies: [] });
    });
  }
});
