// Cancelling a mirror push (VM-2451): before the push nothing reaches the mirror; a push that has begun ends, and the
// job's log says that the commits went out.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { hostGitleaks } from './mirror-scan.js';
import { enqueueMirrorPush, MIRROR_PUSH_JOB, mirrorPushRunner } from './mirrors.js';
import { JobService } from '../jobs/service.js';
import { memoryDb } from '../../test/db.js';

const SOURCE = 'https://git.example.com/acme/app.git';
const MIRROR = 'https://mirror.example.com/acme/app.git';
let mdb: MasterDatabase;
let jobs: JobService;
let dir: string;
let duringScan: () => void;
let duringPush: () => void;

const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const local = (name: string) => join(dir, name);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-gitx-mirror-'));
  git('init', '--quiet', '-b', 'main', local('work'));
  git('-C', local('work'), '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'one');
  git('clone', '--quiet', '--bare', local('work'), local('source.git'));
  git('init', '--quiet', '--bare', local('mirror.git'));
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  jobs = new JobService({ db: mdb, events });
  duringScan = () => undefined;
  duringPush = () => undefined;
  jobs.register(
    MIRROR_PUSH_JOB,
    mirrorPushRunner({
      repos: mdb.repos,
      git: {},
      cacheDir: local('cache'),
      events,
      // Real git; the two servers are bare repositories on disk.
      exec: async (args) => {
        if (args.includes('push')) duringPush();
        return git(...args.map((a) => (a === SOURCE ? local('source.git') : a === MIRROR ? local('mirror.git') : a)));
      },
      gitleaks: {
        version: async () => 'gitleaks v8.30.1',
        scan: async () => (duringScan(), '[]'),
        scanDir: async () => '[]',
      },
    }),
  );
});
afterEach(async () => {
  await jobs.stop();
  mdb.close();
  rmSync(dir, { recursive: true, force: true });
});

async function push(cancel?: 'scan' | 'push') {
  const project = mdb.repos.projects.create({ slug: 'p', name: 'P' });
  const repo = mdb.repos.repos.create({
    project_id: project.id,
    name: 'app',
    remote: SOURCE,
    mirrors: [{ name: 'public', url: MIRROR, credential: null }],
  } as never);
  const { job } = enqueueMirrorPush(jobs, repo, repo.mirrors[0]!, 'main', 'owner');
  const stop = () => void jobs.cancel(mdb.repos.jobs.get(job.id)!, 'owner');
  if (cancel === 'scan') duringScan = stop;
  if (cancel === 'push') duringPush = stop;
  jobs.tick();
  await jobs.idle();
  const done = mdb.repos.jobs.get(job.id)!;
  const log = JSON.stringify(mdb.repos.jobs.logs(job.id));
  return { status: done.status, log, onMirror: git('-C', local('mirror.git'), 'branch', '--list').trim() };
}

it('control: a push nobody cancels arrives', async () => {
  expect(await push()).toMatchObject({ status: 'succeeded', onMirror: expect.stringContaining('main') });
});

it('a push cancelled during its scan does not reach the mirror', async () => {
  expect(await push('scan')).toMatchObject({ status: 'cancelled', onMirror: '' });
});

it('a push cancelled after it began ends, and the job says that the commits went out', async () => {
  const done = await push('push');
  expect(done).toMatchObject({ status: 'cancelled', onMirror: expect.stringContaining('main') });
  expect(done.log).toMatch(/stopped too late \(cancel\): the push had begun, [0-9a-f]{40} is on mirror public/);
});

it('a cancel ends the gitleaks process at work', async () => {
  const bin = local('gitleaks');
  writeFileSync(bin, '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });
  const stop = new AbortController();
  const scan = hostGitleaks(bin).scan(dir, 'HEAD', null, stop.signal);
  stop.abort('cancel');
  await expect(scan).rejects.toThrow();
});
