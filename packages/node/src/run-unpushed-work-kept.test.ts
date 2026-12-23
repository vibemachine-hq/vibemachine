// VM-2283 (from the core bug hunt VM-2222): at the end of a run the session dir holds the last copy of what was not
// pushed (the worktree and, since VM-953, the staging repo). When the last push fails, or an error of the node ends the
// run before it, the dir stays and the node pushes the work with fresh credentials, like that of a lost run (SPEC §3.3).
// Real git, workspaces and transcript spool; only the containers are fakes.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { NodeRunSalvagedMessage, Runtime, RuntimeHandle } from '@vibem/shared';
import type { RunChannel, RunExecutorOptions } from './runs.js';
import { TranscriptSpool } from './spool.js';
import { WorkspaceManager } from './workspace.js';
import { gitSeeds } from '../test/git-seeds.js';
import { startHttpGit, type HttpGitServer } from '../test/http-git.js';
import { listenOnTestPort } from '../../master/test/ports.js';
import {
  Containers,
  RUN,
  branch,
  freshCreds,
  init,
  recorder,
  repo,
  result,
  run,
  salvageCreds,
  text,
  until,
  world,
  type World,
} from '../test/run-harness.js';

const seeds = gitSeeds();
afterAll(() => seeds.cleanup());
const auth = { username: freshCreds.VIBEM_GIT_USER, password: freshCreds.VIBEM_GIT_PUSH_TOKEN };

let w: World;
let root: string;
let remotes: string;
let server: HttpGitServer;
let port: number;
beforeEach(async () => {
  w = await world();
  root = join(w.tmp, 'nodes');
  remotes = join(w.tmp, 'remotes');
  mkdirSync(remotes);
  seeds.copy(remotes, 'ws', { 'README.md': 'seed\n' });
  port = await listenOnTestPort(async (p) => {
    server = await startHttpGit(remotes, p, auth, { readOnly: { username: auth.username, password: 'read' } });
  });
});
afterEach(async () => {
  await server.close().catch(() => undefined);
  await w.close();
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
const has = (dir: string, sha: string) => {
  try {
    git(dir, 'cat-file', '-e', `${sha}^{commit}`);
    return true;
  } catch {
    return false;
  }
};

/** A running session on real git: `commit` commits a file in its worktree, `saved` = the commit still exists somewhere. */
async function begin(
  o: { boxes?: Containers; executor?: Partial<RunExecutorOptions>; channel?: Partial<RunChannel> } = {},
) {
  // The run's whole env at its start, then what the master hands for a salvage: git access only.
  let asked = 0;
  const rec = recorder({
    requestSecrets: () =>
      Promise.resolve({ ...(++asked === 1 ? freshCreds : salvageCreds), VIBEM_GIT_ORIGIN: server.url }),
    ...o.channel,
  });
  const boxes = o.boxes ?? new Containers();
  const ex = w.executor(boxes, {
    workspace: new WorkspaceManager(root, undefined, { protocols: ['http'] }) as never,
    keptTerminalRetryMs: [20, 20],
    ...o.executor,
  });
  ex.attach(rec.channel);
  await ex.start(run({ repos: [{ ...repo, remote: `${server.url}/ws.git` }] }));
  await until(() => boxes.boxes.size === 1 || rec.exits.length > 0, 8000, 'session started');
  expect(rec.exits).toEqual([]);
  const sessionDir = join(root, 'alpha', 'sessions', RUN);
  const ws = join(sessionDir, 'ws');
  const bare = join(remotes, 'ws.git');
  const commit = (file: string, ...args: string[]) => {
    writeFileSync(join(ws, file), 'a day of work\n');
    git(ws, 'add', '-A');
    git(ws, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', `feat: ${file}`, ...args);
    return git(ws, 'rev-parse', 'HEAD');
  };
  const ended = async () => {
    await until(() => rec.exits.length === 1, 8000, 'exit');
    return rec.exits[0]!;
  };
  /** The dir goes only once the work is on the git server; what the node then reported. */
  const salvaged = async () => {
    await until(() => !existsSync(sessionDir), 8000, 'session dir removed');
    await until(() => rec.salvaged.length > 0, 8000, 'salvage reported');
    return rec.salvaged.at(-1) as NodeRunSalvagedMessage;
  };
  return { rec, boxes, ex, sessionDir, bare, ws, commit, ended, salvaged };
}

/** A run whose session commits `file`; `away` = the git server is down from the session's end until after the exit. */
async function session(away: boolean, file = 'feature.txt') {
  const s = await begin();
  const sha = s.commit(file);
  if (away) await server.close();
  s.boxes.print('c1', init(), text('done'), result('done'));
  s.boxes.finish('c1', 0);
  const exit = await s.ended();
  if (away) server = await startHttpGit(remotes, port, auth);
  return { ...s, sha, exit };
}

describe('the commits of a run whose last push did not work (VM-2283)', () => {
  it('control: with the server up the branch is pushed, then the session dir goes', async () => {
    const s = await session(false);
    expect(s.exit).toMatchObject({ outcome: 'succeeded', branches: { workspace: branch } });
    expect(s.exit.work_kept).toBeUndefined();
    expect({ pushed: has(s.bare, s.sha), onNode: existsSync(s.sessionDir) }).toEqual({ pushed: true, onNode: false });
    expect(s.rec.salvaged).toEqual([]);
  });

  it('the git server (or the master) restarts at that moment: pushed once it is back, then the dir goes', async () => {
    const s = await session(true);
    expect(s.exit.git_errors?.join()).toMatch(/Failed to connect|Couldn't connect|Connection refused/);
    expect(s.exit).toMatchObject({ outcome: 'succeeded', work_kept: true });
    expect(await s.salvaged()).toMatchObject({
      pushed: [{ repo: 'workspace', branch, commits: [{ sha: s.sha }] }],
      errors: [],
    });
    expect(git(s.bare, 'rev-parse', branch)).toBe(s.sha);
    // Only the push is made up for: a normal end commits nothing the agent left uncommitted.
    expect(s.boxes.boxes.size).toBe(1);
    expect(existsSync(w.stateFile())).toBe(false);
  });

  it('a node restarted meanwhile goes on with it, still without a WIP commit', async () => {
    const s = await begin({ executor: { keptTerminalRetryMs: [3600_000, 3600_000] } });
    const sha = s.commit('feature.txt');
    await server.close();
    s.boxes.finish('c1', 0);
    s.boxes.print('c1', init(), result('done'));
    await s.ended();
    expect(existsSync(w.stateFile())).toBe(true);
    await s.ex.drain();
    server = await startHttpGit(remotes, port, auth);
    const next = w.executor(s.boxes, {
      workspace: new WorkspaceManager(root, undefined, { protocols: ['http'] }) as never,
    });
    next.attach({
      ...s.rec.channel,
      requestSecrets: () => Promise.resolve({ ...salvageCreds, VIBEM_GIT_ORIGIN: server.url }),
    });
    await next.reapOrphans();
    await s.salvaged();
    expect(git(s.bare, 'rev-parse', branch)).toBe(sha);
    expect(s.boxes.boxes.size).toBe(1);
  });

  it('the node refuses the push (core dump): the commits stay on the node, as its message says', async () => {
    const s = await session(false, 'core');
    expect(s.exit.git_errors?.join()).toContain('stays on the node');
    expect(s.exit.work_kept).toBe(true);
    // Later tries are refused the same way and remove nothing.
    await new Promise((r) => setTimeout(r, 300));
    expect({ onNode: existsSync(s.sessionDir), pushed: has(s.bare, s.sha) }).toEqual({ onNode: true, pushed: false });
    expect(s.rec.salvaged).toEqual([]);
  });

  it('the agent rewrote a commit it had pushed: its new commits go to a branch of their own, never forced', async () => {
    const still = () => Promise.resolve();
    const s = await begin({ executor: { control: { pause: still, resume: still } as never } });
    const old = s.commit('one.txt');
    s.boxes.print('c1', init(), text('working'));
    await until(() => w.adoptState()?.lines === 2, 5000, 'the session works');
    expect((await s.ex.pushNow(RUN)).repos).toMatchObject([{ status: 'pushed' }]);
    s.commit('two.txt', '--amend');
    const sha = s.commit('three.txt');
    s.boxes.print('c1', result('done'));
    s.boxes.finish('c1', 0);
    const exit = await s.ended();
    expect(exit.git_errors?.join()).toMatch(/non-fast-forward/);
    expect((await s.salvaged()).pushed).toMatchObject([{ repo: 'workspace', branch: `${branch}-salvaged` }]);
    expect(git(s.bare, 'rev-parse', branch)).toBe(old);
    expect(git(s.bare, 'rev-parse', `${branch}-salvaged`)).toBe(sha);
  });
});

describe('the commits of a run the node itself ends with an error, before post-run git (VM-2283)', () => {
  it('the disk is full, the transcript cannot be written: they are pushed', async () => {
    const dir = join(w.tmp, 'spool');
    const spool = new TranscriptSpool(dir);
    // As NodeAgent.runEvent: the line goes to the spool on disk first.
    const s = await begin({
      channel: { runEvent: async (id, line, events) => void (await spool.append(id, line, events)) },
    });
    s.boxes.print('c1', init());
    await until(() => existsSync(join(dir, `${RUN}.jsonl`)), 5000, 'transcript');
    const sha = s.commit('feature.txt');
    // A real ENOSPC for the next line.
    rmSync(join(dir, `${RUN}.jsonl`));
    symlinkSync('/dev/full', join(dir, `${RUN}.jsonl`));
    s.boxes.print('c1', text('next step'));
    const exit = await s.ended();
    expect(exit.reason).toContain('ENOSPC');
    expect(exit).toMatchObject({ outcome: 'failed', work_kept: true });
    await s.salvaged();
    expect(git(s.bare, 'rev-parse', branch)).toBe(sha);
  });

  it('the connection to Docker breaks: committed and uncommitted work is pushed', async () => {
    // docker/runtime.ts handle(): one `POST /containers/<id>/wait` for the whole session; a cut connection rejects it.
    class Cut extends Containers {
      override async start(spec: Parameters<Runtime['start']>[0]): Promise<RuntimeHandle> {
        const handle = await super.start(spec);
        if (this.boxes.size === 1) {
          return { ...handle, wait: () => handle.wait().then(() => Promise.reject(new Error('socket hang up'))) };
        }
        // The WIP commit's container.
        return {
          ...handle,
          exec: (argv) => {
            expect(argv).toContain(`WIP from lost run ${RUN}`);
            return Promise.resolve(`VIBEM_AUTOCOMMIT ${s.commit('uncommitted.txt')}\n`);
          },
        };
      }
    }
    const s = await begin({ boxes: new Cut() });
    const sha = s.commit('feature.txt');
    writeFileSync(join(s.ws, 'uncommitted.txt'), 'not committed yet\n');
    s.boxes.print('c1', init(), text('working'));
    s.boxes.finish('c1', 255);
    expect(await s.ended()).toMatchObject({ outcome: 'failed', reason: 'socket hang up', work_kept: true });
    expect((await s.salvaged()).pushed[0]!.commits).toHaveLength(2);
    expect(git(s.bare, 'rev-parse', `${branch}~1`)).toBe(sha);
  });

  it('nothing to push: the dir goes and the master hears that nothing is left', async () => {
    class Cut extends Containers {
      override async start(spec: Parameters<Runtime['start']>[0]): Promise<RuntimeHandle> {
        const handle = await super.start(spec);
        return { ...handle, wait: () => Promise.reject(new Error('socket hang up')) };
      }
    }
    const s = await begin({ boxes: new Cut() });
    s.boxes.finish('c1', 255);
    expect(await s.ended()).toMatchObject({ outcome: 'failed', work_kept: true });
    expect(await s.salvaged()).toMatchObject({ pushed: [], errors: [] });
  });
});
