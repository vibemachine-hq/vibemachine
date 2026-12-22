// VM-2222: a workspace terminal whose `terminal.open` answer the master does not get (the connection drops or the master
// restarts while the node clones, or it takes over 10 min) opens all the same: the node lists it and the owner can use
// it. The master has revoked its tokens and wrote no `terminal.opened`, so at the end the push fails, the retry is
// refused as unknown, and the node deletes the checkout with the work.
// Expected: SPEC 14.1: when a terminal ends its work is committed, pushed and merged, or the checkout is kept.
import { Duplex, PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { TerminalService } from '../../../../packages/master/src/terminals/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import type { RunExecutorOptions } from '../../../../packages/node/src/runs.js';
import { TerminalManager } from '../../../../packages/node/src/terminals.js';
import { VIBEM_LABELS } from '../../../../packages/shared/src/index.js';
import { FakeRuntime } from '../../../../packages/shared/src/testing/index.js';
import { recorder, until, world, type World } from './node-harness.js';

const TERM = '01M8B000000000000000000001';
let db: MasterDatabase;
let node: World;
beforeEach(async () => {
  db = memoryDb();
  node = await world();
});
afterEach(async () => {
  db.close();
  await node.close();
});

/** Opens a terminal, commits in it and closes it; `unheard`: the open's answer never reaches the master. */
async function workInTerminal(unheard: boolean) {
  const row = db.repos.nodes.create({ name: 'pi', arch: 'arm64' } as never);
  db.repos.nodes.update(row.id, { status: 'ready' } as never);
  const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  db.repos.repos.create({
    project_id: project.id,
    name: 'workspace',
    role: 'workspace',
    remote: 'http://git.example.com/shop.git',
  } as never);
  const live = new Set<string>();
  const pushes: string[] = [];
  const merged: unknown[] = [];

  // The node: the real terminal manager on the real executor (fake containers and git).
  const rt = new FakeRuntime();
  rt.script({ hang: true, exec: () => 'VIBEM_AUTOCOMMIT none\n' });
  const ex = node.executor(rt, { terminalStateDir: `${node.tmp}/terminals`, keptTerminalRetryMs: [10, 10] });
  const workspace = (ex as unknown as { opts: RunExecutorOptions }).opts.workspace;
  const prepare = workspace.prepare.bind(workspace);
  workspace.prepare = async (input) => {
    const ws = await prepare(input);
    return { ...ws, repos: ws.repos.map((r) => ({ ...r, branch: input.branch })) };
  };
  workspace.push = (_slug, _id, _repo, branch, creds) => {
    if (!creds?.token || !live.has(creds.token)) return Promise.reject(new Error('authentication failed'));
    pushes.push(branch);
    return Promise.resolve();
  };
  const manager = new TerminalManager({
    reapEveryMs: 0,
    shells: (spec) => ex.workspaceShell(spec),
    engine: {
      json: async () => ({
        Id: 'box',
        Name: '/box',
        State: { Running: true },
        Config: { Labels: { [VIBEM_LABELS.managed]: 'true', [VIBEM_LABELS.project]: project.id } },
      }),
      execTty: async () => ({
        execId: 'e1',
        socket: Duplex.from({ readable: new PassThrough(), writable: new PassThrough() } as never),
      }),
      resizeExec: async () => undefined,
      exec: async () => '',
    } as never,
  });
  ex.onTerminalSalvaged((end) => manager.reportEnded(end));

  let issued = 0;
  const service = new TerminalService({
    repos: db.repos,
    nodes: {
      connectedNodes: () => [db.repos.nodes.get(row.id)!],
      protocolOf: () => 99,
      terminal: async (_n: string, msg: { type: string; id?: string; terminal?: never }) => {
        if (msg.type === 'terminal.open') {
          const opened = await manager.open(msg.terminal!);
          if (unheard) throw new Error('the node disconnected'); // NodeService fails pending requests like this
          return opened;
        }
        if (msg.type === 'terminal.close') return manager.close(msg.id!);
        return { terminals: manager.list(), ended: manager.drainEnded(), kept: manager.drainKept() };
      },
    } as never,
    git: {
      issue: async () => {
        const token = `push-${++issued}`;
        live.add(token);
        return { VIBEM_GIT_PUSH_TOKEN: token, VIBEM_GIT_USER: 'u', VIBEM_GIT_ORIGIN: 'http://git.example.com' };
      },
      revoke: async () => live.clear(),
    },
    events: { publish: (e: object) => db.repos.events.append({ actor: 'system', ...e } as never) } as never,
    merge: (t) => void merged.push(t.id),
    newId: () => TERM,
  });
  // `secrets.request` as app.ts answers it.
  ex.attach({
    ...recorder().channel,
    requestSecrets: async (id) => {
      if (!service.sessionTarget(id)) await service.adopt(id, row.id);
      if (!service.sessionTarget(id))
        throw Object.assign(new Error(`run ${id} is not assigned to this node`), { code: 'not_found' });
      return service.sessionEnv(id);
    },
  });

  const open = service.open({ kind: 'workspace', project: 'shop' }, 'owner');
  if (unheard) await expect(open).rejects.toThrow(/disconnected/);
  else await open;
  // The owner sees the terminal in the list either way, works in it and closes it.
  expect((await service.list()).map((t) => t.id)).toEqual([TERM]);
  await service.close(TERM, 'owner');
  await until(() => node.order.includes(`release ${TERM}`)); // the checkout is removed
  await service.list();
  return { pushes, merged };
}
const branch = `vibem/term-${TERM.toLowerCase()}`;

it('control: the work of a terminal the master heard open is pushed and merged', async () => {
  expect(await workInTerminal(false)).toEqual({ pushes: [branch], merged: [TERM] });
});

it('the work of a terminal whose open answer got lost is pushed before its checkout is removed', async () => {
  expect(await workInTerminal(true)).toEqual({ pushes: [branch], merged: [TERM] });
});
