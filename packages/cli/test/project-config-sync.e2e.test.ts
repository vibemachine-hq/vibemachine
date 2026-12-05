// `vibem project config-sync` (SPEC §17.25, task VM-24): status, turning the sync on (the file is committed), --now.
import { CONFIG_SYNC_PATH } from '@vibem/shared';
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
  const io = fakeIO();
  Object.assign(io, { env: { ...io.env, VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}

describe('vibem project config-sync (VM-24)', () => {
  it('shows the status, turns the sync on and syncs', async () => {
    expect((await vibem(['project', 'new', 'Sync Demo'])).code).toBe(0);
    const off = await vibem(['project', 'config-sync', 'sync-demo']);
    expect(off.code, off.err.join('\n')).toBe(0);
    expect(off.out[0]).toBe(`config sync: off — ${CONFIG_SYNC_PATH} in repo workspace@main`);

    const on = await vibem(['project', 'config-sync', 'sync-demo', '--on']);
    expect(on.code, on.err.join('\n')).toBe(0);
    expect(on.out).toContain('this sync: committed VibeMachine’s config');
    expect(on.out[0]).toMatch(/^config sync: ok/);

    const now = await vibem(['project', 'config-sync', 'sync-demo', '--now', '--json']);
    expect(now.code).toBe(0);
    expect(JSON.parse(now.out.join('\n'))).toMatchObject({ enabled: true, status: 'ok', action: 'none' });

    expect((await vibem(['project', 'config-sync', 'sync-demo', '--milestones'])).code).not.toBe(0);
    const offAgain = await vibem(['project', 'config-sync', 'sync-demo', '--off']);
    expect(offAgain.out[0]).toMatch(/^config sync: off/);
  });
});
