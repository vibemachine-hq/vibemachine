// VM-2222: at its start the node takes care of what the previous process left: lost work to save, sleeping sessions,
// host units that still run, leftover folders. All of it comes after one call to Docker in reapOrphans(), which
// main.ts calls once and never again. When Docker is not up yet at that moment (a Mac after a reboot: the node and
// Docker Desktop start together at login), nothing of it happens until the node's next start, weeks later. On a machine
// without Docker (docs/INSTALL-NATIVE.md: runs then use the host runtime) it never happens at all.
// Expected: SPEC 3.3 (VM-155): the work of a run whose node died is committed and pushed; SPEC 10 (VM-288): "Kept
// sessions survive a node restart"; SPEC 10 (task 493): stopping an idle run "drops the kept worktree ... right away".
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClaudeCodeAdapter } from '../../../../packages/agent-adapters/src/index.js';
import { FakeRuntime } from '../../../../packages/shared/src/testing/index.js';
import type { Runtime } from '../../../../packages/shared/src/index.js';
import { AccountLocks, NodeDataDir } from '../../../../packages/node/src/data-dir.js';
import { RunExecutor, type RunChannel, type RunStart } from '../../../../packages/node/src/runs.js';

const RUN = '01M8A0000000000000000000R1';
const BRANCH = `vibem/run-${RUN}`;
const REPO = {
  name: 'ws',
  role: 'workspace' as const,
  remote: 'http://git.example.com/ws.git',
  path: '.',
  default_branch: 'main',
  merge_to: 'main',
  readonly: false,
  push_allow: [],
  push_deny: [],
};
let tmp: string;
let order: string[];
let docker: { up: boolean };
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'vibem-salv-reap-'));
  order = [];
});
afterEach(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

/** The Docker client of a node: every call fails while there is no Docker, as DockerEngine does. */
function dockerRuntime(rt: FakeRuntime): Runtime {
  const refuse = () => Promise.reject(new Error('connect ENOENT /var/run/docker.sock'));
  return {
    name: 'docker',
    start: (spec: never) => (docker.up ? rt.start(spec) : refuse()),
    list: () => (docker.up ? rt.list() : refuse()),
    reapOrphans: () => (docker.up ? Promise.resolve([]) : refuse()),
  } as unknown as Runtime;
}
/** The host runtime (systemd units, macOS process groups): works without Docker. */
function hostRuntime(rt: FakeRuntime): Runtime {
  return {
    name: 'host',
    start: (spec: never) => rt.start(spec),
    list: () => Promise.resolve([]),
    reapOrphans: () => {
      order.push('host units reaped');
      return Promise.resolve([]);
    },
  } as unknown as Runtime;
}

async function nodeProcess(engine: FakeRuntime, host: FakeRuntime): Promise<RunExecutor> {
  const data = new NodeDataDir(join(tmp, 'data'), { homes: [join(tmp, 'home')] });
  await data.init();
  const ex = new RunExecutor({
    runtime: dockerRuntime(engine),
    hostRuntime: hostRuntime(host),
    hostRunUser: '995:995',
    workspace: {
      prepare: (input: { sessionId: string }) =>
        Promise.resolve({
          sessionId: input.sessionId,
          dir: join(tmp, 'w'),
          metaDir: join(tmp, 'm'),
          mounts: [],
          user: '995:995',
          env: {},
          repos: [
            { name: 'ws', role: 'workspace', dir: join(tmp, 'w'), branch: BRANCH, base: 'b0', readonly: false, pushAllowed: false },
          ],
        }),
      commits: () => Promise.resolve([{ sha: 'c1', message: 'feat: half done' }]),
      push: (_slug: string, _id: string, repo: { name: string }, branch: string) => {
        order.push(`pushed ${repo.name} ${branch}`);
        return Promise.resolve();
      },
      release: (_slug: string, id: string) => {
        order.push(`released ${id}`);
        return Promise.resolve();
      },
      reapSessions: () => {
        order.push('leftover folders removed');
        return Promise.resolve([]);
      },
    } as never,
    dataDir: data,
    locks: new AccountLocks(data.path('locks')),
    adapters: { claude: new ClaudeCodeAdapter() } as never,
    image: 'img',
    masterUrl: 'http://master:3100',
    runStateDir: join(tmp, 'run-state'),
    salvageRetryMs: [10],
    stopGraceMs: 10,
    inputQuietMs: 10,
    interactiveIdleMs: 30,
  });
  ex.attach({
    requestSecrets: () =>
      Promise.resolve({
        VIBEM_GIT_USER: 'u',
        VIBEM_GIT_PUSH_TOKEN: 'push', // secret-scan: allow (fake)
        VIBEM_GIT_ORIGIN: 'http://git.example.com',
      }),
    runEvent: () => Promise.resolve(),
    closeRun: () => Promise.resolve(),
    reportRun: () => undefined,
  } as unknown as RunChannel);
  return ex;
}

const start = (extra: object = {}) =>
  ({
    id: RUN,
    project_id: '01M8A0000000000000000000P1',
    project_slug: 'alpha',
    mode: 'dev',
    provider: 'claude',
    model: 'claude-haiku-5-5',
    effort: 'low',
    as_root: false,
    prompt: 'go',
    resume_session: null,
    branch: BRANCH,
    max_run_minutes: 5,
    resources: { mem_limit_mb: 1024, cpus: 1, pids: 256 },
    network: { policy: 'full', allow: [] },
    account: null,
    repos: [REPO],
    ...extra,
  }) as RunStart;

/** The machine reboots while a run works (a host run where there is no Docker). */
async function dies(host = false) {
  docker = { up: !host };
  const rt = new FakeRuntime();
  rt.script({ hang: true });
  const dead = await nodeProcess(rt, rt);
  await dead.start(start(host ? { runtime: 'host' } : {}));
  await vi.waitFor(() => expect(existsSync(join(tmp, 'run-state', `${RUN}.json`))).toBe(true), 4000);
}
/** The machine reboots while a chat sleeps. */
async function sleeps() {
  docker = { up: true };
  const rt = new FakeRuntime();
  const result = { type: 'result', subtype: 'success', is_error: false, result: 'hi', session_id: 'S1' };
  rt.script({ hang: true, output: [JSON.stringify(result)], echo: () => [], exec: () => 'VIBEM_AUTOCOMMIT none\n' });
  const old = await nodeProcess(rt, rt);
  await old.start(start({ mode: 'chat', interactive: { idle_minutes: 5 } }));
  await vi.waitFor(() => expect(existsSync(join(tmp, 'run-state/kept', `${RUN}.json`))).toBe(true), 4000);
}

/** The next node process starts as main.ts does it; Docker was there, comes up `late` or `never`; three hours pass. */
async function boot(when: 'there' | 'late' | 'never'): Promise<RunExecutor> {
  const rt = new FakeRuntime();
  for (let i = 0; i < 5; i++) rt.script({ hang: true, exec: () => 'VIBEM_AUTOCOMMIT c1\n' });
  const next = await nodeProcess(rt, rt);
  order = [];
  docker.up = when === 'there';
  vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'Date'] });
  try {
    await next.adoptRuns().catch(() => []);
    await next.reapOrphans().catch(() => undefined); // main.ts logs "orphan reaping failed" and goes on
    docker.up = when !== 'never';
    for (let i = 0; i < 180; i++) {
      await vi.advanceTimersByTimeAsync(60_000);
      for (let k = 0; k < 5; k++) await new Promise((r) => setImmediate(r));
    }
  } finally {
    vi.useRealTimers();
  }
  return next;
}

const NAMES = {
  there: 'control: Docker was there first',
  late: 'Docker came up a moment after the node',
  never: 'a machine without Docker (runs use the host runtime), as after every node update',
};
for (const when of ['there', 'late', 'never'] as const) {
  // Without Docker there is no container for the WIP commit, but what the run committed is pushed all the same.
  it(`${NAMES[when]}: the work of the lost run is saved`, async () => {
    await dies(when === 'never');
    await boot(when);
    expect(order).toContain(`pushed ws ${BRANCH}`);
  });
  it(`${NAMES[when]}: a chat that slept is known, and its folder goes when the owner ends it`, async () => {
    await sleeps();
    const node = await boot(when);
    const known = node.hasKeptSession(RUN);
    await node.stop(RUN, 'ended by the owner');
    expect({ known, folder: order.includes(`released ${RUN}`) ? 'removed' : 'left behind' }).toEqual({
      known: true,
      folder: 'removed',
    });
  });
  it(`${NAMES[when]}: host sessions the previous node left running are stopped`, async () => {
    docker = { up: true };
    await boot(when);
    expect(order).toContain('host units reaped');
  });
}
