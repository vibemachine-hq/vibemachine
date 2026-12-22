/**
 * "Test access" of a repo (VM-2176): `git ls-remote` of its remote from the master with what runs use — an SSH
 * remote's own key (the repo's vault secret, else the project deploy key) against the pinned host keys only, an
 * http(s) remote's credential (or the provider's, for repos it hosts). The answer says ok or why not, in words a
 * person can act on (auth failed, not found, unreachable), and an SSH host whose key is not trusted yet comes back
 * with its fingerprints: the owner checks one and sends it back as `accept_host_key`, which pins (or re-pins) the host
 * only when it really offers a key with that fingerprint.
 */
import { createPublicKey } from 'node:crypto';
import type { BranchPushAccess, Repo, RepoAccessResult, RepoAccessTest } from '@vibem/shared';
import type { KnownHostRow } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import type { SshUpstream } from './ssh-bridge.js';
import {
  HOST_KEY_FAILURE,
  hostPattern,
  keyFingerprint,
  lineFingerprint,
  publicKeyOf,
  sshKeyScan,
  sshRemote,
  type KeyScan,
} from './ssh.js';

type AccessError = NonNullable<RepoAccessResult['error']>;
type Write = NonNullable<RepoAccessResult['write']>;
type Protection = NonNullable<RepoAccessResult['protection']>;

/** What the http receive-pack advertisement answered: its status and whether it was git's smart answer. */
export interface ReceivePackProbe {
  status: number;
  smart: boolean;
}

/** What a test needs of a repo: its remote and project (null for a remote tested before its project exists, VM-2185). */
export interface AccessTarget {
  remote: string;
  project_id: string | null;
}

export interface RepoAccessDeps<R extends AccessTarget = Repo> {
  /** Pinned host keys (the `known_hosts` table). */
  hosts: {
    get(host: string): KnownHostRow | undefined;
    pin(host: string, keys: string[]): KnownHostRow;
  };
  keyscan?: KeyScan;
  /**
   * The key an SSH repo connects with: its own vault secret (`secret`), else the project deploy key (`secret` null).
   * Null when there is none yet (a new project without a key, VM-2185): only the host key is checked (`no_key`).
   */
  sshKey(repo: R): { key: string; secret: string | null } | null;
  /** `git ls-remote` over SSH ({@link sshLsRemote}); rejects with git's message. */
  lsRemoteSsh(up: SshUpstream): Promise<{ heads: Record<string, string> }>;
  /** `git ls-remote` of an http(s) remote with the repo's credential (or the provider's); rejects with git's message. */
  lsRemoteHttp(repo: R): Promise<{ heads: Record<string, string>; secret?: string }>;
  /**
   * Push rights over SSH (VM-2184): the remote's `git-receive-pack` ref advertisement with the same key, nothing pushed
   * ({@link sshReceivePackProbe}); rejects with git's / the host's message. Absent = not checked.
   */
  pushProbeSsh?(up: SshUpstream): Promise<void>;
  /**
   * Push rights over http(s) (VM-2184): `GET info/refs?service=git-receive-pack` with the repo's credential (or the
   * provider's), nothing pushed ({@link httpReceivePackProbe}). Absent = not checked.
   */
  pushProbeHttp?(repo: R): Promise<ReceivePackProbe>;
  /**
   * Branch protection of `branch` through the repo's linked git integration (VM-2184): null when the repo has none
   * (no provider access, a remote of its own) or the provider cannot tell.
   */
  branchAccess?(repo: R, branch: string): Promise<{ provider: string; access: BranchPushAccess | null } | null>;
  /** A host key failure the pinned keys did not explain: the master's rescan + inbox flow (task 323). */
  recheck?(remote: string, projectId: string | null): Promise<unknown>;
  events?: EventBus;
}

/** What a failed `git ls-remote` means, from git's / ssh's message. */
export function classifyGitError(message: string): AccessError['code'] {
  if (HOST_KEY_FAILURE.test(message)) return 'host_key_changed';
  if (
    /Permission denied|Authentication failed|could not read Username|terminal prompts disabled|HTTP Basic: Access denied|\b40[13]\b|invalid credentials|Unauthorized/i.test(
      message,
    )
  ) {
    return 'auth_failed';
  }
  if (/not found|does not appear to be a git repository|does not exist|\b404\b|No such repository/i.test(message)) {
    return 'not_found';
  }
  if (
    /Could not resolve|Name or service not known|Connection refused|Connection timed out|timed out|No route to host|Network is unreachable|unable to access|Connection reset|Connection closed/i.test(
      message,
    )
  ) {
    return 'unreachable';
  }
  return 'failed';
}

const HINTS: Record<AccessError['code'], string> = {
  no_remote: 'the repo has no remote yet',
  no_key: 'no SSH key given: the host is trusted, but access is tested only with a key',
  auth_failed: 'the remote refused the key or credential',
  host_key_unknown: 'the SSH host is not trusted yet',
  host_key_changed: 'the SSH host offers a key other than the pinned one',
  not_found: 'the remote has no such repository (or hides it from this key)',
  unreachable: 'the master cannot reach the remote',
  failed: 'git ls-remote failed',
};

/** One readable line: the meaning, then git's own last words (trimmed). */
function errorOf(code: AccessError['code'], message?: string): AccessError {
  const detail = detailOf(message ?? '');
  return { code, message: detail ? `${HINTS[code]}: ${detail}` : HINTS[code] };
}

/**
 * The public part of an unencrypted SSH private key: OpenSSH format (any key type, the public blob is in the file) or
 * an ed25519 PEM (what VibeMachine generates); null for anything else.
 */
export function sshPublicKey(privateKey: string): { public_key: string; fingerprint: string } | null {
  const openssh = OPENSSH_BLOCK.exec(privateKey);
  if (openssh) {
    const raw = Buffer.from(openssh[1]!.replace(/\s+/g, ''), 'base64');
    let at = 'openssh-key-v1\0'.length;
    const str = () => {
      if (at + 4 > raw.length) throw new Error('truncated');
      const len = raw.readUInt32BE(at);
      const out = raw.subarray(at + 4, at + 4 + len);
      at += 4 + len;
      return out;
    };
    try {
      str(); // cipher
      str(); // kdf
      str(); // kdf options
      at += 4; // number of keys
      const blob = str();
      const type = blob.subarray(4, 4 + blob.readUInt32BE(0)).toString('latin1');
      if (!/^[a-z0-9@.-]+$/i.test(type)) return null;
      return { public_key: `${type} ${blob.toString('base64')}`, fingerprint: keyFingerprint(blob) };
    } catch {
      return null;
    }
  }
  try {
    if (createPublicKey(privateKey).asymmetricKeyType !== 'ed25519') return null;
    const { public_key, fingerprint } = publicKeyOf(privateKey, '');
    return { public_key: public_key.trimEnd(), fingerprint };
  } catch {
    return null;
  }
}

/** An OpenSSH private key block (the pattern, no key). */
const OPENSSH_BLOCK = /-----BEGIN OPENSSH PRIVATE KEY-----\s*([\s\S]*?)-----END OPENSSH PRIVATE KEY-----/; // secret-scan: allow (pattern)

const sameKeys = (a: readonly string[], b: readonly string[]) => a.some((k) => b.includes(k));

export async function testRepoAccess<R extends AccessTarget>(
  repo: R,
  body: RepoAccessTest,
  deps: RepoAccessDeps<R>,
  actor = 'owner',
): Promise<RepoAccessResult> {
  const base = { remote: repo.remote, heads: 0, key: null, host_key: null, write: null, protection: null };
  if (!repo.remote) return { ...base, ok: false, transport: 'none', error: errorOf('no_remote') };
  const ssh = sshRemote(repo.remote);
  if (!ssh) {
    if (!/^https?:\/\//i.test(repo.remote)) {
      return { ...base, ok: false, transport: 'none', error: errorOf('failed', 'not an http(s) or ssh remote') };
    }
    let read: RepoAccessResult;
    try {
      const { heads } = await deps.lsRemoteHttp(repo);
      read = { ...base, ok: true, transport: 'http', heads: Object.keys(heads).length, error: null };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ...base, ok: false, transport: 'http', error: errorOf(classifyGitError(msg), msg) };
    }
    return afterRead(repo, read, deps, () => httpWrite(repo, deps));
  }

  const given = deps.sshKey(repo);
  const privateKey = given?.key ?? '';
  const pub = given ? sshPublicKey(privateKey) : null;
  const key = given
    ? { secret: given.secret, public_key: pub?.public_key ?? null, fingerprint: pub?.fingerprint ?? null }
    : null;
  const sshBase = { ...base, transport: 'ssh' as const, key };
  const host = hostPattern(ssh);
  const scan = () => (deps.keyscan ?? sshKeyScan)(ssh.host, ssh.port);
  const pin = (keys: string[], was: KnownHostRow | undefined) => {
    deps.hosts.pin(host, keys);
    deps.events?.publish({
      type: 'known_host.pinned',
      actor,
      project_id: repo.project_id,
      summary: `SSH host ${host} ${was ? 're-pinned' : 'pinned'} from a repo access test (${keys.map(lineFingerprint).join(', ')})`,
      data: { host, fingerprints: keys.map(lineFingerprint) },
    });
  };
  const untrusted = (state: 'unknown' | 'changed', keys: readonly string[], why?: string): RepoAccessResult => ({
    ...sshBase,
    ok: false,
    error: errorOf(state === 'unknown' ? 'host_key_unknown' : 'host_key_changed', why),
    host_key: { host, state, fingerprints: keys.map(lineFingerprint) },
  });

  let row = deps.hosts.get(host);
  // Unknown or changed hosts: what the host offers now, pinned only on the owner's fingerprint.
  if (!row || row.pending_keys || body.accept_host_key) {
    let offered: string[];
    try {
      offered = await scan();
    } catch (err) {
      return { ...sshBase, ok: false, error: errorOf('unreachable', err instanceof Error ? err.message : String(err)) };
    }
    const changed = !!row && !sameKeys(offered, row.keys);
    if (body.accept_host_key && (!row || changed)) {
      // A host already trusted with the keys it offers needs nothing accepted: the test just goes on.
      if (!offered.some((k) => lineFingerprint(k) === body.accept_host_key)) {
        return untrusted(
          row ? 'changed' : 'unknown',
          offered,
          `${host} offers no key with fingerprint ${body.accept_host_key}`,
        );
      }
      pin(offered, row);
    } else if (!row) {
      return untrusted('unknown', offered);
    } else if (changed) {
      return untrusted('changed', offered);
    }
    row = deps.hosts.get(host);
  }
  if (!given) return { ...sshBase, ok: false, error: errorOf('no_key') };

  const upstream: SshUpstream = {
    remote: repo.remote,
    key: privateKey,
    knownHosts: (row?.keys ?? []).map((k) => `${host} ${k}`).join('\n') + '\n',
  };
  try {
    const { heads } = await deps.lsRemoteSsh(upstream);
    const read = { ...sshBase, ok: true, heads: Object.keys(heads).length, error: null };
    return await afterRead(repo, read, deps, () => sshWrite(upstream, deps));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code = classifyGitError(msg);
    if (code === 'host_key_changed') {
      // The pinned key no longer matches: the regular rescan + inbox flow, and its offered keys in the answer.
      await deps.recheck?.(repo.remote, repo.project_id);
      const offered = deps.hosts.get(host)?.pending_keys;
      if (offered?.length) return untrusted('changed', offered);
    }
    return { ...sshBase, ok: false, error: errorOf(code, msg) };
  }
}

/** A refusal to write in a host's own words (GitHub, GitLab, Gitea / Forgejo, Bitbucket, plain sshd + git-shell). */
const WRITE_REFUSED =
  /read[- ]only|write access|not allowed to push|not allowed to (?:upload|write)|no permission to push|forbidden|\b40[13]\b|permission denied|access denied|authentication failed|unauthori[sz]ed|insufficient|not permitted/i;

/** Git's last words of a failed probe, trimmed (no credential: callers mask it). */
function detailOf(message: string): string {
  return message
    .replace(/^(?:git ls-remote \S+ failed:|git-receive-pack \S+:)\s*/, '')
    .split('\n')
    .map((l) => l.trim())
    .filter(
      (l) =>
        l &&
        !/^(?:fatal: Could not read from remote repository\.|Please make sure you have|and the repository exists\.)/.test(
          l,
        ),
    )
    .slice(-2)
    .join(' ')
    .slice(0, 300);
}

async function httpWrite<R extends AccessTarget>(repo: R, deps: RepoAccessDeps<R>): Promise<Write> {
  if (!deps.pushProbeHttp) return { state: 'unknown', message: 'push not checked' };
  let probe: ReceivePackProbe;
  try {
    probe = await deps.pushProbeHttp(repo);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { state: 'unknown', message: `push not checked: ${detailOf(msg) || 'the remote did not answer'}` };
  }
  if (probe.status === 401 || probe.status === 403) {
    return { state: 'refused', message: `push refused (${probe.status}): the credential cannot write` };
  }
  if (probe.status >= 200 && probe.status < 300 && probe.smart) return { state: 'ok', message: 'push ok' };
  return {
    state: 'unknown',
    message: `push not checked: the remote answered ${probe.status}${probe.smart ? '' : ' (not git smart http)'}`,
  };
}

async function sshWrite<R extends AccessTarget>(up: SshUpstream, deps: RepoAccessDeps<R>): Promise<Write> {
  if (!deps.pushProbeSsh) return { state: 'unknown', message: 'push not checked' };
  try {
    await deps.pushProbeSsh(up);
    return { state: 'ok', message: 'push ok' };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const detail = detailOf(msg);
    if (WRITE_REFUSED.test(msg)) {
      return { state: 'refused', message: `push refused: the key cannot write${detail ? ` (${detail})` : ''}` };
    }
    return { state: 'unknown', message: `push not checked: ${detail || 'git-receive-pack failed'}` };
  }
}

function protectionOf(branch: string, provider: string, access: BranchPushAccess | null): Protection {
  const base = { provider, branch };
  if (!access) {
    return {
      ...base,
      state: 'no_branch',
      message: `${branch} does not exist on ${provider} yet: the first merge creates it`,
    };
  }
  const rule = access.rule ? ` (rule ${access.rule})` : '';
  if (!access.protected) return { ...base, state: 'open', message: `${branch} is not protected` };
  if (access.canPush === true) {
    return { ...base, state: 'protected', message: `${branch} is protected${rule}; ${provider}'s user may push to it` };
  }
  if (access.canPush === false) {
    return {
      ...base,
      state: 'blocked',
      message:
        `${branch} is protected against ${provider}'s user${rule}: merges into it will be refused. ` +
        `Let that user push to ${branch}, use pull requests, or pick another merge target`,
    };
  }
  return {
    ...base,
    state: 'unknown',
    message: `${branch} is protected${rule}; ${provider} does not tell whether its user may push to it`,
  };
}

/**
 * The write half of a successful read (VM-2184): push rights (skipped for read-only and reference repos) and, with a
 * linked integration, branch protection of `merge_to`. A refused push or a merge target the integration may not
 * write makes the answer not ok; `error` stays null (the read worked).
 */
async function afterRead<R extends AccessTarget>(
  target: R,
  read: RepoAccessResult,
  deps: RepoAccessDeps<R>,
  write: () => Promise<Write>,
): Promise<RepoAccessResult> {
  // A saved repo has its role and merge target; a remote tested before its project exists (VM-2185) has neither.
  const repo = target as Partial<Repo>;
  const readOnly = repo.readonly === true || repo.role === 'reference';
  const mergeTo = repo.merge_to;
  const [w, linked] = await Promise.all([
    readOnly
      ? Promise.resolve<Write>({ state: 'skipped', message: 'push not checked: runs never push to this repo' })
      : write(),
    readOnly || !mergeTo || !deps.branchAccess
      ? Promise.resolve(null)
      : deps.branchAccess(target, mergeTo).then(
          (b) => (b ? protectionOf(mergeTo, b.provider, b.access) : null),
          (err: unknown): Protection => ({
            provider: 'the git integration',
            branch: mergeTo,
            state: 'unknown',
            message: `branch protection of ${mergeTo} not checked: ${
              err instanceof Error ? err.message.slice(0, 200) : String(err)
            }`,
          }),
        ),
  ]);
  const blocked = linked?.state === 'blocked' && repo.integration !== 'pull_request';
  return { ...read, ok: read.ok && w.state !== 'refused' && !blocked, write: w, protection: linked };
}
