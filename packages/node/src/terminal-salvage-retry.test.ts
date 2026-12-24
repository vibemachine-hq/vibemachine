// VM-2482: the work of a closed workspace terminal is tried again every hour, also after a try that met an unreachable
// master for as long as it waits (about 70 min), and after one the master refused (SPEC 14.1, VM-2300).
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { RunExecutorOptions, SalvagedTerminal } from './runs.js';
import { FakeRuntime } from '@vibem/shared/testing';
import { recorder, repo, within, world, type World } from '../test/run-harness.js';

const TERM = '01M8B000000000000000000001';
let w: World;
beforeEach(async () => {
  w = await world();
});
afterEach(() => w.close());

/**
 * A terminal whose push fails at its close; then `failures` answers of the master with `code`, then all is well. Returns
 * whether its work was saved, and what the node reported.
 */
async function saved(failures: number, code: string) {
  const rt = new FakeRuntime();
  for (let i = 0; i < 20; i++) rt.script({ hang: true, exec: () => 'VIBEM_AUTOCOMMIT none\n' });
  const ex = w.executor(rt, {
    terminalStateDir: `${w.tmp}/terminals`,
    keptTerminalRetryMs: [5, 5], // 1 min, 1 h
    salvageRetryMs: [1], // 5 s … 5 min: gives up after 3 waits
  });
  const workspace = (ex as unknown as { opts: RunExecutorOptions }).opts.workspace;
  const push = workspace.push!;
  workspace.push = () => Promise.reject(new Error('connection refused'));
  const reports: SalvagedTerminal[] = [];
  ex.onTerminalSalvaged((e) => reports.push(e));
  let asked = 0;
  ex.attach({
    ...recorder().channel,
    requestSecrets: () => {
      const n = asked++;
      if (n > 0 && n <= failures) return Promise.reject(Object.assign(new Error('no credentials'), { code }));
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
  const ended = await within(() => reports.some((r) => !r.kept), 2000);
  const steps = w.order.filter((o) => /^(push|release) /.test(o)).map((o) => o.split(' ')[0]);
  return { saved: ended && steps.join() === 'push,release', reports };
}

it('a master that is back within one try gets the work', async () => {
  expect(await saved(2, 'disconnected')).toMatchObject({ saved: true, reports: [{ errors: [] }] });
});

it('a master that is back after a longer outage gets the work with a later try', async () => {
  // Two tries of 4 requests each found nobody: no failure, nothing to report before the end.
  expect(await saved(8, 'disconnected')).toMatchObject({ saved: true, reports: [{ errors: [] }] });
});

it('a refusal of the master deletes nothing: the checkout is kept and tried again', async () => {
  const { saved: ok, reports } = await saved(2, 'not_found');
  expect(ok).toBe(true);
  expect(reports).toMatchObject([
    { kept: true, errors: ['push: no credentials'] },
    { kept: true, errors: ['push: no credentials'] },
    { errors: [] },
  ]);
});
