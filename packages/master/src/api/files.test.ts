// Staleness hint of the file browser's ref mode (task 325): the master adds the remote's branch head to tree answers.
import type { FilesTree, Repo } from '@vibem/shared';
import { describe, expect, it, vi } from 'vitest';
import { browseFiles, RemoteHeadCache } from './files.js';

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
    const heads = new RemoteHeadCache({ lsRemote, gitCredential, now: () => now });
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
