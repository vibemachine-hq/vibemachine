// Periodic dependency vulnerability scan (task VM-1134): a fixture lockfile with known vulnerable versions (lodash
// 4.17.15, minimist 1.2.0) and trivy 0.77.0's recorded report; the job over a real smart-HTTP remote with a trivy
// stand-in, both report modes, the threshold and the per-period schedule.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Job, JsonObject } from '@vibem/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startHttpGit, type HttpGitServer } from '../../../node/test/http-git.js';
import { memoryDb } from '../../test/db.js';
import { listenOnTestPort } from '../../test/ports.js';
import type { MasterDatabase } from '../db/index.js';
import { JobService } from '../jobs/service.js';
import {
  hostTrivy,
  isLockfile,
  parseTrivy,
  periodOf,
  queueVulnScans,
  severitiesFrom,
  VULN_SCAN_JOB,
  vulnScanRunner,
  vulnTaskTitle,
  type TrivyRunner,
} from './vuln-scan.js';

const FIXTURES = join(import.meta.dirname, '../../test/fixtures/trivy');
const LOCK = readFileSync(join(FIXTURES, 'package-lock.json'), 'utf8');
const REPORT = readFileSync(join(FIXTURES, 'report.json'), 'utf8');

describe('trivy report and helpers', () => {
  it('keeps findings at or above the threshold, most severe first', () => {
    expect(severitiesFrom('high')).toEqual(['HIGH', 'CRITICAL']);
    expect(severitiesFrom('low')).toEqual(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);
    const high = parseTrivy(REPORT, 'high');
    expect(high.map((f) => `${f.severity} ${f.pkg} ${f.id}`)).toEqual([
      'CRITICAL minimist CVE-2021-44906',
      'HIGH lodash CVE-2020-8203',
      'HIGH lodash CVE-2021-23337',
      'HIGH lodash CVE-2026-4800',
      'HIGH lodash NSWG-ECO-516',
    ]);
    expect(high[0]).toMatchObject({
      target: 'package-lock.json',
      type: 'npm',
      installed: '1.2.0',
      fixed: '1.2.6, 0.2.4',
    });
    expect(parseTrivy(REPORT, 'medium')).toHaveLength(8);
    expect(parseTrivy(REPORT, 'critical')).toHaveLength(1);
    expect(parseTrivy('', 'high')).toEqual([]);
  });

  it('recognises lockfiles and period keys', () => {
    expect(
      ['pnpm-lock.yaml', 'web/package-lock.json', 'go.sum', 'requirements-dev.txt', 'Cargo.lock'].every(isLockfile),
    ).toBe(true);
    expect(['package.json', 'README.md', 'lock.yaml'].some(isLockfile)).toBe(false);
    const thu = Date.parse('2026-12-10T08:00:00Z');
    expect(periodOf('daily', thu)).toBe('2026-12-10');
    expect(periodOf('weekly', thu)).toBe('w2026-12-07');
    expect(periodOf('weekly', Date.parse('2026-12-13T23:00:00Z'))).toBe('w2026-12-07');
    expect(periodOf('weekly', Date.parse('2026-12-14T00:00:00Z'))).toBe('w2026-12-14');
  });
});

const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();

let tmp: string;
let server: HttpGitServer;
beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-vuln-'));
  const root = join(tmp, 'remote');
  await mkdir(root);
  for (const [name, files] of [
    ['app', { 'web/package-lock.json': LOCK, 'README.md': 'hi', 'node_modules/x/package-lock.json': LOCK }],
    ['plain', { 'README.md': 'no lockfiles' }],
    ['names', { 'küche/package-lock.json': LOCK }],
  ] as const) {
    git('init', '--quiet', '--bare', '-b', 'main', join(root, `${name}.git`));
    const work = join(tmp, `w-${name}`);
    git('init', '--quiet', '-b', 'main', work);
    for (const [f, body] of Object.entries(files)) {
      await mkdir(join(work, f, '..'), { recursive: true });
      await writeFile(join(work, f), body);
    }
    git('-C', work, 'add', '-f', '.');
    git('-C', work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'init');
    git('-C', work, 'push', '--quiet', join(root, `${name}.git`), 'main');
  }
  await listenOnTestPort(async (port) => {
    server = await startHttpGit(root, port, { username: 'u', password: 'pw' });
  });
});
afterAll(async () => {
  await server?.close();
  await rm(tmp, { recursive: true, force: true });
});

let mdb: MasterDatabase;
let projectId: string;
let notices: string[];
let tasks: { title: string; description: string; priority: number }[];
let scanned: { files: string[]; severities: readonly string[] }[];

/** trivy stand-in: records which lockfiles it got and answers with the recorded report. */
const fakeTrivy: TrivyRunner = {
  version: async () => 'trivy 0.77.0',
  scan: async (dir, _cache, severities) => {
    const files = execFileSync('find', [dir, '-type', 'f'], { encoding: 'utf8' })
      .split('\n')
      .filter(Boolean)
      .map((f) => f.slice(dir.length + 1))
      .sort();
    scanned.push({ files, severities });
    return REPORT;
  },
};

beforeEach(() => {
  mdb = memoryDb();
  projectId = mdb.repos.projects.create({ slug: 'p', name: 'P' }).id;
  notices = [];
  tasks = [];
  scanned = [];
});
afterEach(() => mdb.close());

function repo(name: 'app' | 'plain' | 'names') {
  return mdb.repos.repos.create({
    project_id: projectId,
    name,
    remote: `${server.url}/${name}.git`,
    credential: 'C',
  } as never);
}

function runner(trivy: TrivyRunner = fakeTrivy) {
  return vulnScanRunner({
    repos: mdb.repos,
    git: {},
    vault: { reveal: () => 'u:pw' },
    cacheDir: join(tmp, `cache-${Math.random().toString(36).slice(2)}`),
    trivyCache: join(tmp, 'trivy-cache'),
    trivy,
    notice: (_p, text) => (notices.push(text), `N${notices.length}`),
    fileTask: (_p, input) => (tasks.push(input), `P-${tasks.length}`),
  });
}

const ctx = (repoId: string) =>
  ({ params: { repo_id: repoId }, log: () => {}, progress: () => {}, signal: new AbortController().signal }) as never;

describe('vuln_scan job (VM-1134)', () => {
  it('scans the lockfiles of merge_to (not node_modules) and reports one notice with the packages', async () => {
    const r = repo('app');
    const res = (await runner()(ctx(r.id))) as JsonObject;
    expect(scanned).toEqual([{ files: ['web/package-lock.json'], severities: ['HIGH', 'CRITICAL'] }]);
    expect(res).toMatchObject({
      repo: 'app',
      branch: 'main',
      lockfiles: ['web/package-lock.json'],
      findings: 5,
      by_severity: { CRITICAL: 1, HIGH: 4 },
      report: 'inbox',
      items: ['N1'],
    });
    expect(notices[0]!.split('\n')[0]).toBe('Vulnerable dependencies in app: 5 finding(s) in 2 package(s)');
    expect(notices[0]).toContain('- **minimist 1.2.0** (`package-lock.json`): critical CVE-2021-44906; fixed in 1.2.6');
    expect(notices[0]).toContain('**lodash 4.17.15**');
    expect(notices[0]!.length).toBeLessThanOrEqual(4000);
  });

  it('finds a lockfile below a folder with a non-ASCII name (VM-2282)', async () => {
    const res = await runner()(ctx(repo('names').id));
    expect(res).toMatchObject({ lockfiles: ['küche/package-lock.json'], findings: 5 });
    expect(scanned.map((s) => s.files)).toEqual([['küche/package-lock.json']]);
  });

  it('names every requirements*.txt to trivy, which reads only requirements.txt by itself (VM-2450)', async () => {
    const bin = join(tmp, 'trivy-args');
    await writeFile(bin, '#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)));\n');
    await chmod(bin, 0o755);
    const args = JSON.parse(await hostTrivy(bin).scan('/dir', '/cache', ['HIGH'])) as string[];
    const pattern = args[args.indexOf('--file-patterns') + 1]!;
    expect(pattern).toMatch(/^pip:/);
    const names = new RegExp(pattern.slice('pip:'.length));
    for (const f of [
      'requirements.txt',
      'api/requirements-dev.txt',
      'küche/requirements_prod.txt',
      'a/old-requirements.txt',
      'requirements.in',
    ])
      expect(names.test(f), f).toBe(isLockfile(f));
    expect(args.at(-1)).toBe('/dir');
  });

  it.each(['archived', 'deleted'] as const)(
    'scans and reports nothing once its project is %s (VM-2450)',
    async (status) => {
      const r = repo('app');
      const putAway = () => mdb.repos.projects.update(projectId, { status } as never);
      // During the scan: what it found is not filed any more.
      const during = await runner({
        ...fakeTrivy,
        scan: async (...a) => {
          putAway();
          return fakeTrivy.scan(...a);
        },
      })(ctx(r.id));
      expect(during).toEqual({ repo: 'app', skipped: `the project is ${status}` });
      expect(scanned).toHaveLength(1);
      // Before it: the queued job ends without work.
      expect(await runner()(ctx(r.id))).toEqual(during);
      expect(scanned).toHaveLength(1);
      expect([...notices, ...tasks]).toEqual([]);
    },
  );

  it('tasks mode files one bug task per package, critical at priority 0', async () => {
    mdb.repos.config.put({ security: { vuln_report: 'tasks', vuln_severity: 'medium' } });
    const r = repo('app');
    const res = (await runner()(ctx(r.id))) as JsonObject;
    expect(res).toMatchObject({ findings: 8, report: 'tasks', items: ['P-1', 'P-2'] });
    expect(tasks.map((t) => [t.title, t.priority])).toEqual([
      [vulnTaskTitle('app', 'minimist', '1.2.0', 'package-lock.json'), 0],
      [vulnTaskTitle('app', 'lodash', '4.17.15', 'package-lock.json'), 1],
    ]);
    expect(tasks[1]!.description).toContain('high CVE-2020-8203');
    expect(tasks[1]!.description).toContain('medium CVE-2020-28500');
    expect(scanned[0]!.severities).toEqual(['MEDIUM', 'HIGH', 'CRITICAL']);
    expect(notices).toEqual([]);
  });

  it('a repo without lockfiles reports nothing; without trivy the job fails for good', async () => {
    const plain = repo('plain');
    expect(await runner()(ctx(plain.id))).toMatchObject({ lockfiles: [], findings: 0, items: [] });
    expect(scanned).toEqual([]);
    const err = await runner({ version: async () => null, scan: async () => '' })(ctx(plain.id)).catch(
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ permanent: true, message: expect.stringContaining('trivy is not installed') });
  });
});

describe('vuln scan schedule (VM-1134)', () => {
  it('queues one job per repo and period when on, none when off; a failed one waits for the next period', () => {
    const jobs = new JobService({ db: mdb });
    const app = repo('app');
    repo('plain');
    mdb.repos.repos.create({
      project_id: projectId,
      name: 'docs',
      role: 'reference',
      remote: `${server.url}/plain.git`,
    } as never);
    const day = Date.parse('2026-12-10T08:00:00Z');
    expect(queueVulnScans({ repos: mdb.repos, jobs }, day)).toEqual([]);
    mdb.repos.config.put({ security: { vuln_scan: 'daily' } });
    const first = queueVulnScans({ repos: mdb.repos, jobs }, day);
    expect(first).toHaveLength(2);
    const queued = mdb.repos.jobs.list({ kind: VULN_SCAN_JOB }) as Job[];
    const keys = queued.map((j) => j.key);
    expect(keys).toContain(`vuln:${app.id}:2026-12-10`);
    expect(keys.every((k) => /^vuln:[0-9A-Z]{26}:2026-12-10$/.test(k ?? ''))).toBe(true);
    expect(queueVulnScans({ repos: mdb.repos, jobs }, day + 3_600_000)).toEqual([]);
    for (const j of queued) mdb.repos.jobs.update(j.id, { status: 'failed' });
    expect(queueVulnScans({ repos: mdb.repos, jobs }, day + 7_200_000)).toEqual([]);
    expect(queueVulnScans({ repos: mdb.repos, jobs }, day + 86_400_000)).toHaveLength(2);
  });

  it('leaves out archived projects and those in the trash (VM-2450)', () => {
    const jobs = new JobService({ db: mdb });
    repo('app');
    mdb.repos.config.put({ security: { vuln_scan: 'daily' } });
    const day = Date.parse('2026-12-10T08:00:00Z');
    for (const [status, n] of [
      ['archived', 0],
      ['deleted', 0],
      ['active', 1],
    ] as const) {
      mdb.repos.projects.update(projectId, { status } as never);
      expect(queueVulnScans({ repos: mdb.repos, jobs }, day), status).toHaveLength(n);
    }
  });
});
