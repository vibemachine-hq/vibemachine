// VM-2285 (from the core bug hunt VM-2222): a reboot of the node's machine or a restart of its Docker cuts sessions off.
// What they had not committed becomes a `WIP from lost run <id>` commit on the run branch (owner's decision of
// 2026-11-30, VM-155; SPEC §3.3, §6.1 step 4), whoever sees the end of the session: the next node agent, which finds
// the container exited; the old one, stopped together with the containers in an orderly shutdown; or a node agent
// outside a container, which lives on while only Docker restarts.
// Real git and workspaces; the commit helper's script really runs.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { NodeRunSalvagedMessage, Runtime, RuntimeExit, RuntimeHandle } from '@vibem/shared';
import { WorkspaceManager } from './workspace.js';
import { gitSeeds } from '../test/git-seeds.js';
import { startHttpGit, type HttpGitServer } from '../test/http-git.js';
import { listenOnTestPort } from '../../master/test/ports.js';
import {
  Containers,
  RUN,
  branch,
  die,
  freshCreds,
  init,
  recorder,
  repo,
  result,
  run,
  salvageCreds,
  text,
  until,
  within,
  world,
  type World,
} from '../test/run-harness.js';

const seeds = gitSeeds();
afterAll(() => seeds.cleanup());
const auth = { username: freshCreds.VIBEM_GIT_USER, password: freshCreds.VIBEM_GIT_PUSH_TOKEN };
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

let w: World;
let remotes: string;
let server: HttpGitServer;
beforeEach(async () => {
  w = await world();
  remotes = join(w.tmp, 'remotes');
  mkdirSync(remotes);
  seeds.copy(remotes, 'ws', { 'README.md': 'seed\n' });
  await listenOnTestPort(async (p) => {
    server = await startHttpGit(remotes, p, auth, { readOnly: { username: auth.username, password: 'read' } });
  });
});
afterEach(async () => {
  await server.close().catch(() => undefined);
  await w.close();
});

/** Containers whose `exec` runs its command (the WIP commit) on the session's checkout, as `docker exec` does. */
class Machine extends Containers {
  override async start(spec: Parameters<Runtime['start']>[0]): Promise<RuntimeHandle> {
    const handle = await super.start(spec);
    return {
      ...handle,
      exec: (argv: readonly string[]) =>
        Promise.resolve(
          execFileSync(argv[0]!, argv.slice(1), { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
        ),
    } as RuntimeHandle;
  }
}

/** What the run branch holds on the git server. */
const pushed = (file: string) => {
  try {
    return execFileSync('git', ['--git-dir', join(remotes, 'ws.git'), 'show', `${branch}:${file}`], {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return 'lost';
  }
};

/** A session with a commit and uncommitted work; the machine goes down with node agent and container; both come back. */
async function reboot(
  exitCode: number,
  containerGone: boolean,
  agent: 'dies first' | 'stops too' | 'lives on' = 'dies first',
  on: 'docker' | 'host' = 'docker',
) {
  const boxes = new Machine(on);
  // A host run's machine without Docker (VM-2897): every call of its client fails.
  const noDocker = new Containers();
  const refuse = () => Promise.reject(new Error('connect ENOENT /var/run/docker.sock'));
  Object.assign(noDocker, { start: refuse, list: refuse });
  const node = () => {
    const rec = recorder({
      // The master: the env of an active run for its re-adoption, git access for the salvage of a lost one.
      requestSecrets: (_id, o) =>
        Promise.resolve({ ...(o?.adopt || !rebooted ? freshCreds : salvageCreds), VIBEM_GIT_ORIGIN: server.url }),
    });
    const ex = w.executor(on === 'host' ? noDocker : boxes, {
      workspace: new WorkspaceManager(join(w.tmp, 'nodes'), undefined, { protocols: ['http'] }) as never,
      ...(on === 'host' ? { hostRuntime: boxes, cleanUpRetry: { every: 5, tries: 1 } } : {}),
    });
    ex.attach(rec.channel);
    return { ex, rec };
  };
  let rebooted = false;
  const one = node();
  await one.ex.start(run({ runtime: on, repos: [{ ...repo, remote: `${server.url}/ws.git` }] }));
  await until(() => boxes.boxes.size === 1 || one.rec.exits.length > 0, 8000, 'session started');
  expect(one.rec.exits).toEqual([]);
  const ws = join(w.tmp, 'nodes', 'alpha', 'sessions', RUN, 'ws');
  writeFileSync(join(ws, 'first.txt'), 'committed');
  execFileSync('git', ['add', '-A'], { cwd: ws, env });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'feat: first'], { cwd: ws, env });
  writeFileSync(join(ws, 'second.txt'), 'not committed yet');
  boxes.print('c1', init(), text('working on the second part'));
  await until(() => w.adoptState()?.lines === 2, 5000, 'adoption state');

  if (agent === 'lives on') {
    boxes.finish('c1', exitCode);
    await until(() => one.rec.exits.length + one.rec.salvaged.length > 0, 8000, 'the run is finished or salvaged');
    return { first: pushed('first.txt'), second: pushed('second.txt'), masterTold: true };
  }
  if (agent === 'stops too') {
    // main.ts on SIGTERM: agent.stop() (its reports reach nobody from here on), then runs.drain().
    const drained = one.ex.drain();
    boxes.finish('c1', exitCode);
    await drained;
  }
  die(one.ex, boxes);
  boxes.finish('c1', exitCode);
  if (containerGone) boxes.boxes.delete('c1');
  rebooted = true;

  // The start of the node agent (main.ts): re-adopt, then reap and salvage the rest.
  const two = node();
  await two.ex.adoptRuns();
  await two.ex.reapOrphans();
  const told = await within(() => two.rec.exits.length + two.rec.salvaged.length > 0, 8000);
  return { first: pushed('first.txt'), second: pushed('second.txt'), masterTold: told };
}

const saved = { first: 'committed', second: 'not committed yet', masterTold: true };

describe('the uncommitted work of a session when its machine reboots', () => {
  it('control: is saved on the run branch when Docker no longer has the container', async () => {
    expect(await reboot(137, true)).toEqual(saved);
  });
  it.each([
    ['a power cut (Docker reports exit code 255)', 255],
    ['a restart of Docker (SIGKILL, 137)', 137],
    ['an orderly shutdown (SIGTERM, 143)', 143],
  ])('is saved after %s, with the exited container still there', async (_what, code) => {
    expect(await reboot(code, false)).toEqual(saved);
  });
  it('is saved after an orderly shutdown that stops the node agent and the containers together', async () => {
    expect(await reboot(143, false, 'stops too')).toEqual(saved);
  });
  it('is saved after a restart of Docker under a node agent that lives on', async () => {
    expect(await reboot(143, false, 'lives on')).toEqual(saved);
  });
  it.each(['dies first', 'lives on'] as const)(
    'is saved for a host run on a machine without Docker (node agent: %s)',
    async (agent) => {
      expect(await reboot(137, agent === 'dies first', agent, 'host')).toEqual(saved);
    },
  );
});

describe('a chat cut off mid-turn by a restart of its node, ended before its next message (VM-2961)', () => {
  const sessionDir = () => join(w.tmp, 'nodes', 'alpha', 'sessions', RUN);

  /** The chat works (`work` = with a commit and uncommitted changes), its node process dies; the next one asks the master. */
  async function cutOff(work: boolean, status: 'idle' | 'stopped') {
    const boxes = new Machine();
    const master = { status };
    const node = (requestSecrets: () => Promise<Record<string, string>>) => {
      const rec = recorder({ requestSecrets });
      const ex = w.executor(boxes, {
        workspace: new WorkspaceManager(join(w.tmp, 'nodes'), undefined, { protocols: ['http'] }) as never,
      });
      ex.attach(rec.channel);
      return { ex, rec };
    };
    const one = node(() => Promise.resolve({ ...freshCreds, VIBEM_GIT_ORIGIN: server.url }));
    await one.ex.start(run({ mode: 'chat', repos: [{ ...repo, remote: `${server.url}/ws.git` }] }));
    await until(() => boxes.boxes.size === 1 || one.rec.exits.length > 0, 8000, 'session started');
    expect(one.rec.exits).toEqual([]);
    const ws = join(sessionDir(), 'ws');
    if (work) {
      writeFileSync(join(ws, 'first.txt'), 'committed');
      execFileSync('git', ['add', '-A'], { cwd: ws, env });
      const as = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
      execFileSync('git', [...as, 'commit', '-qm', 'feat: first'], { cwd: ws, env });
      writeFileSync(join(ws, 'second.txt'), 'not committed yet');
    }
    boxes.print('c1', init(), text('working'));
    await until(() => w.adoptState()?.lines === 2, 5000, 'adoption state');
    die(one.ex, boxes);
    boxes.boxes.delete('c1');
    const two = node(() =>
      master.status === 'idle'
        ? Promise.reject(
            Object.assign(new Error(`run ${RUN} is idle; secrets are only delivered to active runs`), {
              code: 'forbidden',
            }),
          )
        : Promise.resolve({ ...salvageCreds, VIBEM_GIT_ORIGIN: server.url }),
    );
    await two.ex.adoptRuns();
    await two.ex.reapOrphans();
    return { ...two, master };
  }
  const salvaged = async (rec: ReturnType<typeof recorder>) => {
    await until(() => rec.salvaged.length > 0, 8000, 'salvage reported');
    expect(existsSync(sessionDir())).toBe(false);
    return rec.salvaged[0] as NodeRunSalvagedMessage;
  };

  it.each([true, false])(
    'sleeps on with its dir; its end saves the turn (work: %s), then the dir goes',
    async (work) => {
      const { ex, rec, master } = await cutOff(work, 'idle');
      await until(() => ex.hasKeptSession(RUN), 8000, 'session kept');
      expect(existsSync(sessionDir())).toBe(true);
      expect(rec.salvaged).toEqual([]);
      master.status = 'stopped';
      await ex.stop(RUN, 'stopped by owner');
      expect((await salvaged(rec)).pushed).toHaveLength(work ? 1 : 0);
      expect([pushed('first.txt'), pushed('second.txt')]).toEqual(
        work ? ['committed', 'not committed yet'] : ['lost', 'lost'],
      );
    },
  );

  it('ended before the restarted node asked: the master hears also that nothing was left to push', async () => {
    const { rec } = await cutOff(false, 'stopped');
    expect(await salvaged(rec)).toMatchObject({ pushed: [], errors: [] });
  });
});

describe('a session that ends under a running node agent', () => {
  /** One session that printed `lines` and then ended with `exit`; `helper` fails the container of the WIP commit. */
  async function ended(
    lines: string[],
    exit: RuntimeExit,
    o: { run?: Parameters<typeof run>[0]; helper?: 'fails' } = {},
  ) {
    const boxes = new Containers();
    const start = boxes.start.bind(boxes);
    boxes.start = (spec) =>
      boxes.boxes.size > 0 && o.helper ? Promise.reject(new Error('Docker is not running')) : start(spec);
    const rec = recorder();
    const ex = w.executor(boxes);
    ex.attach(rec.channel);
    await ex.start(run({ repos: [repo], ...o.run }));
    await until(() => boxes.boxes.size === 1, 5000, 'session started');
    boxes.print('c1', ...lines);
    boxes.box().exit = exit;
    boxes.finish('c1', 0);
    await until(() => rec.exits.length === 1, 5000, 'exit');
    return { exit: rec.exits[0]!, helpers: boxes.boxes.size - 1, ex };
  }
  const killed = { exitCode: 137, killed: false };

  it('keeps the work on the node when it cannot be committed yet', async () => {
    const r = await ended([init(), text('working')], killed, { helper: 'fails' });
    // What was committed is pushed all the same.
    expect(r.exit).toMatchObject({ outcome: 'failed', work_kept: true, branches: { workspace: branch } });
    expect(w.order).not.toContain(`release ${RUN}`);
  });
  it('saves the work of one that ran out of memory too, which still fails for that reason', async () => {
    const r = await ended([init(), text('working')], { ...killed, oom: true });
    expect(r.exit).toMatchObject({ outcome: 'failed', reason: 'oom: the run exceeded its memory limit' });
    expect(r.helpers).toBe(1);
  });
  it('counts a result only as final when the agent did not go on after it', async () => {
    expect((await ended([init(), text('a'), result('done')], killed)).helpers).toBe(0);
  });
  it('saves the work when the agent went on after a result', async () => {
    expect((await ended([init(), text('a'), result('done'), text('one more thing')], killed)).helpers).toBe(1);
  });
  it('leaves a chat idle in its worktree: the next message resumes it', async () => {
    const r = await ended([init(), text('a'), result('done')], killed, {
      run: { mode: 'chat', interactive: { idle_minutes: 30 } } as never,
    });
    expect(r.exit).toMatchObject({ outcome: 'idle', reason: expect.stringContaining('cut off (exit code 137)') });
    expect(r.ex.hasKeptSession(RUN)).toBe(true);
  });
});
