// Push-only mirror remotes (task 335): the push job between two authenticated smart-HTTP remotes, auto pushes after
// merges (gated by push_public or straight away) and approved mirror pushes.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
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
import { InboxService } from '../inbox/service.js';
import { TaskService } from '../tasks/index.js';
import type { GitleaksRunner } from './mirror-scan.js';
import { generateDeployKey } from './ssh.js';
import {
  MIRROR_PUSH_JOB,
  MIRROR_RESET_GATE,
  MIRROR_RESET_OPTIONS,
  MIRROR_SCAN_GATE,
  MIRROR_SCAN_OPTIONS,
  mirrorHealthKey,
  mirrorPushHint,
  mirrorPushRunner,
  MirrorTriggers,
  refLabel,
} from './mirrors.js';

/** gitleaks stand-in (task VM-869): flags `leak.txt` in any commit of the range. */
const fakeGitleaks: GitleaksRunner = {
  version: async () => 'gitleaks v8.30.1',
  scanDir: async () => '[]',
  scan: async (dir, range) => {
    const log = execFileSync('git', ['-C', dir, 'log', '--format=%H', '--name-only', ...range.split(' ')], {
      encoding: 'utf8',
    });
    const out: unknown[] = [];
    let commit = '';
    for (const line of log.split('\n')) {
      if (/^[0-9a-f]{40}$/.test(line)) commit = line;
      else if (line === 'leak.txt')
        out.push({
          RuleID: 'aws-access-token',
          Secret: 'AKIA-planted-fake-0001',
          File: line,
          Commit: commit,
          StartLine: 1,
        });
    }
    return JSON.stringify(out);
  },
};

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
  it('an SSH source is fetched over SSH with the repo key on the master; the mirror stays http(s) (VM-964)', async () => {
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
    // The "ssh" git runs: records its argv, then runs the remote command (the last arg) here.
    const sshLog = join(tmp, 'ssh.log');
    const fakeSsh = join(tmp, 'fake-ssh');
    await writeFile(
      fakeSsh,
      ['#!/bin/sh', `printf '%s\\n' "$*" >> '${sshLog}'`, 'for last; do :; done', 'exec sh -c "$last"', ''].join('\n'),
      { mode: 0o755 },
    );
    const servers: HttpGitServer[] = [];
    try {
      await listenOnTestPort(async (port) => {
        servers.push(await startHttpGit(dstRoot, port, { username: 'dst', password: 'dst-pw' }));
      });
      const dst = servers[0]!;
      const remote = `ssh://git@ssh.example.invalid:2222${join(srcRoot, 'code.git')}`;
      const repo = mdb.repos.repos.create({
        project_id: projectId,
        name: 'code',
        remote,
        mirrors: [{ name: 'gh', url: `${dst.url}/mirror.git`, credential: 'DST' }],
      });
      const asked: string[] = [];
      const run = (withSsh: boolean) =>
        mirrorPushRunner({
          repos: mdb.repos,
          git: {},
          vault: { reveal: () => 'dst:dst-pw' },
          cacheDir: join(tmp, 'cache'),
          events,
          gitleaks: fakeGitleaks,
          ...(withSsh
            ? {
                sshSource: (r) => {
                  asked.push(r.name);
                  return { remote: r.remote, key: generateDeployKey(), knownHosts: 'pinned-line\n' };
                },
                ssh: { dir: join(tmp, 'data', 'ssh-mirror'), sshProgram: fakeSsh },
              }
            : {}),
        });
      const ctx = {
        job: { id: 'J1' },
        params: { repo_id: repo.id, mirror: 'gh', branch: 'main' },
        log: () => undefined,
        signal: new AbortController().signal,
      } as never;
      // Without the master's SSH setup: a clear refusal.
      await expect(run(false)(ctx)).rejects.toThrow(/has an SSH remote, and this master has no deploy key/);
      expect(await run(true)(ctx)).toMatchObject({ status: 'pushed', sha: head });
      expect(asked).toEqual(['code']);
      expect(git('-C', join(dstRoot, 'mirror.git'), 'rev-parse', 'main')).toBe(head);
      const calls = await readFile(sshLog, 'utf8');
      expect(calls).toContain('StrictHostKeyChecking=yes');
      expect(calls).toMatch(/-p 2222 git@ssh\.example\.invalid git-upload-pack/);
      expect(await readdir(join(tmp, 'data', 'ssh-mirror'))).toEqual([]);
    } finally {
      for (const s of servers) await s.close();
    }
  });

  it("fetches with the provider's credential only a repo the provider hosts for the project (VM-1364)", async () => {
    const calls: { args: readonly string[]; env: Record<string, string> }[] = [];
    const exec = async (args: readonly string[], env: Record<string, string> = {}) => {
      calls.push({ args, env });
      if (args.includes('rev-parse')) return 'a'.repeat(40);
      throw new Error('stop here');
    };
    const run = mirrorPushRunner({
      repos: mdb.repos,
      git: { gitCredential: async () => ({ username: 'admin', password: 'PROVIDER-TOKEN' }) },
      cacheDir: join(tmp, 'cache'),
      events,
      gitleaks: fakeGitleaks,
      exec,
    });
    const ctx = (repoId: string) =>
      ({
        job: { id: 'J1' },
        params: { repo_id: repoId, mirror: 'gh' },
        log: () => {},
        signal: new AbortController().signal,
      }) as never;
    const fetchEnv = () => calls.find((c) => c.args.includes('fetch'))?.env;
    const mirrors = [{ name: 'gh', url: 'https://mirror.example.com/m.git', credential: null }];
    // An owner-bound remote on another host: fetched anonymously.
    const foreign = mdb.repos.repos.create({
      project_id: projectId,
      name: 'foreign',
      remote: 'https://github.com/x/y.git',
      mirrors,
    });
    await run(ctx(foreign.id)).catch(() => null);
    expect(fetchEnv()).toEqual({});
    expect(JSON.stringify(calls)).not.toContain('PROVIDER-TOKEN');
    calls.length = 0;
    const hosted = mdb.repos.repos.create({
      project_id: projectId,
      name: 'hosted',
      remote: 'https://git.example.com/vibem/p-hosted.git',
      provider_access: true,
      mirrors,
    });
    await run(ctx(hosted.id)).catch(() => null);
    expect(fetchEnv()).toEqual({ VIBEM_GIT_USER: 'admin', VIBEM_GIT_PASS: 'PROVIDER-TOKEN' });
  });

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
        gitleaks: fakeGitleaks,
      });
      const logs: string[] = [];
      const ctx = (params: Record<string, unknown>) =>
        ({
          job: { id: 'J1' },
          params,
          log: (l: string) => logs.push(l),
          signal: new AbortController().signal,
        }) as never;
      expect(await run(ctx({ repo_id: repo.id, mirror: 'gh', branch: 'main' }))).toMatchObject({
        status: 'pushed',
        repo: 'code',
        mirror: 'gh',
        branch: 'main',
        sha: head,
        scan: { status: 'clean', commits: 1, gitleaks: 'gitleaks v8.30.1', findings: [] },
      });
      expect(logs.some((l) => /^scan: clean \(1 commit, gitleaks v8\.30\.1, /.test(l))).toBe(true);
      expect(git('-C', join(dstRoot, 'mirror.git'), 'rev-parse', 'main')).toBe(head);
      expect(src.seen.every((c) => c === 'src:src-pw')).toBe(true);
      expect(dst.seen.every((c) => c === 'dst:dst-pw')).toBe(true);
      expect(mdb.repos.events.list({ type: 'repo.mirrored' })[0]?.summary).toMatch(
        new RegExp(`^code main pushed to mirror gh \\(${head.slice(0, 12)}; scan: clean \\(1 commit, `),
      );
      expect(logs.join('\n')).not.toContain('pw');
      // VM-1389: an annotated tag (a release) travels as itself, scanned at its commit.
      git('-C', work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'tag', '-a', 'v0.5.0', '-m', 'Release 0.5.0');
      git('-C', work, 'push', '--quiet', join(srcRoot, 'code.git'), 'v0.5.0');
      const tagObject = git('-C', work, 'rev-parse', 'v0.5.0');
      expect(await run(ctx({ repo_id: repo.id, mirror: 'gh', branch: 'refs/tags/v0.5.0' }))).toMatchObject({
        status: 'pushed',
        branch: 'refs/tags/v0.5.0',
        sha: head,
        scan: { status: 'clean', commits: 0 },
      });
      expect(git('-C', join(dstRoot, 'mirror.git'), 'rev-parse', 'refs/tags/v0.5.0')).toBe(tagObject);
      expect(mdb.repos.events.list({ type: 'repo.mirrored' })[0]?.summary).toMatch(
        /^code tag v0\.5\.0 pushed to mirror gh /,
      );
      // Task VM-59: failures name the step, keep git's message and hint at the cause; no secret in the error.
      const other = join(tmp, 'o');
      git('clone', '--quiet', join(dstRoot, 'mirror.git'), other);
      git('-C', other, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '--allow-empty', '-m', 'x');
      git('-C', other, 'push', '--quiet', 'origin', 'main'); // the mirror is ahead now
      git('-C', work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '--allow-empty', '-m', 'two');
      git('-C', work, 'push', '--quiet', join(srcRoot, 'code.git'), 'main');
      // VM-1561: a diverged mirror fails at once with the commits a reset drops, before the scan.
      const mirrorHead = git('-C', other, 'rev-parse', 'HEAD');
      const diverged = await run(ctx({ repo_id: repo.id, mirror: 'gh', branch: 'main' })).then(
        () => null,
        (e: Error & { permanent?: boolean; result?: Record<string, unknown> }) => e,
      );
      expect(diverged?.permanent).toBe(true);
      expect(diverged?.message).toMatch(
        new RegExp(`^mirror gh main has diverged: it is at ${mirrorHead.slice(0, 12)}, which has 1 commit\\(s\\)`),
      );
      expect(diverged?.message).toMatch(new RegExp(`- ${mirrorHead.slice(0, 12)} \\S+ t: x`));
      expect(diverged?.message).toContain(`vibem repo push-mirror code gh --reset ${mirrorHead}`);
      expect(diverged?.result).toMatchObject({
        status: 'diverged',
        mirror_sha: mirrorHead,
        dropped_count: 1,
        dropped: [{ sha: mirrorHead, author: 't', subject: 'x' }],
      });
      // A reset from a head the mirror has left is refused; the mirror is untouched.
      const moved = await run(ctx({ repo_id: repo.id, mirror: 'gh', branch: 'main', reset_from: 'f'.repeat(40) })).then(
        () => null,
        (e: Error) => e.message,
      );
      expect(moved).toMatch(/^reset of main on mirror gh refused: the mirror moved to /);
      expect(git('-C', join(dstRoot, 'mirror.git'), 'rev-parse', 'main')).toBe(mirrorHead);
      // The owner's reset from the head shown overwrites it and logs what it dropped.
      logs.length = 0;
      const resetDone = await run(ctx({ repo_id: repo.id, mirror: 'gh', branch: 'main', reset_from: mirrorHead }));
      const newHead = git('-C', work, 'rev-parse', 'HEAD');
      expect(resetDone).toMatchObject({
        status: 'pushed',
        sha: newHead,
        reset: { from: mirrorHead, dropped_count: 1 },
      });
      expect(git('-C', join(dstRoot, 'mirror.git'), 'rev-parse', 'main')).toBe(newHead);
      expect(logs).toContain(
        `dropped: ${mirrorHead.slice(0, 12)} ${git('-C', other, 'log', '-1', '--format=%cI').slice(0, 16)} t: x`,
      );
      const resetEvent = mdb.repos.events.list({ type: 'repo.mirror_reset' })[0];
      expect(resetEvent?.summary).toBe(
        `code main on mirror gh reset from ${mirrorHead.slice(0, 12)} to ${newHead.slice(0, 12)}: 1 commit(s) dropped`,
      );
      expect(resetEvent?.data).toMatchObject({ from: mirrorHead, dropped_count: 1, job_id: 'J1' });
      // A one-way mirror (force) resets on its own, with the same report.
      git('-C', other, 'fetch', '--quiet', 'origin');
      git('-C', other, 'reset', '--quiet', '--hard', 'origin/main');
      git('-C', other, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '--allow-empty', '-m', 'y');
      git('-C', other, 'push', '--quiet', 'origin', 'main');
      git('-C', work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '--allow-empty', '-m', 'three');
      git('-C', work, 'push', '--quiet', join(srcRoot, 'code.git'), 'main');
      mdb.repos.repos.update(repo.id, {
        mirrors: [{ name: 'gh', url: `${dst.url}/mirror.git`, credential: 'DST', auto: false, force: true }],
      });
      expect(mdb.repos.repos.get(repo.id)!.mirrors[0]!.force).toBe(true);
      expect(await run(ctx({ repo_id: repo.id, mirror: 'gh', branch: 'main' }))).toMatchObject({
        status: 'pushed',
        reset: { dropped_count: 1, dropped: [{ subject: 'y' }] },
      });
      expect(git('-C', join(dstRoot, 'mirror.git'), 'rev-parse', 'main')).toBe(git('-C', work, 'rev-parse', 'HEAD'));
      git('-C', work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '--allow-empty', '-m', 'four');
      git('-C', work, 'push', '--quiet', join(srcRoot, 'code.git'), 'main');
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

  it('a merge on review counts per repo that moved, on its merge_to only (VM-2291)', () => {
    const { queued, triggers, repo } = setup();
    const reviewed = (...repos: { repo: string; base: string; status: string }[]) =>
      triggers.onEvent({
        type: 'activity',
        data: {
          type: 'task.merged',
          project_id: projectId,
          data: { repos: repos.map((r) => ({ sha: 'a'.repeat(40), merge_sha: null, ...r })) },
        },
      } as never);
    reviewed({ repo: 'code', base: 'main', status: 'up_to_date' });
    reviewed({ repo: 'code', base: 'develop', status: 'merged' });
    reviewed({ repo: 'gone', base: 'main', status: 'merged' });
    expect(queued).toEqual([]);
    reviewed({ repo: 'gone', base: 'main', status: 'merged' }, { repo: 'code', base: 'main', status: 'fast_forward' });
    expect(queued).toEqual([{ repo_id: repo.id, mirror: 'gh', branch: 'main', await_approval: true }]);
  });

  it('with push_public in the gates (default): a scan-only job first, one approval after a clean scan', () => {
    const { queued, asked, triggers, repo, merged } = setup();
    merged();
    merged('up_to_date'); // nothing new merged
    merged('merged', 'develop'); // not merge_to
    expect(queued).toEqual([{ repo_id: repo.id, mirror: 'gh', branch: 'main', await_approval: true }]);
    expect(asked).toEqual([]);
    const scanned = (id: string) =>
      triggers.onEvent({
        type: 'job.finished',
        data: {
          job: {
            id,
            kind: MIRROR_PUSH_JOB,
            status: 'succeeded',
            params: queued[0],
            result: {
              status: 'awaiting_approval',
              sha: 'a'.repeat(40),
              scan: { status: 'clean', commits: 3, gitleaks: 'gitleaks v8.30.1', findings: [], duration_ms: 1200 },
            },
          },
        },
      } as never);
    scanned('01JOBAAAAAAAAAAAAAAAAAAAAA');
    scanned('01JOBBBBBBBBBBBBBBBBBBBBBB'); // still open: no second item
    expect(asked.map((a) => a.title)).toEqual(['Push code main to mirror gh']);
    expect(asked[0]!.context).toMatch(
      /^\*\*scan: clean \(3 commits, gitleaks v8\.30\.1, 1\.2 s\)\*\* at `aaaaaaaaaaaa`/,
    );
    merged(); // an open approval covers later merges: no new scan job
    expect(queued).toHaveLength(1);
    const item = mdb.repos.inbox.list({ status: 'open' })[0]!;
    const answered = (by: string, option: string) =>
      triggers.onEvent({
        type: 'inbox.answered',
        data: { ...item, answer: { option, by, text: null, at: '2026-11-24T10:00:00Z' } } as InboxItem,
      });
    answered('owner', 'reject');
    answered('run:01X', 'approve');
    expect(queued).toHaveLength(1);
    answered('owner', 'approve');
    expect(queued[1]).toEqual({ repo_id: repo.id, mirror: 'gh', branch: 'main' });
  });

  it('under push_public a private mirror is pushed straight away, the public one waits (VM-1365)', () => {
    const { queued, asked, repo, merged } = setup();
    const backup = { name: 'backup', url: 'https://gitea.example.com/o/code.git', auto: true, public: false };
    mdb.repos.repos.update(repo.id, { mirrors: [...repo.mirrors, backup] });
    expect(mdb.repos.repos.get(repo.id)!.mirrors.map((m) => m.public)).toEqual([undefined, undefined, false]);
    merged();
    expect(queued).toEqual([
      { repo_id: repo.id, mirror: 'gh', branch: 'main', await_approval: true },
      { repo_id: repo.id, mirror: 'backup', branch: 'main' },
    ]);
    expect(asked).toEqual([]);
  });

  it('a branch or tag a pipeline wrote goes to the auto mirrors: private at once, public after approval (VM-1389)', () => {
    const { queued, asked, triggers, repo } = setup();
    const backup = { name: 'backup', url: 'https://gitea.example.com/o/code.git', auto: true, public: false };
    mdb.repos.repos.update(repo.id, { mirrors: [...repo.mirrors, backup] });
    triggers.afterPipelineRef(projectId, 'code', { branch: 'main' });
    triggers.afterPipelineRef(projectId, 'code', { tag: 'v0.5.0' });
    triggers.afterPipelineRef(projectId, 'nope', { tag: 'v0.5.0' }); // not a repo of the project
    expect(queued).toEqual([
      { repo_id: repo.id, mirror: 'gh', branch: 'main', await_approval: true },
      { repo_id: repo.id, mirror: 'backup', branch: 'main' },
      { repo_id: repo.id, mirror: 'gh', branch: 'refs/tags/v0.5.0', await_approval: true },
      { repo_id: repo.id, mirror: 'backup', branch: 'refs/tags/v0.5.0' },
    ]);
    // The public mirror's clean scan asks the owner; approving pushes the tag.
    triggers.onEvent({
      type: 'job.finished',
      data: {
        job: {
          id: '01JOBCCCCCCCCCCCCCCCCCCCCC',
          kind: MIRROR_PUSH_JOB,
          status: 'succeeded',
          params: queued[2],
          result: { status: 'awaiting_approval', sha: 'b'.repeat(40) },
        },
      },
    } as never);
    expect(asked.map((a) => a.title)).toEqual(['Push code refs/tags/v0.5.0 to mirror gh']);
    expect(asked[0]!.context).toContain('A pipeline tagged `v0.5.0` in repo `code`. Approve to push the tag');
    const item = mdb.repos.inbox.list({ status: 'open' })[0]!;
    triggers.onEvent({
      type: 'inbox.answered',
      data: { ...item, answer: { option: 'approve', by: 'owner', text: null, at: '2026-12-09T10:00:00Z' } },
    } as never);
    expect(queued[4]).toEqual({ repo_id: repo.id, mirror: 'gh', branch: 'refs/tags/v0.5.0' });
    expect(refLabel('refs/tags/v0.5.0')).toBe('tag v0.5.0');
    expect(refLabel('main')).toBe('main');
  });

  describe('only the cards the master made count (VM-2348)', () => {
    const PUSH = 'Push code main to mirror gh';
    const file = (title: string, gate: string) =>
      mdb.repos.inbox.create({
        project_id: projectId,
        type: 'approval',
        title,
        gate,
        context: 'x',
        created_by: 'run:01MAAAAAAAAAAAAAAAAAAAAAAA',
      } as never);
    const finished = (triggers: MirrorTriggers, repoId: string, status: string, result: object) =>
      triggers.onEvent({
        type: 'job.finished',
        data: {
          job: {
            id: '01JOBAAAAAAAAAAAAAAAAAAAAA',
            kind: MIRROR_PUSH_JOB,
            status,
            params: { repo_id: repoId, mirror: 'gh', branch: 'main' },
            result: { sha: 'a'.repeat(40), ...result },
          },
        },
      } as never);

    it.each(['publish', 'push_public'])('an open %s approval of a run stops neither the push nor its card', (gate) => {
      const { queued, asked, triggers, repo, merged } = setup();
      file(PUSH, gate);
      merged();
      expect(queued).toHaveLength(1);
      finished(triggers, repo.id, 'succeeded', { status: 'awaiting_approval' });
      expect(asked.map((a) => a.title)).toEqual([PUSH]);
      merged(); // the master's own card is open now
      expect(queued).toHaveLength(1);
    });

    it('the cards of blocked and diverged pushes are opened next to those of a run', () => {
      const cards: string[] = [];
      const card = (gate: string) => (i: { project_id: string; title: string; context: string }) => {
        cards.push(i.title);
        mdb.repos.inbox.create({ ...i, type: 'approval', gate, created_by: 'system' } as never);
      };
      const { repo } = setup();
      const triggers = new MirrorTriggers({
        repos: mdb.repos,
        jobs: { enqueue: () => ({ job: { id: 'J' } as never, created: true }) },
        ask: () => undefined,
        block: card(MIRROR_SCAN_GATE),
        askReset: card(MIRROR_RESET_GATE),
      });
      const titles = ['Mirror push blocked: code main to gh', 'Mirror diverged: code main on gh'];
      for (const t of titles) file(t, 'publish');
      const scan = { status: 'findings', commits: 1, gitleaks: 'v8', findings: [], duration_ms: 1 };
      for (let i = 0; i < 2; i++) {
        finished(triggers, repo.id, 'failed', { status: 'blocked', scan });
        finished(triggers, repo.id, 'failed', { status: 'diverged', mirror_sha: 'c'.repeat(40) });
      }
      expect(cards).toEqual(titles); // once each
    });

    it('approving an item of a run pushes nothing', () => {
      const { queued, triggers } = setup();
      const item = file(PUSH, 'push_public');
      const approve = (data: object) =>
        triggers.onEvent({
          type: 'inbox.answered',
          data: { ...data, answer: { option: 'approve', by: 'owner', text: null, at: '2026-12-09T10:00:00Z' } },
        } as never);
      approve(item);
      expect(queued).toEqual([]);
      approve({ ...item, created_by: 'system' });
      expect(queued).toHaveLength(1);
    });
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

describe('diverged mirrors (task VM-1561)', () => {
  it('a diverged push asks the owner once with the dropped commits; "reset" pushes again from the head shown', () => {
    const queued: Record<string, unknown>[] = [];
    const items: { project_id: string; title: string; context: string }[] = [];
    const health = new HealthItems({ repos: mdb.repos, events });
    const triggers = new MirrorTriggers({
      repos: mdb.repos,
      jobs: {
        enqueue: (input) => {
          queued.push(input.params as Record<string, unknown>);
          return { job: { id: 'J' } as never, created: true };
        },
      },
      ask: () => undefined,
      askReset: (input) => {
        items.push(input);
        mdb.repos.inbox.create({ ...input, type: 'approval', gate: MIRROR_RESET_GATE, created_by: 'system' } as never);
      },
      health,
    });
    const repo = mdb.repos.repos.create({
      project_id: projectId,
      name: 'code',
      remote: 'https://h/o/code.git',
      mirrors: [{ name: 'gitea', url: 'https://gitea.example.com/o/code.git', auto: true, public: false }],
    });
    const mirrorSha = 'c'.repeat(40);
    const job = mdb.repos.jobs.create({
      kind: MIRROR_PUSH_JOB,
      scope: 'project',
      project_id: projectId,
      runs_on: 'master',
      params: { repo_id: repo.id, mirror: 'gitea', branch: 'main' },
      created_by: 'system',
    } as never);
    const result = {
      status: 'diverged',
      sha: 'a'.repeat(40),
      mirror_sha: mirrorSha,
      dropped_count: 2,
      dropped: [
        { sha: mirrorSha, author: 'Someone', date: '2026-12-10T12:35:16+00:00', subject: 'Revert "deploy: x"' },
        { sha: 'd'.repeat(40), author: 'Someone', date: '2026-12-10T12:35:04+00:00', subject: 'deploy: x' },
      ],
    };
    mdb.repos.jobs.update(job.id, { status: 'failed', result } as never);
    const finished = () =>
      triggers.onEvent({
        type: 'job.finished',
        data: { job: { ...job, status: 'failed', result, error: 'mirror gitea main has diverged' } },
      } as never);
    finished();
    finished(); // one open item per repo/mirror/branch
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toBe('Mirror diverged: code main on gitea');
    expect(items[0]!.context).toContain(`(job ${job.id})`);
    expect(items[0]!.context).toContain('**2 commit(s)**');
    expect(items[0]!.context).toContain('- `cccccccccccc` 2026-12-10 Someone: Revert "deploy: x"');
    expect(items[0]!.context).toContain(`Mirror head: \`${mirrorSha}\``);
    // Not a health item: the reset item says what to do.
    expect(mdb.repos.inbox.list({ status: 'open', type: 'health' })).toEqual([]);
    const item = mdb.repos.inbox.list({ status: 'open', type: 'approval' })[0]!;
    const answer = (by: string, option: string) =>
      triggers.onEvent({ type: 'inbox.answered', data: { ...item, answer: { option, by } } } as never);
    answer('owner', 'leave');
    answer('agent', 'reset');
    expect(queued).toEqual([]);
    answer('owner', 'reset');
    expect(queued).toEqual([{ repo_id: repo.id, mirror: 'gitea', branch: 'main', reset_from: mirrorSha }]);
    expect(MIRROR_RESET_OPTIONS.map((o) => o.key)).toEqual(['reset', 'leave']);
  });

  describe('the item follows pushes made without it (VM-2933)', () => {
    const [headA, headB] = ['c'.repeat(40), 'e'.repeat(40)];
    function divergedSetup() {
      const resolved: string[] = [];
      const off = events.subscribe((e) => {
        if (e.type === 'inbox.resolved') resolved.push((e.data as InboxItem).id);
      });
      const card = (input: object, by = 'system') =>
        mdb.repos.inbox.create({ ...input, type: 'approval', gate: MIRROR_RESET_GATE, created_by: by } as never);
      const triggers = new MirrorTriggers({
        repos: mdb.repos,
        jobs: { enqueue: () => ({ job: { id: 'J' } as never, created: true }) },
        ask: () => undefined,
        askReset: (input) => void card(input),
        events,
      });
      const repo = mdb.repos.repos.create({
        project_id: projectId,
        name: 'code',
        remote: 'https://h/o/code.git',
        mirrors: [{ name: 'gh', url: 'https://github.com/o/code.git' }],
      });
      const diverged = (mirror_sha: string, branch = 'main') =>
        triggers.onEvent({
          type: 'job.finished',
          data: {
            job: {
              id: '01JOBAAAAAAAAAAAAAAAAAAAAA',
              kind: MIRROR_PUSH_JOB,
              status: 'failed',
              params: { repo_id: repo.id, mirror: 'gh', branch },
              result: { status: 'diverged', sha: 'a'.repeat(40), mirror_sha, dropped_count: 0, dropped: [] },
            },
          },
        } as never);
      const mirrored = (branch: string) =>
        triggers.onEvent({
          type: 'activity',
          data: {
            type: 'repo.mirrored',
            project_id: projectId,
            data: { repo_id: repo.id, mirror: 'gh', branch, sha: 'b'.repeat(40) },
          },
        } as never);
      const open = () => mdb.repos.inbox.list({ status: 'open', type: 'approval' });
      return { card, diverged, mirrored, open, resolved, off };
    }

    it('a push of the branch closes its item with a note, no other', () => {
      const { card, diverged, mirrored, open, resolved, off } = divergedSetup();
      diverged(headA);
      const item = open()[0]!;
      diverged(headA, 'next');
      card({ project_id: projectId, title: item.title, context: 'x' }, 'run:01MAAAAAAAAAAAAAAAAAAAAAAA');
      mirrored('main');
      off();
      expect(resolved).toEqual([item.id]);
      expect(mdb.repos.inbox.get(item.id)).toMatchObject({ status: 'resolved', answer: null });
      expect(mdb.repos.inbox.get(item.id)!.context).toMatch(
        /No longer needed: `main` was pushed to the mirror \(`bbbbbbbbbbbb`\)\.$/,
      );
      expect(open()).toHaveLength(2);
    });

    it('a mirror that moved again replaces the item, so an answer never drops commits it did not show', () => {
      const { diverged, open, resolved, off } = divergedSetup();
      diverged(headA);
      const old = open()[0]!;
      diverged(headA); // the same head: nothing new to show
      expect(open().map((i) => i.id)).toEqual([old.id]);
      diverged(headB);
      off();
      expect(resolved).toEqual([old.id]);
      expect(mdb.repos.inbox.get(old.id)!.context).toContain('the mirror moved to `eeeeeeeeeeee`');
      expect(open()).toHaveLength(1);
      expect(open()[0]!.context).toContain(`Mirror head: \`${headB}\``);
    });
  });
});

describe('pre-push scan of mirror pushes (task VM-869)', () => {
  it('blocks a push with a planted secret, a large blob and a denied path; allow-once and approval runs', async () => {
    const srcRoot = join(tmp, 'src');
    const dstRoot = join(tmp, 'dst');
    await mkdir(srcRoot);
    await mkdir(dstRoot);
    git('init', '--quiet', '--bare', '-b', 'main', join(srcRoot, 'code.git'));
    git('init', '--quiet', '--bare', '-b', 'main', join(dstRoot, 'mirror.git'));
    const work = join(tmp, 'w');
    git('init', '--quiet', '-b', 'main', work);
    const commit = async (files: Record<string, string | Buffer>) => {
      for (const [name, content] of Object.entries(files)) await writeFile(join(work, name), content);
      git('-C', work, 'add', '-A');
      git('-C', work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '--allow-empty', '-m', 'c');
      git('-C', work, 'push', '--quiet', join(srcRoot, 'code.git'), 'main');
      return git('-C', work, 'rev-parse', 'HEAD');
    };
    const first = await commit({ 'README.md': 'hi\n' });
    git('-C', work, 'push', '--quiet', join(dstRoot, 'mirror.git'), 'main'); // the mirror has the first commit
    const tip = await commit({
      'leak.txt': 'planted\n',
      'core.4242': 'ELF',
      'big.bin': Buffer.alloc(1024 * 1024 + 1, 7),
    });
    mdb.repos.projects.update(projectId, { config_overrides: { mirrors: { max_blob_mb: 1 } } });
    const servers: HttpGitServer[] = [];
    try {
      const auth = { username: 'u', password: 'pw' };
      await listenOnTestPort(async (port) => void servers.push(await startHttpGit(srcRoot, port, auth)));
      await listenOnTestPort(async (port) => void servers.push(await startHttpGit(dstRoot, port, auth)), 3112);
      const [src, dst] = servers as [HttpGitServer, HttpGitServer];
      const repo = mdb.repos.repos.create({
        project_id: projectId,
        name: 'code',
        remote: `${src.url}/code.git`,
        credential: 'C',
        mirrors: [{ name: 'gh', url: `${dst.url}/mirror.git`, credential: 'C' }],
      });
      const run = mirrorPushRunner({
        repos: mdb.repos,
        git: {},
        vault: { reveal: () => 'u:pw' },
        cacheDir: join(tmp, 'cache'),
        gitleaks: fakeGitleaks,
      });
      const logs: string[] = [];
      const ctx = (params: Record<string, unknown>) =>
        ({
          job: { id: 'J1' },
          params,
          log: (l: string) => logs.push(l),
          signal: new AbortController().signal,
        }) as never;
      const err = (await run(ctx({ repo_id: repo.id, mirror: 'gh', branch: 'main' })).then(
        () => null,
        (e: unknown) => e,
      )) as Error & { permanent?: boolean; result?: { status: string; scan: { findings: { rule: string }[] } } };
      expect(err?.message).toMatch(/^push of main to mirror gh blocked by the pre-push scan: 3 finding\(s\) in 1 new/);
      expect(err.permanent).toBe(true);
      expect(err.result?.status).toBe('blocked');
      expect(err.result!.scan.findings.map((f) => f.rule).sort()).toEqual([
        'aws-access-token',
        'denied-path',
        'max-blob-size',
      ]);
      expect(git('-C', join(dstRoot, 'mirror.git'), 'rev-parse', 'main')).toBe(first); // nothing pushed
      expect(logs.filter((l) => l.startsWith('finding: '))).toHaveLength(3);
      expect(logs.join('\n')).not.toContain('planted-fake');
      expect(logs.join('\n')).toContain(`scan ${tip.slice(0, 12)} --not ${first.slice(0, 12)}`);

      // A clean scan under push_public stops before the push; the owner's one-off allowance pushes.
      const fps = (err.result!.scan.findings as unknown as { fingerprint: string }[]).map((f) => f.fingerprint);
      expect(
        await run(ctx({ repo_id: repo.id, mirror: 'gh', branch: 'main', allow: fps, await_approval: true })),
      ).toMatchObject({ status: 'awaiting_approval', scan: { status: 'clean', allowed: 3 } });
      expect(git('-C', join(dstRoot, 'mirror.git'), 'rev-parse', 'main')).toBe(first);
      expect(await run(ctx({ repo_id: repo.id, mirror: 'gh', branch: 'main', allow: fps }))).toMatchObject({
        status: 'pushed',
        sha: tip,
      });
      expect(git('-C', join(dstRoot, 'mirror.git'), 'rev-parse', 'main')).toBe(tip);
      // A check for the approval stops there (VM-3017).
      expect(await run(ctx({ repo_id: repo.id, mirror: 'gh', branch: 'main', await_approval: true }))).toEqual({
        status: 'up_to_date',
        repo: 'code',
        mirror: 'gh',
        branch: 'main',
        sha: tip,
      });
      // The mirror has everything now: the next scan has nothing to look at.
      expect(await run(ctx({ repo_id: repo.id, mirror: 'gh', branch: 'main' }))).toMatchObject({
        scan: { status: 'clean', commits: 0 },
      });
    } finally {
      for (const s of servers) await s.close();
    }
  });

  function blockedSetup() {
    const tasks = new TaskService({ db: mdb });
    const inbox = new InboxService({ db: mdb, tasks });
    const queued: Record<string, unknown>[] = [];
    const allowedFps: string[][] = [];
    const triggers = new MirrorTriggers({
      repos: mdb.repos,
      jobs: {
        enqueue: (input) => {
          queued.push(input.params as Record<string, unknown>);
          return { job: { id: 'J' } as never, created: true };
        },
      },
      ask: () => undefined,
      block: ({ project_id, title, context }) =>
        inbox.raiseInternalApproval({
          projectId: project_id,
          title,
          context,
          actor: 'system',
          gate: MIRROR_SCAN_GATE,
          options: MIRROR_SCAN_OPTIONS,
        }),
      fileTask: (pid, input) =>
        tasks.create(pid, { ...input, type: 'bug' } as never, { kind: 'controller', actor: 'system' }).key,
      allowFindings: (_pid, fps) => void allowedFps.push(fps),
      events,
      health: new HealthItems({ repos: mdb.repos, events }),
    });
    const repo = mdb.repos.repos.create({
      project_id: projectId,
      name: 'code',
      remote: 'https://h/o/code.git',
      mirrors: [{ name: 'gh', url: 'https://github.com/o/code.git', auto: true }],
    });
    const findings = [
      {
        kind: 'secret',
        rule: 'aws-access-token',
        commit: 'c'.repeat(40),
        file: 'leak.txt',
        line: 1,
        match: 'AKIA…(20 chars)',
        fingerprint: `${'c'.repeat(40)}:leak.txt:aws-access-token:1`,
      },
      {
        kind: 'path',
        rule: 'denied-path',
        commit: 'c'.repeat(40),
        file: 'core.4242',
        line: null,
        match: 'core.[0-9]*',
        fingerprint: `${'c'.repeat(40)}:core.4242:denied-path`,
      },
    ];
    const job = mdb.repos.jobs.create({
      kind: MIRROR_PUSH_JOB,
      scope: 'project',
      project_id: projectId,
      runs_on: 'master',
      params: { repo_id: repo.id, mirror: 'gh', branch: 'main' },
      created_by: 'system',
    });
    const failed = mdb.repos.jobs.update(job.id, {
      status: 'failed',
      error: 'blocked',
      result: {
        status: 'blocked',
        sha: 'c'.repeat(40),
        scan: { status: 'findings', commits: 2, gitleaks: 'gitleaks v8.30.1', duration_ms: 900, findings, allowed: 0 },
      } as never,
    })!;
    triggers.onEvent({ type: 'job.finished', data: { job: failed } } as never);
    triggers.onEvent({ type: 'job.finished', data: { job: failed } } as never); // one open item
    const items = mdb.repos.inbox.list({ status: 'open', type: 'approval' });
    const answer = (option: string, by = 'owner') => {
      const item = mdb.repos.inbox.get(items[0]!.id)!;
      const answered = inbox.answer(item, { option }, {
        kind: by === 'owner' ? 'owner' : 'controller',
        actor: by,
      } as never);
      triggers.onEvent({ type: 'inbox.answered', data: answered } as never);
    };
    return { items, answer, queued, allowedFps, repo, job: failed, tasks, triggers };
  }

  it('a blocked push opens one owner-only item with commit, file, rule and redacted match (no health item)', () => {
    const { items, answer, job } = blockedSetup();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ title: 'Mirror push blocked: code main to gh', gate: MIRROR_SCAN_GATE });
    expect(items[0]!.options.map((o) => o.key)).toEqual(['fix', 'allow_once', 'false_positive', 'dismiss']);
    expect(items[0]!.context).toContain(`(job ${job.id})`);
    expect(items[0]!.context).toContain(
      '- **aws-access-token** in `leak.txt` line 1, commit `cccccccccccc`: AKIA…(20 chars)',
    );
    expect(items[0]!.context).toContain('- **denied-path** in `core.4242`, commit `cccccccccccc`: core.[0-9]*');
    expect(mdb.repos.inbox.list({ status: 'open', type: 'health' })).toEqual([]);
    // Controllers cannot answer it, even with approvals opened to them.
    mdb.repos.config.put({ permissions_presets: { allow_approvals: '2099-01-01T00:00:00.000Z' } } as never);
    expect(() => answer('allow_once', 'controller:p')).toThrow(/only the owner/);
  });

  describe('the cards follow pushes made without them (VM-3017)', () => {
    const open = () => mdb.repos.inbox.list({ status: 'open', type: 'approval' });
    const mirrored = (triggers: MirrorTriggers, repoId: string, branch = 'main') =>
      triggers.onEvent({
        type: 'activity',
        data: {
          type: 'repo.mirrored',
          project_id: projectId,
          data: { repo_id: repoId, mirror: 'gh', branch, sha: 'b'.repeat(40) },
        },
      } as never);
    const ended = (triggers: MirrorTriggers, repoId: string, result: object, status = 'succeeded') => {
      const job = mdb.repos.jobs.create({
        kind: MIRROR_PUSH_JOB,
        scope: 'project',
        project_id: projectId,
        runs_on: 'master',
        params: { repo_id: repoId, mirror: 'gh', branch: 'main' },
        created_by: 'system',
      });
      const done = mdb.repos.jobs.update(job.id, { status, result: result as never } as never)!;
      triggers.onEvent({ type: 'job.finished', data: { job: done } } as never);
      return done;
    };
    const approval = (branch = 'main') =>
      mdb.repos.inbox.create({
        project_id: projectId,
        type: 'approval',
        title: `Push code ${branch} to mirror gh`,
        gate: 'push_public',
        context: 'x',
        created_by: 'system',
      } as never);

    it('a push of the branch closes the blocked item, one of another branch does not', () => {
      const { items, triggers, repo, queued } = blockedSetup();
      mirrored(triggers, repo.id, 'next');
      expect(open()).toHaveLength(1);
      mirrored(triggers, repo.id);
      expect(open()).toEqual([]);
      expect(mdb.repos.inbox.get(items[0]!.id)!.context).toMatch(/No longer needed: `main` was pushed to the mirror/);
      expect(queued).toEqual([]); // no approval open: nothing to check
    });

    it('a later clean scan closes the blocked item too', () => {
      const { triggers, repo } = blockedSetup();
      ended(triggers, repo.id, { status: 'awaiting_approval', sha: 'b'.repeat(40) });
      expect(open()).toEqual([]);
    });

    it('other findings replace the item, so allowing accepts only those it lists', () => {
      const { items, triggers, repo, job } = blockedSetup();
      const { scan } = job.result as unknown as { scan: { findings: object[] } };
      ended(triggers, repo.id, { ...job.result, scan: { ...scan, findings: [...scan.findings].reverse() } }, 'failed');
      expect(open().map((i) => i.id)).toEqual([items[0]!.id]); // the same findings
      const next = ended(
        triggers,
        repo.id,
        { ...job.result, scan: { ...scan, findings: scan.findings.slice(1) } },
        'failed',
      );
      expect(open()).toHaveLength(1);
      expect(open()[0]!.context).toContain(`(job ${next.id})`);
      expect(open()[0]!.context).not.toContain('aws-access-token');
      expect(mdb.repos.inbox.get(items[0]!.id)).toMatchObject({ status: 'resolved', answer: null });
    });

    it('an approval closes once a check finds the mirror at the head; one that is behind keeps it', () => {
      const { triggers, repo, queued } = blockedSetup();
      const card = approval();
      mirrored(triggers, repo.id);
      expect(queued).toEqual([{ repo_id: repo.id, mirror: 'gh', branch: 'main', await_approval: true }]);
      ended(triggers, repo.id, { status: 'awaiting_approval', sha: 'c'.repeat(40) });
      expect(open().map((i) => i.id)).toEqual([card.id]);
      ended(triggers, repo.id, { status: 'up_to_date', sha: 'b'.repeat(40) });
      expect(open()).toEqual([]);
      expect(mdb.repos.inbox.get(card.id)!.context).toContain('the mirror already has the branch as it is now');
    });

    it('the approval of a tag closes at once: a tag does not move', () => {
      const { triggers, repo, queued } = blockedSetup();
      const card = approval('refs/tags/v1');
      mirrored(triggers, repo.id, 'refs/tags/v1');
      expect(mdb.repos.inbox.get(card.id)!.status).toBe('resolved');
      expect(queued).toEqual([]);
    });

    it('a merge while a check runs is scanned although the approval is open', () => {
      const { triggers, repo, queued } = blockedSetup();
      approval();
      const merged = () => triggers.afterPipelineRef(projectId, 'code', { branch: 'main' });
      merged();
      expect(queued).toEqual([]);
      const check = mdb.repos.jobs.create({
        kind: MIRROR_PUSH_JOB,
        scope: 'project',
        project_id: projectId,
        runs_on: 'master',
        params: { repo_id: repo.id, mirror: 'gh', branch: 'main', await_approval: true },
        created_by: 'system',
      });
      mdb.repos.jobs.update(check.id, { status: 'running' });
      merged();
      expect(queued).toHaveLength(1);
    });
  });

  it('allow once pushes with exactly these findings accepted and is audited', () => {
    const { answer, queued, repo, job } = blockedSetup();
    answer('allow_once');
    expect(queued).toEqual([
      {
        repo_id: repo.id,
        mirror: 'gh',
        branch: 'main',
        allow: [`${'c'.repeat(40)}:leak.txt:aws-access-token:1`, `${'c'.repeat(40)}:core.4242:denied-path`],
      },
    ]);
    const audit = mdb.repos.events.list({ type: 'repo.mirror_scan_allowed' })[0]!;
    expect(audit).toMatchObject({ actor: 'owner', project_id: projectId });
    expect(audit.data).toMatchObject({ job_id: job.id, repo: 'code', mirror: 'gh' });
  });

  it('mark false positive allowlists the findings (paths for any commit) and scans again before asking', () => {
    const { answer, queued, allowedFps, repo } = blockedSetup();
    answer('false_positive');
    expect(allowedFps).toEqual([[`${'c'.repeat(40)}:leak.txt:aws-access-token:1`, '*:core.4242:denied-path']]);
    expect(queued).toEqual([{ repo_id: repo.id, mirror: 'gh', branch: 'main', await_approval: true }]);
  });

  it('fix and retry files a prefilled task; dismiss does nothing', () => {
    const { answer, queued, tasks: _t } = blockedSetup();
    answer('fix');
    const task = mdb.repos.tasks.list(projectId, {}).find((t) => t.title.startsWith('Remove what blocks'))!;
    expect(task.title).toBe('Remove what blocks the mirror push of code main to gh');
    expect(task.description).toContain('aws-access-token in leak.txt:1 @ cccccccccccc: AKIA…(20 chars)');
    expect(task.description).toContain('core.4242');
    expect(queued).toEqual([]);
  });
});
