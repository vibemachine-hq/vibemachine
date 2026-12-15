// VM-1993: `vibem task review` inside a dev run (review-sync.ts syncRepo) starts with `git fetch origin
// +refs/heads/<merge_to>:…` through must(): on a repo whose remote has no merge_to branch yet (an empty remote: a new
// project's first run) the fetch fails and the review exits 1 with "git fetch origin main failed" — the task never
// reaches review. Expected: VM-69 / Repo.warnings `remote_empty` ("the first run starts without history and its merge
// creates the branch"); the review goes on (integrate, or unmerged so the run-end merge creates the branch).
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { reviewInRun, type GitRun, type ReviewCall } from '../../../../packages/cli/src/review-sync.js';

const git: GitRun = (dir, args) =>
  new Promise((resolve) => {
    execFile(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'init.defaultBranch=main', '-C', dir, ...args],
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
const BRANCH = 'vibem/run-01TEST';

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'vibem-hunt-empty-remote-'));
  origin = join(root, 'origin.git');
  ws = join(root, 'ws');
  await mkdir(origin);
  // An empty remote: no branch at all (Repo.warnings remote_empty).
  await run(origin, 'init', '-q', '--bare', '-b', 'main');
  await mkdir(ws);
  await run(ws, 'init', '-q', '-b', BRANCH);
  await run(ws, 'remote', 'add', 'origin', origin);
  // The run's first work: an unborn session branch gets its first commit.
  await writeFile(join(ws, 'README.md'), '# New project\n');
  await run(ws, 'add', 'README.md');
  await run(ws, 'commit', '-q', '-m', 'first files');
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('VM-1993 vibem task review on an empty remote', () => {
  it('reviews the task instead of failing on the missing merge_to branch', async () => {
    const calls: ({ repo: string; sha: string }[] | null)[] = [];
    const review: ReviewCall = (integrate) => {
      calls.push(integrate);
      return Promise.resolve({ conflict: null });
    };
    const out: string[] = [];
    const store = new Map<string, number>();
    const code = await reviewInRun({
      git,
      repos: [{ name: 'workspace', role: 'workspace', dir: ws, track: 'main' }],
      branch: BRANCH,
      key: 'NEW-1',
      review,
      attempts: { get: (k) => Promise.resolve(store.get(k) ?? 0), set: (k, n) => Promise.resolve(void store.set(k, n)) },
      out: (l) => out.push(l),
      err: (l) => out.push(l),
    }).catch((err: Error) => `threw: ${err.message}`);
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
  });
});
