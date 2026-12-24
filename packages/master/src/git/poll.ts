/**
 * Polling of generic remotes (SPEC §17.33, task 334): remotes without a provider API send no webhooks, so every
 * `git.poll_minutes` (global config, default 5, 0 = off) the master lists the branch heads of each repo with its own
 * credential (`git ls-remote` with that credential) and publishes `repo.pushed` for every branch that moved, appeared
 * or vanished since the previous poll. VibeMachine's own changes are not reported: run branches (`vibem/…`, the agent
 * branch pattern's prefix) and `merge_to` moves to a commit a recent `run.merged` event produced.
 * Tags too (VM-1128): new or moved tags publish `repo.tagged` (the commit a tag points to; deleted tags are not reported).
 * The first poll after a master start (or a new repo) only records the heads and tags (pushes during downtime are not
 * reported).
 * SSH remotes (VM-964, VM-954 phase 5): with `sshUpstream` the master lists them too — `git ls-remote` over SSH with the
 * repo's key (its own vault key, else the project's deploy key) and the pinned host keys only (`ssh-git.ts`).
 */
import { execFile } from 'node:child_process';
import { resolveConfig, type ConfigOverrides, type Repo } from '@vibem/shared';
import { envCredentialHelper } from '@vibem/shared/node';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { diffRefs, publishRefUpdates } from './ref-events.js';
import { parseCredential } from './remote-creds.js';
import type { SshUpstream } from './ssh-bridge.js';
import { withSshGit, type SshGitOptions } from './ssh-git.js';
import { sshRemote } from './ssh.js';

export { ownMergeShas } from './ref-events.js';

/** Branch heads of a remote: `branch → sha`. */
export type RemoteHeads = Record<string, string>;

/** Lists the branch heads of an http(s) remote with a credential (the default runs `git ls-remote --heads`). */
export type LsRemote = (url: string, credential: { username: string; password: string }) => Promise<RemoteHeads>;

export interface RemotePollerOptions {
  repos: Pick<Repositories, 'repos' | 'config' | 'events'>;
  vault: { reveal(name: string): string };
  events?: EventBus;
  lsRemote?: LsRemote;
  /**
   * Lists the tags of a remote (`tag → commit`; default `git ls-remote --tags`). An injected `lsRemote` without
   * `lsTags` polls heads only.
   */
  lsTags?: LsRemote;
  /**
   * SSH repos (VM-964): the repo's remote with its key and pinned host keys (null = cannot reach it: skipped and
   * logged). Absent = http(s) repos only.
   */
  sshUpstream?: (repo: Repo) => SshUpstream | null;
  /** Lists the heads and tags of an SSH remote (default `git ls-remote` over SSH, {@link sshLsRemote}). */
  lsRemoteSsh?: (up: SshUpstream) => Promise<{ heads: RemoteHeads; tags: RemoteHeads }>;
  /** Key dirs, ssh program and the host key failure hook of the default {@link lsRemoteSsh}. */
  ssh?: SshGitOptions;
  now?: () => number;
  /** How often the poller checks whether a poll is due (default 30 s). */
  tickMs?: number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

export class RemotePoller {
  private readonly heads = new Map<string, RemoteHeads>();
  private readonly tags = new Map<string, RemoteHeads>();
  private timer: NodeJS.Timeout | undefined;
  private last = 0;
  private running: Promise<void> | undefined;

  constructor(private readonly opts: RemotePollerOptions) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.opts.tickMs ?? 30_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Polls when `git.poll_minutes` has passed since the last poll (one poll at a time). */
  tick(): Promise<void> {
    const minutes = this.pollMinutes();
    const now = (this.opts.now ?? Date.now)();
    if (!minutes || this.running || now - this.last < minutes * 60_000) return this.running ?? Promise.resolve();
    this.last = now;
    const running = this.poll()
      .then(() => undefined)
      .finally(() => (this.running = undefined));
    this.running = running;
    return running;
  }

  /** One pass over every generic repo; returns the number of `repo.pushed` and `repo.tagged` events published. */
  async poll(): Promise<number> {
    const ssh = this.opts.sshUpstream;
    const repos = this.opts.repos.repos
      .listAll()
      .filter((r) => (r.credential && /^https?:\/\//i.test(r.remote)) || (ssh && sshRemote(r.remote)));
    const live = new Set(repos.map((r) => r.id));
    for (const map of [this.heads, this.tags]) {
      for (const key of map.keys()) if (!live.has(key.split('\0')[0]!)) map.delete(key);
    }
    let published = 0;
    for (const repo of repos) {
      let current: RemoteHeads;
      let tags: RemoteHeads | null = null;
      try {
        if (ssh && sshRemote(repo.remote)) {
          const up = ssh(repo);
          if (!up) throw new Error('no deploy key or host key for this SSH remote on the master');
          const listed = await (this.opts.lsRemoteSsh ?? ((u) => sshLsRemote(this.sshOptions(), u)))(up);
          current = listed.heads;
          tags = listed.tags;
        } else {
          const credential = parseCredential(this.opts.vault.reveal(repo.credential!));
          current = await (this.opts.lsRemote ?? gitLsRemote)(repo.remote, credential);
          const lsTags = this.opts.lsTags ?? (this.opts.lsRemote ? undefined : gitLsTags);
          if (lsTags) tags = await lsTags(repo.remote, credential);
        }
      } catch (err) {
        this.opts.log?.('remote poll failed', {
          repo_id: repo.id,
          repo: repo.name,
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
      const key = `${repo.id}\0${repo.remote}`;
      const before = this.heads.get(key);
      const tagsBefore = this.tags.get(key);
      for (const map of [this.heads, this.tags]) {
        for (const k of map.keys()) if (k.startsWith(`${repo.id}\0`)) map.delete(k);
      }
      this.heads.set(key, current);
      if (tags) this.tags.set(key, tags);
      const updates = [
        ...(before ? diffRefs('refs/heads/', before, current) : []),
        ...(tags && tagsBefore ? diffRefs('refs/tags/', tagsBefore, tags) : []),
      ];
      if (updates.length === 0) continue;
      published += publishRefUpdates(
        { repos: this.opts.repos, events: this.opts.events, ...(this.opts.now ? { now: this.opts.now } : {}) },
        repo,
        updates,
        'on the remote',
      );
    }
    return published;
  }

  private sshOptions(): SshGitOptions {
    if (!this.opts.ssh) throw new Error('SSH polling needs a key directory on the master');
    return this.opts.ssh;
  }

  private pollMinutes(): number {
    try {
      const global = this.opts.repos.config.get()?.data as ConfigOverrides | undefined;
      return resolveConfig(global ? { global } : {}).config.git.poll_minutes;
    } catch {
      return 0; // invalid global config: the config API reports it
    }
  }
}

/**
 * `git ls-remote --heads <url>` with the credential handed over by an inline helper (env only, never argv or disk),
 * without the host's config or terminal prompts; http(s) transports only.
 */
export const gitLsRemote: LsRemote = (url, credential) =>
  lsRemote(url, credential, ['--heads', url], 60_000).then(({ heads }) => heads);

/**
 * `git ls-remote --tags <url>` like {@link gitLsRemote}: `tag → commit` (an annotated tag's peeled commit, VM-1128).
 */
export const gitLsTags: LsRemote = (url, credential) =>
  lsRemote(url, credential, ['--tags', url], 60_000).then(({ tags }) => tags);

/** What a remote has (task VM-69): its branch heads and the branch its HEAD points at (null: none or empty). */
export interface RemoteInfo {
  head: string | null;
  heads: RemoteHeads;
}

/** `git ls-remote --symref <url> HEAD refs/heads/*` (http(s) only, like {@link gitLsRemote}; 15 s). */
export const gitRemoteInfo = (url: string, credential: { username: string; password: string }): Promise<RemoteInfo> =>
  lsRemote(url, credential, ['--symref', url, 'HEAD', 'refs/heads/*'], 15_000).then(({ head, heads }) => ({
    head,
    heads,
  }));

function lsRemote(
  url: string,
  credential: { username: string; password: string },
  args: string[],
  timeout: number,
): Promise<RemoteInfo & { tags: RemoteHeads }> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      [
        '-c',
        'protocol.allow=never',
        '-c',
        'protocol.http.allow=always',
        '-c',
        'protocol.https.allow=always',
        '-c',
        'credential.helper=',
        '-c',
        `credential.helper=${envCredentialHelper('VIBEM_POLL_USER', 'VIBEM_POLL_PASS')}`,
        'ls-remote',
        ...args,
      ],
      {
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: process.env.HOME ?? '/tmp',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_TERMINAL_PROMPT: '0',
          VIBEM_POLL_USER: credential.username,
          VIBEM_POLL_PASS: credential.password,
        },
        timeout,
        maxBuffer: 8 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(
            new Error(
              `git ls-remote ${url} failed: ${String(stderr || err.message)
                .trim()
                .slice(0, 500)}`,
            ),
          );
          return;
        }
        resolve(parseLsRemote(stdout));
      },
    );
  });
}

/** `git ls-remote` output → heads, tags (annotated tags peeled) and the branch HEAD points at. */
export function parseLsRemote(stdout: string): RemoteInfo & { tags: RemoteHeads } {
  const heads: RemoteHeads = {};
  const tags: RemoteHeads = {};
  const peeled: RemoteHeads = {};
  let head: string | null = null;
  for (const line of stdout.split('\n')) {
    const m = /^([0-9a-f]{40,64})\trefs\/heads\/(.+)$/.exec(line.trim());
    if (m) heads[m[2]!] = m[1]!;
    const t = /^([0-9a-f]{40,64})\trefs\/tags\/(.+?)(\^\{\})?$/.exec(line.trim());
    if (t) (t[3] ? peeled : tags)[t[2]!] = t[1]!;
    const sym = /^ref: refs\/heads\/(\S+)\tHEAD$/.exec(line.trim());
    if (sym) head = sym[1]!;
  }
  return { head: head && heads[head] ? head : null, heads, tags: { ...tags, ...peeled } };
}

/**
 * `git ls-remote --heads --tags` of an SSH remote (VM-964) with the repo's key and the pinned host keys only, through
 * {@link withSshGit} (no host config, agent or other identities; strict host key checking; 60 s).
 */
export function sshLsRemote(opts: SshGitOptions, up: SshUpstream): Promise<{ heads: RemoteHeads; tags: RemoteHeads }> {
  return withSshGit(
    opts,
    up,
    ({ env, transport }) =>
      new Promise((resolve, reject) => {
        execFile(
          'git',
          [...transport, 'ls-remote', '--heads', '--tags', up.remote],
          { env, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 },
          (err, stdout, stderr) => {
            if (err) {
              reject(
                new Error(
                  `git ls-remote ${up.remote} failed: ${String(stderr || err.message)
                    .trim()
                    .slice(0, 500)}`,
                ),
              );
              return;
            }
            const { heads, tags } = parseLsRemote(stdout);
            resolve({ heads, tags });
          },
        );
      }),
  );
}

/**
 * Push rights of an SSH remote without pushing (VM-2184): `git ls-remote --upload-pack=git-receive-pack` runs the
 * remote's receive-pack (the host checks write access before it answers), reads its ref advertisement and ends the
 * session with an empty command list. Resolves when the key may write; rejects with the host's message.
 */
export function sshReceivePackProbe(opts: SshGitOptions, up: SshUpstream): Promise<void> {
  return withSshGit(
    opts,
    up,
    ({ env, transport }) =>
      new Promise((resolve, reject) => {
        execFile(
          'git',
          [...transport, 'ls-remote', '--upload-pack=git-receive-pack', up.remote],
          { env, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 },
          (err, _stdout, stderr) => {
            if (err) {
              reject(
                new Error(
                  `git-receive-pack ${up.remote}: ${String(stderr || err.message)
                    .trim()
                    .slice(0, 500)}`,
                ),
              );
              return;
            }
            resolve();
          },
        );
      }),
  );
}

/**
 * Push rights of an http(s) remote without pushing (VM-2184): `GET <remote>/info/refs?service=git-receive-pack`, the
 * first request of every smart-http push. Hosts answer 401/403 to a credential that may not write (and to none), 200
 * with the receive-pack advertisement to one that may. The body is not read.
 */
export async function httpReceivePackProbe(
  remote: string,
  credential: { username: string; password: string },
  fetchFn: typeof fetch = fetch,
  timeoutMs = 15_000,
): Promise<{ status: number; smart: boolean }> {
  const url = new URL(remote);
  const username = credential.username || decodeURIComponent(url.username);
  const password = credential.password || decodeURIComponent(url.password);
  url.username = '';
  url.password = '';
  url.hash = '';
  url.search = '';
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/info/refs`;
  url.searchParams.set('service', 'git-receive-pack');
  const headers: Record<string, string> = { 'user-agent': 'git/2.43 (vibem access test)', 'git-protocol': 'version=0' };
  if (username || password) {
    headers.authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  }
  const res = await fetchFn(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
  await res.body?.cancel().catch(() => {});
  const type = res.headers.get('content-type') ?? '';
  return { status: res.status, smart: type.includes('application/x-git-receive-pack-advertisement') };
}
