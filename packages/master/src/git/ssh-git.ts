/**
 * git over SSH on the master with a repo's deploy key (VM-963 merges, VM-964 the remote poller and mirror sources):
 * a fresh 0700 dir per call with the key (OpenSSH format, 0600) and the pinned known_hosts lines, and the env that
 * makes git run ssh with the bridge's locked-down options ({@link sshArgv}: no config, agent, other identities,
 * proxies or forwards; strict host key checking against the pinned keys only). The dir is removed when the call ends;
 * a host key mismatch triggers `onHostKeyFailure` (the master's rescan + inbox flow, task 323).
 */
import { randomBytes } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openSshPrivateKey } from '@vibem/node';
import { sshArgv, sshTarget, type SshUpstream } from './ssh-bridge.js';
import { HOST_KEY_FAILURE } from './ssh.js';

export interface SshGitOptions {
  /** Where per-call dirs live (e.g. `<data>/ssh-merge`, 0700). */
  dir: string;
  /** The program git runs for SSH (default `ssh`; tests: a script that runs the remote command locally). */
  sshProgram?: string;
  /** "Host key verification failed" for `remote`. */
  onHostKeyFailure?: (remote: string) => void;
}

export interface SshGitSession {
  /** The per-call dir (git may keep a throwaway repo in it; removed afterwards). */
  work: string;
  /** Env for git: no host config or prompts, `GIT_SSH_COMMAND` with the locked-down options. */
  env: Record<string, string>;
  /** `-c` pairs that allow the SSH transport only (put them before the git subcommand). */
  transport: string[];
}

/** Single-quotes a word for the shell git runs `GIT_SSH_COMMAND` with. */
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Runs `fn` with git set up for the SSH remote `up.remote` (see the module comment). */
export async function withSshGit<T>(
  opts: SshGitOptions,
  up: SshUpstream,
  fn: (session: SshGitSession) => Promise<T>,
): Promise<T> {
  const target = sshTarget(up.remote);
  if (!target) throw new Error(`not an SSH remote: ${up.remote}`);
  const work = join(opts.dir, `ssh-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`);
  await mkdir(opts.dir, { recursive: true, mode: 0o700 });
  await mkdir(work, { mode: 0o700 });
  try {
    const keyFile = join(work, 'id_deploy');
    const knownFile = join(work, 'known_hosts');
    const material = openSshPrivateKey(up.key);
    await writeFile(keyFile, material.endsWith('\n') ? material : `${material}\n`, { mode: 0o600 });
    await writeFile(knownFile, up.knownHosts, { mode: 0o600 });
    // git appends `[-p port] [user@]host command` itself: only the options before `-p` go into GIT_SSH_COMMAND.
    const argv = sshArgv(target, keyFile, knownFile, '');
    const options = argv.slice(0, argv.indexOf('-p'));
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: work,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_SSH_VARIANT: 'ssh',
      GIT_SSH_COMMAND: [opts.sshProgram ?? 'ssh', ...options].map(sq).join(' '),
    };
    return await fn({
      work,
      env,
      transport: ['-c', 'protocol.allow=never', '-c', 'protocol.ssh.allow=always', '-c', 'core.hooksPath=/dev/null'],
    });
  } catch (err) {
    if (HOST_KEY_FAILURE.test((err as Error).message)) opts.onHostKeyFailure?.(up.remote);
    throw err;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
