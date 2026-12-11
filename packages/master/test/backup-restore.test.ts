// Backups and restore (task VM-6): a real master (database file, vault key, built-in git) is backed up through the
// API, restored with `vibem-master restore` into a fresh data dir, and the restored master serves the same state —
// projects, tasks, secrets (same vault key), API tokens and the built-in repos with the same refs.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runAdmin } from '../src/admin.js';
import { TokenService } from '../src/auth/tokens.js';
import { loadEnv } from '../src/env.js';
import { Redactor } from '../src/redact.js';
import { loadMasterKey } from '../src/secrets/key.js';
import { SecretVault } from '../src/secrets/vault.js';
import { startMaster, type RunningMaster } from '../src/server.js';
import { listenOnTestPort } from './ports.js';

const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
const agit = (cwd: string, ...args: string[]) =>
  new Promise<{ ok: boolean; out: string }>((resolve) => {
    execFile('git', ['-C', cwd, ...args], { env: gitEnv, timeout: 30_000 }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: `${stdout}${stderr}` }),
    );
  });

let tmp: string;
const masters: RunningMaster[] = [];
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-backup-it-'));
});
afterEach(async () => {
  for (const m of masters.splice(0)) await m.close().catch(() => undefined);
  await rm(tmp, { recursive: true, force: true });
});

async function start(dataDir: string): Promise<{ master: RunningMaster; port: number; vars: Record<string, string> }> {
  // Another vitest worker may take a probed port before the master binds it (EADDRINUSE, task VM-716): retried on the
  // next free one (a failed start releases its locks and database).
  let master: RunningMaster | undefined;
  let vars: Record<string, string> = {};
  const port = await listenOnTestPort(async (p) => {
    vars = {
      VIBEM_ROLE: 'master',
      VIBEM_HOST: '127.0.0.1',
      VIBEM_PORT: String(p),
      VIBEM_DATA_DIR: dataDir,
      VIBEM_LOG_LEVEL: 'silent',
      VIBEM_GIT_BASE_URL: `http://127.0.0.1:${p}`,
    };
    master = await startMaster(loadEnv(vars), undefined, { VIBEM_MASTER_LOCK_WAIT_MS: '0' });
  });
  masters.push(master!);
  return { master: master!, port, vars };
}

function client(port: number, token: string) {
  return async <T = Record<string, unknown>>(
    method: string,
    path: string,
    body?: object,
    headers?: Record<string, string>,
  ): Promise<T> => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text}`);
    return (text ? JSON.parse(text) : {}) as T;
  };
}

function io(env: Record<string, string>) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: { readStdin: async () => '', out: (l: string) => out.push(l), err: (l: string) => err.push(l), env },
  };
}

describe('backup and restore (task VM-6)', () => {
  it('a restore into a fresh data dir reproduces the state, including built-in git repos with the same refs', async () => {
    const dataA = join(tmp, 'a');
    const a = await start(dataA);
    const owner = new TokenService({ repos: a.master.db.repos }).create({ scope: 'owner', name: 'it' }).secret;
    const call = client(a.port, owner);

    const project = await call<{ id: string; slug: string }>('POST', '/projects', { name: 'Alpha' });
    await call('POST', `/projects/${project.id}/tasks`, { title: 'Survives the restore' });
    await call('POST', '/secrets', { name: 'API_KEY', value: 'restore-me-123' });
    // A commit on a branch of the built-in workspace repo.
    const remote = (port: number) => `http://x:${owner}@127.0.0.1:${port}/git/alpha-workspace.git`;
    const work = join(tmp, 'work');
    expect((await agit(tmp, 'clone', '--quiet', remote(a.port), work)).out).toBe('');
    await agit(work, 'checkout', '-q', '-b', 'feature');
    await agit(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'kept');
    expect((await agit(work, 'push', '-q', 'origin', 'feature')).ok).toBe(true);
    const refsA = (await agit(tmp, 'ls-remote', remote(a.port))).out;
    expect(refsA).toMatch(/refs\/heads\/feature/);

    // Back up through the API (a job) and list it.
    const accepted = await call<{ job_id: string }>('POST', '/backup', {});
    let job: { status: string; result: Record<string, unknown> | null; error: string | null } | undefined;
    for (let i = 0; i < 200; i++) {
      const current = await call<NonNullable<typeof job>>('GET', `/jobs/${accepted.job_id}`);
      job = current;
      if (current.status === 'succeeded' || current.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(job, JSON.stringify(job)).toMatchObject({ status: 'succeeded' });
    const list = await call<{
      dir: string;
      items: { name: string; path: string; parts: string[]; vault_key: string; sensitive: boolean }[];
    }>('GET', '/backups');
    expect(list.dir).toBe(join(dataA, 'backups'));
    expect(list.items).toHaveLength(1);
    const backup = list.items[0]!;
    expect(backup.vault_key).toBe('included');
    expect(backup.parts).toEqual(expect.arrayContaining(['database', 'vault_key', 'tls', 'git']));
    expect(backup.sensitive).toBe(true);
    expect(job?.result).toMatchObject({ name: backup.name, path: backup.path });

    // Changes after the backup are not in it.
    await call('POST', `/projects/${project.id}/tasks`, { title: 'After the backup' });
    await a.master.close();
    masters.length = 0;

    // Restore into a fresh data dir.
    const dataB = join(tmp, 'b');
    const envB = { VIBEM_DATA_DIR: dataB, VIBEM_LOG_LEVEL: 'silent' };
    const first = io(envB);
    expect(await runAdmin(['restore', backup.path], first.io), first.err.join('\n')).toBe(0);
    expect(first.out.join('\n')).toMatch(/restored vibem-backup-/);
    // A second restore refuses a data dir with state, --force moves it aside.
    const again = io(envB);
    expect(await runAdmin(['restore', backup.path], again.io)).toBe(1);
    expect(again.err.join('\n')).toMatch(/already holds master state/);
    const forced = io(envB);
    expect(await runAdmin(['restore', backup.path, '--force'], forced.io), forced.err.join('\n')).toBe(0);
    expect(forced.err.join('\n')).toMatch(/moved to .*pre-restore-/);

    expect(readFileSync(join(dataB, 'master.key'))).toEqual(readFileSync(join(dataA, 'master.key')));
    expect(readFileSync(join(dataB, 'tls', 'ca.crt'), 'utf8')).toBe(readFileSync(join(dataA, 'tls', 'ca.crt'), 'utf8'));

    const b = await start(dataB);
    const repos = b.master.db.repos;
    const restored = repos.projects.resolve('alpha');
    expect(restored?.id).toBe(project.id);
    const titles = repos.tasks.list(project.id).map((t) => t.title);
    expect(titles).toContain('Survives the restore');
    expect(titles).not.toContain('After the backup');
    // The vault key came along: the secret still decrypts.
    const { key } = await loadMasterKey({ dataDirKeyFile: join(dataB, 'master.key') });
    expect(new SecretVault({ repos, key, redactor: new Redactor() }).reveal('API_KEY')).toBe('restore-me-123');
    // The old owner token works and the built-in repo has the same refs.
    const refsB = (await agit(tmp, 'ls-remote', remote(b.port))).out;
    expect(refsB).toBe(refsA);
    const clone = join(tmp, 'clone');
    expect((await agit(tmp, 'clone', '--quiet', '--branch', 'feature', remote(b.port), clone)).ok).toBe(true);
    expect((await agit(clone, 'log', '-1', '--format=%s')).out.trim()).toBe('kept');
    expect((await agit(join(dataB, 'git', 'repos', 'alpha-workspace.git'), 'fsck', '--connectivity-only')).ok).toBe(
      true,
    );
  }, 120_000);

  it('backs up chosen parts and repos; owner-only download; delete; a partial restore puts back exactly its parts (VM-1530)', async () => {
    const dataA = join(tmp, 'a');
    const a = await start(dataA);
    const tokens = new TokenService({ repos: a.master.db.repos });
    const owner = tokens.create({ scope: 'owner', name: 'it' }).secret;
    const call = client(a.port, owner);
    await call('POST', '/projects', { name: 'Alpha' });
    await call('POST', '/projects', { name: 'Beta' });
    const controller = tokens.create({ scope: 'controller:global' }).secret;
    const remote = `http://x:${owner}@127.0.0.1:${a.port}/git/alpha-workspace.git`;
    const work = join(tmp, 'work');
    expect((await agit(tmp, 'clone', '--quiet', remote, work)).out).toBe('');
    await agit(work, 'checkout', '-q', '-b', 'feature');
    await agit(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'kept');
    expect((await agit(work, 'push', '-q', 'origin', 'feature')).ok).toBe(true);

    const estimate = await call<{
      parts: { part: string; bytes: number; available: boolean; scheduled: boolean }[];
      repos: { name: string; bytes: number }[];
    }>('GET', '/backups/estimate');
    const byPart = new Map(estimate.parts.map((p) => [p.part, p]));
    expect(byPart.get('database')).toMatchObject({ available: true, scheduled: true });
    expect(byPart.get('database')!.bytes).toBeGreaterThan(0);
    expect(byPart.get('git')).toMatchObject({ available: true });
    expect(byPart.get('registry')).toMatchObject({ scheduled: false });
    expect(estimate.repos.map((r) => r.name)).toEqual(['alpha-workspace', 'beta-workspace']);

    await expect(call('POST', '/backup', { parts: ['tls'], repos: ['alpha-workspace'] })).rejects.toThrow(/400/);
    const waitJob = async (id: string) => {
      for (let i = 0; i < 200; i++) {
        const job = await call<{ status: string; error: string | null }>('GET', `/jobs/${id}`);
        if (job.status === 'succeeded' || job.status === 'failed') return job;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error('backup job did not finish');
    };
    const accepted = await call<{ job_id: string }>('POST', '/backup', { parts: ['git'], repos: ['alpha-workspace'] });
    expect(await waitJob(accepted.job_id)).toMatchObject({ status: 'succeeded' });
    type Item = {
      name: string;
      path: string;
      parts: string[];
      repos: string[] | null;
      sizes: { part: string; bytes: number }[];
      vault_key: string;
      sensitive: boolean;
    };
    const [backup] = (await call<{ items: Item[] }>('GET', '/backups')).items;
    expect(backup).toMatchObject({
      parts: ['git'],
      repos: ['alpha-workspace'],
      vault_key: 'excluded',
      sensitive: false,
    });
    expect(backup!.sizes[0]!.bytes).toBeGreaterThan(0);
    expect(existsSync(join(backup!.path, 'vibemachine.db'))).toBe(false);
    expect(existsSync(join(backup!.path, 'git', 'repos', 'beta-workspace.git'))).toBe(false);

    // Download: the owner gets a tar of the backup dir; a controller is refused.
    const url = `http://127.0.0.1:${a.port}/api/v1/backups/${backup!.name}/download`;
    const refused = await fetch(url, { headers: { authorization: `Bearer ${controller}` } });
    expect(refused.status).toBe(403);
    const res = await fetch(url, { headers: { authorization: `Bearer ${owner}` } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/application\/x-tar/);
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename="${backup!.name}.tar"`);
    const archive = join(tmp, 'backup.tar');
    writeFileSync(archive, Buffer.from(await res.arrayBuffer()));
    const listing = await new Promise<string>((resolve, reject) =>
      execFile('tar', ['-tf', archive], (err, out) => (err ? reject(err) : resolve(out))),
    );
    expect(listing).toContain(`${backup!.name}/manifest.json`);
    expect(listing).toContain(`${backup!.name}/git/repos/alpha-workspace.git/HEAD`);
    expect(listing).not.toContain('beta-workspace');

    // Delete (a second backup): gone from the list, a second delete is a 404.
    const tls = await call<{ job_id: string }>('POST', '/backup', { parts: ['tls'] });
    expect(await waitJob(tls.job_id)).toMatchObject({ status: 'succeeded' });
    const [tlsBackup] = (await call<{ items: Item[] }>('GET', '/backups')).items;
    expect(tlsBackup).toMatchObject({ parts: ['tls'] });
    await expect(
      call('DELETE', `/backups/${tlsBackup!.name}`, undefined, { authorization: `Bearer ${controller}` }),
    ).rejects.toThrow(/403/);
    await call('DELETE', `/backups/${tlsBackup!.name}`);
    expect((await call<{ items: Item[] }>('GET', '/backups')).items.map((b) => b.name)).toEqual([backup!.name]);
    await expect(call('DELETE', `/backups/${tlsBackup!.name}`)).rejects.toThrow(/404/);
    await a.master.close();
    masters.length = 0;

    // Partial restore into the same data dir: only the alpha repo comes back; the database and beta stay as they are.
    const dbBefore = readFileSync(join(dataA, 'vibemachine.db'));
    await rm(join(dataA, 'git', 'repos', 'alpha-workspace.git'), { recursive: true });
    const restore = io({ VIBEM_DATA_DIR: dataA, VIBEM_LOG_LEVEL: 'silent' });
    expect(await runAdmin(['restore', backup!.path], restore.io), restore.err.join('\n')).toBe(0);
    expect(restore.err.join('\n')).toMatch(/holds no database/);
    expect(restore.err.join('\n')).toMatch(/the backup holds only: git/);
    expect(restore.out.join('\n')).toMatch(/git\/repos\/alpha-workspace\.git/);
    expect(readFileSync(join(dataA, 'vibemachine.db'))).toEqual(dbBefore);
    expect(existsSync(join(dataA, 'git', 'repos', 'beta-workspace.git', 'HEAD'))).toBe(true);
    const refs = await agit(join(dataA, 'git', 'repos', 'alpha-workspace.git'), 'show-ref');
    expect(refs.out).toMatch(/refs\/heads\/feature/);
    // Restoring it again finds the repo there: refused without --force.
    const again = io({ VIBEM_DATA_DIR: dataA, VIBEM_LOG_LEVEL: 'silent' });
    expect(await runAdmin(['restore', backup!.path], again.io)).toBe(1);
    expect(again.err.join('\n')).toMatch(/already holds master state \(git\/repos\/alpha-workspace\.git\)/);
  }, 120_000);

  it('restore refuses while a master runs on the data dir', async () => {
    const dataA = join(tmp, 'a');
    const a = await start(dataA);
    const made = io({ VIBEM_DATA_DIR: dataA, VIBEM_LOG_LEVEL: 'silent' });
    // `vibem-master backup` next to the running master.
    expect(await runAdmin(['backup'], made.io), made.err.join('\n')).toBe(0);
    const path = made.out[0]!;
    expect(existsSync(join(path, 'manifest.json'))).toBe(true);
    const refused = io({ VIBEM_DATA_DIR: dataA, VIBEM_LOG_LEVEL: 'silent', VIBEM_MASTER_LOCK_WAIT_MS: '0' });
    expect(await runAdmin(['restore', path, '--force'], refused.io)).toBe(1);
    expect(refused.err.join('\n')).toMatch(/another master is using this data/);
    expect(a.master.db.repos.projects.list()).toEqual([]);
  }, 60_000);
});
