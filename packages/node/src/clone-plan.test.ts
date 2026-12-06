// The run container's clone step (task VM-951): `images/vibemachine-run/vibem-clone.mjs` clones a plan's repos with
// real git through the master's git proxy (a real proxy in front of a real smart HTTP server), using the session git
// config the node writes (proxy rewrite + credential helper reading the token from the env). Also the node's side: the
// markers, the step it reports and the run's failure reason.
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startReadProxyStand, type ReadProxyStand } from '../../master/test/read-proxy-stand.js';
import {
  CLONE_FAILED_EXIT,
  CloneStepTracker,
  parseCloneLine,
  writeClonePlan,
  type ClonePlan,
  type ClonePlanRepo,
} from './clone-plan.js';
import { credentialHelperScript, deadPushUrl, readProxyRewrites, sessionGitConfig } from './workspace.js';

const SCRIPT = fileURLToPath(new URL('../../../images/vibemachine-run/vibem-clone.mjs', import.meta.url));
const run = promisify(execFile);
const RUN = '01RUNCLONE0000000000000001';
const BRANCH = 'vibem/run-01runclone';
const REMOTE = (name: string) => `http://git.example.invalid/acme/${name}.git`;

let tmp: string;
let stand: ReadProxyStand;
let token: string;
let meta: string;
let ws: string;

/** The session's git config as the node writes it: record remotes rewritten to the proxy, the helper reads the env. */
async function sessionConfig(names: string[]): Promise<string> {
  const helper = join(meta, 'git-credential-vibem');
  await writeFile(helper, credentialHelperScript([], undefined, stand.proxyUrl));
  await chmod(helper, 0o755);
  const repos = names.map((n) => ({ name: n, remote: REMOTE(n) }));
  const creds = Object.fromEntries(
    names.map((n) => [n, { username: 'x', token: 'node-only', origin: 'http://git.example.invalid' }]),
  );
  const path = join(meta, 'gitconfig');
  await writeFile(path, sessionGitConfig(helper, [], [], readProxyRewrites(stand.proxyUrl, repos, creds)));
  return path;
}

const gitEnv = (gitconfig: string, readToken = token) => ({
  ...process.env,
  GIT_CONFIG_GLOBAL: gitconfig,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  VIBEM_GIT_READ_TOKEN: readToken,
});

/** Runs the clone step like the entrypoint does; returns its exit code and stderr. */
async function cloneStep(plan: ClonePlan, env: NodeJS.ProcessEnv): Promise<{ code: number; stderr: string }> {
  const path = await writeClonePlan(meta, plan);
  try {
    const { stderr } = await run(process.execPath, [SCRIPT, path], { env });
    return { code: 0, stderr };
  } catch (err) {
    const e = err as { code?: number; stderr?: string };
    return { code: e.code ?? 1, stderr: e.stderr ?? '' };
  }
}

const git = async (dir: string, ...args: string[]) =>
  (await run('git', ['-C', dir, ...args], { env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } })).stdout.trim();

const repo = (name: string, over: Partial<ClonePlanRepo> = {}): ClonePlanRepo => ({
  name,
  role: 'code',
  dir: join(ws, name),
  path: name,
  remote: REMOTE(name),
  track: 'main',
  ...over,
});

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-clone-step-'));
  stand = await startReadProxyStand(
    join(tmp, 'upstream'),
    { shop: { workspace: 'shop-code', lib: 'shop-lib', docs: 'shop-docs', empty: 'shop-empty' } },
    { [RUN]: 'shop' },
  );
  token = stand.proxy.issue(RUN, 'project').token;
  meta = join(tmp, 'session', 'meta');
  ws = join(tmp, 'session', 'ws');
  await mkdir(meta, { recursive: true });
  await mkdir(ws, { recursive: true });
});

afterEach(async () => {
  await stand.close();
  await rm(tmp, { recursive: true, force: true });
});

describe('clone step in the run container (VM-951)', () => {
  it('clones workspace, code and reference repos through the proxy onto the session branch', async () => {
    await stand.seeder.commitFiles({
      repo: 'shop-docs',
      files: [{ path: 'GUIDE.md', content: 'guide\n' }],
      message: 'docs',
    });
    const gitconfig = await sessionConfig(['shop-code', 'shop-lib', 'shop-docs']);
    const plan: ClonePlan = {
      version: 1,
      branch: BRANCH,
      repos: [
        // Listed out of order: the workspace is cloned first anyway (the others live inside it).
        repo('shop-lib', { dir: join(ws, 'libs', 'lib'), path: 'libs/lib', pushurl: deadPushUrl('lib') }),
        repo('shop-code', { role: 'workspace', dir: ws, exclude: ['/libs/lib/', '/docs/'] }),
        repo('shop-docs', { role: 'reference', dir: join(ws, 'docs'), path: 'docs' }),
      ],
    };
    const res = await cloneStep(plan, gitEnv(gitconfig));
    expect(res.code).toBe(0);
    const events = res.stderr.split('\n').map(parseCloneLine).filter(Boolean);
    expect(events[0]).toEqual({ kind: 'started', repos: 3 });
    expect(events.map((e) => e!.kind)).toEqual(['started', 'repo', 'repo', 'repo', 'ok']);
    expect(events.filter((e) => e!.kind === 'repo').map((e) => (e as { repo: { name: string } }).repo.name)).toEqual([
      'shop-code',
      'shop-lib',
      'shop-docs',
    ]);
    // Workspace and code repo on the session branch at the remote's main; a full clone with every remote branch.
    expect(await git(ws, 'symbolic-ref', '--short', 'HEAD')).toBe(BRANCH);
    expect(await readFile(join(ws, 'README.md'), 'utf8')).toBe('# shop-code\n');
    expect(await git(ws, 'rev-parse', 'HEAD')).toBe(await git(ws, 'rev-parse', 'origin/main'));
    expect(await git(join(ws, 'libs', 'lib'), 'symbolic-ref', '--short', 'HEAD')).toBe(BRANCH);
    expect(await git(join(ws, 'libs', 'lib'), 'config', 'remote.origin.pushurl')).toBe(deadPushUrl('lib'));
    // The reference repo is detached at its branch.
    await expect(git(join(ws, 'docs'), 'symbolic-ref', 'HEAD')).rejects.toThrow();
    expect(await readFile(join(ws, 'docs', 'GUIDE.md'), 'utf8')).toBe('guide\n');
    // Nested repos are excluded from the workspace; no alternates, no borrowed objects.
    expect(await git(ws, 'status', '--porcelain')).toBe('');
    for (const d of [ws, join(ws, 'libs', 'lib'), join(ws, 'docs')]) {
      expect(existsSync(join(d, '.git', 'objects', 'info', 'alternates'))).toBe(false);
    }
    // The remote is the record URL (the session config rewrites it), never one carrying the token.
    expect(await git(ws, 'remote', 'get-url', 'origin')).toBe(REMOTE('shop-code'));
  });

  it('sees a commit pushed just before the start, and fetch and merge-base work in the clone', async () => {
    const gitconfig = await sessionConfig(['shop-code']);
    const { commit } = await stand.seeder.commitFiles({
      repo: 'shop-code',
      files: [{ path: 'NEW.md', content: 'just pushed\n' }],
      message: 'pushed right before the run',
    });
    const res = await cloneStep(
      { version: 1, branch: BRANCH, repos: [repo('shop-code', { role: 'workspace', dir: ws })] },
      gitEnv(gitconfig),
    );
    expect(res.code).toBe(0);
    expect(await git(ws, 'rev-parse', 'HEAD')).toBe(commit);
    expect(await readFile(join(ws, 'NEW.md'), 'utf8')).toBe('just pushed\n');
    // Later pushes reach the run with a plain fetch (credentials from the env, through the proxy).
    const { commit: later } = await stand.seeder.commitFiles({
      repo: 'shop-code',
      files: [{ path: 'LATER.md', content: 'later\n' }],
      message: 'later',
    });
    await run('git', ['-C', ws, 'fetch', '--quiet', 'origin'], { env: gitEnv(gitconfig) });
    expect(await git(ws, 'rev-parse', 'origin/main')).toBe(later);
    expect(await git(ws, 'merge-base', 'HEAD', 'origin/main')).toBe(commit);
  });

  it('continues a session branch an earlier session pushed, starts at a named commit, leaves an empty remote unborn', async () => {
    const gitconfig = await sessionConfig(['shop-code', 'shop-lib', 'shop-empty', 'shop-docs']);
    const { commit: earlier } = await stand.seeder.commitFiles({
      repo: 'shop-code',
      branch: BRANCH,
      files: [{ path: 'WIP.md', content: 'wip\n' }],
      message: 'earlier session',
    });
    const { commit: first } = await stand.seeder.commitFiles({
      repo: 'shop-lib',
      files: [{ path: 'A.md', content: 'a\n' }],
      message: 'a',
    });
    await stand.seeder.commitFiles({ repo: 'shop-lib', files: [{ path: 'B.md', content: 'b\n' }], message: 'b' });
    await run('git', ['-C', stand.seeder.repoDir('shop-empty'), 'update-ref', '-d', 'refs/heads/main']);
    await run('git', ['-C', stand.seeder.repoDir('shop-docs'), 'update-ref', '-d', 'refs/heads/main']);
    const res = await cloneStep(
      {
        version: 1,
        branch: BRANCH,
        repos: [
          repo('shop-code', { role: 'workspace', dir: ws }),
          repo('shop-lib', { start: { commit: first! } }),
          repo('shop-empty'),
          repo('shop-docs', { role: 'reference' }),
        ],
      },
      gitEnv(gitconfig),
    );
    expect(res.code).toBe(0);
    expect(await git(ws, 'rev-parse', 'HEAD')).toBe(earlier);
    expect(await git(join(ws, 'shop-lib'), 'rev-parse', 'HEAD')).toBe(first);
    expect(await git(join(ws, 'shop-empty'), 'symbolic-ref', 'HEAD')).toBe(`refs/heads/${BRANCH}`);
    await expect(git(join(ws, 'shop-empty'), 'rev-parse', '--verify', 'HEAD')).rejects.toThrow();
    const events = res.stderr.split('\n').map(parseCloneLine);
    const warnings = events.filter((e) => e?.kind === 'warning').map((e) => (e as { text: string }).text);
    expect(warnings).toEqual([
      'shop-empty: the remote has no main branch yet (empty repo); the session starts on a new branch without history and the merge creates main',
      'shop-docs: reference branch main does not exist on the remote; shop-docs is empty in this session',
    ]);
    const docs = events.find((e) => e?.kind === 'repo' && e.repo.name === 'shop-docs');
    expect(docs).toMatchObject({ repo: { missing: true } });
  });

  it('keeps the repos of a resumed session', async () => {
    const gitconfig = await sessionConfig(['shop-code']);
    const plan: ClonePlan = { version: 1, branch: BRANCH, repos: [repo('shop-code', { role: 'workspace', dir: ws })] };
    expect((await cloneStep(plan, gitEnv(gitconfig))).code).toBe(0);
    await writeFile(join(ws, 'work.txt'), 'uncommitted work\n');
    const again = await cloneStep(plan, gitEnv(gitconfig, 'revoked-token'));
    expect(again.code).toBe(0);
    expect(again.stderr).toContain('vibem: clone: repo {"name":"shop-code","kept":true}');
    expect(await readFile(join(ws, 'work.txt'), 'utf8')).toBe('uncommitted work\n');
  });

  it('fails with the git error and a fix hint when the token is refused, and never writes the token anywhere', async () => {
    const gitconfig = await sessionConfig(['shop-code']);
    const res = await cloneStep(
      { version: 1, branch: BRANCH, repos: [repo('shop-code', { role: 'workspace', dir: ws })] },
      gitEnv(gitconfig, 'vgr_not-a-live-token'),
    );
    expect(res.code).toBe(CLONE_FAILED_EXIT);
    const failed = res.stderr
      .split('\n')
      .map(parseCloneLine)
      .find((e) => e?.kind === 'failed');
    expect(failed).toMatchObject({ kind: 'failed', repo: 'shop-code' });
    expect((failed as { hint: string }).hint).toContain("The run's git read token was refused");
    expect(res.stderr).not.toContain('vgr_not-a-live-token');

    // A good clone: the live token is in no file of the session and not in the step's output.
    await rm(ws, { recursive: true, force: true });
    await mkdir(ws);
    const ok = await cloneStep(
      { version: 1, branch: BRANCH, repos: [repo('shop-code', { role: 'workspace', dir: ws })] },
      gitEnv(gitconfig),
    );
    expect(ok.code).toBe(0);
    expect(ok.stderr).not.toContain(token);
    const files = await readdir(join(tmp, 'session'), { recursive: true });
    for (const f of files) {
      const p = join(tmp, 'session', f);
      const body = await readFile(p).catch(() => undefined);
      if (body) expect(body.includes(token), `${f} holds the token`).toBe(false);
    }
  });

  it('fails clearly on an unknown repo and on an unreadable plan', async () => {
    const gitconfig = await sessionConfig(['shop-code', 'nope']);
    const res = await cloneStep(
      { version: 1, branch: BRANCH, repos: [repo('nope', { role: 'workspace', dir: ws })] },
      gitEnv(gitconfig),
    );
    expect(res.code).toBe(CLONE_FAILED_EXIT);
    const failed = res.stderr
      .split('\n')
      .map(parseCloneLine)
      .find((e) => e?.kind === 'failed');
    expect((failed as { hint: string }).hint).toContain('The remote does not have this repo');
    await writeFile(join(meta, 'bad.json'), '{');
    const bad = await run(process.execPath, [SCRIPT, join(meta, 'bad.json')]).catch(
      (e: { code: number; stderr: string }) => e,
    );
    expect((bad as { code: number }).code).toBe(CLONE_FAILED_EXIT);
    expect((bad as { stderr: string }).stderr).toContain('unreadable clone plan');
  });
});

describe('clone step markers on the node (VM-951)', () => {
  it('parses every marker and ignores other lines', () => {
    expect(parseCloneLine('{"type":"result"}')).toBeUndefined();
    expect(parseCloneLine('vibem: clone: started 2 repo(s)')).toEqual({ kind: 'started', repos: 2 });
    expect(parseCloneLine('vibem: clone: repo {"name":"ws","base":"abc","ms":12}')).toEqual({
      kind: 'repo',
      repo: { name: 'ws', base: 'abc', ms: 12 },
    });
    expect(parseCloneLine('vibem: clone: ok 1500')).toEqual({ kind: 'ok', ms: 1500 });
    expect(parseCloneLine('vibem: clone: failed 30 {"repo":"ws","error":"boom","hint":"fix it"}')).toEqual({
      kind: 'failed',
      ms: 30,
      repo: 'ws',
      error: 'boom',
      hint: 'fix it',
    });
    expect(parseCloneLine('vibem: clone: repo {broken')).toBeUndefined();
  });

  it('reports the workspace step with duration and remembers a failure as the run reason', () => {
    const reports: { state: string; detail?: string; output?: string; ms?: number }[] = [];
    const t = new CloneStepTracker((state, extra) => reports.push({ state, ...extra }));
    expect(t.feed('vibem: clone: started 2 repo(s)')).toBe(true);
    expect(t.feed('vibem: clone: repo {"name":"workspace","base":"a","ms":2100}')).toBe(true);
    expect(t.feed('vibem: clone: repo {"name":"internal","kept":true}')).toBe(true);
    expect(t.feed('vibem: clone: warning docs: reference branch main does not exist')).toBe(true);
    expect(t.feed('vibem: clone: ok 2400')).toBe(true);
    expect(t.feed('{"type":"assistant"}')).toBe(false);
    expect(reports).toEqual([
      { state: 'started', detail: 'cloning 2 repo(s) in the container' },
      {
        state: 'warn',
        detail: 'cloned workspace (2.1 s); kept internal',
        ms: 2400,
        output: 'docs: reference branch main does not exist',
      },
    ]);
    expect(t.failure).toBeUndefined();
    const f = new CloneStepTracker((state, extra) => reports.push({ state, ...extra }));
    f.feed('vibem: clone: failed 800 {"repo":"workspace","error":"HTTP 403","hint":"check the token"}');
    expect(f.failure).toBe('clone failed (workspace): HTTP 403');
    expect(reports.at(-1)).toEqual({
      state: 'failed',
      detail: 'clone failed (workspace): HTTP 403',
      output: 'HTTP 403\ncheck the token',
      ms: 800,
    });
  });
});
