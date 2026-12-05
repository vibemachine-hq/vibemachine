/**
 * Polling of generic remotes (SPEC §17.33, task 334): remotes without a provider API send no webhooks, so every
 * `git.poll_minutes` (global config, default 5, 0 = off) the master lists the branch heads of each repo with its own
 * credential (`git ls-remote` with that credential) and publishes `repo.pushed` for every branch that moved, appeared
 * or vanished since the previous poll. VibeMachine's own changes are not reported: run branches (`vibem/…`, the agent
 * branch pattern's prefix) and `merge_to` moves to a commit a recent `run.merged` event produced.
 * The first poll after a master start (or a new repo) only records the heads (pushes during downtime are not reported).
 */
import { execFile } from 'node:child_process';
import { resolveConfig, type ConfigOverrides, type Repo } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { parseCredential } from './remote-creds.js';

/** Branch heads of a remote: `branch → sha`. */
export type RemoteHeads = Record<string, string>;

/** Lists the branch heads of an http(s) remote with a credential (the default runs `git ls-remote --heads`). */
export type LsRemote = (url: string, credential: { username: string; password: string }) => Promise<RemoteHeads>;

export interface RemotePollerOptions {
  repos: Pick<Repositories, 'repos' | 'config' | 'events'>;
  vault: { reveal(name: string): string };
  events?: EventBus;
  lsRemote?: LsRemote;
  now?: () => number;
  /** How often the poller checks whether a poll is due (default 30 s). */
  tickMs?: number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

/** How long `run.merged` events count as "our" merge commits. */
const OWN_MERGE_WINDOW_MS = 24 * 3600_000;

/** Events whose `data.commit` is a commit the master itself made with the provider's file API (VM-784). */
const OWN_FILE_COMMIT_EVENTS = ['config.synced', 'memory.exported'];

/**
 * Commits VibeMachine itself produced in `repo` recently: its merges (`run.merged` events of the repo) and the files it
 * committed through the provider API (`config.synced`, `memory.exported` of the project; a sha names one commit, so no
 * repo match is needed). The poller and the push webhooks (VM-784) do not report them as outside pushes.
 */
export function ownMergeShas(repos: Pick<Repositories, 'events'>, repo: Repo, now: number): Set<string> {
  const since = new Date(now - OWN_MERGE_WINDOW_MS).toISOString();
  const out = new Set<string>();
  for (const e of repos.events.list({ type: 'run.merged', project_id: repo.project_id, since })) {
    const data = e.data as { repo?: string; result?: { sha?: string } } | null;
    if (data?.repo === repo.name && data.result?.sha) out.add(data.result.sha);
  }
  for (const type of OWN_FILE_COMMIT_EVENTS) {
    for (const e of repos.events.list({ type, project_id: repo.project_id, since })) {
      const commit = (e.data as { commit?: unknown } | null)?.commit;
      if (typeof commit === 'string' && commit) out.add(commit);
    }
  }
  return out;
}

export class RemotePoller {
  private readonly heads = new Map<string, RemoteHeads>();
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

  /** One pass over every generic repo; returns the number of `repo.pushed` events published. */
  async poll(): Promise<number> {
    const repos = this.opts.repos.repos.listAll().filter((r) => r.credential && /^https?:\/\//i.test(r.remote));
    const live = new Set(repos.map((r) => r.id));
    for (const key of this.heads.keys()) if (!live.has(key.split('\0')[0]!)) this.heads.delete(key);
    let published = 0;
    for (const repo of repos) {
      let current: RemoteHeads;
      try {
        const credential = parseCredential(this.opts.vault.reveal(repo.credential!));
        current = await (this.opts.lsRemote ?? gitLsRemote)(repo.remote, credential);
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
      for (const k of this.heads.keys()) if (k.startsWith(`${repo.id}\0`)) this.heads.delete(k);
      this.heads.set(key, current);
      if (!before) continue;
      published += this.report(repo, before, current);
    }
    return published;
  }

  private report(repo: Repo, before: RemoteHeads, after: RemoteHeads): number {
    const own = this.ownMerges(repo);
    const runPrefix = repo.agent_branch_pattern.split('{run}')[0] ?? '';
    let n = 0;
    for (const branch of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const was = before[branch] ?? null;
      const now = after[branch] ?? null;
      if (was === now) continue;
      if (runPrefix && branch.startsWith(runPrefix)) continue;
      if (now && own.has(now)) continue;
      n++;
      this.opts.events?.publish({
        type: 'repo.pushed',
        actor: 'system',
        project_id: repo.project_id,
        summary:
          now === null
            ? `branch ${branch} of ${repo.name} was deleted on the remote`
            : `${repo.name}: ${branch} ${was === null ? 'created' : 'moved'} on the remote (${now.slice(0, 12)})`,
        data: { repo_id: repo.id, repo: repo.name, branch, before: was, after: now },
      });
    }
    return n;
  }

  private ownMerges(repo: Repo): Set<string> {
    return ownMergeShas(this.opts.repos, repo, (this.opts.now ?? Date.now)());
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

/** What a remote has (task VM-69): its branch heads and the branch its HEAD points at (null: none or empty). */
export interface RemoteInfo {
  head: string | null;
  heads: RemoteHeads;
}

/** `git ls-remote --symref <url> HEAD refs/heads/*` (http(s) only, like {@link gitLsRemote}; 15 s). */
export const gitRemoteInfo = (url: string, credential: { username: string; password: string }): Promise<RemoteInfo> =>
  lsRemote(url, credential, ['--symref', url, 'HEAD', 'refs/heads/*'], 15_000);

function lsRemote(
  url: string,
  credential: { username: string; password: string },
  args: string[],
  timeout: number,
): Promise<RemoteInfo> {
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
        `credential.helper=!f() { test "$1" = get || exit 0; echo "username=$VIBEM_POLL_USER"; echo "password=$VIBEM_POLL_PASS"; }; f`,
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
        const heads: RemoteHeads = {};
        let head: string | null = null;
        for (const line of stdout.split('\n')) {
          const m = /^([0-9a-f]{40,64})\trefs\/heads\/(.+)$/.exec(line.trim());
          if (m) heads[m[2]!] = m[1]!;
          const sym = /^ref: refs\/heads\/(\S+)\tHEAD$/.exec(line.trim());
          if (sym) head = sym[1]!;
        }
        resolve({ head: head && heads[head] ? head : null, heads });
      },
    );
  });
}
