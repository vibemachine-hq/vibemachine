// Bug hunt VM-2222 (hook): `security.secret_scan: block` and a scan that cannot run (an SSH remote, a failed fetch): the
// blocked item has no fingerprints, so the owner's "Allow this once" scans again, fails again and asks again. The last
// two tests run the real MergeService with the scan wired as in app.ts (the merge itself, nodeMerge, is a stand-in).
// Expected (SPEC §6.5): "**Allow this once** merges that repo of the run again with exactly these findings accepted".
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { InboxItem, Repo, Run } from '../../../../packages/shared/src/index.js';
import {
  MERGE_SCAN_ALLOW_ONCE,
  MERGE_SCAN_GATE,
  MergeSecretScan,
  type MergeScanVerdict,
} from '../../../../packages/master/src/git/merge-scan.js';
import type { GitExec } from '../../../../packages/master/src/git/mirrors.js';
import type { GitleaksRunner } from '../../../../packages/master/src/git/mirror-scan.js';
import { EventBus } from '../../../../packages/master/src/events/index.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/fake.js';
import { MergeService, type RepoMerge } from '../../../../packages/master/src/runs/merge.js';
import { TaskService } from '../../../../packages/master/src/tasks/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const SHA = 'a'.repeat(40);
const BRANCH = 'vibem/run-work';
let mdb: ReturnType<typeof memoryDb>;
let tmp: string;
let run: Run;
beforeEach(() => {
  mdb = memoryDb();
  mdb.repos.config.put({ security: { secret_scan: 'block' } });
  tmp = mkdtempSync(join(tmpdir(), 'vibem-hunt-merge-scan-'));
  const project = mdb.repos.projects.create({ slug: 'p', name: 'P' });
  run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
  }) as Run;
});
afterEach(() => {
  mdb.close();
  rmSync(tmp, { recursive: true, force: true });
});

/** The scan wired as in app.ts: the answer of the item merges the repo again, which scans again. */
function harness(remote: string, gitleaks: GitleaksRunner, exec?: GitExec) {
  const repo = mdb.repos.repos.create({ project_id: run.project_id, name: 'code', remote } as never) as Repo;
  const cards: { project_id: string; title: string; context: string }[] = [];
  const again: Promise<MergeScanVerdict>[] = [];
  const scan: MergeSecretScan = new MergeSecretScan({
    repos: mdb.repos,
    git: {},
    cacheDir: join(tmp, 'cache'),
    gitleaks,
    ...(exec ? { exec } : {}),
    block: (i) => cards.push(i),
    warn: () => undefined,
    mergeAgain: (_run, _repo, allow) => again.push(scan.check(run, repo, BRANCH, allow)),
  });
  const ownerAllowsOnce = async (): Promise<MergeScanVerdict | undefined> => {
    scan.afterAnswer({
      type: 'approval',
      gate: MERGE_SCAN_GATE,
      ...cards.at(-1)!,
      answer: { option: MERGE_SCAN_ALLOW_ONCE, by: 'owner' },
    } as unknown as Partial<InboxItem>);
    return again.at(-1);
  };
  return { check: () => scan.check(run, repo, BRANCH), ownerAllowsOnce, cards };
}

it('control: without gitleaks on the master, "Allow this once" merges', async () => {
  const git: GitExec = (args) => {
    if (args.includes('rev-parse')) return Promise.resolve(`${SHA}\n`);
    if (args.includes('rev-list')) return Promise.resolve('1\n');
    return Promise.resolve('');
  };
  const h = harness(
    'https://git.example.com/o/code.git',
    { version: () => Promise.resolve(null), scan: () => Promise.resolve('') },
    git,
  );
  expect(await h.check()).toMatchObject({ merge: false });
  expect(await h.ownerAllowsOnce()).toMatchObject({ merge: true });
  expect(h.cards).toHaveLength(1);
});

it('an SSH remote: the owner allows the merge once and it is merged, without a second item', async () => {
  const h = harness('ssh://git@git.example.com/o/code.git', {
    version: () => Promise.resolve('gitleaks fake'),
    scan: () => Promise.resolve('[]'),
  });
  expect(await h.check()).toMatchObject({ merge: false });
  const verdict = await h.ownerAllowsOnce();
  expect({ merge: verdict?.merge, items: h.cards.length }).toEqual({ merge: true, items: 1 });
});

/** MergeService and the scan together, as app.ts wires them; an ended run with one commit in an SSH repo. */
function service(mode: 'block' | 'warn') {
  mdb.repos.config.put({ security: { secret_scan: mode } });
  mdb.repos.repos.create({
    project_id: run.project_id,
    name: 'code',
    remote: 'ssh://git@git.example.com/o/code.git',
  } as never);
  const ended = mdb.repos.runs.update(run.id, {
    status: 'succeeded',
    branches: { code: BRANCH },
    commits: [{ repo: 'code', sha: SHA, message: 'work' }],
  } as never) as Run;
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const cards: { project_id: string; title: string; context: string }[] = [];
  const merged: string[] = [];
  const again: Promise<RepoMerge[]>[] = [];
  const scan: MergeSecretScan = new MergeSecretScan({
    repos: mdb.repos,
    git: {},
    cacheDir: join(tmp, 'cache'),
    gitleaks: { version: () => Promise.resolve('gitleaks fake'), scan: () => Promise.resolve('[]') },
    block: (i) => cards.push(i),
    warn: () => undefined,
    events,
    mergeAgain: (id, repo, allow) => again.push(merges.mergeAgain(id, repo, allow)),
  });
  const merges: MergeService = new MergeService({
    repos: mdb.repos,
    git: new FakeGitProvider(),
    tasks: new TaskService({ db: mdb, events }),
    events,
    secretScan: (r, repo, branch, allow) => scan.check(r, repo, branch, allow),
    nodeMerge: async (_run, repo) => {
      merged.push(repo.name);
      return { status: 'merged', sha: 'd'.repeat(40) };
    },
  });
  const allowOnce = async () => {
    scan.afterAnswer({
      type: 'approval',
      gate: MERGE_SCAN_GATE,
      ...cards.at(-1)!,
      answer: { option: MERGE_SCAN_ALLOW_ONCE, by: 'owner' },
    } as unknown as Partial<InboxItem>);
    await again.at(-1);
  };
  return { merges, ended, cards, merged, allowOnce };
}

it('through the merge service: the run of an SSH repo is merged after "Allow this once"', async () => {
  const s = service('block');
  await s.merges.afterRun(s.ended);
  expect({ merged: s.merged, items: s.cards.length }).toEqual({ merged: [], items: 1 }); // fails closed, as documented
  await s.allowOnce();
  expect({ merged: s.merged, items: s.cards.length }).toEqual({ merged: ['code'], items: 1 });
});

it('control, through the merge service: with `warn` the same run is merged', async () => {
  const s = service('warn');
  await s.merges.afterRun(s.ended);
  expect({ merged: s.merged, items: s.cards.length }).toEqual({ merged: ['code'], items: 0 });
});
