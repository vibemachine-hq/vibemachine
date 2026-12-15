// VM-1993: `vibem approve-request … --json` prints the created item as JSON and then, once approved, the plain line
// "approved by <who>: <text>" on stdout too (inbox.ts waitForApproval uses ctx.out), so stdout is no JSON document.
// Expected: waitForApproval's doc "Progress goes to stderr so `--json` output stays the item"; API.md: `--json` for
// full objects.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../../../../packages/cli/src/index.js';
import { fakeIO } from '../../../../packages/cli/test/io.js';
import { startTestMaster, type TestMaster } from '../../../../packages/cli/test/master.js';

let m: TestMaster;
beforeEach(async () => {
  m = await startTestMaster();
  expect(await main(['project', 'new', 'Gate Proj'], fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } }))).toBe(
    0,
  );
});
afterEach(async () => {
  await m.close();
});

describe('VM-1993 approve-request --json', () => {
  it('stdout stays one JSON document when the owner approves', async () => {
    const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
    const sleep = io.sleep!;
    // The owner approves while the agent waits (between two polls), as in packages/cli/test/inbox.e2e.test.ts.
    io.sleep = async (ms) => {
      const id = /"id":\s*"([0-9A-Z]{26})"/.exec(io.stdout.join('\n'))?.[1];
      if (id) {
        await fetch(`${m.url}/api/v1/inbox/${id}/answer`, {
          method: 'POST',
          headers: { authorization: `Bearer ${m.owner}`, 'content-type': 'application/json' },
          body: JSON.stringify({ option: 'approve', text: 'go ahead' }),
        });
      }
      await sleep(ms);
    };
    const code = await main(['approve-request', 'publish', 'Ship it', '-p', 'gate-proj', '--json'], io);
    expect(code, io.stderr.join('\n')).toBe(0);
    expect(() => JSON.parse(io.stdout.join('\n'))).not.toThrow();
  });
});
