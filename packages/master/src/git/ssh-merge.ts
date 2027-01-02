/**
 * Merges of SSH remotes on the master (task VM-963, VM-954 phase 4): the project's deploy key and the pinned host keys
 * never leave the master, so the post-run merge of an SSH repo (formerly `git.merge` on the run's node, task 333) runs
 * here, like the built-in provider's server merges: a throwaway bare repo per merge under `<data>/ssh-merge/`, fetched
 * fresh from the remote over SSH with full history (merge-base), `head` merged into `base` — up to date, fast-forward,
 * else a merge commit built with `git merge-tree` (no worktree) — and `base` pushed without force (a `base` that moved
 * meanwhile is refused by the remote and reported as an error). A conflict changes nothing; `files` lists what `head`
 * changes. With `deleteHead` the merged branch is deleted on the remote (best effort). The key file (0600 in a 0700
 * dir) and the repo are removed when the merge ends.
 *
 * ssh runs with the bridge's locked-down options ({@link sshArgv}: no config, agent, other identities, proxies or
 * forwards; strict host key checking against the pinned keys only). A host key mismatch triggers
 * {@link SshMergerOptions.onHostKeyFailure} (the master's rescan + inbox flow, task 323).
 */
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { gitIdentityEnv, type GitIdentity, type MergeBranchResult } from '@vibem/shared';
import { mergeHead } from '@vibem/shared/node';
import { mergeCleanup } from './provider-http.js';
import { sshTarget, type SshUpstream } from './ssh-bridge.js';
import { withSshGit } from './ssh-git.js';

const SAFE_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/;
/** One git call of a merge at most (a fetch of a big repo included). */
const GIT_TIMEOUT_MS = 15 * 60_000;

export interface SshMergeInput {
  head: string;
  base: string;
  /** Subject of a merge commit (fast-forwards create none). */
  title: string;
  deleteHead?: boolean;
  sha?: string;
  /** Author and committer of a merge commit (VM-1337: the project's `git.identity`); default the built-in one. */
  identity?: GitIdentity;
}

export interface SshMergerOptions {
  /** Where per-merge dirs live (`<data>/ssh-merge`, 0700). */
  dir: string;
  /**
   * The program git runs for SSH (default `ssh`): tests point it at a script that runs the remote command locally.
   * The locked-down options and the key/known_hosts files are always appended.
   */
  sshProgram?: string;
  /** "Host key verification failed" for `remote`: the master rescans and asks the owner (KnownHosts.recheck). */
  onHostKeyFailure?: (remote: string) => void;
}

class SshMergeError extends Error {}

export class SshMerger {
  constructor(private readonly opts: SshMergerOptions) {}

  /** Merges `head` into `base` on the SSH remote `up.remote` with the project's deploy key (see the module comment). */
  async merge(up: SshUpstream, input: SshMergeInput): Promise<MergeBranchResult> {
    for (const b of [input.head, input.base]) {
      if (!SAFE_BRANCH.test(b) || b.includes('..') || b.endsWith('.lock')) {
        throw new SshMergeError(`invalid branch name: ${b}`);
      }
    }
    if (!sshTarget(up.remote)) throw new SshMergeError(`not an SSH remote: ${up.remote}`);
    return withSshGit(this.opts, up, ({ work, env }) =>
      this.mergeIn(join(work, 'repo.git'), up.remote, input, { ...env, ...gitIdentityEnv(input.identity) }),
    );
  }

  private async mergeIn(
    dir: string,
    remote: string,
    input: SshMergeInput,
    env: NodeJS.ProcessEnv,
  ): Promise<MergeBranchResult> {
    // Only SSH to the record remote: no other transport, no hooks or config from anywhere but this command line.
    const transport = [
      '-c',
      'protocol.allow=never',
      '-c',
      'protocol.ssh.allow=always',
      '-c',
      'core.hooksPath=/dev/null',
    ];
    const git = (args: string[]) => run(['-c', 'core.hooksPath=/dev/null', ...args], env);
    await git(['init', '--quiet', '--bare', dir]);
    await git([
      ...transport,
      '-C',
      dir,
      'fetch',
      '--quiet',
      '--no-tags',
      remote,
      '+refs/heads/*:refs/remotes/origin/*',
    ]);
    const resolve = (b: string) =>
      git(['-C', dir, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${b}^{commit}`]).then(
        (out) => out.trim(),
        () => null,
      );
    const tip = await resolve(input.head);
    const base = await resolve(input.base);
    if (!tip) return { status: 'missing', message: `branch ${input.head} does not exist` };
    const head = await mergeHead((args) => git(['-C', dir, ...args]), tip, input.sha);
    if (!head) return { status: 'missing', message: `commit ${input.sha} is not on branch ${input.head}` };
    const push = (refspec: string) => git([...transport, '-C', dir, 'push', '--quiet', remote, refspec]);
    // Git cannot change the remote's default branch: one it refuses to delete is a warning of the merge (VM-3177).
    const deleteHead = async (): Promise<{ cleanup?: string }> => {
      const r = await mergeCleanup(
        input.deleteHead === true && head === tip && (() => push(`:refs/heads/${input.head}`)),
      );
      return /remote ref does not exist/i.test(r.cleanup ?? '') ? {} : r;
    };
    if (!base) {
      // The base branch does not exist yet (an empty remote, task VM-69): the merge creates it at `head`.
      await push(`${head}:refs/heads/${input.base}`);
      return { status: 'fast_forward', sha: head, ...(await deleteHead()) };
    }
    const isAncestor = (a: string, b: string) =>
      git(['-C', dir, 'merge-base', '--is-ancestor', a, b]).then(
        () => true,
        () => false,
      );
    if (await isAncestor(head, base)) {
      return { status: 'up_to_date', ...(await deleteHead()) };
    }
    let sha: string;
    let status: 'fast_forward' | 'merged';
    if (await isAncestor(base, head)) {
      sha = head;
      status = 'fast_forward';
    } else {
      const tree = await git(['-C', dir, 'merge-tree', '--write-tree', '--no-messages', base, head]).then(
        (out) => out.split('\n')[0]!.trim(),
        () => null,
      );
      if (!tree || !/^[0-9a-f]{40,64}$/.test(tree)) {
        const mergeBase = (await git(['-C', dir, 'merge-base', base, head]).catch(() => '')).trim();
        const files = (await git(['-C', dir, 'diff', '--name-only', '-z', mergeBase || base, head]).catch(() => ''))
          .split('\0')
          .filter(Boolean);
        return { status: 'conflict', files };
      }
      sha = (await git(['-C', dir, 'commit-tree', tree, '-p', base, '-p', head, '-m', input.title])).trim();
      status = 'merged';
    }
    await push(`${sha}:refs/heads/${input.base}`);
    return { status, sha, ...(await deleteHead()) };
  }
}

function run(args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      { env, timeout: GIT_TIMEOUT_MS, maxBuffer: 64 << 20, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        const sub = args.find((a) => /^[a-z][a-z-]+$/.test(a) && !a.startsWith('-')) ?? 'git';
        const text = stderr
          .split('\n')
          .filter((l) => l.trim() && !l.startsWith('@@@'))
          .join('\n')
          .trim();
        reject(new SshMergeError(`git ${sub} failed: ${(text || err.message).slice(0, 2000)}`));
      },
    );
  });
}
