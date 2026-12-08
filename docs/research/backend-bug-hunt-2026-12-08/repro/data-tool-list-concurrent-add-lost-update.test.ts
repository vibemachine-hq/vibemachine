// VM-1223 repro (data): POST /tools/list (ToolListService.edit, SPEC §17.32.1) reads the project (and the global tool
// list) before it awaits the nixpkgs check of new attributes, then writes `tools.project` (an array: replaced whole by
// the merge patch) computed from that stale read. Two overlapping adds — two runs/controllers each `vibem tool add`ing
// an uncatalogued nixpkgs attribute, or an owner edit during the check — lose all but the last write.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { ConfigService } from '../../../../packages/master/src/config/index.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { projectTools } from '../../../../packages/master/src/packages/service.js';
import { ToolListService } from '../../../../packages/master/src/tools/list.js';

let mdb: MasterDatabase;
let config: ConfigService;
beforeEach(() => {
  mdb = memoryDb();
  config = new ConfigService({ db: mdb });
});
afterEach(() => mdb.close());

it('two overlapping project tool adds keep both entries', async () => {
  const p = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  const ctl = { kind: 'controller' as const, project: p.id, actor: `controller:${p.id}` };
  // The nixpkgs index check is asynchronous (it reads the index); both calls are in it at the same time.
  const gates: (() => void)[] = [];
  const lists = new ToolListService({
    repos: mdb.repos,
    config,
    assertKnown: () => new Promise<void>((resolve) => gates.push(resolve)),
  });
  const a = lists.edit(ctl, { project: 'alpha', add: ['nix:python3Packages.requests'] });
  const b = lists.edit(ctl, { project: 'alpha', add: ['nix:hello'] });
  await new Promise((r) => setTimeout(r, 0));
  expect(gates).toHaveLength(2);
  gates[0]!();
  await a;
  gates[1]!();
  await b;
  const list = projectTools(mdb.repos, mdb.repos.projects.get(p.id)!)?.project ?? [];
  expect(list.sort()).toEqual(['nix:hello', 'nix:python3Packages.requests']);
});
