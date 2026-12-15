/**
 * Upstream ancestry for the proxy's force check (VM-1999). A push carries only the commits the upstream lacks, so a run
 * branch that fast-forwarded to `merge_to` after a per-task merge (VM-1603) pushes a pack whose history reaches the old
 * tip only through `merge_to` commits the upstream already has. The proxy then asks here: is the old tip an ancestor
 * of one of the pack's boundary commits ({@link boundaryCommits})? The boundary commits are fetched from the same
 * upstream with the master's credential (https: an `Authorization` header in git's env, never its argv; SSH: the deploy
 * key over {@link withSshGit}) into a commits-only cache per remote (`<dir>/<hash>.git`, `--filter=tree:0` where the
 * server supports it, incremental afterwards), then `git merge-base --is-ancestor`. A commit the upstream lacks fails
 * the fetch: the answer is then no, and the push is refused as before. Calls per remote run one at a time.
 */
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { hostGitExec, type GitExec } from './mirrors.js';
import type { ResolvedUpstream } from './read-proxy.js';
import { withSshGit, type SshGitOptions } from './ssh-git.js';

/** Whether `old` is an ancestor of (or equal to) one of `tips` on the upstream `up`; false when it cannot tell. */
export type PushAncestry = (up: ResolvedUpstream, old: string, tips: readonly string[]) => Promise<boolean>;

export interface PushAncestryOptions {
  /** The caches (`<data>/git-proxy-ancestry`). */
  dir: string;
  exec?: GitExec;
  /** SSH remotes (VM-962 pushes): key dirs and the ssh program; absent = SSH remotes answer false. */
  ssh?: SshGitOptions;
  log?: (msg: string) => void;
}

const SHA = /^[0-9a-f]{40}$/;
/** The remote's name in a cache (its URL is fixed per cache). */
const REMOTE = 'upstream';

/** The {@link PushAncestry} of the master: git in a per-remote cache. */
export function gitPushAncestry(opts: PushAncestryOptions): PushAncestry {
  const exec = opts.exec ?? hostGitExec;
  const queues = new Map<string, Promise<unknown>>();
  const serial = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = queues.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    queues.set(key, tail);
    void tail.then(() => queues.get(key) === tail && queues.delete(key));
    return next;
  };
  return async (up, old, tips) => {
    if (!SHA.test(old) || !tips.length || !tips.every((t) => SHA.test(t))) return false;
    const remote = up.ssh ? up.ssh.remote : up.url;
    if (!remote || (up.ssh && !opts.ssh)) return false;
    const cache = join(opts.dir, `${createHash('sha256').update(remote).digest('hex').slice(0, 24)}.git`);
    return serial(cache, async () => {
      try {
        await mkdir(opts.dir, { recursive: true, mode: 0o700 });
        await exec(['init', '--quiet', '--bare', cache]);
        // A promisor remote with a commits-only filter: the check walks commits, never trees or blobs. Servers without
        // filter support send whole objects (git warns and goes on).
        for (const [k, v] of [
          [`remote.${REMOTE}.url`, remote],
          [`remote.${REMOTE}.promisor`, 'true'],
          [`remote.${REMOTE}.partialclonefilter`, 'tree:0'],
          ['extensions.partialclone', REMOTE],
          ['gc.auto', '0'],
        ] as const) {
          await exec(['-C', cache, 'config', k, v]);
        }
        const fetch = ['-C', cache, 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--filter=tree:0'];
        // Only the commits we name (protocol v2 accepts any reachable commit as a want).
        const wants = [...new Set(tips)];
        if (up.ssh) {
          await withSshGit(opts.ssh!, up.ssh, ({ env, transport }) =>
            exec([...transport, '-c', 'protocol.version=2', ...fetch, REMOTE, ...wants], env),
          );
        } else {
          await exec(['-c', 'protocol.version=2', ...fetch, REMOTE, ...wants], {
            ...(up.authorization
              ? {
                  GIT_CONFIG_COUNT: '1',
                  GIT_CONFIG_KEY_0: 'http.extraHeader',
                  GIT_CONFIG_VALUE_0: `Authorization: ${up.authorization}`,
                }
              : {}),
          });
        }
        // No lazy fetch of missing objects (no credentials here): a missing old commit is simply no ancestor.
        const local = { GIT_NO_LAZY_FETCH: '1' };
        for (const tip of wants) {
          const yes = await exec(['-C', cache, 'merge-base', '--is-ancestor', old, tip], local).then(
            () => true,
            () => false,
          );
          if (yes) return true;
        }
        return false;
      } catch (err) {
        opts.log?.(`push ancestry check failed: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
    });
  };
}
