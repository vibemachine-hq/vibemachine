// VM-2222: a kept workspace terminal is tried again every hour, but a try that meets an unreachable master gives up
// after about 70 min of waiting (19 requests, 18 waits) without planning the next one: the retries end until the node restarts.
// Expected: SPEC 14.1 (VM-2300): "the node tries again (a minute later, then hourly, and on its next start) for 7
// days"; DECISIONS 2026-12-22: "A node can run for weeks, so waiting for its next start is too long".
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { RunExecutorOptions } from '../../../../packages/node/src/runs.js';
import { FakeRuntime } from '../../../../packages/shared/src/testing/index.js';
import { recorder, repo, until, within, world, type World } from './node-harness.js';

const TERM = '01M8B000000000000000000001';
let w: World;
beforeEach(async () => {
  w = await world();
});
afterEach(() => w.close());

/** A terminal whose push fails at its close; then `offline` answers of a channel that is down, then all is well. */
async function saved(offline: number): Promise<boolean> {
  const rt = new FakeRuntime();
  for (let i = 0; i < 20; i++) rt.script({ hang: true, exec: () => 'VIBEM_AUTOCOMMIT none\n' });
  const ex = w.executor(rt, {
    terminalStateDir: `${w.tmp}/terminals`,
    keptTerminalRetryMs: [5, 5], // 1 min, 1 h
    salvageRetryMs: [1], // 5 s … 5 min: gives up after 3 waits per step
  });
  const workspace = (ex as unknown as { opts: RunExecutorOptions }).opts.workspace;
  const push = workspace.push!;
  workspace.push = () => Promise.reject(new Error('connection refused'));
  let asked = 0;
  ex.attach({
    ...recorder().channel,
    requestSecrets: () => {
      const n = asked++;
      if (n > 0 && n <= offline)
        return Promise.reject(Object.assign(new Error('not connected'), { code: 'disconnected' }));
      return Promise.resolve({ VIBEM_GIT_PUSH_TOKEN: 'p' }); // secret-scan: allow (fake)
    },
  });
  const shell = await ex.workspaceShell({
    id: TERM,
    project_id: '01M8A0000000000000000000P1',
    project_slug: 'alpha',
    branch: `vibem/term-${TERM.toLowerCase()}`,
    repos: [repo] as never,
    memory_mb: 512,
  });
  expect(await shell.close()).toMatchObject({ kept: true });
  workspace.push = push;
  await until(() => asked > Math.min(offline, 4)); // the first try used up its requests
  return within(() => w.order.includes(`release ${TERM}`), 500);
}

it('control: a master that is back within one try gets the work', async () => {
  expect(await saved(2)).toBe(true);
});

it('a master that is back after a longer outage gets the work with the next hourly try', async () => {
  expect(await saved(4)).toBe(true);
});
