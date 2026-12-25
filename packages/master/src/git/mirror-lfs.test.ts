// Mirror pushes of a repo with Git LFS files (VM-2967): the contents reach the mirror's LFS server before the refs. Two
// authenticated smart-HTTP servers; pointers are committed by hand, so no git-lfs is needed.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startHttpGit, type HttpGitServer } from '../../../node/test/http-git.js';
import { memoryDb } from '../../test/db.js';
import { listenOnTestPort } from '../../test/ports.js';
import type { MasterDatabase } from '../db/index.js';
import { LfsUpstream } from './lfs-upstream.js';
import { hostGitleaks, type GitleaksRunner } from './mirror-scan.js';
import { mirrorPushRunner } from './mirrors.js';

const NO_LEAKS: GitleaksRunner = {
  version: async () => 'gitleaks v8.30.1',
  scan: async () => '[]',
  scanDir: async () => '[]',
};
// Built at runtime so this file itself never trips a secret scanner.
const AWS = ['AKIA', 'IOSFODNN7', 'EXAMPL2'].join('');
const hasGitleaks = spawnSync('gitleaks', ['version']).status === 0;

let mdb: MasterDatabase;
let dir: string;
let servers: HttpGitServer[];
const at = (...p: string[]) => join(dir, ...p);
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

beforeEach(() => {
  mdb = memoryDb();
  dir = mkdtempSync(join(tmpdir(), 'vibem-mirror-lfs-'));
  servers = [];
  for (const d of ['src', 'dst', 'src-lfs']) mkdirSync(at(d));
  git('init', '-q', '--bare', '-b', 'main', at('src/code.git'));
  git('init', '-q', '--bare', '-b', 'main', at('dst/mirror.git'));
  git('init', '-q', '-b', 'main', at('w'));
});
afterEach(async () => {
  for (const s of servers) await s.close();
  mdb.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Commits the pointer of `content` at `path`; its contents go to the source's LFS server unless `lost`. */
function commit(path: string, content: string, lost = false): string {
  const oid = createHash('sha256').update(content).digest('hex');
  mkdirSync(join(at('w'), path, '..'), { recursive: true });
  writeFileSync(
    at('w', path),
    `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${Buffer.byteLength(content)}\n`,
  );
  if (!lost) writeFileSync(at('src-lfs', oid), content);
  git('-C', at('w'), 'add', '.');
  git('-C', at('w'), '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', path);
  git('-C', at('w'), 'push', '-q', at('src/code.git'), 'main');
  return oid;
}

async function setup(o: { mirrorLfs?: boolean; lfs?: LfsUpstream; gitleaks?: GitleaksRunner } = {}) {
  const serve = (root: string, who: string, lfs?: string) =>
    listenOnTestPort(async (port) => {
      servers.push(await startHttpGit(root, port, { username: who, password: `${who}-pw` }, lfs ? { lfs } : {}));
    });
  await serve(at('src'), 'src', at('src-lfs'));
  await serve(at('dst'), 'dst', o.mirrorLfs === false ? undefined : at('dst-lfs'));
  const [src, dst] = servers as [HttpGitServer, HttpGitServer];
  const project = mdb.repos.projects.create({ slug: 'p', name: 'P' });
  const repo = mdb.repos.repos.create({
    project_id: project.id,
    name: 'code',
    remote: `${src.url}/code.git`,
    credential: 'SRC',
    mirrors: [{ name: 'gh', url: `${dst.url}/mirror.git`, credential: 'DST' }],
  });
  const log: string[] = [];
  const stop = new AbortController();
  const run = mirrorPushRunner({
    repos: mdb.repos,
    git: {},
    vault: { reveal: (n) => (n === 'SRC' ? 'src:src-pw' : 'dst:dst-pw') },
    cacheDir: at('cache'),
    gitleaks: o.gitleaks ?? NO_LEAKS,
    ...(o.lfs ? { lfs: o.lfs } : {}),
  });
  const push = (extra: Record<string, unknown> = {}) =>
    run({
      job: { id: 'J1' },
      params: { repo_id: repo.id, mirror: 'gh', branch: 'main', ...extra },
      log: (l: string) => log.push(l),
      signal: stop.signal,
    } as never) as Promise<Record<string, unknown>>;
  return { push, log, stop, src, dst, project };
}
const failure = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: Error & { permanent?: boolean; result?: { scan: { findings: { fingerprint: string }[] } } }) => e,
  );
const stored = () => (existsSync(at('dst-lfs')) ? readdirSync(at('dst-lfs')).sort() : []);
const onMirror = () => git('-C', at('dst/mirror.git'), 'for-each-ref', '--format=%(objectname)', 'refs/heads').trim();
const head = () => git('-C', at('w'), 'rev-parse', 'HEAD').trim();

it('copies the contents of every pointer the mirror gets, also of files changed since; later pushes only new ones', async () => {
  const first = commit('assets/ü logo.bin', 'one');
  const second = commit('assets/ü logo.bin', 'two, longer');
  const { push, log, src, dst } = await setup();
  expect(await push({ await_approval: true })).toMatchObject({ status: 'awaiting_approval' });
  expect(stored()).toEqual([]); // nothing leaves before the approval
  expect(await push()).toMatchObject({ status: 'pushed' });
  expect(stored()).toEqual([first, second].sort());
  expect(readFileSync(at('dst-lfs', second), 'utf8')).toBe('two, longer');
  expect(onMirror()).toBe(head());
  // Each server got its own credential only.
  expect(new Set(src.seen)).toEqual(new Set(['src:src-pw']));
  expect(new Set(dst.seen)).toEqual(new Set(['dst:dst-pw']));
  const third = commit('b.bin', 'three');
  log.length = 0;
  await push();
  expect(stored()).toEqual([first, second, third].sort());
  expect(log.join('\n')).toContain('copy 1 Git LFS file(s) to the mirror');
});

it('a mirror without LFS refuses the push for good and names the files; the refs stay', async () => {
  commit('big.bin', 'contents');
  const { push } = await setup({ mirrorLfs: false });
  await expect(push()).rejects.toMatchObject({
    permanent: true,
    result: { status: 'no_lfs' },
    message: expect.stringMatching(/takes no Git LFS files, so it would get only pointers to big\.bin/),
  });
  expect(onMirror()).toBe('');
});

it.each([true, false])('contents the source lacks too hold nothing back (mirror with LFS: %s)', async (mirrorLfs) => {
  commit('lost.bin', 'gone', true);
  const { push, log } = await setup({ mirrorLfs });
  expect(await push()).toMatchObject({ status: 'pushed' });
  expect(log.join('\n')).toContain('lacks the contents of lost.bin');
  expect(onMirror()).toBe(head());
});

it('a failed copy fails the push before the refs and may be tried again', async () => {
  commit('a.bin', 'contents');
  class Broken extends LfsUpstream {
    override upload(): Promise<boolean> {
      return Promise.reject(new Error('disk full'));
    }
  }
  const { push } = await setup({ lfs: new Broken() });
  const err = await failure(push());
  expect(err?.message).toMatch(/^Git LFS files of main for mirror gh .* failed: a\.bin: disk full/);
  expect(err?.permanent).toBeUndefined();
  expect(onMirror()).toBe('');
});

it('a cancel during the copy ends it; nothing is pushed', async () => {
  commit('a.bin', 'contents');
  let stop = () => undefined as void;
  class Cancelled extends LfsUpstream {
    override async download(...args: Parameters<LfsUpstream['download']>) {
      const body = await super.download(...args);
      stop();
      return body;
    }
  }
  const s = await setup({ lfs: new Cancelled() });
  stop = () => s.stop.abort('cancel');
  await expect(s.push()).rejects.toThrow('stopped before the push to the mirror (cancel)');
  expect(stored()).toEqual([]);
  expect(onMirror()).toBe('');
});

describe('the pre-push scan reads the contents (VM-2973)', () => {
  it.skipIf(!hasGitleaks)('a secret in one blocks the push until its fingerprint is allowed', async () => {
    commit('ok.txt', `aws = ${AWS} # secret-scan: allow\n`);
    commit('conf/ü keys.txt', `first\naws = ${AWS}\n`);
    const at = head();
    const { push } = await setup({ gitleaks: hostGitleaks() });
    const err = await failure(push({ await_approval: true }));
    const fingerprint = `${at}:conf/ü keys.txt:aws-access-token:2`;
    expect(err).toMatchObject({
      permanent: true,
      result: {
        status: 'blocked',
        scan: {
          findings: [{ kind: 'secret', commit: at, file: 'conf/ü keys.txt', line: 2, fingerprint }],
          allowed: 1,
          lfs: { scanned: 2, skipped: 0 },
        },
      },
    });
    expect(JSON.stringify(err!.result) + err!.message).not.toContain(AWS);
    expect(stored()).toEqual([]);
    expect(await push({ allow: [fingerprint] })).toMatchObject({ status: 'pushed' });
    expect(stored()).toHaveLength(2);
  });

  it('a file over the blob limit is no finding, but named and counted; the rest is scanned at its path', async () => {
    commit('small.txt', 'small');
    commit('video.bin', 'v'.repeat(1024 * 1024 + 1));
    const seen: string[] = [];
    const gitleaks: GitleaksRunner = {
      ...NO_LEAKS,
      scanDir: async (d) => {
        seen.push(...readdirSync(d, { recursive: true }).map(String));
        return '[]';
      },
    };
    const { push, log, project } = await setup({ gitleaks });
    mdb.repos.projects.update(project.id, { config_overrides: { mirrors: { max_blob_mb: 1 } } } as never);
    expect(await push()).toMatchObject({ status: 'pushed', scan: { lfs: { scanned: 1, skipped: 1 } } });
    expect(seen.sort()).toEqual(['0', '0/small.txt']);
    expect(log.join('\n')).toContain('not scanned: Git LFS file video.bin (1.0 MiB)');
    expect(log.join('\n')).toContain('scan: clean (2 commits, 1 Git LFS file (1 larger not scanned), gitleaks');
    expect(stored()).toHaveLength(2);
  });

  it('contents that are not what the pointer names fail the push', async () => {
    const oid = commit('a.txt', 'right');
    writeFileSync(at('src-lfs', oid), 'wrong');
    const { push } = await setup();
    await expect(push()).rejects.toThrow('a.txt: the source sent other contents than the pointer names');
    expect(onMirror()).toBe('');
  });
});
