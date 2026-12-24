// VM-2283 (from the core bug hunt VM-2222): at the end of a run the session dir holds the last copy of what was not
// pushed (the worktree and, since VM-953, the staging repo). When the last push fails, or an error of the node ends the
// run before it, the dir stays and the node pushes the work with fresh credentials, like that of a lost run (SPEC §3.3).
// Real git, workspaces and transcript spool; only the containers are fakes.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
beforeEach(async () => {
  w = await world();
  root = join(w.tmp, 'nodes');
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
  if (away) server.down();
  s.boxes.print('c1', init(), text('done'), result('done'));
  s.boxes.finish('c1', 0);
  const exit = await s.ended();
  if (away) server.up();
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
    expect(s.exit.git_errors?.join()).toMatch(/unable to access .*(Empty reply|Recv failure|Connection reset)/);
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
    server.down();
    s.boxes.finish('c1', 0);
    s.boxes.print('c1', init(), result('done'));
    await s.ended();
    expect(existsSync(w.stateFile())).toBe(true);
    await s.ex.drain();
    server.up();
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

describe('commits a run made outside its run branch (VM-2422)', () => {
  const as = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
  const tips = (bare: string) =>
    git(bare, 'for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads').split('\n').sort();
  const finish = async (s: Awaited<ReturnType<typeof begin>>) => {
    s.boxes.print('c1', init(), result('done'));
    s.boxes.finish('c1', 0);
    return s.ended();
  };

  it.each([
    ['a branch of its own', ['checkout', '-q', '-b', 'feature/login']],
    ['a detached HEAD', ['checkout', '-q', '--detach']],
    ['the renamed run branch', ['branch', '-m', 'feature/login']],
  ])('on %s that continues the run branch: they are the run branch', async (_, args) => {
    const s = await begin();
    git(s.ws, ...args);
    const sha = s.commit('feature.txt');
    const exit = await finish(s);
    expect(exit).toMatchObject({ outcome: 'succeeded', branches: { workspace: branch }, commits: [{ sha }] });
    expect(exit.changed_paths).toEqual({ workspace: ['feature.txt'] });
    expect(exit.git_errors).toBeUndefined();
    expect(git(s.bare, 'rev-parse', branch)).toBe(sha);
    expect(existsSync(s.sessionDir)).toBe(false);
  });

  it('beside the run branch: saved on a branch of their own and named, the run branch as it is', async () => {
    const s = await begin();
    const base = git(s.ws, 'rev-parse', 'HEAD');
    const own = s.commit('own.txt');
    git(s.ws, 'checkout', '-q', '-b', 'try', base);
    const other = s.commit('other.txt');
    git(s.ws, 'checkout', '-q', '--detach', base);
    const loose = s.commit('loose.txt');
    const exit = await finish(s);
    const saved = (sha: string) => `${branch}-salvaged-${sha.slice(0, 8)}`;
    expect(exit).toMatchObject({ outcome: 'succeeded', branches: { workspace: branch }, commits: [{ sha: own }] });
    expect(exit.git_errors).toEqual([
      `workspace: 1 commit on a detached HEAD is not on the run branch and not merged; saved on ${saved(loose)} (${loose.slice(0, 12)} feat: loose.txt)`,
      `workspace: 1 commit on branch try is not on the run branch and not merged; saved on ${saved(other)} (${other.slice(0, 12)} feat: other.txt)`,
    ]);
    expect(exit.work_kept).toBeUndefined();
    expect(git(s.bare, 'rev-parse', branch)).toBe(own);
    expect(git(s.bare, 'rev-parse', saved(loose))).toBe(loose);
    expect(git(s.bare, 'rev-parse', saved(other))).toBe(other);
    expect(existsSync(s.sessionDir)).toBe(false);
  });

  it('says nothing about work the run branch or the remote has, or that is not of the run', async () => {
    const s = await begin();
    const base = git(s.ws, 'rev-parse', 'HEAD');
    // A try that was cherry-picked, a branch of the remote, and somebody's older commits that were only looked at.
    git(s.ws, 'checkout', '-q', '-b', 'try');
    const picked = s.commit('picked.txt');
    git(s.ws, 'checkout', '-q', branch);
    s.commit('own.txt');
    git(s.ws, ...as, 'cherry-pick', picked);
    git(s.ws, 'checkout', '-q', '-b', 'theirs', base);
    const theirs = s.commit('theirs.txt');
    git(s.ws, 'update-ref', 'refs/remotes/origin/theirs', theirs);
    const tree = git(s.ws, 'rev-parse', `${theirs}^{tree}`);
    const old = execFileSync('git', [...as, 'commit-tree', tree, '-p', base, '-m', 'their pull request'], {
      cwd: s.ws,
      encoding: 'utf8',
      env: { ...process.env, GIT_COMMITTER_DATE: '2025-01-01T00:00:00Z' },
    }).trim();
    git(s.ws, 'checkout', '-q', old);
    const before = tips(s.bare);
    const exit = await finish(s);
    expect(exit.git_errors).toBeUndefined();
    expect(exit.commits).toHaveLength(2);
    expect(tips(s.bare)).toEqual([...before, branch].sort());
  });

  it('the git server is down at the end: the node saves both once it is back', async () => {
    const s = await begin();
    const base = git(s.ws, 'rev-parse', 'HEAD');
    const own = s.commit('own.txt');
    git(s.ws, 'checkout', '-q', '-b', 'try', base);
    const other = s.commit('other.txt');
    server.down();
    const exit = await finish(s);
    server.up();
    expect(exit.work_kept).toBe(true);
    const aside = `${branch}-salvaged-${other.slice(0, 8)}`;
    expect((await s.salvaged()).pushed).toMatchObject([
      { branch, commits: [{ sha: own }] },
      { branch: aside, commits: [{ sha: other }] },
    ]);
    expect(git(s.bare, 'rev-parse', aside)).toBe(other);
  });
});

describe('a session that sleeps with work whose last push failed (VM-2869)', () => {
  const refusal = (status: string) =>
    Object.assign(new Error(`run ${RUN} is ${status}; secrets are only delivered to active runs`), {
      code: 'forbidden',
    });
  const keptFile = () => join(w.tmp, 'run-state', 'kept', `${RUN}.json`);
  const creds = () => Promise.resolve({ ...salvageCreds, VIBEM_GIT_ORIGIN: server.url });

  /** A session with a commit that goes idle while the git server is away; the server is back afterwards. */
  async function asleep() {
    const s = await begin();
    s.boxes.print('c1', init(), text('working'));
    const sha = s.commit('feature.txt');
    server.down();
    await s.ex.stop(RUN, 'taken over', false, true);
    const exit = await s.ended();
    server.up();
    expect(exit).toMatchObject({ outcome: 'idle', work_kept: true });
    expect(exit.git_errors).toHaveLength(1);
    expect(s.ex.hasKeptSession(RUN)).toBe(true);
    return { ...s, sha };
  }
  /** The next node process; `answer` is the master's to its question about the run. */
  async function restarted(
    s: Awaited<ReturnType<typeof asleep>>,
    answer: () => Promise<Record<string, string>>,
    extra: Partial<RunExecutorOptions> = {},
  ) {
    await s.ex.drain();
    const next = w.executor(s.boxes, {
      workspace: new WorkspaceManager(root, undefined, { protocols: ['http'] }) as never,
      keptTerminalRetryMs: [20, 20],
      ...extra,
    });
    let asked = 0;
    next.attach({
      ...s.rec.channel,
      requestSecrets: () => {
        asked++;
        return answer();
      },
    });
    await next.reapOrphans();
    await until(() => asked > 0, 5000, 'the master is asked');
    return next;
  }
  const resume = (s: Awaited<ReturnType<typeof asleep>>) =>
    s.ex.start(run({ resume_session: 'S1', repos: [{ ...repo, remote: `${server.url}/ws.git` }] }));

  it('ended while idle: its commits are pushed, then the dir goes', async () => {
    const s = await asleep();
    await s.ex.stop(RUN, 'stopped by owner');
    expect(await s.salvaged()).toMatchObject({ pushed: [{ branch, commits: [{ sha: s.sha }] }], errors: [] });
    expect(git(s.bare, 'rev-parse', branch)).toBe(s.sha);
    expect(s.ex.hasKeptSession(RUN)).toBe(false);
    expect([existsSync(keptFile()), existsSync(w.stateFile())]).toEqual([false, false]);
  });

  it('the next turn pushes them: nothing is left when the session ends', async () => {
    const s = await asleep();
    await resume(s);
    await until(() => s.boxes.boxes.size === 2, 8000, 'resumed');
    s.boxes.print('c2', init(), text('working'));
    await s.ex.stop(RUN, 'taken over', false, true);
    await until(() => s.rec.exits.length === 2, 8000, 'second exit');
    expect(s.rec.exits[1]).toMatchObject({ outcome: 'idle', branches: { workspace: branch } });
    expect(s.rec.exits[1]!.work_kept).toBeUndefined();
    expect(git(s.bare, 'rev-parse', branch)).toBe(s.sha);
    await s.ex.stop(RUN, 'stopped by owner');
    expect(existsSync(s.sessionDir)).toBe(false);
    expect(s.rec.salvaged).toEqual([]);
  });

  it('stopped while it wakes up, before its agent started: they are pushed too', async () => {
    const s = await asleep();
    await resume(s);
    await s.ex.stop(RUN, 'stopped by owner');
    await until(() => s.rec.exits.length === 2, 8000, 'second exit');
    expect(s.boxes.boxes.size).toBe(1);
    expect(s.rec.exits[1]).toMatchObject({ outcome: 'stopped', work_kept: true });
    await s.salvaged();
    expect(git(s.bare, 'rev-parse', branch)).toBe(s.sha);
  });

  it('a node restart keeps it asleep, also past its 14 days; its end then pushes them', async () => {
    const s = await asleep();
    const at = (JSON.parse(readFileSync(keptFile(), 'utf8')) as { at: string }).at;
    let status = 'idle';
    const next = await restarted(s, () => (status === 'idle' ? Promise.reject(refusal(status)) : creds()), {
      now: () => Date.now() + 15 * 24 * 3600_000,
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(next.hasKeptSession(RUN)).toBe(true);
    expect(existsSync(s.sessionDir)).toBe(true);
    expect((JSON.parse(readFileSync(keptFile(), 'utf8')) as { at: string }).at).toBe(at);
    status = 'stopped';
    await next.stop(RUN, 'stopped by owner');
    await s.salvaged();
    expect(git(s.bare, 'rev-parse', branch)).toBe(s.sha);
  });

  it('ended while the node was away: the next node process pushes them', async () => {
    const s = await asleep();
    const next = await restarted(s, creds);
    await s.salvaged();
    expect(git(s.bare, 'rev-parse', branch)).toBe(s.sha);
    expect(next.hasKeptSession(RUN)).toBe(false);
    expect(existsSync(keptFile())).toBe(false);
  });

  it('ended while the node still asks about the idle session: the late answer does not keep it', async () => {
    const s = await asleep();
    let refuse: ((err: Error) => void) | undefined;
    const next = await restarted(s, () => (refuse ? creds() : new Promise((_, reject) => (refuse = reject))));
    await next.stop(RUN, 'stopped by owner');
    refuse!(refusal('idle'));
    await s.salvaged();
    expect(git(s.bare, 'rev-parse', branch)).toBe(s.sha);
    expect(next.hasKeptSession(RUN)).toBe(false);
  });
});
