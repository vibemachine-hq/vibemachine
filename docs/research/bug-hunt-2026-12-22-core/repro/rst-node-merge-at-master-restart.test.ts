// VM-2222 (core bug hunt 2026-12-22): the run-end merge of a repo on a generic https remote (its own credential) runs on
// the run's node. A master restart loses it although VM-2012 marks it (`stamps.merge_pending`): the shutdown closes the
// node channel, the merge fails and its mark is removed; after a crash the mark is taken up in onReady, before any node
// can have reconnected, fails the same way and is removed too. Expected (SPEC §6.5, VM-2012): the restarted master runs
// the merge.
import { randomBytes } from 'node:crypto';
import type { Project, Run } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeAgent, joinMaster, nodeHello } from '../../../../packages/node/src/index.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { createLogger } from '../../../../packages/master/src/logger.js';
import { Redactor } from '../../../../packages/master/src/redact.js';
import { SecretVault } from '../../../../packages/master/src/secrets/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { listenOnTestPort } from '../../../../packages/master/test/ports.js';
import { until, within } from './node-harness.js';

let app: FastifyInstance;
let db: MasterDatabase;
let agent: NodeAgent;
let row: Run;
let branch: string;
let port: number;
let tokens: TokenService;
let vault: SecretVault;
/** Branches the node was asked to merge; `hold` keeps its answer back (a merge that takes a while). */
let merged: string[];
let hold: boolean;

const master = () =>
  buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens,
    vault,
    git: new FakeGitProvider(),
  });

beforeEach(async () => {
  merged = [];
  hold = false;
  db = memoryDb();
  // No real fetch for the secret scan (the remote does not exist).
  db.repos.config.put({ security: { secret_scan: 'off' } } as never);
  tokens = new TokenService({ repos: db.repos });
  vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
  vault.put({ name: 'GIT_CRED', value: 'bot:hunter2-fake' }); // secret-scan: allow (fake)
  app = await master();
  port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
  const url = `http://127.0.0.1:${port}`;
  const invite = app.nodes!.createJoinToken({ name: 'pi' });
  const { token } = await joinMaster({ master: url, joinToken: invite.secret, name: 'pi', hello: nodeHello() });
  agent = new NodeAgent({
    master: url,
    token,
    hello: () => ({ ...nodeHello({ arch: 'arm64' }), active_runs: [] }),
    heartbeat: () => ({ cpu: 1 }),
    gitMerge: async (msg) => {
      merged.push(msg.head);
      if (hold) await new Promise(() => undefined);
      return { status: 'fast_forward', sha: 'f'.repeat(40) };
    },
    initialBackoffMs: 50,
    maxBackoffMs: 50,
  });
  agent.start();
  await until(() => agent.state === 'connected' && db.repos.nodes.list()[0]?.status === 'ready');

  const project = db.repos.projects.create({ slug: 'alpha', name: 'Alpha' }) as Project;
  db.repos.repos.create({
    provider_access: false,
    project_id: project.id,
    name: 'workspace',
    role: 'workspace',
    remote: 'https://git.example.com/acme/alpha.git',
    credential: 'GIT_CRED',
  } as never);
  row = db.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    node_id: db.repos.nodes.list()[0]!.id,
  } as never) as Run;
  branch = `vibem/run-${row.id}`;
});
afterEach(async () => {
  agent.stop();
  await app.close();
  db.close();
});

/** The run ended with work; `mark` = the previous process died before the merge ran (what queueMerge leaves). */
const ended = (mark: boolean) =>
  db.repos.runs.update(row.id, {
    status: 'succeeded',
    reason: 'agent finished',
    ended_at: new Date().toISOString(),
    branches: { workspace: branch },
    commits: [{ repo: 'workspace', sha: 'c1', message: 'feature' }],
    ...(mark ? { stamps: { merge_pending: [{ id: 'm1', at: new Date().toISOString() }] } } : {}),
  } as never) as Run;
const startAgain = async () => {
  app = await master();
  await app.listen({ port, host: '127.0.0.1' });
  await until(() => agent.state === 'connected');
};
const outcome = () => ({
  merges: merged.length,
  events: db.repos.events
    .list({ run_id: row.id } as never)
    .map((e) => e.type)
    .filter((t) => t.startsWith('run.merge')),
  pending: ((db.repos.runs.get(row.id) as Run).stamps.merge_pending ?? []).length,
});

describe('VM-2222 a run-end merge on the node around a master restart', () => {
  it('control: with the node connected the run-end merge runs there', async () => {
    const run = ended(false);
    await app.runMerges!.afterRun(run);
    expect(outcome()).toEqual({ merges: 1, events: ['run.merged'], pending: 0 });
  });

  it('a merge left by a crashed master runs once its node is back', async () => {
    await app.close();
    ended(true);
    await startAgain();
    await within(() => merged.length > 0, 1500);
    expect(outcome()).toEqual({ merges: 1, events: ['run.merged'], pending: 0 });
  });

  it('a merge that runs on the node when the master shuts down is taken up by the next master', async () => {
    hold = true;
    void app.runMerges!.afterRun(ended(false));
    await until(() => merged.length === 1);
    hold = false;
    await app.close();
    await startAgain();
    await within(() => merged.length > 1, 1500);
    expect(outcome()).toEqual({ merges: 2, events: ['run.merged'], pending: 0 });
  });
});
