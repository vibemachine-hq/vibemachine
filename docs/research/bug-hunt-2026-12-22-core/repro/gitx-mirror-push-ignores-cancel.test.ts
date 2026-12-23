// VM-2222: the mirror push job never looks at its abort signal: a push the owner cancels while it fetches or scans goes
// out to the mirror anyway, and the job then says `cancelled`.
// Expected: JobContext.signal (jobs/service.ts) "Aborted on cancel or master shutdown: stop promptly and throw/return";
// API.md `POST /jobs/:id/cancel`: "the runner is aborted and the job ends `cancelled`".
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { enqueueMirrorPush, MIRROR_PUSH_JOB, mirrorPushRunner } from '../../../../packages/master/src/git/mirrors.js';
import { JobService } from '../../../../packages/master/src/jobs/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const SOURCE = 'https://git.example.com/acme/app.git';
const MIRROR = 'https://mirror.example.com/acme/app.git';
let mdb: MasterDatabase;
let jobs: JobService;
let dir: string;
let duringScan: () => void;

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
  jobs.register(
    MIRROR_PUSH_JOB,
    mirrorPushRunner({
      repos: mdb.repos,
      git: {},
      cacheDir: local('cache'),
      events,
      // Real git; the two servers are bare repositories on disk.
      exec: async (args) =>
        git(...args.map((a) => (a === SOURCE ? local('source.git') : a === MIRROR ? local('mirror.git') : a))),
      gitleaks: { version: async () => 'gitleaks v8.30.1', scan: async () => (duringScan(), '[]') },
    }),
  );
});
afterEach(async () => {
  await jobs.stop();
  mdb.close();
  rmSync(dir, { recursive: true, force: true });
});

async function push(cancel: boolean) {
  const project = mdb.repos.projects.create({ slug: 'p', name: 'P' });
  const repo = mdb.repos.repos.create({
    project_id: project.id,
    name: 'app',
    remote: SOURCE,
    mirrors: [{ name: 'public', url: MIRROR, credential: null }],
  } as never);
  const { job } = enqueueMirrorPush(jobs, repo, repo.mirrors[0]!, 'main', 'owner');
  if (cancel) duringScan = () => void jobs.cancel(mdb.repos.jobs.get(job.id)!, 'owner');
  jobs.tick();
  await jobs.idle();
  const done = mdb.repos.jobs.get(job.id)!;
  return { status: done.status, error: done.error, onMirror: git('-C', local('mirror.git'), 'branch', '--list').trim() };
}

it('control: a push nobody cancels arrives', async () => {
  expect(await push(false)).toMatchObject({ status: 'succeeded', onMirror: expect.stringContaining('main') });
});

it('a push cancelled during its scan does not reach the mirror', async () => {
  expect(await push(true)).toMatchObject({ status: 'cancelled', onMirror: '' });
});
