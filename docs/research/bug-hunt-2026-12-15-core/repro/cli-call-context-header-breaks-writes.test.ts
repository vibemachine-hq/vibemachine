// VM-1993: inside a run every write command sends the x-vibem-call-context header (VM-1767) with its whole command line
// (Context constructor -> encodeCallContext: up to 2000 characters per field, URI-encoded JSON). A long non-ASCII
// argument (CJK text: 9 header bytes per character) exceeds node's 16 KiB request header limit, so the master answers
// 431 before any route runs and the write (here a task note) is lost; outside a run the same command works.
// Expected: the header is only context for an owner_action card (call-context.ts doc) and never makes a write fail.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../../../../packages/cli/src/index.js';
import { fakeIO } from '../../../../packages/cli/test/io.js';
import { startTestMaster, type TestMaster } from '../../../../packages/cli/test/master.js';

let m: TestMaster;
let key: string;
beforeEach(async () => {
  m = await startTestMaster();
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
  expect(await main(['project', 'new', 'Header Proj'], io)).toBe(0);
  const res = await fetch(`${m.url}/api/v1/projects/header-proj/tasks`, {
    method: 'POST',
    headers: { authorization: `Bearer ${m.owner}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Hand me over' }),
  });
  key = ((await res.json()) as { key: string }).key;
});
afterEach(async () => {
  await m.close();
});

/** A CLI call as a run session makes it (VIBEM_RUN_ID set: the call-context header goes along). */
async function inRun(argv: string[]) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, VIBEM_RUN_ID: '01M8A0000000000000000000R1' } });
  const code = await main(argv, io);
  return { code, err: io.stderr.join('\n') };
}

describe('VM-1993 call-context header of session writes', () => {
  const text = '交接说明：测试已全部通过，'.repeat(160); // 2080 CJK characters

  it('control (passes): the same long note outside a run (no call-context header) is written', async () => {
    const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
    const code = await main(['task', 'note', key, text], io);
    expect(code, io.stderr.join('\n')).toBe(0);
  });

  it('control (passes): a short note inside a run is written', async () => {
    const r = await inRun(['task', 'note', key, 'All done.']);
    expect(r.code, r.err).toBe(0);
  });

  it('a long note in Chinese inside a run is written (the header must not exceed the server limit)', async () => {
    const r = await inRun(['task', 'note', key, text]);
    expect(r.err).not.toMatch(/431|header/i);
    expect(r.code, r.err).toBe(0);
  });
});
