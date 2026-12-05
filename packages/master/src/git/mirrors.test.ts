// Push-only mirror remotes (task 335): the push job between two authenticated smart-HTTP remotes, auto pushes after
// merges (gated by push_public or straight away) and approved mirror pushes.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { InboxItem } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startHttpGit, type HttpGitServer } from '../../../node/test/http-git.js';
import { memoryDb } from '../../test/db.js';
import { listenOnTestPort } from '../../test/ports.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { HealthItems } from '../inbox/health.js';
import { MIRROR_PUSH_JOB, mirrorHealthKey, mirrorPushHint, mirrorPushRunner, MirrorTriggers } from './mirrors.js';

let mdb: MasterDatabase;
let events: EventBus;
let projectId: string;
let tmp: string;

beforeEach(async () => {
  mdb = memoryDb();
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  projectId = mdb.repos.projects.create({ slug: 'p', name: 'P' }).id;
  tmp = await mkdtemp(join(tmpdir(), 'vibem-mirror-'));
});
afterEach(async () => {
  mdb.close();
  await rm(tmp, { recursive: true, force: true });
});

const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();

describe('mirror_push job (task 335)', () => {
  it('fetches the branch with the repo credential and pushes it to the mirror with the mirror credential', async () => {
    const srcRoot = join(tmp, 'src');
    const dstRoot = join(tmp, 'dst');
    await mkdir(srcRoot);
    await mkdir(dstRoot);
    git('init', '--quiet', '--bare', '-b', 'main', join(srcRoot, 'code.git'));
    git('init', '--quiet', '--bare', '-b', 'main', join(dstRoot, 'mirror.git'));
    const work = join(tmp, 'w');
    git('init', '--quiet', '-b', 'main', work);
    git('-C', work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '--allow-empty', '-m', 'one');
    git('-C', work, 'push', '--quiet', join(srcRoot, 'code.git'), 'main');
    const head = git('-C', work, 'rev-parse', 'HEAD');
    const servers: HttpGitServer[] = [];
    try {
      await listenOnTestPort(async (port) => {
        servers.push(await startHttpGit(srcRoot, port, { username: 'src', password: 'src-pw' }));
      });
      await listenOnTestPort(async (port) => {
        servers.push(await startHttpGit(dstRoot, port, { username: 'dst', password: 'dst-pw' }));
      }, 3112);
      const [src, dst] = servers as [HttpGitServer, HttpGitServer];
      const repo = mdb.repos.repos.create({
        project_id: projectId,
        name: 'code',
        remote: `${src.url}/code.git`,
        credential: 'SRC',
        mirrors: [{ name: 'gh', url: `${dst.url}/mirror.git`, credential: 'DST' }],
      });
      const secrets: Record<string, string> = { SRC: 'src:src-pw', DST: 'dst:dst-pw' };
      const run = mirrorPushRunner({
        repos: mdb.repos,
        git: {},
        vault: { reveal: (n) => secrets[n]! },
        cacheDir: join(tmp, 'cache'),
        events,
      });
      const logs: string[] = [];
      const ctx = (params: Record<string, unknown>) =>
        ({
          job: { id: 'J1' },
          params,
          log: (l: string) => logs.push(l),
          signal: new AbortController().signal,
        }) as never;
      expect(await run(ctx({ repo_id: repo.id, mirror: 'gh', branch: 'main' }))).toEqual({
        repo: 'code',
        mirror: 'gh',
        branch: 'main',
        sha: head,
      });
      expect(git('-C', join(dstRoot, 'mirror.git'), 'rev-parse', 'main')).toBe(head);
      expect(src.seen.every((c) => c === 'src:src-pw')).toBe(true);
      expect(dst.seen.every((c) => c === 'dst:dst-pw')).toBe(true);
      expect(mdb.repos.events.list({ type: 'repo.mirrored' })[0]?.summary).toBe(
        `code main pushed to mirror gh (${head.slice(0, 12)})`,
      );
      expect(logs.join('\n')).not.toContain('pw');
      // Task VM-59: failures name the step, keep git's message and hint at the cause; no secret in the error.
      const other = join(tmp, 'o');
      git('clone', '--quiet', join(dstRoot, 'mirror.git'), other);
      git('-C', other, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '--allow-empty', '-m', 'x');
      git('-C', other, 'push', '--quiet', 'origin', 'main'); // the mirror is ahead now
      git('-C', work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '--allow-empty', '-m', 'two');
      git('-C', work, 'push', '--quiet', join(srcRoot, 'code.git'), 'main');
      const nonFf = await run(ctx({ repo_id: repo.id, mirror: 'gh', branch: 'main' })).then(
        () => null,
        (e: Error) => e.message,
      );
      expect(nonFf).toMatch(/^push of main to mirror gh \(http:\/\/[^)]+\) failed: git push failed: /);
      expect(nonFf).toMatch(/rejected/);
      expect(nonFf).toMatch(
        /Hint: The mirror's main has commits the source does not have, and mirror pushes never force/,
      );
      secrets.DST = 'dst:wrong-pw';
      const denied = await run(ctx({ repo_id: repo.id, mirror: 'gh', branch: 'main' })).then(
        () => null,
        (e: Error) => e.message,
      );
      expect(denied).toMatch(/Hint: The mirror refused the credential/);
      expect(denied).not.toContain('wrong-pw');
      secrets.SRC = 'src:bad';
      await expect(run(ctx({ repo_id: repo.id, mirror: 'gh', branch: 'main' }))).rejects.toThrow(
        /^fetch of main from http:\/\/\S+ failed: git fetch failed: /,
      );
      expect(git('-C', join(dstRoot, 'mirror.git'), 'rev-parse', 'main')).not.toBe(
        git('-C', work, 'rev-parse', 'HEAD'),
      );
      await expect(run(ctx({ repo_id: repo.id, mirror: 'nope' }))).rejects.toThrow(/no mirror nope/);
      await expect(run(ctx({ repo_id: repo.id, mirror: 'gh', branch: '--force' }))).rejects.toThrow(/invalid branch/);
    } finally {
      for (const s of servers) await s.close();
    }
  });
});

describe('MirrorTriggers (task 335)', () => {
  function setup() {
    const queued: Record<string, unknown>[] = [];
    const asked: { project_id: string; title: string; context: string }[] = [];
    const triggers = new MirrorTriggers({
      repos: mdb.repos,
      jobs: {
        enqueue: (input) => {
          queued.push(input.params as Record<string, unknown>);
          return { job: { id: 'J' } as never, created: true };
        },
      },
      ask: (input) => {
        asked.push(input);
        mdb.repos.inbox.create({ ...input, type: 'approval', gate: 'push_public', created_by: 'system' } as never);
      },
    });
    const repo = mdb.repos.repos.create({
      project_id: projectId,
      name: 'code',
      remote: 'https://h/o/code.git',
      mirrors: [
        { name: 'gh', url: 'https://github.com/o/code.git', auto: true },
        { name: 'manual', url: 'https://gitlab.com/o/code.git' },
      ],
    });
    // `run.merged` has no WS type: the bus delivers it as an `activity` envelope carrying the row.
    const merged = (status = 'merged', base = 'main') =>
      triggers.onEvent({
        type: 'activity',
        data: {
          type: 'run.merged',
          project_id: projectId,
          data: { repo: 'code', branch: 'vibem/run-1', base, result: { status, sha: 'a'.repeat(40) } },
        },
      } as never);
    return { queued, asked, triggers, repo, merged };
  }

  it('with push_public in the gates (default): one approval per mirror/branch; approving queues the push', () => {
    const { queued, asked, triggers, repo, merged } = setup();
    merged();
    merged(); // still open: no second item
    merged('up_to_date'); // nothing new merged
    merged('merged', 'develop'); // not merge_to
    expect(asked.map((a) => a.title)).toEqual(['Push code main to mirror gh']);
    expect(queued).toEqual([]);
    const item = mdb.repos.inbox.list({ status: 'open' })[0]!;
    const answered = (by: string, option: string) =>
      triggers.onEvent({
        type: 'inbox.answered',
        data: { ...item, answer: { option, by, text: null, at: '2026-11-24T10:00:00Z' } } as InboxItem,
      });
    answered('owner', 'reject');
    answered('run:01X', 'approve');
    expect(queued).toEqual([]);
    answered('owner', 'approve');
    expect(queued).toEqual([{ repo_id: repo.id, mirror: 'gh', branch: 'main' }]);
  });

  it('without the gate: auto mirrors are pushed after every merge', () => {
    mdb.repos.config.put({ gates: ['deploy'] });
    const { queued, asked, repo, merged } = setup();
    merged('fast_forward');
    expect(asked).toEqual([]);
    expect(queued).toEqual([{ repo_id: repo.id, mirror: 'gh', branch: 'main' }]);
    expect(MIRROR_PUSH_JOB).toBe('mirror_push');
  });
});

describe('mirror push failures (task VM-59)', () => {
  it('hints at the usual causes from GitHub/generic git messages', () => {
    const hint = (m: string) => mirrorPushHint(m, 'main') ?? '';
    expect(
      hint(
        'remote: error: GH013: Repository rule violations found for refs/heads/main.\nremote: - GITHUB PUSH PROTECTION\n' +
          'remote:   Push cannot contain secrets',
      ),
    ).toMatch(/push protection/);
    expect(hint('remote: error: GH006: Protected branch update failed for refs/heads/main.')).toMatch(
      /branch protection rule or ruleset.*push to main/,
    );
    expect(hint(' ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs')).toMatch(
      /never force/,
    );
    expect(hint("fatal: Authentication failed for 'https://github.com/o/r.git/'")).toMatch(/refused the credential/);
    expect(hint("fatal: could not read Username for 'https://github.com': terminal prompts disabled")).toMatch(
      /refused the credential/,
    );
    expect(
      hint(
        'remote: Permission to o/r.git denied to someone.\nfatal: unable to access ' +
          "'https://github.com/o/r.git/': The requested URL returned error: 403",
      ),
    ).toMatch(/Contents: read and write/);
    expect(hint('remote: Repository not found.\nfatal: repository not found')).toMatch(/does not exist/);
    expect(mirrorPushHint('fatal: the remote end hung up unexpectedly', 'main')).toBeNull();
  });

  it('a mirror push that failed for good raises a health item; the next push resolves it', () => {
    const health = new HealthItems({ repos: mdb.repos, events });
    const triggers = new MirrorTriggers({
      repos: mdb.repos,
      jobs: { enqueue: () => ({ job: { id: 'J' } as never, created: true }) },
      ask: () => undefined,
      health,
    });
    const repo = mdb.repos.repos.create({
      project_id: projectId,
      name: 'code',
      remote: 'https://h/o/code.git',
      mirrors: [{ name: 'GH', url: 'https://github.com/o/code.git', auto: true }],
    });
    const job = (status: string) =>
      triggers.onEvent({
        type: 'job.finished',
        data: {
          job: {
            id: 'J1',
            kind: MIRROR_PUSH_JOB,
            status,
            params: { repo_id: repo.id, mirror: 'GH', branch: 'main' },
            error: 'push of main to mirror GH failed: git push failed: ! [rejected]\n\nHint: never force',
          },
        },
      } as never);
    job('succeeded');
    job('cancelled');
    expect(health.open(mirrorHealthKey(repo.id, 'GH'))).toBeUndefined();
    job('failed');
    job('failed'); // same episode: one item
    const open = mdb.repos.inbox.list({ status: 'open', type: 'health' });
    expect(open).toHaveLength(1);
    expect(open[0]!.title).toBe('P: push of code main to mirror GH failed');
    expect(open[0]!.context).toContain('! [rejected]');
    expect(open[0]!.context).toContain('vibem repo push-mirror code GH');
    expect(open[0]!.project_id).toBe(projectId);
    triggers.onEvent({
      type: 'activity',
      data: {
        type: 'repo.mirrored',
        project_id: projectId,
        data: { repo_id: repo.id, mirror: 'GH', branch: 'main', sha: 'b'.repeat(40) },
      },
    } as never);
    expect(mdb.repos.inbox.list({ status: 'open', type: 'health' })).toEqual([]);
  });
});
