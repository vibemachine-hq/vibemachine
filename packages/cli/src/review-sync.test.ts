// `vibem task review` inside a dev run (task VM-1604): sync merge_to, push the run branch, integrate — against
// throwaway local git repos (a bare "origin", the run's clone and another clone that moves merge_to).
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BEHIND_EXIT,
  changedUiPaths,
  fileAttempts,
  readPlan,
  sessionWorkspace,
  REVIEW_ATTEMPTS,
  reviewInRun,
  writableRepos,
  type GitRun,
  type PlanRepo,
  type ReviewCall,
} from './review-sync.js';

const git: GitRun = (dir, args) =>
  new Promise((resolve) => {
    execFile(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'init.defaultBranch=main',
        '-C',
        dir,
        ...args,
      ],
      (err, stdout, stderr) =>
        resolve({
          code: err ? Number((err as { code?: number }).code ?? 1) : 0,
          stdout: String(stdout),
          stderr: String(stderr),
        }),
    );
  });
const run = async (dir: string, ...args: string[]) => {
  const r = await git(dir, args);
  if (r.code !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

let root: string;
let origin: string;
let ws: string;
let other: string;
const BRANCH = 'vibem/run-01TEST';

async function commit(dir: string, file: string, content: string, msg = `edit ${file}`): Promise<string> {
  await writeFile(join(dir, file), content);
  await run(dir, 'add', file);
  await run(dir, 'commit', '-q', '-m', msg);
  return run(dir, 'rev-parse', 'HEAD');
}
/** Another task lands on merge_to (a commit pushed to main from another clone). */
async function landOnMain(file: string, content: string): Promise<void> {
  await run(other, 'pull', '-q', 'origin', 'main');
  await commit(other, file, content);
  await run(other, 'push', '-q', 'origin', 'HEAD:main');
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'vibem-review-sync-'));
  origin = join(root, 'origin.git');
  ws = join(root, 'ws');
  other = join(root, 'other');
  await mkdir(origin);
  await run(origin, 'init', '-q', '--bare', '-b', 'main');
  await mkdir(other);
  await run(other, 'init', '-q', '-b', 'main');
  await run(other, 'remote', 'add', 'origin', origin);
  await commit(other, 'a.txt', 'one\ntwo\nthree\n', 'init');
  await commit(other, 'b.txt', 'b\n', 'init b');
  await run(other, 'push', '-q', 'origin', 'HEAD:main');
  await run(root, 'clone', '-q', origin, 'ws');
  await run(ws, 'checkout', '-q', '-b', BRANCH);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const repo = (): PlanRepo => ({ name: 'workspace', role: 'workspace', dir: ws, track: 'main' });

function harness(answers: ('ok' | 'conflict')[] = []) {
  const calls: ({ repo: string; sha: string }[] | null)[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const review: ReviewCall = async (integrate) => {
    calls.push(integrate);
    const a = answers.shift() ?? 'ok';
    return a === 'conflict'
      ? { conflict: { repo: 'workspace', files: ['a.txt'] } }
      : {
          conflict: null,
          integration: (integrate ?? []).map((i) => ({ repo: i.repo, status: 'merged' as const, sha: i.sha })),
        };
  };
  const attempts = fileAttempts(join(ws, '.git', 'vibem-review-attempts.json'));
  const go = (noMerge = false) =>
    reviewInRun({
      git,
      repos: [repo()],
      branch: BRANCH,
      key: 'VM-1',
      review,
      attempts,
      noMerge,
      out: (l) => out.push(l),
      err: (l) => err.push(l),
    });
  return { calls, out, err, attempts, go };
}

const remoteHead = (branch: string) => run(origin, 'rev-parse', `refs/heads/${branch}`);

describe('reviewInRun (VM-1604)', () => {
  it('up to date: pushes the run branch and integrates its head', async () => {
    const sha = await commit(ws, 'c.txt', 'mine\n');
    const h = harness();
    expect(await h.go()).toBe(0);
    expect(h.calls).toEqual([[{ repo: 'workspace', sha }]]);
    expect(await remoteHead(BRANCH)).toBe(sha);
    expect(h.out.join('\n')).toContain('VM-1: in review; merged workspace');
  });

  it('nothing new on the run branch: reviews without integrate', async () => {
    const h = harness();
    expect(await h.go()).toBe(0);
    expect(h.calls).toEqual([null]);
    expect(h.out[0]).toContain('nothing to merge');
  });

  it('names the same pushed tip on another review after it landed, even when main advanced (VM-1997)', async () => {
    const sha = await commit(ws, 'fix.txt', 'both tasks');
    const h = harness();
    expect(await h.go()).toBe(0);
    await run(origin, 'update-ref', 'refs/heads/main', sha);
    await landOnMain('more.txt', 'other work');
    expect(await h.go()).toBe(0);
    expect(h.calls).toEqual([[{ repo: 'workspace', sha }], [{ repo: 'workspace', sha }]]);
    expect(await run(ws, 'rev-parse', 'HEAD')).toBe(sha);
    expect(await remoteHead(BRANCH)).toBe(sha);

    // A cached tracking ref still matches, but the remote branch has advanced or disappeared.
    await run(origin, 'update-ref', `refs/heads/${BRANCH}`, await remoteHead('main'));
    expect(await h.go()).toBe(0);
    expect(h.calls.at(-1)).toBeNull();
    await run(origin, 'update-ref', '-d', `refs/heads/${BRANCH}`);
    expect(await h.go()).toBe(0);
    expect(h.calls.at(-1)).toBeNull();
  });

  it('does not credit a previously landed repo when reviewing new work elsewhere', async () => {
    const sha = await commit(ws, 'a.txt', 'first task');
    const h = harness();
    await h.go();
    await run(origin, 'update-ref', 'refs/heads/main', sha);
    await run(other, 'pull', '-q', 'origin', 'main');
    const second = await commit(other, 'b.txt', 'second task');
    const integrate: ReviewCall = async (items) => {
      expect(items).toEqual([{ repo: 'lib', sha: second }]);
      return { conflict: null };
    };
    await reviewInRun({
      git,
      repos: [repo(), { ...repo(), name: 'lib', dir: other }],
      branch: BRANCH,
      key: 'VM-2',
      review: integrate,
      attempts: h.attempts,
      out: () => undefined,
      err: () => undefined,
    });
  });

  it('merge_to moved on other files: merges it in cleanly, pushes and integrates the merge commit', async () => {
    await commit(ws, 'c.txt', 'mine\n');
    await landOnMain('d.txt', 'theirs\n');
    const h = harness();
    expect(await h.go()).toBe(0);
    const head = await run(ws, 'rev-parse', 'HEAD');
    expect(h.calls).toEqual([[{ repo: 'workspace', sha: head }]]);
    expect(await run(ws, 'log', '-1', '--format=%s')).toMatch(/^Merge /);
    expect(await remoteHead(BRANCH)).toBe(head);
    expect(existsSync(join(ws, 'd.txt'))).toBe(true);
  });

  it('both sides changed the same file (clean merge): stops with exit 3 to re-run its tests; the next review goes on', async () => {
    await commit(ws, 'a.txt', 'ONE\ntwo\nthree\n');
    await landOnMain('a.txt', 'one\ntwo\nTHREE\n');
    const h = harness();
    expect(await h.go()).toBe(BEHIND_EXIT);
    expect(h.calls).toEqual([]);
    expect(h.err.join('\n')).toContain('behind_merge_to');
    expect(h.err.join('\n')).toContain('  a.txt');
    expect(h.err.join('\n')).toContain('Re-run the tests of these files');
    // The merge commit is there; not a failed attempt.
    expect(await readFile(join(ws, 'a.txt'), 'utf8')).toBe('ONE\ntwo\nTHREE\n');
    expect(await h.attempts.get('VM-1')).toBe(0);
    expect(await h.go()).toBe(0);
    expect(h.calls).toHaveLength(1);
  });

  it('a conflict stops with exit 3 naming the files, the merge in progress; resolved, the review integrates', async () => {
    await commit(ws, 'a.txt', 'one\nMINE\nthree\n');
    await landOnMain('a.txt', 'one\nTHEIRS\nthree\n');
    const h = harness();
    expect(await h.go()).toBe(BEHIND_EXIT);
    expect(h.calls).toEqual([]);
    const msg = h.err.join('\n');
    expect(msg).toContain('does not merge cleanly');
    expect(msg).toContain('  a.txt');
    expect(msg).toContain(`\`vibem task review VM-1\` again (${REVIEW_ATTEMPTS - 1} attempts left`);
    expect(existsSync(join(ws, '.git', 'MERGE_HEAD'))).toBe(true);
    expect(await h.attempts.get('VM-1')).toBe(1);
    // The agent resolves and commits.
    await writeFile(join(ws, 'a.txt'), 'one\nBOTH\nthree\n');
    await run(ws, 'add', 'a.txt');
    await run(ws, 'commit', '-q', '--no-edit');
    expect(await h.go()).toBe(0);
    expect(h.calls).toEqual([[{ repo: 'workspace', sha: await run(ws, 'rev-parse', 'HEAD') }]]);
    expect(await h.attempts.get('VM-1')).toBe(0);
  });

  it('a 409 merge_conflict syncs again within the same call', async () => {
    await commit(ws, 'c.txt', 'mine\n');
    const h = harness(['conflict', 'ok']);
    expect(await h.go()).toBe(0);
    expect(h.calls).toHaveLength(2);
    expect(h.err.join('\n')).toContain('attempt 1 of 3');
    expect(await h.attempts.get('VM-1')).toBe(0);
  });

  it(`after ${REVIEW_ATTEMPTS} failed attempts the task goes to review unmerged`, async () => {
    await commit(ws, 'c.txt', 'mine\n');
    const h = harness(['conflict', 'conflict', 'conflict']);
    expect(await h.go()).toBe(0);
    expect(h.calls.map((c) => (c ? 'integrate' : 'plain'))).toEqual(['integrate', 'integrate', 'integrate', 'plain']);
    expect(h.out.join('\n')).toContain('in review unmerged after 3 failed merge attempts');
    // Attempts left over from earlier calls count too.
    const again = harness();
    await again.attempts.set('VM-1', REVIEW_ATTEMPTS);
    expect(await again.go()).toBe(0);
    expect(again.calls).toEqual([null]);
  });

  it('--no-merge reviews without syncing or pushing', async () => {
    await commit(ws, 'c.txt', 'mine\n');
    await landOnMain('a.txt', 'changed\n');
    const h = harness();
    expect(await h.go(true)).toBe(0);
    expect(h.calls).toEqual([null]);
    expect((await git(origin, ['rev-parse', '--verify', '--quiet', `refs/heads/${BRANCH}`])).code).not.toBe(0);
    expect(h.out[0]).toContain('unmerged (--no-merge)');
  });
});

describe('reviewInRun on a remote without merge_to (VM-2005)', () => {
  /** A new project's first run: an empty bare remote and a session repo with an unborn run branch. */
  async function emptyRemote(): Promise<{ bare: string; dir: string }> {
    const bare = join(root, 'empty.git');
    const dir = join(root, 'fresh');
    await mkdir(bare);
    await run(bare, 'init', '-q', '--bare', '-b', 'main');
    await mkdir(dir);
    await run(dir, 'init', '-q', '-b', BRANCH);
    await run(dir, 'remote', 'add', 'origin', bare);
    return { bare, dir };
  }
  const go = (repos: PlanRepo[], h = harness()) =>
    reviewInRun({
      git,
      repos,
      branch: BRANCH,
      key: 'NEW-1',
      review: (integrate) => {
        h.calls.push(integrate);
        return Promise.resolve({ conflict: null });
      },
      attempts: h.attempts,
      out: (l) => h.out.push(l),
      err: (l) => h.err.push(l),
    });

  it('pushes the run branch and reviews unmerged: the run-end merge creates the branch', async () => {
    const { bare, dir } = await emptyRemote();
    const sha = await commit(dir, 'README.md', '# New project\n', 'first files');
    const h = harness();
    expect(await go([{ name: 'workspace', role: 'workspace', dir, track: 'main' }], h)).toBe(0);
    expect(h.calls).toEqual([null]);
    expect(await run(bare, 'rev-parse', `refs/heads/${BRANCH}`)).toBe(sha);
    expect(h.out[0]).toMatch(/NEW-1: in review unmerged; the remote has no merge branch yet in workspace \(main\)/);
  });

  it('an empty repo the task never touched (unborn branch) does not block a review of another repo', async () => {
    const { dir } = await emptyRemote();
    const sha = await commit(ws, 'c.txt', 'mine\n');
    const h = harness();
    expect(await go([repo(), { name: 'docs', role: 'code', dir, track: 'main' }], h)).toBe(0);
    expect(h.calls).toEqual([[{ repo: 'workspace', sha }]]);
    // Nothing anywhere: no throw on the unborn branch either.
    const h2 = harness();
    expect(await go([{ name: 'docs', role: 'code', dir, track: 'main' }], h2)).toBe(0);
    expect(h2.calls).toEqual([null]);
  });

  it('a remote that cannot be read still fails the review', async () => {
    await run(ws, 'remote', 'set-url', 'origin', join(root, 'gone.git'));
    await commit(ws, 'c.txt', 'mine\n');
    await expect(harness().go()).rejects.toThrow(/git fetch origin main failed/);
  });
});

describe('clone plan (VM-1604)', () => {
  it('is found through VIBEM_CLONE_PLAN or beside the workspace; read-only and reference repos are not synced', async () => {
    const session = join(root, 'session');
    await mkdir(join(session, 'meta'), { recursive: true });
    await mkdir(join(session, 'ws', 'internal', 'src'), { recursive: true });
    const plan = {
      version: 1,
      branch: BRANCH,
      repos: [
        {
          name: 'workspace',
          role: 'workspace',
          dir: join(session, 'ws'),
          track: 'develop',
          pushurl: 'https://m/git-proxy/workspace.git',
        },
        {
          name: 'internal',
          role: 'code',
          dir: join(session, 'ws', 'internal'),
          track: 'main',
          pushurl: 'https://m/git-proxy/internal.git',
        },
        { name: 'docs', role: 'reference', dir: join(session, 'ws', 'docs'), track: 'main' },
        {
          name: 'ro',
          role: 'code',
          dir: join(session, 'ws', 'ro'),
          track: 'main',
          pushurl: 'vibem-push-denied://ro/not-in-push_allow',
        },
      ],
    };
    await writeFile(join(session, 'meta', 'clone-plan.json'), JSON.stringify(plan));
    const found = await readPlan({}, join(session, 'ws', 'internal', 'src'));
    expect(found?.branch).toBe(BRANCH);
    expect(writableRepos(found!).map((r) => r.name)).toEqual(['workspace', 'internal']);
    expect((await readPlan({ VIBEM_CLONE_PLAN: join(session, 'meta', 'clone-plan.json') }, root))?.repos).toHaveLength(
      4,
    );
    expect(await readPlan({}, root)).toBeNull();
    // The workspace root, also from a subfolder or a nested repo (VM-3018).
    for (const at of ['ws', 'ws/src/deep', 'ws/internal/src'])
      expect(await sessionWorkspace(join(session, at))).toBe(join(session, 'ws'));
    expect(await sessionWorkspace(root)).toBeNull();
  });
});

describe('changedUiPaths (VM-1777)', () => {
  it('lists the web UI files the run branch changes against merge_to, prefixed for code repos', async () => {
    const calls: string[][] = [];
    const fake: GitRun = async (dir, args) => {
      calls.push([dir, ...args]);
      if (args[0] === 'merge-base')
        return dir === '/gone' ? { code: 1, stdout: '', stderr: 'no ref' } : { code: 0, stdout: 'base\n', stderr: '' };
      const files =
        dir === '/ws'
          ? 'packages/web/src/pages/Board.tsx\npackages/master/src/a.ts\npackages/web/src/pages/Board.test.tsx\n'
          : 'src/components/Nav.vue\n';
      return { code: 0, stdout: files, stderr: '' };
    };
    const repo = (name: string, role: string, dir: string): PlanRepo => ({ name, role, dir, track: 'develop' });
    expect(
      await changedUiPaths(fake, [
        repo('ws', 'workspace', '/ws'),
        repo('site', 'code', '/site'),
        repo('x', 'code', '/gone'),
      ]),
    ).toEqual(['packages/web/src/pages/Board.tsx', 'site/src/components/Nav.vue']);
    expect(calls[0]).toEqual(['/ws', 'merge-base', 'HEAD', 'refs/remotes/origin/develop']);
    expect(calls[1]).toEqual(['/ws', 'diff', '--name-only', 'base', 'HEAD']);
  });
});
