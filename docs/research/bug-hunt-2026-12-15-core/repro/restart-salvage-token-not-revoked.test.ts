// VM-1993: the salvage's provider tokens (read + push of the project's machine account, VM-155) are revoked on
// `run.salvaged` only through RunSalvage.pending, an in-memory map. A master restart between the node's
// secrets.request (tokens issued) and its run.salvaged report leaves the write token alive on the provider for good.
// Expected (salvage.ts header, SPEC VM-155): "the node pushes the run branch …, reports run.salvaged; the master then
// revokes the tokens" — as endGit does for a run's own tokens after a restart (names derive from the run id).
import type { Run } from '@vibem/shared';
import { afterEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { RunSalvage, salvageTokenName } from '../../../../packages/master/src/runs/salvage.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
afterEach(() => mdb.close());

it('the salvage tokens are revoked on run.salvaged although the master restarted after issuing them', async () => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const calls: string[] = [];
  const git = {
    issue: (_p: string, slug: string, _repos: unknown[], name: string) => {
      calls.push(`issue ${slug} ${name}`);
      return Promise.resolve({ VIBEM_GIT_USER: `vibem-${slug}`, VIBEM_GIT_PUSH_TOKEN: 'push', VIBEM_GIT_ORIGIN: 'http://git' });
    },
    revoke: (slug: string, name: string) => (calls.push(`revoke ${slug} ${name}`), Promise.resolve()),
  };
  const master = () => new RunSalvage({ repos: mdb.repos, events, git });
  const project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  mdb.repos.repos.create({ project_id: project.id, name: 'workspace', role: 'workspace', remote: 'http://git/a.git' } as never);
  const node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    node_id: node.id,
  } as never) as Run;
  mdb.repos.runs.update(run.id, { status: 'lost', ended_at: new Date().toISOString(), reason: 'the node restarted' } as never);

  // The restarted node asks for the lost run's git env: the master issues the salvage tokens.
  await master().adopt(run.id, node.id);
  expect(calls).toEqual([`issue alpha ${salvageTokenName(run.id)}`]);

  // The master restarts; then the node reports what it pushed.
  master().onSalvaged(node.id, {
    type: 'run.salvaged',
    run_id: run.id,
    at: new Date().toISOString(),
    pushed: [
      { repo: 'workspace', branch: `vibem/run-${run.id}`, commits: [{ sha: 'c'.repeat(40), message: 'WIP from lost run' }] },
    ],
    errors: [],
  });
  await Promise.resolve();
  expect(calls).toContain(`revoke alpha ${salvageTokenName(run.id)}`);
});
