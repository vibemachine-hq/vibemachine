// Secret scan before every platform merge (task VM-1133): off/warn/block against a real smart-HTTP remote with a
// planted fake secret on the run branch (gitleaks stand-in), the allowlist, a missing scanner and the owner's answers.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { preGateDecision, type InboxItem, type Repo, type Run } from '@vibem/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startHttpGit, type HttpGitServer } from '../../../node/test/http-git.js';
import { memoryDb } from '../../test/db.js';
import { listenOnTestPort } from '../../test/ports.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import {
  blockedTitle,
  MERGE_SCAN_ALLOW_ONCE,
  MERGE_SCAN_DISMISS,
  MERGE_SCAN_FALSE_POSITIVE,
  MERGE_SCAN_GATE,
  MergeSecretScan,
  notScannedFingerprint,
  warnKey,
} from './merge-scan.js';
import { hostGitleaks, type GitleaksRunner } from './mirror-scan.js';
import { generateDeployKey } from './ssh.js';

/** gitleaks stand-in: flags `leak.txt` in any commit of the range. */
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
const noGitleaks: GitleaksRunner = { version: async () => null, scan: async () => '[]', scanDir: async () => '[]' };

const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const commit = (work: string, file: string, body: string, msg: string) => {
  execFileSync('sh', ['-c', `printf %s "$1" > "$2"`, 'sh', body, join(work, file)]);
  git('-C', work, 'add', file);
  git('-C', work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', msg);
};

let tmp: string;
let server: HttpGitServer;
let leakCommit: string;
const LEAKY = 'vibem/run-leaky';
/** A realistic fake AWS key for the real gitleaks, built at runtime (no secret shape in the tree). */
const AWS = ['AKIA', 'IOSFODNN7', 'EXAMPL4'].join('');
const REAL = 'vibem/run-real';
const MARKED = 'vibem/run-marked';
/** The inline allow marker (VM-1310), built at runtime so this file's own lines do not carry it. */
const MARK = ['secret-scan', ': allow (fake)'].join('');
const hasGitleaks = (() => {
  try {
    execFileSync('gitleaks', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const CLEAN = 'vibem/run-clean';
const NAMES = 'vibem/run-names';
const MOVED = 'vibem/run-moved';
const MANY = 'vibem/run-many';

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-merge-scan-'));
  const root = join(tmp, 'remote');
  await mkdir(root);
  git('init', '--quiet', '--bare', '-b', 'main', join(root, 'code.git'));
  const work = join(tmp, 'w');
  git('init', '--quiet', '-b', 'main', work);
  // A secret already on main is not this merge's business.
  commit(work, 'leak.txt', 'old', 'old leak already merged');
  commit(work, 'README.md', 'hello', 'readme');
  git('-C', work, 'push', '--quiet', join(root, 'code.git'), 'main');
  git('-C', work, 'checkout', '--quiet', '-b', CLEAN);
  commit(work, 'a.txt', 'a', 'clean work');
  git('-C', work, 'push', '--quiet', join(root, 'code.git'), CLEAN);
  git('-C', work, 'checkout', '--quiet', '-b', LEAKY, 'main');
  commit(work, 'leak.txt', 'AKIA-planted-fake-0001', 'planted fake secret');
  leakCommit = git('-C', work, 'rev-parse', 'HEAD');
  commit(work, 'b.txt', 'b', 'more work');
  git('-C', work, 'push', '--quiet', join(root, 'code.git'), LEAKY);
  git('-C', work, 'checkout', '--quiet', '-b', REAL, 'main');
  commit(work, 'config.txt', `aws = ${AWS}\n`, 'a realistic fake key');
  git('-C', work, 'push', '--quiet', join(root, 'code.git'), REAL);
  git('-C', work, 'checkout', '--quiet', '-b', MARKED, 'main');
  commit(work, 'config.txt', `aws = ${AWS} # ${MARK}\n`, 'a marked fake key');
  git('-C', work, 'push', '--quiet', join(root, 'code.git'), MARKED);
  git('-C', work, 'checkout', '--quiet', '-b', NAMES, 'main');
  commit(work, 'grüße "neu".txt', 'x', 'names git would quote');
  git('-C', work, 'push', '--quiet', join(root, 'code.git'), NAMES);
  git('-C', work, 'checkout', '--quiet', '-b', MOVED, 'main');
  await mkdir(join(work, 'web'));
  git('-C', work, 'mv', 'README.md', 'web/README.md');
  git('-C', work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'a move');
  git('-C', work, 'push', '--quiet', join(root, 'code.git'), MOVED);
  git('-C', work, 'checkout', '--quiet', '-b', MANY, 'main');
  await mkdir(join(work, 'many'));
  await Promise.all(Array.from({ length: 2100 }, (_, i) => writeFile(join(work, 'many', `${i}.txt`), '')));
  git('-C', work, 'add', 'many');
  commit(work, 'shared.txt', 'x', 'sorted after 2100 others');
  git('-C', work, 'push', '--quiet', join(root, 'code.git'), MANY);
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
let repo: Repo;
let run: Run;
let blocks: { id: string; project_id: string; title: string; context: string }[];
let warns: { project_id: string; key: string; title: string; context: string }[];
let again: { runId: string; repo: string; allow: string[] }[];
let allowed: string[][];

beforeEach(() => {
  mdb = memoryDb();
  projectId = mdb.repos.projects.create({ slug: 'p', name: 'P' }).id;
  repo = mdb.repos.repos.create({
    project_id: projectId,
    name: 'code',
    remote: `${server.url}/code.git`,
    credential: 'CODE',
  } as never) as Repo;
  run = mdb.repos.runs.create({
    project_id: projectId,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
  }) as Run;
  blocks = [];
  warns = [];
  again = [];
  allowed = [];
});
afterEach(() => mdb.close());

function scanner(
  gitleaks: GitleaksRunner = fakeGitleaks,
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction }),
  ssh: Partial<ConstructorParameters<typeof MergeSecretScan>[0]> = {},
) {
  return new MergeSecretScan({
    events,
    repos: mdb.repos,
    git: {},
    vault: { reveal: (name) => (name === 'CODE' ? 'u:pw' : '') },
    cacheDir: join(tmp, `cache-${Math.random().toString(36).slice(2)}`),
    gitleaks,
    block: (i, raised) => {
      const id = `card-${blocks.length + 1}`;
      blocks.push({ id, ...i });
      raised(id);
    },
    warn: (i) => warns.push(i),
    allowFindings: (_p, f) => allowed.push(f),
    mergeAgain: (runId, r, allow) => again.push({ runId, repo: r, allow }),
    ...ssh,
  });
}
const setMode = (secret_scan: string, allow: string[] = []) =>
  mdb.repos.config.put({ security: { secret_scan, secret_scan_allow: allow } });

describe('secret scan before the merge (VM-1133)', () => {
  it('diffStat (VM-856): the branch against its merge branch from the same cache; null when unreadable', async () => {
    const stat = await scanner().diffStat(repo, CLEAN);
    expect(stat).toContain('a.txt');
    expect(stat).toMatch(/1 file changed, 1 insertion/);
    expect(await scanner().diffStat({ ...repo, remote: 'ssh://git@gitea.example.com/x.git' }, CLEAN)).toBeNull();
  });

  it('probeBuild (VM-1954): whether a build commit contains a task commit, fetching a commit off the merge branch', async () => {
    const work = join(tmp, 'w');
    const main = git('-C', work, 'rev-parse', 'main');
    const first = git('-C', work, 'rev-parse', 'main~1');
    const clean = git('-C', work, 'rev-parse', CLEAN);
    const s = scanner();
    expect(await s.probeBuild(repo, main, first)).toBe('contains');
    expect(await s.probeBuild(repo, main, main)).toBe('contains');
    expect(await s.probeBuild(repo, first, main)).toBe('lacks');
    // A build of another branch (`main` of a promotion): fetched by its commit.
    expect(await s.probeBuild(repo, clean, main)).toBe('contains');
    expect(await s.probeBuild(repo, main, clean)).toBe('lacks');
    expect(await s.probeBuild(repo, main, null)).toBe('has_commit');
    // Not a commit of this repo: the master is not built from it.
    expect(await s.probeBuild(repo, 'f'.repeat(40), null)).toBe('foreign');
    expect(await s.probeBuild({ ...repo, remote: 'ssh://git@gitea.example.com/x.git' }, main, first)).toBe('foreign');
    // The merge branch cannot be fetched: cannot tell.
    expect(await s.probeBuild({ ...repo, remote: `${server.url}/missing.git` }, main, first)).toBeNull();
    expect(await s.probeBuild(repo, 'not-a-sha', first)).toBeNull();
  });

  it('branchPaths (VM-1702): every path of the whole branch against its merge base; null when unreadable', async () => {
    expect(await scanner().branchPaths(repo, LEAKY)).toEqual(['b.txt', 'leak.txt']);
    expect(await scanner().branchPaths(repo, CLEAN)).toEqual(['a.txt']);
    // Names as they are (VM-2282).
    const sha = git('-C', join(tmp, 'w'), 'rev-parse', NAMES);
    expect(await scanner().branchPaths(repo, NAMES)).toEqual(['grüße "neu".txt']);
    expect(await scanner().changedPaths(repo, NAMES, sha)).toEqual(['grüße "neu".txt']);
    expect(await scanner().branchPaths({ ...repo, remote: 'ssh://git@gitea.example.com/x.git' }, CLEAN)).toBeNull();
  });

  it.each([
    ['a file moved out of the shared area', MOVED, 'README.md'],
    ['a shared file after thousands of others', MANY, 'shared.txt'],
    ['a shared file whose name git would quote', NAMES, 'grüße "neu".txt'],
  ])('the pre-merge gate sees %s, on review and at run end (VM-2470)', async (_what, branch, shared) => {
    const gate = { shared_paths: [shared], max_packages: null, max_tasks: null, commands: ['pnpm test'] };
    const s = scanner();
    const sha = git('-C', join(tmp, 'w'), 'rev-parse', branch);
    for (const paths of [await s.branchPaths(repo, branch), await s.changedPaths(repo, branch, sha)]) {
      expect(preGateDecision(gate, { paths: paths!, tasks: 1 }).reasons).toEqual([`shared area ${shared} (1 file)`]);
    }
  });

  it('off: merges without scanning', async () => {
    setMode('off');
    expect(await scanner(noGitleaks).check(run, repo, LEAKY)).toEqual({ merge: true });
  });

  it('warn (the default): a planted secret merges and opens an item with the redacted finding', async () => {
    const verdict = await scanner().check(run, repo, LEAKY);
    expect(verdict).toMatchObject({ merge: true });
    expect(blocks).toEqual([]);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ project_id: projectId, key: warnKey(run.id, 'code') });
    expect(warns[0]!.title).toBe(`Secret scan: 1 finding(s) merged from code ${LEAKY}`);
    expect(warns[0]!.context).toContain(`commit \`${leakCommit.slice(0, 12)}\``);
    expect(warns[0]!.context).toContain(`fingerprint \`${leakCommit}:leak.txt:aws-access-token:1\``);
    expect(warns[0]!.context).not.toContain('AKIA-planted-fake-0001');
  });

  it('block: a planted secret is not merged and the owner gets the item; a clean branch merges', async () => {
    setMode('block');
    const verdict = await scanner().check(run, repo, LEAKY);
    expect(verdict).toEqual({
      merge: false,
      message: expect.stringMatching(/^blocked by the secret scan: /),
      findings: 1,
    });
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.title).toBe(blockedTitle('code', LEAKY));
    expect(blocks[0]!.context).toContain(`(run ${run.id})`);
    expect(await scanner().check(run, repo, CLEAN)).toMatchObject({ merge: true });
    expect(blocks).toHaveLength(1);
  });

  it('the allowlist and the one-off allowance accept a finding', async () => {
    setMode('block', [`*:leak.txt:aws-access-token:1`]);
    expect(await scanner().check(run, repo, LEAKY)).toMatchObject({ merge: true });
    setMode('block');
    expect(await scanner().check(run, repo, LEAKY, [`${leakCommit}:leak.txt:aws-access-token:1`])).toMatchObject({
      merge: true,
    });
    expect(blocks).toEqual([]);
  });

  it('a scan that cannot run: warn merges with a note, block fails closed', async () => {
    expect(await scanner(noGitleaks).check(run, repo, LEAKY)).toEqual({
      merge: true,
      note: expect.stringContaining('secret scan could not run'),
      scanned: false,
    });
    setMode('block');
    expect(await scanner(noGitleaks).check(run, repo, LEAKY)).toMatchObject({ merge: false });
    const ssh = { ...repo, remote: 'git@gitea.example.com:o/code.git' };
    expect(await scanner().check(run, ssh, LEAKY)).toMatchObject({
      merge: false,
      message: expect.stringContaining('no deploy key to fetch the SSH remote'),
    });
    expect(blocks).toHaveLength(2);
  });

  describe('the first merge into a repo without its merge branch (VM-3180)', () => {
    const FIRST = 'vibem/run-first';
    let bare: string;
    let empty: Repo;
    let first: string;
    beforeEach(async () => {
      const name = `empty-${Math.random().toString(36).slice(2)}`;
      bare = join(tmp, 'remote', `${name}.git`);
      git('init', '--quiet', '--bare', '-b', 'main', bare);
      const work = join(tmp, name);
      git('init', '--quiet', '-b', FIRST, work);
      commit(work, 'leak.txt', 'AKIA-planted-fake-0001', 'first commit with a planted fake secret');
      first = git('-C', work, 'rev-parse', 'HEAD');
      commit(work, 'b.txt', 'b', 'more work');
      git('-C', work, 'push', '--quiet', bare, FIRST);
      empty = { ...repo, remote: `${server.url}/${name}.git` };
    });

    it('scans every commit: a secret in the first one is listed under warn and stops the merge under block', async () => {
      const verdict = await scanner().check(run, empty, FIRST);
      expect(verdict).toEqual({ merge: true, note: expect.stringContaining('2 commits') });
      expect(warns).toHaveLength(1);
      expect(warns[0]!.context).toContain(`fingerprint \`${first}:leak.txt:aws-access-token:1\``);
      setMode('block');
      expect(await scanner().check(run, empty, FIRST)).toMatchObject({ merge: false, findings: 1 });
      const fp = `${first}:leak.txt:aws-access-token:1`;
      expect(await scanner().check(run, empty, FIRST, [fp])).toMatchObject({ merge: true });
    });

    it('an SSH remote is asked with the repo key too', async () => {
      setMode('block');
      const sshProgram = join(tmp, 'first-ssh');
      await writeFile(sshProgram, '#!/bin/sh\nfor last; do :; done\nexec sh -c "$last"\n', { mode: 0o755 });
      const s = scanner(fakeGitleaks, undefined, {
        sshSource: (r) => ({ remote: r.remote, key: generateDeployKey(), knownHosts: 'pinned-line\n' }),
        ssh: { dir: join(tmp, 'ssh-first'), sshProgram },
      });
      const ssh = { ...repo, remote: `ssh://git@ssh.example.invalid:2222${bare}` };
      expect(await s.check(run, ssh, FIRST)).toMatchObject({ merge: false, findings: 1 });
    });

    it('a merge branch cached from before the remote lost it hides nothing', async () => {
      setMode('block');
      const s = scanner();
      git('-C', bare, 'update-ref', 'refs/heads/main', first);
      expect(await s.check(run, empty, FIRST)).toMatchObject({ merge: true });
      git('-C', bare, 'update-ref', '-d', 'refs/heads/main');
      expect(await s.check(run, empty, FIRST)).toMatchObject({ merge: false, findings: 1 });
    });

    it('diff stat and paths count the whole branch; a missing run branch is still a scan that could not run', async () => {
      const s = scanner();
      expect(await s.diffStat(empty, FIRST)).toMatch(/2 files changed/);
      expect(await s.branchPaths(empty, FIRST)).toEqual(['b.txt', 'leak.txt']);
      expect(await s.changedPaths(empty, FIRST, first)).toEqual(['leak.txt']);
      expect(await s.probeBuild(empty, first, null)).toBeNull();
      setMode('block');
      expect(await s.check(run, empty, 'vibem/run-none')).toMatchObject({
        merge: false,
        findings: 0,
        message: expect.stringContaining('secret scan could not run'),
      });
    });
  });

  it('the item of a scan that could not run says how to go on; no answer adds to the allowlist (VM-2314)', async () => {
    setMode('block');
    const s = scanner();
    const broken = { ...repo, remote: `${server.url}/missing.git` };
    await s.check(run, broken, LEAKY);
    expect(blocks[0]!.context).toContain('set `security.secret_scan` to `warn` or `off`');
    s.afterAnswer({
      type: 'approval',
      gate: MERGE_SCAN_GATE,
      ...blocks[0]!,
      answer: { option: MERGE_SCAN_FALSE_POSITIVE, by: 'owner' },
    } as unknown as Partial<InboxItem>);
    const fp = notScannedFingerprint(run.id, 'code');
    expect(allowed).toEqual([]);
    expect(again).toEqual([{ runId: run.id, repo: 'code', allow: [fp] }]);
    expect(await s.check(run, broken, LEAKY, [fp])).toMatchObject({ merge: true });
    expect(blocks).toHaveLength(1);
    // The remote answers again: the scan runs, and its finding is not covered by that allowance.
    expect(await s.check(run, repo, LEAKY, [fp])).toMatchObject({ merge: false, findings: 1 });
    expect(blocks).toHaveLength(2);
  });

  it('an SSH remote is fetched with the repo key and scanned (VM-2314)', async () => {
    setMode('block');
    // The "ssh" git runs: records its argv, then runs the remote command (the last arg) here.
    const log = join(tmp, 'ssh.log');
    const sshProgram = join(tmp, 'fake-ssh');
    await writeFile(
      sshProgram,
      ['#!/bin/sh', `printf '%s\\n' "$*" >> '${log}'`, 'for last; do :; done', 'exec sh -c "$last"', ''].join('\n'),
      { mode: 0o755 },
    );
    const dir = join(tmp, 'ssh-merge');
    const s = scanner(fakeGitleaks, undefined, {
      sshSource: (r) => ({ remote: r.remote, key: generateDeployKey(), knownHosts: 'pinned-line\n' }),
      ssh: { dir, sshProgram },
    });
    const ssh = { ...repo, remote: `ssh://git@ssh.example.invalid:2222${join(tmp, 'remote', 'code.git')}` };
    expect(await s.check(run, ssh, CLEAN)).toMatchObject({ merge: true, note: expect.stringMatching(/^scan: clean/) });
    expect(await s.check(run, ssh, LEAKY)).toMatchObject({ merge: false, findings: 1 });
    expect(await s.branchPaths(ssh, CLEAN)).toEqual(['a.txt']);
    const calls = await readFile(log, 'utf8');
    expect(calls).toContain('StrictHostKeyChecking=yes');
    expect(calls).toMatch(/-p 2222 git@ssh\.example\.invalid git-upload-pack/);
    expect(await readdir(dir)).toEqual([]);
  });

  it('the item names what failed on an SSH remote: a changed host key, or the last line of a long error (VM-2877)', async () => {
    setMode('block');
    const sshProgram = join(tmp, 'failing-ssh');
    const s = scanner(fakeGitleaks, undefined, {
      sshSource: (r) => ({ remote: r.remote, key: generateDeployKey(), knownHosts: 'pinned-line\n' }),
      ssh: { dir: join(tmp, 'ssh-merge'), sshProgram },
    });
    const ssh = { ...repo, remote: 'ssh://git@ssh.example.invalid:2222/o/code.git' };
    const reason = async (stderr: string[]) => {
      await writeFile(sshProgram, `#!/bin/sh\ncat >&2 <<'END'\n${stderr.join('\n')}\nEND\nexit 255\n`, { mode: 0o755 });
      expect(await s.check(run, ssh, CLEAN)).toMatchObject({ merge: false });
      return /was stopped: \*\*(.*)\*\*\. `security/.exec(blocks.at(-1)!.context)?.[1];
    };
    const bar = '@'.repeat(59);
    const banner = [
      bar,
      '@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @',
      bar,
      'IT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!',
      'Someone could be eavesdropping on you right now (man-in-the-middle attack)!',
      'It is also possible that a host key has just been changed.',
      'The fingerprint for the ED25519 key sent by the remote host is',
      `SHA256:${'x'.repeat(43)}.`,
      'Please contact your system administrator.',
      'Host key for [ssh.example.invalid]:2222 has changed and you have requested strict checking.',
      'Host key verification failed.',
    ];
    expect(await reason(banner)).toBe(
      'secret scan could not run: git fetch failed: Host key verification failed for [ssh.example.invalid]:2222',
    );
    const long = await reason([...Array.from({ length: 30 }, (_, i) => `remote: notice ${i}`), 'remote: disk is full']);
    expect(long).toMatch(/^secret scan could not run: git fetch failed: remote: notice 0 /);
    expect(long).toContain('remote: disk is full');
    expect(long!.length).toBeLessThanOrEqual(500);
  });

  it.runIf(hasGitleaks)('block with the real gitleaks: a planted fake AWS key stops the merge', async () => {
    setMode('block');
    const verdict = await scanner(hostGitleaks()).check(run, repo, REAL);
    expect(verdict).toMatchObject({ merge: false, findings: 1 });
    expect(blocks[0]!.context).toContain('aws-access-token');
    expect(blocks[0]!.context).toContain('config.txt');
    expect(blocks[0]!.context).not.toContain(AWS);
  });

  it.runIf(hasGitleaks)('block with the real gitleaks: the same key on a marked line merges (VM-1310)', async () => {
    setMode('block');
    const verdict = await scanner(hostGitleaks()).check(run, repo, MARKED);
    expect(verdict).toMatchObject({ merge: true, note: expect.stringMatching(/^scan: clean/) });
    expect(blocks).toEqual([]);
  });

  it("the owner's answers: allow once merges again, false positive also adds to the allowlist, dismiss nothing", async () => {
    setMode('block');
    const s = scanner();
    await s.check(run, repo, LEAKY);
    const item = (option: string, by = 'owner') =>
      ({
        type: 'approval',
        gate: MERGE_SCAN_GATE,
        ...blocks[0]!,
        answer: { option, by },
      }) as unknown as Partial<InboxItem>;
    const fp = `${leakCommit}:leak.txt:aws-access-token:1`;
    s.afterAnswer(item(MERGE_SCAN_DISMISS));
    s.afterAnswer(item(MERGE_SCAN_ALLOW_ONCE, 'controller:p'));
    expect(again).toEqual([]);
    s.afterAnswer(item(MERGE_SCAN_ALLOW_ONCE));
    expect(again).toEqual([{ runId: run.id, repo: 'code', allow: [fp] }]);
    expect(allowed).toEqual([]);
    s.afterAnswer(item(MERGE_SCAN_FALSE_POSITIVE));
    expect(allowed).toEqual([[fp]]);
    expect(again).toHaveLength(2);
  });

  it('an item without stored findings accepts nothing: the branch is scanned again (VM-2351)', async () => {
    setMode('block');
    const s = scanner();
    await s.check(run, repo, LEAKY);
    for (const option of [MERGE_SCAN_FALSE_POSITIVE, MERGE_SCAN_ALLOW_ONCE]) {
      s.afterAnswer({
        type: 'approval',
        gate: MERGE_SCAN_GATE,
        ...blocks[0]!,
        id: 'card-of-an-older-version',
        answer: { option, by: 'owner' },
      } as unknown as Partial<InboxItem>);
    }
    expect(allowed).toEqual([]);
    expect(again).toEqual([
      { runId: run.id, repo: 'code', allow: [] },
      { runId: run.id, repo: 'code', allow: [] },
    ]);
    expect(mdb.repos.events.list({ type: 'run.merge_scan_allowed' })).toEqual([]);
  });

  it('allow once answered while the run is active holds for its later merges: no second card (VM-1635)', async () => {
    setMode('block');
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    const s = scanner(fakeGitleaks, events);
    // A per-task merge (VM-1603) of the active run is blocked; the owner allows it once.
    expect(await s.check(run, repo, LEAKY)).toMatchObject({ merge: false });
    s.afterAnswer({
      type: 'approval',
      gate: MERGE_SCAN_GATE,
      ...blocks[0]!,
      answer: { option: MERGE_SCAN_ALLOW_ONCE, by: 'owner' },
    } as unknown as Partial<InboxItem>);
    // The run-end merge (or the task's next review) scans the same commits again: accepted, no new card.
    expect(await s.check(run, repo, LEAKY)).toMatchObject({ merge: true });
    expect(blocks).toHaveLength(1);
    // Only that run's repo: another run with the same commits is still blocked.
    const other = mdb.repos.runs.create({
      project_id: projectId,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
    }) as Run;
    expect(await s.check(other, repo, LEAKY)).toMatchObject({ merge: false });
    expect(await s.check(run, { ...repo, name: 'docs' }, LEAKY)).toMatchObject({ merge: false });
    expect(blocks).toHaveLength(3);
  });
});
