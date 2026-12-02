// SSH remotes end to end (task 323) against `scripts/ssh-it.sh` (vibem-test-ssh: sshd + a bare repo). Skipped unless
// VIBEM_IT_SSH_PORT is set. Covers: the deploy key is refused until it is added, clone/push/merge with the key and
// pinned host keys, a node without a deploy key refuses SSH remotes, a changed host key blocks pushes, the master
// sees the change on rescan, and accepting it unblocks.
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { memoryDb } from '../../master/test/db.js';
import { generateDeployKey, HOST_KEY_FAILURE, KnownHosts, publicKeyOf, sshKeyScan } from '../../master/src/git/ssh.js';
import { WorkspaceManager, type WorkspaceRepo } from '../src/workspace.js';

const port = process.env.VIBEM_IT_SSH_PORT;
/** 127.0.0.1 on the host; the container's name inside a run with Docker-in-run (task VM-109). */
const sshHost = process.env.VIBEM_IT_SSH_HOST ?? '127.0.0.1';
const container = process.env.VIBEM_IT_SSH_CONTAINER ?? 'vibem-test-ssh';
const remote = `ssh://git@${sshHost}:${port}/srv/r.git`;
const inContainer = (...args: string[]) =>
  execFileSync('docker', ['exec', '-u', 'git', container, ...args], { encoding: 'utf8' }).trim();
const repo = (over: Partial<WorkspaceRepo> = {}): WorkspaceRepo => ({
  name: 'workspace',
  role: 'workspace',
  remote,
  path: '.',
  default_branch: 'main',
  merge_to: 'main',
  readonly: false,
  push_allow: ['origin'],
  push_deny: [],
  ...over,
});

// Each test is real ssh + git round trips against the container: 2-3 s on an idle 8-core amd64 run node, 4.2 s under
// CPU load there (VM-239) — over vitest's 5 s default on the 8 GB arm64 board or beside a gate. The timeout is for
// that work, not for waiting: readiness is polled (the script's keyscan loop, the new host key below).
describe.skipIf(!port)('SSH remotes with a deploy key (task 323)', { timeout: 30_000 }, () => {
  let tmp: string;
  const mdb = memoryDb();
  const key = generateDeployKey();
  const kh = new KnownHosts({ repos: mdb.repos });
  const ssh = () => ({ key, knownHosts: kh.lines([remote]) });
  let wm: WorkspaceManager;

  beforeAll(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'vibem-ssh-it-'));
    wm = new WorkspaceManager(join(tmp, 'node')); // default transports: http(s) only
  });
  afterAll(async () => {
    mdb.close();
    await rm(tmp, { recursive: true, force: true });
  });

  it('pins the host key on first connect', async () => {
    await kh.ensure([remote]);
    const escaped = sshHost.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    expect(kh.lines([remote])).toMatch(new RegExp(`^\\[${escaped}\\]:${port} (ssh-|ecdsa-)`));
  });

  it('refuses SSH without a deploy key, and the key until it is added on the remote', async () => {
    const input = { projectSlug: 'p', sessionId: 'S0', branch: 'vibem/run-S0', repos: [repo()] };
    await expect(wm.prepare(input)).rejects.toThrow(/no deploy key/);
    await expect(wm.prepare({ ...input, ssh: ssh() })).rejects.toThrow(/Permission denied|publickey/);
    const pub = publicKeyOf(key, 'vibemachine-p').public_key;
    execFileSync(
      'docker',
      ['exec', '-i', '-u', 'git', container, 'sh', '-c', 'cat >> /home/git/.ssh/authorized_keys'],
      {
        input: `${pub}\n`,
      },
    );
  });

  it('clones, pushes the run branch and merges it over SSH', async () => {
    const p = await wm.prepare({
      projectSlug: 'p',
      sessionId: 'S1',
      branch: 'vibem/run-S1',
      repos: [repo()],
      ssh: ssh(),
    });
    await writeFile(join(p.dir, 'a.txt'), 'from the run\n');
    execFileSync('git', ['-C', p.dir, 'add', 'a.txt']);
    execFileSync('git', ['-C', p.dir, '-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '--quiet', '-m', 'run']);
    await wm.push('p', 'S1', repo(), 'vibem/run-S1', undefined, ssh());
    const head = inContainer('git', '-C', '/srv/r.git', 'rev-parse', 'vibem/run-S1');
    expect(
      await wm.mergeBranch('p', repo(), {
        head: 'vibem/run-S1',
        base: 'main',
        title: 'Merge',
        deleteHead: true,
        ssh: ssh(),
      }),
    ).toEqual({
      status: 'fast_forward',
      sha: head,
    });
    expect(inContainer('git', '-C', '/srv/r.git', 'rev-parse', 'main')).toBe(head);
    await wm.release('p', 'S1', [repo()]);
  });

  it('a changed host key blocks git; the rescan keeps it pending; accepting unblocks', async () => {
    execFileSync('docker', [
      'exec',
      container,
      'sh',
      '-c',
      'rm -f /etc/ssh/ssh_host_* && ssh-keygen -A >/dev/null && kill -HUP 1',
    ]);
    // sshd re-executes on SIGHUP: wait until it offers the new keys (not a fixed sleep, VM-239).
    const pinned = kh.lines([remote]);
    for (let i = 0; ; i++) {
      const keys = await sshKeyScan(sshHost, Number(port)).catch(() => [] as string[]);
      if (keys.length && keys.every((k) => !pinned.includes(k))) break;
      if (i >= 100)
        throw new Error(`sshd did not offer new host keys after the restart (last scan: ${keys.join(', ')})`);
      await new Promise((r) => setTimeout(r, 100));
    }
    const input = { projectSlug: 'p', sessionId: 'S2', branch: 'vibem/run-S2', repos: [repo()], ssh: ssh() };
    const err = await wm.prepare(input).then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toMatch(HOST_KEY_FAILURE);
    expect(await kh.recheck(remote, null)).toBe('changed');
    const host = `[${sshHost}]:${port}`;
    expect(mdb.repos.knownHosts.get(host)?.pending_keys?.length).toBeGreaterThan(0);
    expect(kh.accept(host)).not.toBeNull();
    const p = await wm.prepare({ ...input, ssh: ssh() });
    expect(p.repos[0]!.base).toMatch(/^[0-9a-f]{40}$/);
  });
});
