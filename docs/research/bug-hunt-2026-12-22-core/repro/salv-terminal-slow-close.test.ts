// VM-2222: the master waits 30 s for `terminal.close` (nodes/service.ts terminal()), but the node may commit for 60 s
// per repo and then push. When the answer comes too late (or the connection dropped meanwhile), the node reports the
// end nowhere else: the branch is pushed, the checkout removed, and the master never merges it or tells anyone.
// Expected: SPEC 14.1: an end the closer did not hear of is reported with the next `terminal.list`, then merged.
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { BRANCH, TERM, terminalWorld, tick } from './salv-world.js';

let db: MasterDatabase;
beforeEach(() => {
  db = memoryDb();
});
afterEach(() => db.close());

const pushed = [{ repo: 'workspace', branch: BRANCH, commits: 3 }];

it('a close whose push outlasts the request timeout is still merged', async () => {
  let finish = () => undefined as void;
  const w = terminalWorld(db, () => new Promise((r) => (finish = () => r({ pushed, errors: [] }))));
  await w.service.open({ kind: 'workspace', project: 'shop' }, 'owner');
  let expire = (_: Error) => undefined as void;
  w.channel.closeTimeout = new Promise<never>((_, reject) => (expire = reject));
  const closed = w.service.close(TERM, 'owner');
  await tick();
  expire(new Error('the node did not answer in time')); // after 30 s
  await expect(closed).rejects.toThrow(/did not answer/);
  finish(); // the push succeeds a little later
  await tick();
  for (let i = 0; i < 3; i++) await w.service.list(); // the next sweeps
  expect(w.merged).toEqual([{ id: TERM, pushed }]);
});
