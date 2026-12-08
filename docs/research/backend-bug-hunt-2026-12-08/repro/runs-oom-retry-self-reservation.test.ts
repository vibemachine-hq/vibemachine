// VM-1223 repro: the OOM retry plan (VM-322) counts the killed run's own memory request against its node, so on a
// node whose allocatable memory would fit the raised limit once the killed run is gone, the retry is refused.
import { randomBytes } from 'node:crypto';
import type { Node, Project } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { AccountService } from '../../../../packages/master/src/accounts/index.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';
import { RunService } from '../../../../packages/master/src/runs/service.js';

let mdb: MasterDatabase;
let svc: RunService;
let project: Project;
const connected = new Set<string>();

beforeEach(() => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' });
  const accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events });
  accounts.create({ provider: 'claude', name: 'claude-main', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'o');
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  svc = new RunService({
    db: mdb,
    repos: mdb.repos,
    accounts,
    events,
    connectedNodes: () => mdb.repos.nodes.list().filter((n) => connected.has(n.id)),
  });
});
afterEach(() => mdb.close());

it('retries on the only node when its allocatable memory fits the raised limit after the killed run is gone', async () => {
  const n = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  // One node, 6144 MB allocatable (= its per-run max): a 4096 MB run killed for memory can get 6144 MB here.
  mdb.repos.nodes.update(n.id, {
    status: 'ready',
    resources: { allocatable: { memory_mb: 6144 } },
    last_heartbeat: { at: new Date().toISOString(), cpus: 4, load: [0, 0, 0], ram: { total_mb: 8192, free_mb: 7000 } },
  } as never);
  connected.add(n.id);
  const pi = mdb.repos.nodes.get(n.id) as Node;
  expect(pi.effective_resources.allocatable.memory_mb).toBe(6144);
  project = mdb.repos.projects.update(project.id, {
    config_overrides: { resources: { limits: { memory_mb: 4096 } } },
  })!;
  const task = mdb.repos.tasks.create({ project_id: project.id, title: 'Heavy build' } as never);
  const run = await svc.start(project, { mode: 'dev', task: task.id }, 'owner');
  mdb.repos.tasks.update(task.id, { status: 'in_progress' });
  mdb.repos.runs.update(run.id, { status: 'running' });
  // Nothing else runs on the node: once this run ended all 6144 MB are free.
  svc.end(mdb.repos.runs.get(run.id)!, 'failed', 'oom: the run exceeded its memory limit', 'node');
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  const ended = mdb.repos.events.list({ type: 'run.ended' }).find((e) => e.run_id === run.id);
  // Fails today: { retry: false, reason: "no node can give it more than 4096 MB (pi has <6144 - own request> MB free for 6144 MB)" }
  expect((ended?.data as { oom_retry?: unknown }).oom_retry).toEqual({ retry: true, node: "pi", old_limit_mb: 4096, new_limit_mb: 6144 });
});
