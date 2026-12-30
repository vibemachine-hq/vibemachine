// Staleness hint of the file browser's ref mode (task 325): the master adds the remote's branch head to tree answers.
import type { FilesTree, Repo } from '@vibem/shared';
import { describe, expect, it, vi } from 'vitest';
import { attachmentHeader, browseFiles, downloadFile, RemoteHeadCache } from './files.js';

const repo = {
  id: 'R1',
  project_id: 'P1',
  name: 'workspace',
  role: 'workspace',
  path: '.',
  remote: 'http://127.0.0.1:3100/git/shop-workspace.git',
  default_branch: 'main',
  merge_to: 'main',
  credential: null,
  provider_access: true,
} as unknown as Repo;
const tree: FilesTree = { commit: 'a'.repeat(40), entries: [], truncated: false };

function fakes() {
  const files = vi.fn(async () => tree);
  const repos = {
    projects: { resolve: () => ({ id: 'P1', slug: 'shop' }) },
    repos: { list: () => [repo] },
    runs: { list: () => [] },
    nodes: { list: () => [{ id: 'N1' }] },
  };
  return { repos: repos as never, nodes: { files, protocolOf: () => 99 } as never, files };
}

describe('file browser remote head (task 325)', () => {
  it('adds the remote branch head to ref-mode trees, cached for a minute, with the hosted identity', async () => {
    const lsRemote = vi.fn(async () => ({ main: 'b'.repeat(40), dev: 'c'.repeat(40) }));
    const gitCredential = vi.fn(async () => ({ username: 'vibem', password: 'tok' }));
    let now = 1_000_000;
    const heads = new RemoteHeadCache({
      lsRemote,
      gitFor: { forProject: () => ({ gitCredential }) as never },
      now: () => now,
    });
    const f = fakes();
    const out = (await browseFiles(f.repos, f.nodes, 'shop', 'tree', {}, heads)) as FilesTree;
    expect(out.remote_head).toMatchObject({ branch: 'main', sha: 'b'.repeat(40) });
    expect(lsRemote).toHaveBeenCalledWith(repo.remote, { username: 'vibem', password: 'tok' });
    await browseFiles(f.repos, f.nodes, 'shop', 'tree', { ref: 'dev' }, heads);
    expect(lsRemote).toHaveBeenCalledTimes(1); // cached
    now += 61_000;
    await browseFiles(f.repos, f.nodes, 'shop', 'tree', { ref: 'origin/dev' }, heads);
    expect(lsRemote).toHaveBeenCalledTimes(2);
  });

  it('skips shas, other ops, ssh remotes and failing remotes', async () => {
    const lsRemote = vi.fn(async () => {
      throw new Error('unreachable');
    });
    const heads = new RemoteHeadCache({ lsRemote });
    const f = fakes();
    const bySha = (await browseFiles(f.repos, f.nodes, 'shop', 'tree', { ref: 'abcdef1' }, heads)) as FilesTree;
    expect(bySha.remote_head).toBeUndefined();
    expect(lsRemote).not.toHaveBeenCalled();
    const failed = (await browseFiles(f.repos, f.nodes, 'shop', 'tree', {}, heads)) as FilesTree;
    expect(failed.remote_head).toBeUndefined();
    expect(await heads.head({ ...repo, remote: 'git@h:o/r.git' } as Repo, 'main')).toBeUndefined();
  });

  it('uses the repo credential from the vault for generic remotes', async () => {
    const lsRemote = vi.fn(async () => ({ main: 'd'.repeat(40) }));
    const vault = { get: () => ({}), reveal: () => 'bot:secret-pass' };
    const heads = new RemoteHeadCache({ lsRemote, vault });
    await heads.head({ ...repo, id: 'R2', remote: 'https://gitlab.com/o/r.git', credential: 'GL' } as Repo, 'main');
    expect(lsRemote).toHaveBeenCalledWith('https://gitlab.com/o/r.git', { username: 'bot', password: 'secret-pass' });
  });
});

describe('file browser default repo (VM-694)', () => {
  it('falls back to the first repo when the project has no workspace repo', async () => {
    const code = { ...repo, id: 'R2', name: 'storefront', role: 'code', path: 'storefront' } as unknown as Repo;
    const f = fakes();
    (f.repos as unknown as { repos: { list: () => Repo[] } }).repos.list = () => [code];
    await browseFiles(f.repos, f.nodes, 'shop', 'tree', {});
    expect(f.files).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ repo: { name: 'storefront', path: 'storefront' } }),
    );
    (f.repos as unknown as { repos: { list: () => Repo[] } }).repos.list = () => [];
    await expect(browseFiles(f.repos, f.nodes, 'shop', 'tree', {})).rejects.toThrow('the project has no repos');
  });
});

describe('file download (VM-692)', () => {
  const answer = (over: Record<string, unknown>) => {
    const f = fakes();
    f.files.mockImplementation((async () => ({
      path: 'assets/big.bin',
      size: 5,
      mime: 'application/octet-stream',
      encoding: null,
      content: null,
      too_large: false,
      hint: null,
      ...over,
    })) as never);
    return f;
  };

  it('asks the node for a download read and decodes base64 and utf8 answers', async () => {
    const f = answer({ encoding: 'base64', content: Buffer.from([1, 2, 255]).toString('base64') });
    const out = await downloadFile(f.repos, f.nodes, 'shop', { path: 'assets/big.bin' });
    expect(out).toMatchObject({ name: 'big.bin', mime: 'application/octet-stream' });
    expect(out.bytes).toEqual(Buffer.from([1, 2, 255]));
    expect(f.files).toHaveBeenCalledWith('N1', expect.objectContaining({ op: 'read', download: true }));
    // A node before VM-692 answers a normal read: text still downloads.
    const old = answer({ path: 'a.txt', encoding: 'utf8', content: 'héllo' });
    expect((await downloadFile(old.repos, old.nodes, 'shop', { path: 'a.txt' })).bytes.toString()).toBe('héllo');
  });

  it('409 when an old node sends no bytes, 413 above the download limit', async () => {
    const old = answer({});
    await expect(downloadFile(old.repos, old.nodes, 'shop', { path: 'assets/big.bin' })).rejects.toMatchObject({
      statusCode: 409,
    });
    const huge = answer({ size: 40 * 1024 * 1024, too_large: true, hint: 'clone the repo to get it.' });
    await expect(downloadFile(huge.repos, huge.nodes, 'shop', { path: 'assets/big.bin' })).rejects.toMatchObject({
      statusCode: 413,
      message: 'clone the repo to get it.',
    });
  });

  it('names the attachment safely, with the UTF-8 name too', () => {
    expect(attachmentHeader('a"b.bin')).toBe(`attachment; filename="a_b.bin"; filename*=UTF-8''a%22b.bin`);
    expect(attachmentHeader('шрифт.woff2')).toBe(
      `attachment; filename="_____.woff2"; filename*=UTF-8''%D1%88%D1%80%D0%B8%D1%84%D1%82.woff2`,
    );
  });
});
