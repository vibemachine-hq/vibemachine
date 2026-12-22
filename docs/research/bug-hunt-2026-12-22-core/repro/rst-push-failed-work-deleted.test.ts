// VM-2222 (core bug hunt 2026-12-22): at the end of a run the node removes the session dir, whatever became of the work in
// it. That dir holds the last copy of what was not pushed (the worktree and, since VM-953, the staging repo). Post-run git
// pushes once; when that fails, or when an error of the node ends the run before it, the commits are gone. Expected:
// they stay until they are pushed, as for a lost run (SPEC §3.3, VM-155: "a failed push keeps the dir … and is retried",
// "only after every push worked is the session dir removed") and for a push the node refuses (VM-675: "the branch … stays
// on the node … push again"). Real git, workspaces and transcript spool; only the containers are fakes.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Runtime, RuntimeHandle } from '@vibem/shared';
import type { RunChannel, RunExecutorOptions } from '../../../../packages/node/src/runs.js';
import { TranscriptSpool } from '../../../../packages/node/src/spool.js';
import { WorkspaceManager } from '../../../../packages/node/src/workspace.js';
import { gitSeeds } from '../../../../packages/node/test/git-seeds.js';
import { startHttpGit, type HttpGitServer } from '../../../../packages/node/test/http-git.js';
import { listenOnTestPort } from '../../../../packages/master/test/ports.js';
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
  text,
  until,
  world,
  type World,
} from './node-harness.js';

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
  const rec = recorder({
    requestSecrets: () => Promise.resolve({ ...freshCreds, VIBEM_GIT_ORIGIN: server.url }),
    ...o.channel,
  });
  const boxes = o.boxes ?? new Containers();
  const ex = w.executor(boxes, {
    workspace: new WorkspaceManager(root, undefined, { protocols: ['http'] }) as never,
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
  return { rec, boxes, ex, sessionDir, bare, commit, ended, saved: (sha: string) => has(bare, sha) || existsSync(sessionDir) };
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

describe('VM-2222 the commits of a run whose last push did not work', () => {
  it('control: with the server up the branch is pushed, then the session dir goes', async () => {
    const s = await session(false);
    expect(s.exit).toMatchObject({ outcome: 'succeeded', branches: { workspace: branch } });
    expect({ pushed: has(s.bare, s.sha), onNode: existsSync(s.sessionDir) }).toEqual({ pushed: true, onNode: false });
  });

  it('the git server (or the master) restarts at that moment: the commits are still somewhere', async () => {
    const s = await session(true);
    expect(s.exit.git_errors?.join()).toMatch(/Failed to connect|Couldn't connect|Connection refused/);
    expect({ outcome: s.exit.outcome, workSaved: s.saved(s.sha) }).toEqual({ outcome: s.exit.outcome, workSaved: true });
  });

  it('the node refuses the push (core dump): the commits stay on the node, as its message says', async () => {
    const s = await session(false, 'core');
    expect(s.exit.git_errors?.join()).toContain('stays on the node');
    expect({ onNode: existsSync(s.sessionDir) }).toEqual({ onNode: true });
  });

  it('the agent rewrote a commit it had pushed (live: run 01M9XJBYXYFPK5AM3H40J2XQ41): its new commits are still somewhere', async () => {
    const still = () => Promise.resolve();
    const s = await begin({ executor: { control: { pause: still, resume: still } as never } });
    s.commit('one.txt');
    s.boxes.print('c1', init(), text('working'));
    await until(() => w.adoptState()?.lines === 2, 5000, 'the session works');
    expect((await s.ex.pushNow(RUN)).repos).toMatchObject([{ status: 'pushed' }]);
    s.commit('two.txt', '--amend');
    const sha = s.commit('three.txt');
    s.boxes.print('c1', result('done'));
    s.boxes.finish('c1', 0);
    const exit = await s.ended();
    expect(exit.git_errors?.join()).toMatch(/non-fast-forward/);
    expect({ outcome: exit.outcome, workSaved: s.saved(sha) }).toEqual({ outcome: exit.outcome, workSaved: true });
  });
});

describe('VM-2222 the commits of a run the node itself ends with an error, before post-run git', () => {
  it('the disk is full, the transcript cannot be written: they are still somewhere', async () => {
    const dir = join(w.tmp, 'spool');
    const spool = new TranscriptSpool(dir);
    // As NodeAgent.runEvent: the line goes to the spool on disk first.
    const s = await begin({ channel: { runEvent: async (id, line, events) => void (await spool.append(id, line, events)) } });
    s.boxes.print('c1', init());
    await until(() => existsSync(join(dir, `${RUN}.jsonl`)), 5000, 'transcript');
    const sha = s.commit('feature.txt');
    // A real ENOSPC for the next line.
    rmSync(join(dir, `${RUN}.jsonl`));
    symlinkSync('/dev/full', join(dir, `${RUN}.jsonl`));
    s.boxes.print('c1', text('next step'));
    const exit = await s.ended();
    expect(exit.reason).toContain('ENOSPC');
    expect({ outcome: exit.outcome, workSaved: s.saved(sha) }).toEqual({ outcome: 'failed', workSaved: true });
  });

  it('the connection to Docker breaks: they are still somewhere', async () => {
    // docker/runtime.ts handle(): one `POST /containers/<id>/wait` for the whole session; a cut connection rejects it.
    class Cut extends Containers {
      override async start(spec: Parameters<Runtime['start']>[0]): Promise<RuntimeHandle> {
        const handle = await super.start(spec);
        return { ...handle, wait: () => handle.wait().then(() => Promise.reject(new Error('socket hang up'))) };
      }
    }
    const s = await begin({ boxes: new Cut() });
    const sha = s.commit('feature.txt');
    s.boxes.print('c1', init(), text('working'));
    s.boxes.finish('c1', 255);
    const exit = await s.ended();
    expect({ outcome: exit.outcome, reason: exit.reason, workSaved: s.saved(sha) }).toEqual({
      outcome: 'failed',
      reason: 'socket hang up',
      workSaved: true,
    });
  });
});
