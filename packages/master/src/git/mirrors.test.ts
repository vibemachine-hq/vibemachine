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
import { MIRROR_PUSH_JOB, mirrorPushRunner, MirrorTriggers } from './mirrors.js';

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
