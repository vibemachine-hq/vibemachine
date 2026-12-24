// Git LFS of the built-in git server (VM-2901): real git and git-lfs against it, directly and through the runs' proxy;
// the store's checks; archives and backups carry the contents. Tests that need git-lfs are skipped without it.
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import type { Repo } from '@vibem/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listenOnTestPort } from '../../test/ports.js';
import { RepoHistory } from '../projects/history.js';
import { BuiltinGitProvider } from './builtin.js';
import { registerGitHttp } from './http.js';
import { LfsStore } from './lfs-store.js';
import { GitReadProxy, projectReadProxyUpstream, registerGitReadProxy } from './read-proxy.js';

const run = promisify(execFile);
const hasLfs = spawnSync('git-lfs', ['version']).status === 0;
const OWNER = 'vbm_owner'; // secret-scan: allow (fake)
const RUN = '01RUN0000000000000000000001';
const BRANCH = `vibem/run-${RUN}`;
const oidOf = (text: string) => createHash('sha256').update(text).digest('hex');
const basic = (password: string) => `Basic ${Buffer.from(`x:${password}`).toString('base64')}`;

let tmp: string;
let app: FastifyInstance;
let base: string;
let provider: BuiltinGitProvider;
let proxy: GitReadProxy;
let read: string;
let write: string;

const git = async (cwd: string, ...args: string[]) => {
  const env = {
    ...process.env,
    HOME: tmp,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(tmp, 'gitconfig'),
    GIT_TERMINAL_PROMPT: '0',
  };
  return run('git', ['-C', cwd, ...args], { env }).then(
    ({ stdout, stderr }) => ({ code: 0, out: `${stdout}${stderr}` }),
    (e: { code?: number; stdout?: string; stderr?: string }) => ({ code: e.code ?? 1, out: `${e.stdout}${e.stderr}` }),
  );
};
const ok = async (cwd: string, ...args: string[]) => {
  const res = await git(cwd, ...args);
  expect(res, args.join(' ')).toMatchObject({ code: 0 });
  return res.out;
};
const store = (repo = 'shop') => new LfsStore(provider.repoDir(repo));

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-lfs-store-'));
  await writeFile(
    join(tmp, 'gitconfig'),
    '[user]\n\tname = t\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n' +
      (hasLfs
        ? '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\tprocess = git-lfs filter-process\n\trequired = true\n'
        : ''),
  );
  app = Fastify({ bodyLimit: 1 << 20 });
  proxy = new GitReadProxy();
  let port = 0;
  provider = new BuiltinGitProvider({
    root: join(tmp, 'git'),
    get baseUrl() {
      return `http://127.0.0.1:${port}`;
    },
  });
  registerGitHttp(app, provider, (secret) => (secret === OWNER ? { kind: 'owner' } : undefined));
  registerGitReadProxy(
    app,
    proxy,
    projectReadProxyUpstream(
      {
        runs: { get: () => ({ project_id: 'p' }) },
        projects: { get: () => ({ id: 'p', slug: 'shop' }), getBySlug: () => undefined },
        repos: {
          list: () => [{ name: 'shop', remote: provider.cloneUrl('shop'), credential: null, provider_access: true }],
        },
      },
      () => provider,
    ),
    () => true,
    undefined,
    { mayPush: () => true, limits: () => ({ maxBlobBytes: 1 << 20, maxBytes: 8 << 20 }), onPush: () => undefined },
  );
  port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
  base = `http://127.0.0.1:${port}`;
  for (const name of ['shop', 'other']) await provider.createRepo({ name, autoInit: true });
  const issue = async (access: 'read' | 'write') =>
    (await provider.issueScopedToken({ principal: 'p', tokenName: access, repos: [{ name: 'shop', access }] })).token;
  read = await issue('read');
  write = await issue('write');
});
afterAll(async () => {
  app.server.closeAllConnections();
  await app.close();
  await rm(tmp, { recursive: true, force: true });
});

const lfs = (path: string, token: string | null, init: RequestInit = {}, repo = 'shop') =>
  fetch(`${base}/git/${repo}.git/info/lfs/objects/${path}`, {
    ...init,
    headers: { ...(token ? { authorization: basic(token) } : {}), ...(init.headers as Record<string, string>) },
  });
const batch = (operation: string, objects: unknown, token: string | null, repo?: string) =>
  lfs('batch', token, { method: 'POST', body: JSON.stringify({ operation, transfers: ['basic'], objects }) }, repo);

describe('Git LFS on the built-in git server', () => {
  it('uploads, tells what it has, and downloads whole and in ranges', async () => {
    const text = 'the contents of a large file';
    const o = { oid: oidOf(text), size: text.length };
    const before = (await (await batch('download', [o], read)).json()) as { objects: { error?: { code: number } }[] };
    expect(before.objects[0]!.error?.code).toBe(404);

    const asked = (await (await batch('upload', [o], write)).json()) as {
      objects: { actions: { upload: { href: string; header: Record<string, string> } } }[];
    };
    const { href, header } = asked.objects[0]!.actions.upload;
    expect((await fetch(href, { method: 'PUT', headers: header, body: text })).status).toBe(200);
    expect(existsSync(join(provider.repoDir('shop'), 'lfs/objects', o.oid.slice(0, 2), o.oid.slice(2, 4), o.oid))).toBe(
      true,
    );

    // There already: nothing to upload.
    expect(((await (await batch('upload', [o], write)).json()) as { objects: unknown[] }).objects).toEqual([o]);
    const path = `${o.oid}/${o.size}`;
    const whole = await lfs(path, read);
    expect(whole.headers.get('content-length')).toBe(String(o.size));
    expect(await whole.text()).toBe(text);
    const part = await lfs(path, read, { headers: { range: `bytes=4-${o.size - 1}` } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe(`bytes 4-${o.size - 1}/${o.size}`);
    expect(await part.text()).toBe(text.slice(4));
    expect((await lfs(path, read, { headers: { range: 'bytes=99-' } })).status).toBe(416);
  });

  it('stores nothing that is not the file named, and the client hears why', async () => {
    const text = 'x'.repeat(300_000);
    const stored = await store().list();
    const put = (oid: string, size: number, body: RequestInit['body']) =>
      lfs(`${oid}/${size}`, write, { method: 'PUT', body, duplex: 'half' } as RequestInit);
    const chunked = () => Readable.toWeb(Readable.from([Buffer.from(text), Buffer.from(text)])) as ReadableStream;
    for (const [res, message] of [
      [await put(oidOf('other'), text.length, text), 'the file is not the one its SHA-256 names'],
      [await put(oidOf(text), 5, text), 'the size differs from the one named'],
      // Without a length: found while it arrives.
      [await put(oidOf(text), text.length, chunked()), 'the file is larger than the size named'],
      [await put(oidOf(text), 9e8, chunked()), 'the file is smaller than the size named'],
    ] as const) {
      expect(res.status).toBe(422);
      expect(await res.json()).toEqual({ message });
    }
    expect(await store().list()).toEqual(stored);
    expect(await readdir(join(provider.repoDir('shop'), 'lfs/incoming'))).toEqual([]);
    expect((await batch('upload', [{ oid: '../../config', size: 1 }], write)).status).toBe(422);
    expect((await batch('delete', [], write)).status).toBe(422);
    expect((await batch('download', null, write)).status).toBe(422);
  });

  it('asks for the rights of a fetch and of a push', async () => {
    const o = { oid: oidOf('secret'), size: 6 };
    const none = await batch('download', [o], null);
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toContain('Basic');
    expect((await batch('download', [o], 'wrong')).status).toBe(401);
    expect((await batch('upload', [o], read)).status).toBe(404);
    expect((await lfs(`${o.oid}/6`, read, { method: 'PUT', body: 'secret' })).status).toBe(404);
    expect((await batch('download', [o], write, 'other')).status).toBe(404);
    expect((await batch('download', [o], OWNER, 'missing')).status).toBe(404);
    expect((await batch('download', [o], OWNER, 'other')).status).toBe(200);
    expect(await store().size(o.oid)).toBeUndefined();
  });

  it('a removed repo takes its files along and a late upload does not bring it back', async () => {
    await provider.createRepo({ name: 'gone' });
    const s = store('gone');
    const put = () => s.put({ oid: oidOf('a'), size: 1 }, Readable.from([Buffer.from('a')]));
    await put();
    expect(await s.list()).toHaveLength(1);
    await provider.deleteRepo('gone');
    await expect(put()).rejects.toThrow('repository not found');
    expect(provider.hasRepo('gone')).toBe(false);
  });

  it('removes what a stopped master left of an upload a day ago', async () => {
    const incoming = join(provider.repoDir('other'), 'lfs/incoming');
    await mkdir(incoming, { recursive: true });
    await writeFile(join(incoming, 'old'), 'x');
    await writeFile(join(incoming, 'new'), 'x');
    const old = new Date(Date.now() - 25 * 3_600_000);
    await utimes(join(incoming, 'old'), old, old);
    await store('other').put({ oid: oidOf('b'), size: 1 }, Readable.from([Buffer.from('b')]));
    expect(await readdir(incoming)).toEqual(['new']);
  });

  it.skipIf(!hasLfs)('a run pushes an LFS file with git-lfs through the proxy; a clone gets its contents', async () => {
    const { username, token } = proxy.issue(RUN, 'project', { branch: BRANCH });
    const dir = join(tmp, 'session');
    await ok(tmp, 'clone', '-q', `${base.replace('://', `://${username}:${token}@`)}/git-proxy/shop.git`, dir);
    await ok(dir, 'checkout', '-q', '-B', BRANCH);
    const contents = 'model weights '.repeat(5000);
    await writeFile(join(dir, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
    await writeFile(join(dir, 'model.bin'), contents);
    await ok(dir, 'add', '.');
    await ok(dir, 'commit', '-q', '-m', 'model');
    // Without git-lfs's hook only the pointer would arrive: refused by name (VM-2888). With it the contents go first.
    const early = await git(dir, 'push', '--no-verify', 'origin', `HEAD:${BRANCH}`);
    expect(early.code).not.toBe(0);
    expect(early.out).toContain('model.bin');
    await ok(dir, 'push', '-q', 'origin', `HEAD:${BRANCH}`);

    const clone = join(tmp, 'clone');
    await ok(tmp, 'clone', '-q', '-b', BRANCH, `${base.replace('://', `://x:${read}@`)}/git/shop.git`, clone);
    expect(await readFile(join(clone, 'model.bin'), 'utf8')).toBe(contents);
  });

  it('project archives carry the contents to another built-in git', async () => {
    const data = Buffer.from([0, 255, 1, 254]);
    const oid = createHash('sha256').update(data).digest('hex');
    await store('other').put({ oid, size: data.length }, Readable.from([data]));
    const repo = { name: 'code', project_id: 'p', remote: provider.cloneUrl('other'), credential: null } as Repo;
    const history = (maxBytes?: number) =>
      new RepoHistory({ gitFor: { forProject: () => provider }, ...(maxBytes ? { maxBytes } : {}) });
    const [bundle] = await history().bundles([{ ...repo, provider_access: true }]);
    expect(bundle!.lfs).toContainEqual({ oid, data: data.toString('base64') });
    await history().verify(bundle!);
    const damaged = { ...bundle!, lfs: [{ oid, data: 'AAAA' }] };
    await expect(history().verify(damaged)).rejects.toThrow(`a Git LFS file of repo code is damaged: ${oid}`);
    // They count against the archive's cap.
    await expect(history(bundle!.bytes + 1).bundles([{ ...repo, provider_access: true }])).rejects.toThrow(
      'MB (at code)',
    );

    await provider.createRepo({ name: 'imported' });
    await history().push(bundle!, provider.cloneUrl('imported'), provider);
    expect(await store('imported').readAll(oid)).toEqual(data);
    expect(await store('imported').list()).toEqual(await store('other').list());
  });
});
