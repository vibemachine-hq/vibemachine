// VM-2222: the node hands over what an ended workspace terminal pushed exactly once, in the answer to any
// `terminal.list`. Only TerminalService.list() reads that part; attach() and closeRun() (every run end) ask for the
// same list and throw `ended` and `kept` away, so the pushed branch is never merged and nobody hears of kept work.
// Expected: SPEC 14.1 "reported with the node's next `terminal.list` ... still audits and merges it".
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { BRANCH, TERM, terminalWorld, tick } from './salv-world.js';

let db: MasterDatabase;
beforeEach(() => {
  db = memoryDb();
});
afterEach(() => db.close());

const pushed = [{ repo: 'workspace', branch: BRANCH, commits: 1 }];

async function exited(kept = false) {
  const w = terminalWorld(db, async () => ({ pushed, errors: kept ? ['lib: refused'] : [], ...(kept ? { kept } : {}) }));
  await w.service.open({ kind: 'workspace', project: 'shop' }, 'owner');
  w.exitShell(); // the owner typed `exit`: the node commits, pushes and keeps the report for the next list
  await tick();
  const run = db.repos.runs.create({
    project_id: w.project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'succeeded',
  } as never);
  db.repos.runs.update(run.id, { node_id: w.node.id } as never);
  return { ...w, runId: run.id };
}

it('control: the sweep after a shell exit merges the branch', async () => {
  const w = await exited();
  await w.service.list();
  expect(w.merged).toEqual([{ id: TERM, pushed }]);
});

it('a run that ends on the node before the sweep does not lose the report', async () => {
  const w = await exited();
  await w.service.closeRun(w.runId); // app.ts: on every run.ended
  await w.service.list();
  expect(w.merged).toEqual([{ id: TERM, pushed }]);
});

it('an attach (another tab, or a reconnect to the ended terminal) before the sweep does not lose the report', async () => {
  const w = await exited();
  await expect(
    w.service.attach(TERM, { data: () => undefined, end: () => undefined } as never),
  ).rejects.toThrow(/not found/);
  await w.service.list();
  expect(w.merged).toEqual([{ id: TERM, pushed }]);
});

it('a run end before the sweep does not hide that work was not saved', async () => {
  const w = await exited(true);
  await w.service.closeRun(w.runId);
  await w.service.list();
  expect(db.repos.inbox.list({ project_id: w.project.id }).map((i) => i.title)).toEqual([
    `Work of terminal ${TERM} not saved yet`,
  ]);
});
