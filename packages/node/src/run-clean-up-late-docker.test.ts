// VM-2494 (found by the core bug hunt VM-2222): the clean-up at node start (lost work, sleeping sessions, host units,
// leftover folders) works without Docker, and Docker's own part is repeated until Docker answers. Docker starts after
// the node on a Mac after a reboot; a native node may have none at all (docs/INSTALL-NATIVE.md).
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClaudeCodeAdapter } from '@vibem/agent-adapters';
import type { Runtime } from '@vibem/shared';
import { FakeRuntime } from '@vibem/shared/testing';
import { AccountLocks, NodeDataDir } from './data-dir.js';
import { RunExecutor, type RunChannel, type RunStart } from './runs.js';
import { Containers, die, recorder, run, until, world } from '../test/run-harness.js';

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
let logs: string[];
let docker: { up: boolean };
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'vibem-salv-reap-'));
  order = [];
  logs = [];
});
afterEach(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

/** The Docker client of a node: every call fails while there is no Docker, as DockerEngine does. */
function dockerRuntime(rt: FakeRuntime): Runtime {
  const refuse = () => Promise.reject(new Error('connect ENOENT /var/run/docker.sock'));
  return {
    name: 'docker',
    start: (spec: never) => (docker.up ? rt.start(spec) : refuse()),
    list: () => (docker.up ? rt.list() : refuse()),
    reapOrphans: () => {
      order.push(docker.up ? 'containers reaped' : 'docker asked');
      return docker.up ? Promise.resolve([]) : refuse();
    },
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

async function nodeProcess(engine: FakeRuntime, host: FakeRuntime, user = '995:995'): Promise<RunExecutor> {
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
          user,
          env: {},
          repos: [
            {
              name: 'ws',
              role: 'workspace',
              dir: join(tmp, 'w'),
              branch: BRANCH,
              base: 'b0',
              readonly: false,
              pushAllowed: false,
            },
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
    keptTerminalRetryMs: [1e9, 1e9], // not what saves the work here
    stopGraceMs: 10,
    inputQuietMs: 10,
    interactiveIdleMs: 30,
    log: (msg) => logs.push(msg),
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
async function dies(host = false, asRoot = false) {
  docker = { up: !host };
  const rt = new FakeRuntime();
  rt.script({ hang: true });
  const dead = await nodeProcess(rt, rt, asRoot ? '0:0' : undefined);
  await dead.start(start({ ...(host ? { runtime: 'host' } : {}), as_root: asRoot }));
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

/** The next node process starts as main.ts does it; Docker was there, comes up `late` or `never`. The clock
 * runs until `until` holds (the node's file reads are real, so by condition, not by a number of steps). */
async function boot(when: 'there' | 'late' | 'never', until: (node: RunExecutor) => boolean): Promise<RunExecutor> {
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
    const giveUp = performance.now() + 4000;
    while (!until(next) && performance.now() < giveUp) {
      await vi.advanceTimersByTimeAsync(1_000);
      await new Promise((r) => setImmediate(r));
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
  it(`${NAMES[when]}: the work of the lost run is saved`, async () => {
    await dies(when === 'never');
    await boot(when, () => order.includes(`pushed ws ${BRANCH}`));
    expect(order).toContain(`pushed ws ${BRANCH}`);
  });
  it(`${NAMES[when]}: a chat that slept is known, and its folder goes when the owner ends it`, async () => {
    await sleeps();
    const node = await boot(when, (n) => n.hasKeptSession(RUN));
    const known = node.hasKeptSession(RUN);
    await node.stop(RUN, 'ended by the owner');
    expect({ known, folder: order.includes(`released ${RUN}`) ? 'removed' : 'left behind' }).toEqual({
      known: true,
      folder: 'removed',
    });
  });
  it(`${NAMES[when]}: host sessions the previous node left running are stopped`, async () => {
    docker = { up: true };
    await boot(when, () => order.includes('host units reaped'));
    expect(order).toContain('host units reaped');
  });
}

it('Docker comes late: its part runs once, and the folders go only then', async () => {
  docker = { up: true };
  await boot('late', () => order.includes('leftover folders removed'));
  expect(order).toEqual(['docker asked', 'host units reaped', 'containers reaped', 'leftover folders removed']);
});

it('without Docker the node stops asking, and removes no folder of a session it cannot see', async () => {
  docker = { up: true };
  await boot('never', () => logs.some((l) => l.includes('going on without it')));
  expect(order.filter((o) => o === 'docker asked')).toHaveLength(121);
  expect(order).not.toContain('leftover folders removed');
});

it('Docker comes late: a chat resumed and put to sleep again meanwhile is no lost run', async () => {
  await dies();
  const rt = new FakeRuntime();
  const next = await nodeProcess(rt, rt);
  order = [];
  docker.up = false;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await next.reapOrphans();
    // What a finished resume leaves: no run state any more.
    rmSync(join(tmp, 'run-state', `${RUN}.json`));
    docker.up = true;
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(order).toContain('leftover folders removed'));
  } finally {
    vi.useRealTimers();
  }
  expect(order.filter((o) => o.startsWith('pushed') || o.startsWith('released'))).toEqual([]);
});

// VM-2897: the uncommitted work of a host run needs no Docker either.
it.each([
  ['the run user', false, '995:995'],
  ['root for a run as root', true, '0:0'],
])('without Docker a lost host run is committed by the host runtime as %s', async (_who, asRoot, user) => {
  await dies(true, asRoot);
  const engine = new FakeRuntime();
  const host = new FakeRuntime();
  host.script({
    hang: true,
    exec: () => {
      order.push('committed');
      return 'VIBEM_AUTOCOMMIT c1\n';
    },
  });
  const next = await nodeProcess(engine, host, asRoot ? '0:0' : '1000:1000');
  order = [];
  await next.reapOrphans();
  await vi.waitFor(() => expect(order).toContain(`released ${RUN}`), 4000);
  expect(order.slice(order.indexOf('committed'))).toEqual(['committed', `pushed ws ${BRANCH}`, `released ${RUN}`]);
  expect(engine.started).toEqual([]);
  // Not the name of the session's own unit: a node that dies meanwhile would re-adopt this one as the session.
  expect(host.started).toMatchObject([{ runId: `${RUN}-commit`, user, network: 'none' }]);
});

it('a lost Docker run is committed in a container, also where there is a host runtime', async () => {
  await dies();
  const engine = new FakeRuntime();
  const host = new FakeRuntime();
  engine.script({ hang: true, exec: () => 'VIBEM_AUTOCOMMIT c1\n' });
  const next = await nodeProcess(engine, host);
  await next.reapOrphans();
  await vi.waitFor(() => expect(order).toContain(`released ${RUN}`), 4000);
  expect(host.started).toEqual([]);
  expect(engine.started).toMatchObject([{ runId: RUN, image: 'img', user: '995:995' }]);
});

it('a session that still runs when Docker answers late is taken over, not removed', async () => {
  const w = await world();
  try {
    let up = true;
    const removed: string[] = [];
    const boxes = new Containers();
    const list = boxes.list.bind(boxes);
    const refuse = () => Promise.reject(new Error('connect ENOENT /var/run/docker.sock'));
    Object.assign(boxes, {
      list: () => (up ? list() : refuse()),
      reapOrphans: async (active: ReadonlySet<string>) => {
        if (!up) return refuse();
        const gone = (await list()).filter((c) => !active.has(c.runId!));
        removed.push(...gone.map((c) => c.id));
        return gone;
      },
    });
    const one = w.executor(boxes);
    one.attach(recorder().channel);
    await one.start(run());
    await until(() => !!w.adoptState(), 5000, 'adoption state');
    die(one, boxes);
    up = false;
    const two = w.executor(boxes, { cleanUpRetry: { every: 5, tries: 1000 } });
    two.attach(recorder().channel);
    expect(await two.adoptRuns()).toEqual([]);
    await two.reapOrphans();
    up = true;
    await until(() => boxes.adopted.length === 1, 5000, 're-adopted');
    expect(two.activeRuns()).toEqual([RUN]);
    expect(removed).toEqual([]);
  } finally {
    await w.close();
  }
});
