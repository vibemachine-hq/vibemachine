// VM-2482: a workspace terminal whose `terminal.open` answer the master does not get (the connection drops or the master
// restarts while the node clones, or it takes over 10 min) opens all the same. The master wrote down that it asked for it,
// so its work is pushed and merged like that of any other (SPEC 14.1). Real service, terminal manager and executor.
import { Duplex, PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../src/db/index.js';
import { HttpError } from '../src/errors.js';
import { TerminalService } from '../src/terminals/service.js';
import { memoryDb } from './db.js';
import type { RunExecutorOptions } from '../../node/src/runs.js';
import { TerminalManager } from '../../node/src/terminals.js';
import { VIBEM_LABELS } from '@vibem/shared';
import { FakeRuntime } from '@vibem/shared/testing';
import { recorder, until, world, type World } from '../../node/test/run-harness.js';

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

type Loss = 'none' | 'answer' | 'master';

/** Opens a terminal, commits in it and closes it. `lost`: the open's answer, or with it the master (it restarts). */
async function workInTerminal(lost: Loss) {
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
        Config: {
          Labels: {
            [VIBEM_LABELS.managed]: 'true',
            [VIBEM_LABELS.kind]: 'run',
            [VIBEM_LABELS.project]: project.id,
          },
        },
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
  /** A master process: the same database, node and git server, nothing in memory. */
  const master = () =>
    new TerminalService({
      repos: db.repos,
      nodes: {
        connectedNodes: () => [db.repos.nodes.get(row.id)!],
        protocolOf: () => 99,
        terminal: async (_n: string, msg: { type: string; id?: string; terminal?: never }) => {
          if (msg.type === 'terminal.open') {
            const opened = await manager.open(msg.terminal!);
            // NodeService fails pending requests like this.
            if (lost !== 'none')
              throw new HttpError(503, 'unavailable', 'the node disconnected before answering', {
                reason: 'node_disconnected',
              });
            return opened;
          }
          if (msg.type === 'terminal.close') return manager.close(msg.id!);
          return { terminals: manager.list(), ...manager.takeReports([]) };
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
  let service = master();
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
  if (lost !== 'none') await expect(open).rejects.toThrow(/disconnected/);
  else await open;
  if (lost === 'master') service = master();
  // The owner sees the terminal in the list either way, works in it and closes it.
  expect((await service.list()).map((t) => t.id)).toEqual([TERM]);
  await service.close(TERM, 'owner');
  await until(() => node.order.includes(`release ${TERM}`)); // the checkout is removed
  await service.list();
  const types = db.repos.events.list({}).map((e) => e.type);
  const count = (type: string) => types.filter((t) => t === type).length;
  return {
    pushes,
    merged,
    audited: [count('terminal.opening'), count('terminal.opened'), count('terminal.closed')],
    inbox: db.repos.inbox.list({}).length,
    tokens: live.size,
  };
}

it.each(['none', 'answer', 'master'] as const)('its work is pushed and merged, lost: %s', async (lost) => {
  expect(await workInTerminal(lost)).toEqual({
    pushes: [`vibem/term-${TERM.toLowerCase()}`],
    merged: [TERM],
    audited: [1, 1, 1],
    inbox: 0,
    tokens: 0,
  });
});
