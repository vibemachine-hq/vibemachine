// VM-2222: a message to a sleeping controller or chat whose node was removed is refused with 503 "this master cannot
// reach the session on its node", for ever. Deleting a node sets `node_id` of its runs to null (ON DELETE SET NULL);
// RunService.input refuses a run without a node before it asks wakeBlocker, and wakeBlocker's "its node was removed"
// needs a node_id. Expected (SPEC §10 "Waking elsewhere", VM-959): "a message (or wake-up) for a sleeping session whose
// node was removed, is unreachable, … the message goes to the fresh session".
import type { Node, Project, Run } from '@vibem/shared';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AccountService } from '../../../../packages/master/src/accounts/index.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/index.js';
import { RunService, type RunDispatcher } from '../../../../packages/master/src/runs/index.js';
import { SecretVault } from '../../../../packages/master/src/secrets/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let svc: RunService;
let accounts: AccountService;
let project: Project;
let gone: Node;
let starts: Run[];

beforeEach(() => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'fake-setup-token' }); // secret-scan: allow (fake)
  accounts = new AccountService({ db: mdb, repos: mdb.repos, events, vault });
  accounts.create({ provider: 'claude', name: 'claude-main', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'owner');
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  const node = (name: string) =>
    mdb.repos.nodes.update(
      mdb.repos.nodes.create({
        name,
        arch: 'arm64',
        vibem_version: '0.0.0',
        resources: { mem_mb: 8192, cpus: 4 },
        capacity: { max_runs: 2 },
      } as never).id,
      { status: 'ready' },
    ) as Node;
  gone = node('pi');
  const deck = node('deck');
  // The sessions slept on `pi`; `deck` is connected and can take a new one.
  svc = new RunService({
    db: mdb,
    repos: mdb.repos,
    accounts,
    events,
    connectedNodes: () => mdb.repos.nodes.list().filter((n) => n.id === deck.id),
  });
  starts = [];
  svc.setDispatcher({
    start: (r) => {
      starts.push(r);
      return Promise.resolve();
    },
    stop: () => Promise.resolve(true),
    input: () => Promise.resolve(),
    resume: () => Promise.resolve(),
  } as RunDispatcher);
});
afterEach(() => mdb.close());

/** The owner writes to the session that sleeps on `pi`; what came of it. */
async function write(mode: 'controller' | 'chat') {
  const { id } = mdb.repos.runs.list({ status: 'idle' })[0]!;
  const sent =
    mode === 'controller'
      ? svc.controllerSend(project, 'how is the gate?', 'owner')
      : svc.input(mdb.repos.runs.get(id) as Run, 'how is the gate?', 'owner');
  const refused = await sent.then(
    () => null,
    (err: { statusCode?: number; message: string }) => `${err.statusCode}: ${err.message}`,
  );
  await new Promise((r) => setImmediate(r));
  return { refused, freshSessions: starts.length };
}

describe.each(['controller', 'chat'] as const)('a sleeping %s session', (mode) => {
  beforeEach(() => {
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode,
      provider: 'claude',
      model: 'claude-opus-5-6',
      effort: 'medium',
      status: 'idle',
      node_id: gone.id,
    } as never) as Run;
    mdb.repos.runs.update(run.id, { session_ref: 'S1' } as never);
  });

  it('control: its node is unreachable, the message goes to a fresh session elsewhere', async () => {
    mdb.repos.nodes.update(gone.id, { status: 'unreachable' });
    expect(await write(mode)).toEqual({ refused: null, freshSessions: 1 });
  });

  it('its node was removed, the message goes to a fresh session elsewhere', async () => {
    mdb.repos.nodes.delete(gone.id); // what NodeService.remove does (DELETE /nodes/:id)
    expect(await write(mode)).toEqual({ refused: null, freshSessions: 1 });
  });

  it('its account was removed, the message goes to a fresh session too', async () => {
    // Same cause: accounts.delete sets `account_id` to null, so wakeBlocker's "its account was removed" is never reached
    // and the session is resumed without any login.
    const old = accounts.create(
      { provider: 'claude', name: 'claude-old', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' },
      'owner',
    );
    const { id } = mdb.repos.runs.list({ status: 'idle' })[0]!;
    const deck = mdb.repos.nodes.list().find((n) => n.name === 'deck')!;
    mdb.repos.runs.update(id, { node_id: deck.id, account_id: old.id } as never);
    accounts.delete(old, 'owner'); // DELETE /accounts/:id
    expect(await write(mode)).toEqual({ refused: null, freshSessions: 1 });
  });
});
