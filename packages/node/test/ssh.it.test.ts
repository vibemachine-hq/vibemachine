// SSH remotes end to end (tasks 323, VM-963) against `scripts/ssh-it.sh` (vibem-test-ssh: sshd + a bare repo). Skipped
// unless VIBEM_IT_SSH_PORT is set. The deploy key and pinned host keys live on the master only (VM-963): the node clones
// and pushes through the master's git proxy (real SshBridge, real ssh) with its node token, the merge runs on the master
// (SshMerger). Covers: the deploy key is refused until it is added, clone/push/merge with no key on the node, a node
// without a proxy token refuses SSH remotes, a changed host key blocks pushes and merges, the master sees the change on
// rescan, and accepting it unblocks. And a repo with the owner's own key from the vault instead (VM-833).
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { memoryDb } from '../../master/test/db.js';
import { startSshProxyStand } from '../../master/test/read-proxy-stand.js';
import { projectReadProxyUpstream } from '../../master/src/git/read-proxy.js';
import { SshMerger } from '../../master/src/git/ssh-merge.js';
import { generateDeployKey, HOST_KEY_FAILURE, KnownHosts, publicKeyOf, sshKeyScan } from '../../master/src/git/ssh.js';
import { WorkspaceManager, type SshCredentials, type WorkspaceRepo } from '../src/workspace.js';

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

describe.skipIf(!port)(
  'SSH remotes with the deploy key on the master only (tasks 323, VM-963)',
  { timeout: 30_000 },
  () => {
    let tmp: string;
    const mdb = memoryDb();
    const key = generateDeployKey();
    const kh = new KnownHosts({ repos: mdb.repos });
    const merger = () => new SshMerger({ dir: join(tmp, 'master', 'ssh-merge') });
    const up = () => ({ remote, key, knownHosts: kh.lines([remote]) });
    let stand: Awaited<ReturnType<typeof startSshProxyStand>>;
    let wm: WorkspaceManager;
    /** The node's view of the master: the proxy with the session's node token (VM-963), no key. */
    const ssh = (session: string): SshCredentials => ({
      url: stand.proxyUrl,
      token: stand.proxy.issueNode(session, 'p-p', { branch: `vibem/run-${session}` }).token,
    });

    beforeAll(async () => {
      tmp = await mkdtemp(join(tmpdir(), 'vibem-ssh-it-'));
      wm = new WorkspaceManager(join(tmp, 'node')); // default transports: http(s) only
      // The master's upstream: the project's one SSH repo with the deploy key and the pinned host keys.
      stand = await startSshProxyStand(join(tmp, 'master'), {
        resolve: (t) => Promise.resolve(t.repo === 'r' ? { ssh: up(), project: 'p' } : undefined),
      });
    });
    afterAll(async () => {
      await stand?.close();
      mdb.close();
      await rm(tmp, { recursive: true, force: true });
    });

    it('pins the host key on first connect', async () => {
      await kh.ensure([remote]);
      const escaped = sshHost.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      expect(kh.lines([remote])).toMatch(new RegExp(`^\\[${escaped}\\]:${port} (ssh-|ecdsa-)`));
    });

    it('refuses SSH without a proxy token on the node, and the deploy key until it is added on the remote', async () => {
      const input = { projectSlug: 'p', sessionId: 'S0', branch: 'vibem/run-S0', repos: [repo()] };
      await expect(wm.prepare(input)).rejects.toThrow(/remote transport ssh is not allowed/);
      await expect(wm.prepare({ ...input, ssh: ssh('S0') })).rejects.toThrow(/deploy key|Permission denied|publickey/);
      await expect(merger().merge(up(), { head: 'main', base: 'x', title: 'x' })).rejects.toThrow(/Permission denied/);
      const pub = publicKeyOf(key, 'vibemachine-p').public_key;
      execFileSync(
        'docker',
        ['exec', '-i', '-u', 'git', container, 'sh', '-c', 'cat >> /home/git/.ssh/authorized_keys'],
        {
          input: `${pub}\n`,
        },
      );
    });

    it('clones and pushes the run branch through the proxy, the master merges it over SSH', async () => {
      const p = await wm.prepare({
        projectSlug: 'p',
        sessionId: 'S1',
        branch: 'vibem/run-S1',
        repos: [repo()],
        ssh: ssh('S1'),
      });
      await writeFile(join(p.dir, 'a.txt'), 'from the run\n');
      execFileSync('git', ['-C', p.dir, 'add', 'a.txt']);
      execFileSync('git', ['-C', p.dir, '-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '--quiet', '-m', 'run']);
      await wm.push('p', 'S1', repo(), 'vibem/run-S1', undefined, ssh('S1'));
      const head = inContainer('git', '-C', '/srv/r.git', 'rev-parse', 'vibem/run-S1');
      expect(stand.pushes.at(-1)).toMatchObject({ result: 'ok', node: true });
      // Nothing of the key on the node: no ssh dir, no key file.
      expect(
        execFileSync('sh', ['-c', `grep -rl "PRIVATE KEY" ${join(tmp, 'node')} || true`], { encoding: 'utf8' }),
      ).toBe('');
      expect(
        await merger().merge(up(), { head: 'vibem/run-S1', base: 'main', title: 'Merge', deleteHead: true }),
      ).toEqual({ status: 'fast_forward', sha: head });
      expect(inContainer('git', '-C', '/srv/r.git', 'rev-parse', 'main')).toBe(head);
      expect(inContainer('git', '-C', '/srv/r.git', 'branch', '--list', 'vibem/run-S1')).toBe('');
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
      const input = { projectSlug: 'p', sessionId: 'S2', branch: 'vibem/run-S2', repos: [repo()], ssh: ssh('S2') };
      const err = await wm.prepare(input).then(
        () => null,
        (e: Error) => e,
      );
      // The proxy's hint (git prints the failed advertisement's body) and the master's own merge both fail.
      expect(err?.message).toMatch(/Host key verification failed/);
      await expect(merger().merge(up(), { head: 'main', base: 'x', title: 'x' })).rejects.toThrow(HOST_KEY_FAILURE);
      expect(await kh.recheck(remote, null)).toBe('changed');
      const host = `[${sshHost}]:${port}`;
      expect(mdb.repos.knownHosts.get(host)?.pending_keys?.length).toBeGreaterThan(0);
      expect(kh.accept(host)).not.toBeNull();
      const p = await wm.prepare({ ...input, ssh: ssh('S2') });
      expect(p.repos[0]!.base).toMatch(/^[0-9a-f]{40}$/);
    });

    it("an owner's own key from the vault instead of the deploy key: clone, push, merge (VM-833)", async () => {
      // A key the owner made with ssh-keygen (OpenSSH format), stored as a vault secret and named as the repo credential.
      const kdir = join(tmp, 'owner-key');
      execFileSync('mkdir', ['-p', kdir]);
      execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'owner', '-f', join(kdir, 'k')]);
      const ownerKey = execFileSync('cat', [join(kdir, 'k')], { encoding: 'utf8' });
      execFileSync(
        'docker',
        ['exec', '-i', '-u', 'git', container, 'sh', '-c', 'cat >> /home/git/.ssh/authorized_keys'],
        {
          input: execFileSync('cat', [join(kdir, 'k.pub')]),
        },
      );
      await rm(kdir, { recursive: true, force: true });
      const vault = { reveal: (name: string) => (name === 'OWNER_SSH' ? ownerKey : 'nope') };
      // The master's real upstream: the repo row names the secret; the deploy key is never offered (it would work too).
      const keyed = await startSshProxyStand(
        join(tmp, 'master-keyed'),
        projectReadProxyUpstream(
          {
            runs: { get: () => ({ project_id: 'p-p' }) },
            projects: { get: (id) => ({ id, slug: 'p' }), getBySlug: () => undefined },
            repos: { list: () => [{ name: 'r', remote, credential: 'OWNER_SSH', provider_access: false }] },
          },
          () => ({}),
          vault,
          {
            key: () => {
              throw new Error('the deploy key must not be used for a repo with its own key');
            },
            knownHosts: (r) => kh.lines([r]),
          },
        ),
      );
      try {
        const creds: SshCredentials = {
          url: keyed.proxyUrl,
          token: keyed.proxy.issueNode('S3', 'p-p', { branch: 'vibem/run-S3' }).token,
        };
        const p = await wm.prepare({
          projectSlug: 'p',
          sessionId: 'S3',
          branch: 'vibem/run-S3',
          repos: [repo()],
          ssh: creds,
        });
        await writeFile(join(p.dir, 'b.txt'), 'with the owner key\n');
        execFileSync('git', ['-C', p.dir, 'add', 'b.txt']);
        execFileSync('git', ['-C', p.dir, '-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '--quiet', '-m', 'k']);
        await wm.push('p', 'S3', repo(), 'vibem/run-S3', undefined, creds);
        expect(keyed.pushes.at(-1)).toMatchObject({ result: 'ok', node: true });
        const head = inContainer('git', '-C', '/srv/r.git', 'rev-parse', 'vibem/run-S3');
        expect(
          execFileSync('sh', ['-c', `grep -rl "PRIVATE KEY" ${join(tmp, 'node')} || true`], { encoding: 'utf8' }),
        ).toBe('');
        // Merged into a throwaway base (removed below): main stays as the other suites on this container expect it.
        inContainer('git', '-C', '/srv/r.git', 'branch', 'keyed-base', 'main');
        const merged = await merger().merge(
          { remote, key: vault.reveal('OWNER_SSH'), knownHosts: kh.lines([remote]) },
          { head: 'vibem/run-S3', base: 'keyed-base', title: 'Merge', deleteHead: true },
        );
        expect(merged).toEqual({ status: 'fast_forward', sha: head });
        expect(inContainer('git', '-C', '/srv/r.git', 'rev-parse', 'keyed-base')).toBe(head);
        expect(inContainer('git', '-C', '/srv/r.git', 'branch', '--list', 'vibem/run-S3')).toBe('');
        inContainer('git', '-C', '/srv/r.git', 'branch', '-D', 'keyed-base');
        await wm.release('p', 'S3', [repo()]);
      } finally {
        await keyed.close();
      }
    });
  },
);
