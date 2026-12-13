// vibem repo clone / repo fetch (task VM-804) with real git against the master's read proxy (GitReadProxy in front of
// the built-in provider's smart HTTP server): a run clones another repo of its project by name, fetches a branch pushed
// after it cloned, never writes the token anywhere, cannot push, and cannot read another project's repo; the global
// controller's token reads every project's repos.
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startReadProxyStand, type ReadProxyStand } from '../../master/test/read-proxy-stand.js';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';

const tmp = mkdtempSync(join(tmpdir(), 'vibem-repo-clone-e2e-'));
const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
const git = async (cwd: string, ...args: string[]) => {
  try {
    return { code: 0, out: (await promisify(execFile)('git', ['-C', cwd, ...args], { env: gitEnv })).stdout.trim() };
  } catch (err) {
    return { code: 1, out: String((err as { stderr?: string }).stderr ?? '') };
  }
};
let stand: ReadProxyStand;
let proxyUrl = '';
const RUN = '01RUNCLI000000000000000001';
const GLOBAL = '01RUNCLI0000000000000000GC';

beforeAll(async () => {
  stand = await startReadProxyStand(
    join(tmp, 'git'),
    {
      shop: { workspace: 'shop-ws', code: 'shop-code' },
      other: { workspace: 'other-ws' },
    },
    { [RUN]: 'shop', [GLOBAL]: 'shop' },
  );
  proxyUrl = stand.proxyUrl;
});

afterAll(async () => {
  await stand?.close();
  rmSync(tmp, { recursive: true, force: true });
});

const sessionEnv = (token: string, extra: Record<string, string> = {}) => ({
  VIBEM_GIT_PROXY_URL: proxyUrl,
  VIBEM_GIT_READ_TOKEN: token,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  ...extra,
});

describe('vibem repo clone / fetch (VM-804)', () => {
  it("clones a repo of the run's project, fetches a branch pushed later; the token is never stored; push is dead", async () => {
    const { token } = stand.proxy.issue(RUN);
    const dir = join(tmp, 'code');
    const io = fakeIO({ env: sessionEnv(token) });
    const code = await main(['repo', 'clone', '-p', 'shop', 'code', dir], io);
    expect(code, io.stderr.join('\n')).toBe(0);
    expect(io.stdout.join('\n')).toContain('cloned shop/code');
    expect((await git(dir, 'log', '--format=%s')).out).toBe('seed');
    const config = readFileSync(join(dir, '.git', 'config'), 'utf8');
    expect(config).not.toContain(token);
    expect(config).toContain('vibem-push-denied://');
    expect(io.stdout.join('\n') + io.stderr.join('\n')).not.toContain(token);
    // Another run pushes a branch after this clone: vibem repo fetch (and plain git fetch with the env) get it.
    await stand.seeder.seedFiles({
      repo: 'shop-code',
      branch: 'vibem/run-later',
      files: [{ path: 'b.txt', content: 'b\n' }],
      message: 'later',
    });
    const fio = fakeIO({ env: sessionEnv(token) });
    expect(await main(['repo', 'fetch', '--dir', dir], fio), fio.stderr.join('\n')).toBe(0);
    expect((await git(dir, 'log', '-1', '--format=%s', 'origin/vibem/run-later')).out).toBe('later');
    // Pushing goes nowhere (runs never push; their node pushes the run branch of the session repos).
    const push = await git(dir, 'push', 'origin', 'HEAD:refs/heads/x');
    expect(push.code).not.toBe(0);
    // Without the token in the env the stored config cannot fetch: nothing secret was persisted.
    expect((await git(dir, 'fetch', 'origin')).code).not.toBe(0);
  });

  it("refuses another project's repo for a project run, with a clear message; the global controller reads it", async () => {
    const { token } = stand.proxy.issue(RUN);
    const io = fakeIO({ env: sessionEnv(token) });
    expect(await main(['repo', 'clone', '-p', 'other', 'workspace', join(tmp, 'denied')], io)).not.toBe(0);
    expect(io.stderr.join('\n')).toMatch(/not found, or this session may not read it/);
    const global = stand.proxy.issue(GLOBAL, 'all');
    const gio = fakeIO({ env: sessionEnv(global.token) });
    const dir = join(tmp, 'other');
    expect(
      await main(['repo', 'clone', '-p', 'other', 'workspace', dir, '--depth', '1'], gio),
      gio.stderr.join('\n'),
    ).toBe(0);
    expect((await git(dir, 'log', '--format=%s')).out).toBe('seed');
  });

  it('falls back to VIBEM_API + /git-proxy (an older node) and says when the session has no read token', async () => {
    const { token } = stand.proxy.issue(RUN);
    const api = proxyUrl.replace(/\/git-proxy$/, '');
    const io = fakeIO({
      env: { VIBEM_API: api, VIBEM_GIT_READ_TOKEN: token, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    });
    expect(
      await main(['repo', 'clone', '-p', 'shop', 'workspace', join(tmp, 'ws-api')], io),
      io.stderr.join('\n'),
    ).toBe(0);
    const none = fakeIO({ env: { VIBEM_API: api } });
    expect(await main(['repo', 'clone', '-p', 'shop', 'workspace', join(tmp, 'ws-none')], none)).not.toBe(0);
    expect(none.stderr.join('\n')).toMatch(/no git read token/);
  });
});

describe('vibem repo heads / repo cat (VM-1769)', () => {
  const text = (io: ReturnType<typeof fakeIO>) => Buffer.concat(io.stdoutBytes).toString('utf8');

  it('lists branch heads and reads files at a branch, tag, commit and older commit without a clone', async () => {
    const { token } = stand.proxy.issue(RUN);
    const env = sessionEnv(token, { VIBEM_REPO_CACHE: join(tmp, 'cache') });
    await stand.seeder.seedFiles({
      repo: 'shop-ws',
      branch: 'develop',
      files: [{ path: 'docs/a.md', content: 'one\n' }],
      message: 'one',
    });
    const first = (await git(stand.seeder.repoDir('shop-ws'), 'rev-parse', 'develop')).out;
    await stand.seeder.seedFiles({
      repo: 'shop-ws',
      branch: 'develop',
      files: [{ path: 'docs/a.md', content: 'two\n' }],
      message: 'two',
    });
    const second = (await git(stand.seeder.repoDir('shop-ws'), 'rev-parse', 'develop')).out;
    await git(stand.seeder.repoDir('shop-ws'), 'tag', 'v1.0.0', first);

    const heads = fakeIO({ env });
    expect(await main(['repo', 'heads', '-p', 'shop', 'workspace'], heads), heads.stderr.join('\n')).toBe(0);
    expect(heads.stdout).toContain(`${second}  develop`);
    expect(heads.stdout.some((l) => l.endsWith('  main'))).toBe(true);
    const filtered = fakeIO({ env });
    expect(await main(['repo', 'heads', '-p', 'shop', 'workspace', 'dev*', '--tags', '--json'], filtered)).toBe(0);
    expect(JSON.parse(filtered.stdout.join('\n')).items).toEqual([{ name: 'develop', kind: 'branch', sha: second }]);
    const tags = fakeIO({ env });
    expect(await main(['repo', 'heads', '-p', 'shop', 'workspace', 'v1', '--tags'], tags)).toBe(0);
    expect(tags.stdout).toEqual([`${first}  tag v1.0.0`]);

    const cat = async (...args: string[]) => {
      const io = fakeIO({ env });
      const code = await main(['repo', 'cat', '-p', 'shop', 'workspace', ...args], io);
      return { code, out: text(io), lines: io.stdout, err: io.stderr.join('\n') };
    };
    expect(await cat('develop:docs/a.md')).toMatchObject({ code: 0, out: 'two\n' });
    expect(await cat('develop~1:docs/a.md')).toMatchObject({ code: 0, out: 'one\n' });
    expect(await cat('v1.0.0:docs/a.md')).toMatchObject({ code: 0, out: 'one\n' });
    expect(await cat('docs/a.md', '--ref', first.slice(0, 10), '--no-fetch')).toMatchObject({ code: 0, out: 'one\n' });
    expect(await cat('main:README.md')).toMatchObject({ code: 0, out: '# shop-ws\n' });
    expect(await cat('develop:')).toMatchObject({ code: 0, lines: ['docs/'] });
    expect(await cat('develop:docs')).toMatchObject({ code: 0, lines: ['a.md'] });
    const json = await cat('develop:docs/a.md', '--json');
    expect(JSON.parse(json.lines.join('\n'))).toMatchObject({ commit: second, type: 'blob', content: 'two\n' });
    const missing = await cat('develop:nope.txt');
    expect(missing.code).toBe(1);
    expect(missing.err).toMatch(/no nope\.txt at develop/);
    const noRef = await cat('nobranch:README.md');
    expect(noRef.err).toMatch(/no branch, tag or commit nobranch/);
    // A branch pushed after the first read: the next read fetches it.
    await stand.seeder.seedFiles({
      repo: 'shop-ws',
      branch: 'feat/x',
      files: [{ path: 'x.txt', content: 'x' }],
      message: 'x',
    });
    expect(await cat('feat/x:x.txt')).toMatchObject({ code: 0, out: 'x' });
    // The token is never stored in the cached copy.
    expect(readFileSync(join(tmp, 'cache', 'shop', 'workspace.git', 'config'), 'utf8')).not.toContain(token);
  });

  it("refuses another project's repo for a project run", async () => {
    const { token } = stand.proxy.issue(RUN);
    const io = fakeIO({ env: sessionEnv(token, { VIBEM_REPO_CACHE: join(tmp, 'cache2') }) });
    expect(await main(['repo', 'heads', '-p', 'other', 'workspace'], io)).not.toBe(0);
    expect(io.stderr.join('\n')).toMatch(/not found, or this session may not read it/);
  });
});
