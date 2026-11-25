// Integration test of the Gitea git provider (task 14) against a throwaway Gitea container started by
// `scripts/gitea-it.sh` (vibem-test-gitea). Skipped unless VIBEM_IT_GITEA_URL is set — never runs against the
// owner's Gitea (CLAUDE.md rule 6).
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import { GiteaProvider } from '../src/git/index.js';

const run = promisify(execFile);
const url = process.env.VIBEM_IT_GITEA_URL;
const token = process.env.VIBEM_IT_GITEA_TOKEN;
const owner = process.env.VIBEM_IT_GITEA_OWNER ?? 'vibem-it';
const baseUrl = url ?? 'http://127.0.0.1:1';

describe.skipIf(!url || !token)('GiteaProvider against a real Gitea (task 14)', () => {
  const git = new GiteaProvider({ url: baseUrl, owner, token: () => token });
  const tmp: string[] = [];

  afterAll(async () => {
    for (const d of tmp) await rm(d, { recursive: true, force: true });
  });

  async function api(path: string, auth: string): Promise<number> {
    const res = await fetch(`${url}/api/v1${path}`, { headers: { authorization: auth } });
    return res.status;
  }

  async function push(repo: string, user: string, secret: string): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), 'vibem-gitea-it-'));
    tmp.push(dir);
    const remote = new URL(`${url}/${owner}/${repo}.git`);
    remote.username = user;
    remote.password = secret;
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    const g = (...args: string[]) => run('git', args, { cwd: dir, env });
    await g('init', '-q', '-b', 'main');
    await writeFile(join(dir, 'README.md'), '# it\n');
    await g('add', '.');
    await g('-c', 'user.name=it', '-c', 'user.email=it@vibemachine.invalid', 'commit', '-qm', 'init');
    await g('push', '-q', remote.toString(), 'main');
  }

  it('reports health', async () => {
    const status = await git.check();
    expect(status).toMatchObject({ kind: 'gitea', ok: true, owner });
    expect(status.version).toMatch(/^\d+\.\d+/);
  });

  it('creates, finds and deletes repos; duplicate names conflict', async () => {
    const repo = await git.createRepo({ name: 'it-proj-workspace', description: 'IT workspace' });
    expect(repo).toMatchObject({ owner, name: 'it-proj-workspace', private: true, empty: true });
    expect(repo.cloneUrl).toContain(`/${owner}/it-proj-workspace.git`);
    await expect(git.createRepo({ name: 'it-proj-workspace' })).rejects.toMatchObject({ code: 'exists' });
    expect((await git.getRepo('it-proj-workspace'))?.fullName).toBe(`${owner}/it-proj-workspace`);
    expect(await git.deleteRepo('it-proj-workspace')).toBe(true);
    expect(await git.getRepo('it-proj-workspace')).toBeNull();
    expect(await git.deleteRepo('it-proj-workspace')).toBe(false);
  });

  it('issues a token scoped to the project repos only, rotates and revokes it', async () => {
    await git.createRepo({ name: 'it-a-code' });
    await git.createRepo({ name: 'it-a-ref' });
    await git.createRepo({ name: 'it-b-code' });
    const t1 = await git.issueScopedToken({
      principal: 'it-a',
      tokenName: 'runs',
      repos: [
        { name: 'it-a-code', access: 'write' },
        { name: 'it-a-ref', access: 'read' },
      ],
    });
    expect(t1.username).toBe('vibem-it-a');
    const auth = `token ${t1.token}`;
    expect(await api(`/repos/${owner}/it-a-code`, auth)).toBe(200);
    expect(await api(`/repos/${owner}/it-a-ref`, auth)).toBe(200);
    expect(await api(`/repos/${owner}/it-b-code`, auth)).toBe(404);
    // Write access works over git; read-only access cannot push.
    await push('it-a-code', t1.username, t1.token);
    await expect(push('it-a-ref', t1.username, t1.token)).rejects.toThrow();
    await expect(push('it-b-code', t1.username, t1.token)).rejects.toThrow();

    // Re-issuing replaces the token of the same name and drops repos no longer listed.
    const t2 = await git.issueScopedToken({
      principal: 'it-a',
      tokenName: 'runs',
      repos: [{ name: 'it-a-code', access: 'write' }],
    });
    expect(t2.token).not.toBe(t1.token);
    expect(await api(`/repos/${owner}/it-a-code`, auth)).toBe(401);
    expect(await api(`/repos/${owner}/it-a-code`, `token ${t2.token}`)).toBe(200);
    expect(await api(`/repos/${owner}/it-a-ref`, `token ${t2.token}`)).toBe(404);

    expect(await git.revokePrincipal('it-a')).toBe(true);
    expect(await api(`/repos/${owner}/it-a-code`, `token ${t2.token}`)).toBe(401);
    expect(await git.revokePrincipal('it-a')).toBe(false);
    for (const r of ['it-a-code', 'it-a-ref', 'it-b-code']) await git.deleteRepo(r);
  });

  it('rejects a wrong admin token', async () => {
    const bad = new GiteaProvider({ url: baseUrl, owner, token: () => 'not-a-token' });
    await expect(bad.getRepo('x')).rejects.toMatchObject({ code: 'unauthorized' });
  });
});
