// SSH remotes (task 323): deploy keys OpenSSH accepts, host key pinning, change detection and acceptance.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSshPrivateKey } from '@vibem/node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import {
  deployKeySecret,
  DeployKeys,
  generateDeployKey,
  hostPattern,
  KnownHosts,
  lineFingerprint,
  looksLikePrivateKey,
  publicKeyOf,
  sshPrivateKeyProblem,
  sshRemote,
} from './ssh.js';

let mdb: MasterDatabase;
let events: EventBus;
beforeEach(() => {
  mdb = memoryDb();
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
});
afterEach(() => mdb.close());

describe('SSH remotes and deploy keys (task 323)', () => {
  it('parses ssh remotes and host patterns', () => {
    expect(sshRemote('ssh://git@host.lan:2222/o/r.git')).toEqual({ user: 'git', host: 'host.lan', port: 2222 });
    expect(sshRemote('git+ssh://host/o/r.git')).toEqual({ user: null, host: 'host', port: 22 });
    expect(sshRemote('git@github.com:o/r.git')).toEqual({ user: 'git', host: 'github.com', port: 22 });
    expect(sshRemote('https://github.com/o/r.git')).toBeNull();
    expect(hostPattern({ host: 'GitHub.com', port: 22 })).toBe('github.com');
    expect(hostPattern({ host: 'h', port: 2222 })).toBe('[h]:2222');
  });

  it('generates ed25519 keys whose public line and fingerprint match ssh-keygen', () => {
    const pem = generateDeployKey();
    const dir = mkdtempSync(join(tmpdir(), 'vibem-key-'));
    try {
      const file = join(dir, 'k');
      // The node hands ssh the key in OpenSSH format (OpenSSH 9.2 cannot load the stored PKCS#8 PEM, VM-129).
      writeFileSync(file, openSshPrivateKey(pem), { mode: 0o600 });
      const { public_key, fingerprint } = publicKeyOf(pem, 'vibemachine-p');
      expect(public_key.split(' ').slice(0, 2).join(' ')).toBe(
        execFileSync('ssh-keygen', ['-y', '-f', file], { encoding: 'utf8' }).trim().split(' ').slice(0, 2).join(' '),
      );
      expect(public_key.endsWith(' vibemachine-p')).toBe(true);
      expect(execFileSync('ssh-keygen', ['-lf', file], { encoding: 'utf8' })).toContain(fingerprint);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('DeployKeys: one unscoped vault secret per project, created on first use, rotate replaces it', () => {
    const store = new Map<string, { value: string; updated_at: string; project_ids?: string[] }>();
    let n = 0;
    const vault = {
      get: (name: string) => store.get(name),
      put: (i: { name: string; value: string; project_ids?: string[] }) =>
        store.set(i.name, {
          value: i.value,
          updated_at: `t${++n}`,
          ...(i.project_ids ? { project_ids: i.project_ids } : {}),
        }),
      reveal: (name: string) => store.get(name)!.value,
    };
    const keys = new DeployKeys(vault);
    const project = { id: '01PROJ', slug: 'shop' };
    expect(keys.privateKey(project.id)).toBeNull();
    const first = keys.ensure(project);
    expect(first).toMatchObject({
      project_id: '01PROJ',
      created_at: 't1',
      fingerprint: expect.stringMatching(/^SHA256:/) as string,
    });
    expect(store.get(deployKeySecret('01PROJ'))?.project_ids).toEqual([]); // never in a run's env
    expect(keys.ensure(project).public_key).toBe(first.public_key);
    const rotated = keys.rotate(project);
    expect(rotated.public_key).not.toBe(first.public_key);
    expect(keys.privateKey(project.id)).toContain('BEGIN PRIVATE KEY');
  });
});

describe('KnownHosts (task 323)', () => {
  const k1 = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKOaxc5Dcu9p6UKU539ak0eZWYRxsO2cJbL5Aqxko8R6';
  const k2 = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGmQ0bHxRhVuMQqsU+CjwXYoNo1n5dRzTUMnCSy1uGhu';

  it('pins on first connect, serves known_hosts lines, detects a changed key, asks once, accept re-pins', async () => {
    let offered = [k1];
    const scans: string[] = [];
    const asked: string[] = [];
    const project = mdb.repos.projects.create({ slug: 'p', name: 'P' });
    const kh = new KnownHosts({
      repos: mdb.repos,
      events,
      keyscan: (host, port) => {
        scans.push(`${host}:${port}`);
        return Promise.resolve(offered);
      },
      ask: (i) => {
        asked.push(i.title);
        mdb.repos.inbox.create({ ...i, type: 'decision', created_by: 'system' } as never);
      },
    });
    const remote = 'ssh://git@git.lan:2222/o/r.git';
    await kh.ensure([remote, 'git@git.lan:o/x.git', 'https://h/o/r.git']);
    expect(scans).toEqual(['git.lan:2222', 'git.lan:22']);
    await kh.ensure([remote]);
    expect(scans).toHaveLength(2); // pinned: no rescan
    expect(kh.lines([remote])).toBe(`[git.lan]:2222 ${k1}\n`);
    expect(await kh.recheck(remote, project.id)).toBe('same');

    offered = [k2];
    expect(await kh.recheck(remote, project.id)).toBe('changed');
    expect(await kh.recheck(remote, project.id)).toBe('changed');
    expect(asked).toEqual(['SSH host key of [git.lan]:2222 changed']);
    expect(kh.lines([remote])).toBe(`[git.lan]:2222 ${k1}\n`); // pending keys are not trusted
    expect(mdb.repos.knownHosts.get('[git.lan]:2222')?.pending_keys).toEqual([k2]);
    expect(mdb.repos.events.list({ type: 'known_host.changed' })[0]).toMatchObject({ project_id: project.id });

    // The owner accepts through the inbox item.
    const item = mdb.repos.inbox.list({ status: 'open' })[0]!;
    kh.onEvent({ type: 'inbox.answered', data: { ...item, answer: { option: 'keep', by: 'owner' } } as never });
    expect(kh.lines([remote])).toBe(`[git.lan]:2222 ${k1}\n`);
    kh.onEvent({ type: 'inbox.answered', data: { ...item, answer: { option: 'accept', by: 'owner' } } as never });
    expect(kh.lines([remote])).toBe(`[git.lan]:2222 ${k2}\n`);
    expect(mdb.repos.knownHosts.get('[git.lan]:2222')).toMatchObject({ pending_keys: null, changed_at: null });
    expect(kh.accept('[git.lan]:2222')).toBeNull(); // nothing pending any more
  });

  describe('accepting binds to the keys the owner was shown', () => {
    const k3 = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMD';
    const remote = 'ssh://git@git.example.com/o/r.git';
    let offered: string[];
    let kh: KnownHosts;
    beforeEach(async () => {
      offered = [k1];
      kh = new KnownHosts({
        repos: mdb.repos,
        events,
        keyscan: () => Promise.resolve(offered),
        ask: (i) => void mdb.repos.inbox.create({ ...i, type: 'decision', created_by: 'system' } as never),
      });
      await kh.ensure([remote]);
    });
    const open = () => mdb.repos.inbox.list({ status: 'open' });
    const offer = async (...keys: string[]) => {
      offered = keys;
      return kh.recheck(remote, null);
    };
    const accept = (item: object) =>
      kh.onEvent({ type: 'inbox.answered', data: { ...item, answer: { option: 'accept', by: 'owner' } } as never });
    const pinned = () => mdb.repos.knownHosts.get('git.example.com')!.keys;

    it('another pending key replaces the open item; the answer to the old one asks again', async () => {
      await offer(k2);
      const first = open()[0]!;
      expect(first.context).toContain(lineFingerprint(k2));
      await offer(k3);
      const second = open();
      expect(second).toHaveLength(1);
      expect(second[0]!.context).toContain(lineFingerprint(k3));
      expect(second[0]!.context).not.toContain(lineFingerprint(k2));
      mdb.repos.inbox.update(second[0]!.id, { status: 'resolved' });
      accept(first);
      expect(pinned()).toEqual([k1]);
      expect(open()).toHaveLength(1);
      accept(open()[0]!);
      expect(pinned()).toEqual([k3]);
    });

    it('a key offered next to the shown one is not pinned with it', async () => {
      await offer(k2);
      const first = open()[0]!;
      await offer(k2, k3);
      accept(first);
      expect(pinned()).toEqual([k1]);
      expect(kh.accept('git.example.com', [lineFingerprint(k2)])).toBe('mismatch');
      expect(kh.accept('git.example.com', [k3, k2].map(lineFingerprint))).toMatchObject({ keys: [k2, k3] });
    });

    it('the pinned key answering again drops the pending one and its item', async () => {
      await offer(k2);
      const item = open()[0]!;
      expect(await offer(k1)).toBe('same');
      expect(open()).toEqual([]);
      expect(mdb.repos.knownHosts.get('git.example.com')).toMatchObject({ pending_keys: null, changed_at: null });
      accept(item);
      expect(pinned()).toEqual([k1]);
    });

    it('only the item the master made counts', async () => {
      await offer(k2);
      accept({ ...open()[0]!, created_by: 'run:01MAAAAAAAAAAAAAAAAAAAAAAA' });
      expect(pinned()).toEqual([k1]);
    });

    it("an open item of a run under the same title does not keep the master's away (VM-2348)", async () => {
      const filed = mdb.repos.inbox.create({
        type: 'question',
        title: 'SSH host key of git.example.com changed',
        context: 'x',
        created_by: 'run:01MAAAAAAAAAAAAAAAAAAAAAAA',
      } as never);
      expect(await offer(k2)).toBe('changed');
      const own = open().filter((i) => i.id !== filed.id);
      expect(own).toHaveLength(1);
      expect(own[0]!.context).toContain(lineFingerprint(k2));
      accept(filed);
      expect(pinned()).toEqual([k1]);
      accept(own[0]!);
      expect(pinned()).toEqual([k2]);
    });
  });

  it('a failed scan pins nothing and is logged', async () => {
    const logs: string[] = [];
    const kh = new KnownHosts({
      repos: mdb.repos,
      keyscan: () => Promise.reject(new Error('timeout')),
      log: (m) => logs.push(m),
    });
    await kh.ensure(['git@down.lan:o/r.git']);
    expect(mdb.repos.knownHosts.list()).toEqual([]);
    expect(logs[0]).toContain('down.lan could not be pinned: timeout');
  });
});

describe('an owner key as an SSH remote credential (VM-833)', () => {
  const keygen = (passphrase: string, format?: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'vibem-keygen-'));
    try {
      const file = join(dir, 'k');
      execFileSync('ssh-keygen', [
        '-q',
        '-t',
        'ed25519',
        '-N',
        passphrase,
        '-f',
        file,
        ...(format ? ['-m', format] : []),
      ]);
      return execFileSync('cat', [file]).toString();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('accepts unencrypted OpenSSH and PEM keys, refuses passphrases and other values', () => {
    expect(sshPrivateKeyProblem(keygen(''))).toBeUndefined();
    expect(sshPrivateKeyProblem(keygen('', 'PKCS8'))).toBeUndefined();
    expect(sshPrivateKeyProblem(generateDeployKey())).toBeUndefined();
    expect(sshPrivateKeyProblem(keygen('a passphrase'))).toBe('the key has a passphrase');
    expect(sshPrivateKeyProblem(keygen('a passphrase', 'PKCS8'))).toBe('the key has a passphrase');
    expect(sshPrivateKeyProblem('bot:password')).toMatch(/not an SSH private key/);
    expect(sshPrivateKeyProblem('-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----')).toBe(
      'not a valid OpenSSH private key',
    );
    expect(looksLikePrivateKey(keygen(''))).toBe(true);
    expect(looksLikePrivateKey('ghp_token-not-real')).toBe(false);
  });
});
