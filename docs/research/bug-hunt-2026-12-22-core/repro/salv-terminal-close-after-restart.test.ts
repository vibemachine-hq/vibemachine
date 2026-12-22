// VM-2222: after a master restart, closing a workspace terminal that was open before is not treated as one: close()
// looks only at the sessions in memory and rebuilds one from the audit trail only for a `kept` answer. The pushed
// branch is not merged, the terminal's git tokens are never revoked and the terminal limit of the node starts at 0.
// Expected: SPEC 14.1: the master merges the branch of a closed terminal (terminal.merge: auto) and revokes its tokens
// when it ends; task 498: a restarted master "still audits and merges it".
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { BRANCH, TERM, terminalWorld, tick } from './salv-world.js';

let db: MasterDatabase;
beforeEach(() => {
  db = memoryDb();
});
afterEach(() => db.close());

const pushed = [{ repo: 'workspace', branch: BRANCH, commits: 2 }];
async function openedBeforeRestart() {
  const w = terminalWorld(db, async () => ({ pushed, errors: [] }));
  await w.service.open({ kind: 'workspace', project: 'shop' }, 'owner');
  const service = w.restartMaster();
  await service.list(); // the node reconnected; its terminal is listed as before
  return { ...w, service };
}

it('control: a terminal whose shell exits after the restart is merged and its tokens are revoked', async () => {
  const w = await openedBeforeRestart();
  w.exitShell();
  await tick();
  await w.service.list();
  expect(w.merged).toEqual([{ id: TERM, pushed }]);
  expect(w.revoked).toHaveLength(1);
});

it('control: without a restart the terminal counts for the limit', async () => {
  const w = terminalWorld(db, async () => ({ pushed, errors: [] }));
  await w.service.open({ kind: 'workspace', project: 'shop' }, 'owner');
  db.repos.nodes.update(w.node.id, { settings: { 'max_runs_per_mode.terminal': 1 } } as never);
  await expect(w.service.open({ kind: 'workspace', project: 'shop' }, 'owner')).rejects.toThrow(/terminal limit|takes workspace/);
});

it('a terminal the owner closes after the restart is merged', async () => {
  const w = await openedBeforeRestart();
  await w.service.close(TERM, 'owner');
  expect(w.merged).toEqual([{ id: TERM, pushed }]);
});

it('a terminal the owner closes after the restart loses its git tokens', async () => {
  const w = await openedBeforeRestart();
  await w.service.close(TERM, 'owner');
  expect(w.revoked).toHaveLength(1);
});

it('a terminal opened before the restart still counts for max_runs_per_mode.terminal', async () => {
  const w = await openedBeforeRestart();
  db.repos.nodes.update(w.node.id, { settings: { 'max_runs_per_mode.terminal': 1 } } as never);
  await expect(w.service.open({ kind: 'workspace', project: 'shop' }, 'owner')).rejects.toThrow(/terminal limit|takes workspace/);
});
