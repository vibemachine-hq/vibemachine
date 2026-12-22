// VM-2222 (core bug hunt 2026-12-22): a reboot of the node's machine or a restart of its Docker daemon throws away what
// the running sessions had not committed. The containers are killed with the node agent; the next agent finds them
// exited, "re-adopts" them (VM-1661) and finishes the runs as usual: `failed`, a push of the commits, session dir gone.
// Before VM-1661 the same reboot led to the salvage. Expected: the owner's decision of 2026-11-30 (VM-155), "work of a
// run whose node died or restarted is not lost": a `WIP from lost run <id>` commit on the run branch (SPEC §3.3).
// In an orderly shutdown the node agent and the containers get their SIGTERM together (the native unit has no order
// against docker.service, Docker stops all containers at once): then the old agent still sees the end of the sessions and
// cleans up in the same way, with its channel to the master already closed. A node agent outside a container lives on
// while only Docker restarts and sees the end of its containers.
// Real git and workspaces; the commit helper's script really runs.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Runtime, RuntimeHandle } from '@vibem/shared';
import { WorkspaceManager } from '../../../../packages/node/src/workspace.js';
import { gitSeeds } from '../../../../packages/node/test/git-seeds.js';
import { startHttpGit, type HttpGitServer } from '../../../../packages/node/test/http-git.js';
import { listenOnTestPort } from '../../../../packages/master/test/ports.js';
import {
  Containers,
  RUN,
  branch,
  die,
  freshCreds,
  init,
  recorder,
  repo,
  run,
  salvageCreds,
  text,
  until,
  within,
  world,
  type World,
} from './node-harness.js';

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
        Promise.resolve(execFileSync(argv[0]!, argv.slice(1), { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })),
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
async function reboot(exitCode: number, containerGone: boolean, agent: 'dies first' | 'stops too' | 'lives on' = 'dies first') {
  const boxes = new Machine();
  const node = () => {
    const rec = recorder({
      // The master: the env of an active run for its re-adoption, git access for the salvage of a lost one.
      requestSecrets: (_id, o) =>
        Promise.resolve({ ...(o?.adopt || !rebooted ? freshCreds : salvageCreds), VIBEM_GIT_ORIGIN: server.url }),
    });
    const ex = w.executor(boxes, {
      workspace: new WorkspaceManager(join(w.tmp, 'nodes'), undefined, { protocols: ['http'] }) as never,
    });
    ex.attach(rec.channel);
    return { ex, rec };
  };
  let rebooted = false;
  const one = node();
  await one.ex.start(run({ repos: [{ ...repo, remote: `${server.url}/ws.git` }] }));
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
  // (A stopping agent that finished the run itself leaves nothing for this one.)
  const told = await within(() => two.rec.exits.length + two.rec.salvaged.length > 0, agent === 'stops too' ? 1500 : 8000);
  return { first: pushed('first.txt'), second: pushed('second.txt'), masterTold: told };
}

const saved = { first: 'committed', second: 'not committed yet', masterTold: true };

describe('VM-2222 the uncommitted work of a session when its machine reboots', () => {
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
});
