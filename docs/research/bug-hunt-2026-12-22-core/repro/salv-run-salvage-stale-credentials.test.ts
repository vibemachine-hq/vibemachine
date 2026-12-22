// VM-2222: RunSalvage keeps a lost run's git credentials in `pending` until the node reports `run.salvaged`. A failed
// push is not reported (the node keeps the dir for its next start), so every later try gets the first answer again: the
// empty env of an issue that failed, or tokens long expired. The kept work can never be pushed and is removed 7 days on.
// Expected: SPEC 3.3 (VM-155): "with fresh read + push tokens"; "a failed push ... is retried on the next start".
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { RunSalvage } from '../../../../packages/master/src/runs/salvage.js';
import { SessionSecrets } from '../../../../packages/master/src/secrets/session.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const T0 = Date.parse('2026-12-01T08:00:00.000Z');
let db: MasterDatabase;
beforeEach(() => {
  db = memoryDb();
});
afterEach(() => db.close());

/** `issue`: one answer per call of the git provider. */
function world(issue: (() => Promise<Record<string, string>>)[]) {
  let clock = T0;
  const node = db.repos.nodes.create({ name: 'pi', arch: 'arm64' } as never);
  const project = db.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  db.repos.repos.create({
    project_id: project.id,
    name: 'workspace',
    role: 'workspace',
    remote: 'http://git.example.com/a.git',
  } as never);
  const run = db.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'lost',
    node_id: node.id,
  } as never);
  db.repos.runs.update(run.id, { ended_at: new Date(T0).toISOString() } as never);
  let issued = 0;
  const salvage = new RunSalvage({
    repos: db.repos,
    now: () => clock,
    git: { issue: () => issue[Math.min(issued++, issue.length - 1)]!(), revoke: () => Promise.resolve() },
  });
  const sessions = new SessionSecrets({
    repos: db.repos,
    vault: new SecretVault({ repos: db.repos, key: randomBytes(32) }),
    salvage: () => salvage,
    salvageSources: [(r) => salvage.sessionEnv(r.id)],
  });
  return {
    /** What app.ts does for the node's `secrets.request` on a run that is lost. */
    ask: async () => {
      await salvage.adopt(run.id, node.id);
      return sessions.forRun(node.id, run.id, { secure: true });
    },
    later: (ms: number) => (clock += ms),
    issues: () => issued,
  };
}
const tokens = (n: number) => () => Promise.resolve({ VIBEM_GIT_PUSH_TOKEN: `push-${n}` });

it('control: the first try gets the issued tokens', async () => {
  expect(await world([tokens(1)]).ask()).toEqual({ VIBEM_GIT_PUSH_TOKEN: 'push-1' });
});

it('the next node start gets credentials although the git server was down at the first try', async () => {
  const w = world([() => Promise.reject(new Error('connect ECONNREFUSED')), tokens(2)]);
  expect(await w.ask()).toEqual({}); // the push of a private repo fails, the node keeps the session dir
  w.later(24 * 3600_000);
  expect(await w.ask()).toEqual({ VIBEM_GIT_PUSH_TOKEN: 'push-2' });
});

it('a node start a day after a failed push gets fresh tokens, not those of the day before', async () => {
  const w = world([tokens(1), tokens(2)]);
  await w.ask(); // the push fails (git server answers 502): no run.salvaged, the dir stays
  w.later(24 * 3600_000);
  expect(await w.ask()).toEqual({ VIBEM_GIT_PUSH_TOKEN: 'push-2' });
});

it('a second request while the first is still being issued waits for the tokens', async () => {
  let answer = (_: Record<string, string>) => undefined as void;
  const w = world([() => new Promise((r) => (answer = r as never))]);
  const first = w.ask(); // the node gives up after 30 s (`timeout`) and asks again
  const second = w.ask();
  await new Promise((r) => setImmediate(r));
  answer({ VIBEM_GIT_PUSH_TOKEN: 'push-1' });
  await first;
  expect(await second).toEqual({ VIBEM_GIT_PUSH_TOKEN: 'push-1' });
});
