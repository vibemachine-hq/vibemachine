// VM-2222: TerminalService.list() (the 30 s sweep, the Workbench page) takes a workspace terminal that is just being
// closed for one that is gone, because the node drops it from its list before it commits and pushes. The master then
// revokes the push token in mid-push and forgets the terminal, so the branch the close reports is not merged.
// Expected: SPEC 14.1 "pushes the branch, and with `terminal.merge: auto` (default) the master merges it".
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

function gated() {
  let finish = () => undefined as void;
  const w = terminalWorld(db, () => new Promise((r) => (finish = () => r({ pushed, errors: [] }))));
  return { ...w, finishPush: () => finish() };
}

it('control: a close that no list crosses merges the branch', async () => {
  const w = gated();
  await w.service.open({ kind: 'workspace', project: 'shop' }, 'owner');
  const closed = w.service.close(TERM, 'owner');
  await tick();
  w.finishPush();
  await closed;
  expect(w.merged).toEqual([{ id: TERM, pushed }]);
});

it('a list while the node pushes the closed terminal does not lose its merge', async () => {
  const w = gated();
  await w.service.open({ kind: 'workspace', project: 'shop' }, 'owner');
  const closed = w.service.close(TERM, 'owner');
  await tick();
  await w.service.list(); // the sweep, or the Workbench's terminal list
  w.finishPush();
  await closed;
  expect(w.merged).toEqual([{ id: TERM, pushed }]);
});

it('a list while the node pushes does not revoke the push token the node is using', async () => {
  const w = gated();
  await w.service.open({ kind: 'workspace', project: 'shop' }, 'owner');
  const closed = w.service.close(TERM, 'owner');
  await tick();
  await w.service.list();
  expect(w.revoked).toEqual([]);
  w.finishPush();
  await closed;
});

it('closing the terminal shown in the Workbench merges the branch (its socket ends first, then the page lists)', async () => {
  const w = gated();
  await w.service.open({ kind: 'workspace', project: 'shop' }, 'owner');
  // The attached browser: the node ends the client before it commits and pushes, api/terminals.ts closes the socket
  // with 1000 and TerminalPane.tsx onEnded() refreshes the list.
  const listed: Promise<unknown>[] = [];
  w.manager.attach(TERM, { data: () => undefined, end: () => void listed.push(w.service.list()) });
  const closed = w.service.close(TERM, 'owner');
  await tick();
  expect(listed).toHaveLength(1);
  w.finishPush();
  await closed;
  expect(w.merged).toEqual([{ id: TERM, pushed }]);
});
