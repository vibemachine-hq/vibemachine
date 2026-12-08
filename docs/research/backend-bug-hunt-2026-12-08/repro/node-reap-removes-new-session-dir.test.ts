// VM-1223 bug hunt (node: leftover containers/dirs): RunExecutor.reapOrphans() runs in the background at node start
// (main.ts) and snapshots `this.active` at its very beginning. Then it removes the orphan containers one by one, lists
// containers, reads run/kept states — and only then calls workspace.reapSessions() with that old snapshot. A run the
// master dispatches meanwhile (right after the node reconnects, e.g. after a self-update with queued work) is active
// but still preparing its workspace (no container yet), so its session dir is not in the keep set and is deleted under
// the clone.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexAdapter } from '../../../../packages/agent-adapters/src/index.js';
import { FakeRuntime } from '../../../../packages/shared/src/testing/index.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AccountLocks, NodeDataDir } from '../../../../packages/node/src/data-dir.js';
import { RunExecutor, type RunChannel, type RunStart } from '../../../../packages/node/src/runs.js';

const RUN = '01M8A0000000000000000000R1';
let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-reap-repro-'));
});
afterEach(() => rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

it('a run started while the start-up reaping runs keeps its session dir', async () => {
  const data = new NodeDataDir(join(tmp, 'data'), { homes: [join(tmp, 'home')] });
  await data.init();
  let releaseContainers!: () => void;
  const containersGone = new Promise<void>((r) => (releaseContainers = r));
  const runtime = Object.assign(new FakeRuntime(), {
    // Removing the previous process's orphan containers takes a while (docker rm -f, one by one).
    reapOrphans: async () => {
      await containersGone;
      return [{ runId: '01M8A0000000000000000000ZZ' }];
    },
  });
  let prepareStarted = false;
  const kept: string[][] = [];
  const ex = new RunExecutor({
    runtime,
    workspace: {
      // The new run's checkout is in progress (its session dir exists, no container yet).
      prepare: () => {
        prepareStarted = true;
        return new Promise(() => undefined);
      },
      reapSessions: (keep) => {
        kept.push([...keep]);
        return Promise.resolve([]);
      },
    },
    dataDir: data,
    locks: new AccountLocks(data.path('locks')),
    adapters: { codex: new CodexAdapter() },
    image: 'vibemachine-run:dev',
    masterUrl: 'http://master:3100',
    nodeId: 'NODE1',
    accountWaitMs: 200,
    stopGraceMs: 10,
  });
  const channel: RunChannel = {
    requestSecrets: () => Promise.resolve({ VIBEM_TOKEN: 'vbm_run_token' }),
    runEvent: () => Promise.resolve(),
    closeRun: () => Promise.resolve(),
    reportRun: () => undefined,
  };
  ex.attach(channel);
  const reaping = ex.reapOrphans();
  // The node connected; the master dispatches a queued dev run.
  const start: RunStart = {
    id: RUN,
    project_id: '01M8A0000000000000000000P1',
    project_slug: 'alpha',
    mode: 'dev',
    provider: 'codex',
    model: 'gpt-6-luna',
    effort: 'low',
    as_root: false,
    prompt: 'hi',
    resume_session: null,
    branch: `vibem/run-${RUN}`,
    max_run_minutes: 5,
    resources: { mem_limit_mb: 1024, cpus: 1, pids: 256 },
    network: { policy: 'full', allow: [] },
    account: null,
    repos: [],
  };
  await ex.start(start);
  for (let i = 0; i < 200 && !prepareStarted; i++) await new Promise((r) => setTimeout(r, 10));
  expect(prepareStarted).toBe(true);
  releaseContainers();
  await reaping;
  expect(kept).toHaveLength(1);
  expect(kept[0]).toContain(RUN);
});
