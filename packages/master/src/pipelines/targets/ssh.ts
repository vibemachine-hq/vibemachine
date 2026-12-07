/**
 * The `ssh` pipeline target (SPEC §17.45.2, task VM-848): a step's command on a host over SSH, from the master with
 * the OpenSSH client (`ssh`, `ssh-keyscan`; both in the master image).
 *
 * - **Host key pinning.** Before every connection a key exchange (`ssh-keyscan`, no authentication) reads the host's
 *   keys. The pin is the step's `host_key`, else what the pipeline pinned for that host and port since (the current
 *   definition), else what an earlier step of the same run pinned. A pin no offered key matches fails the step with
 *   "host key of <host> changed (pinned SHA256:…, got SHA256:…)" and never connects. Without a pin the preferred key
 *   (ed25519, ecdsa, rsa) is pinned on the pipeline (a new version, owner-visible in its history) and used. `ssh`
 *   then trusts only that one key (`StrictHostKeyChecking=yes`, a known_hosts file of one line).
 * - **Credentials only from secrets**: the private key (`key_secret`) or the password (`password_secret`, through an
 *   askpass helper that reads a file) live in a private temp dir for the attempt and are removed after it.
 * - **The command**: the remote side runs `sh -c 'eval "$(cat)"'`; the script comes on stdin inside the encrypted
 *   channel: an `export` preamble with the step's env (shell-quoted, never logged, never in argv), the `$VIBEM_OUTPUT`
 *   wrapper and `sh -c '<command>'`. Its stdin is then at its end.
 * - **Abort** (timeout, cancel, shutdown) kills the local `ssh`, which closes the channel.
 */
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSshPrivateKey } from '@vibem/node';
import type { PipelineCheck, PipelineStep } from '@vibem/shared';
import { hostPattern, lineFingerprint, sshKeyScan, type KeyScan } from '../../git/ssh.js';
import type {
  PipelineStepContext,
  PipelineStepResult,
  PipelineTargetPipeline,
  PipelineTargetRunner,
} from '../targets.js';
import { exportPreamble, MarkerSplitter, outputMarker, shellQuote, wrapCommand } from './shell.js';

/** Where a pin is kept: the pipeline's current definition. */
export interface SshHostKeyPins {
  /** The fingerprint the pipeline's current definition pins for host:port, or null. */
  get(pipelineId: string, host: string, port: number): string | null;
  /** Records a first-use pin on the pipeline (every ssh step to host:port without one). */
  pin(pipelineId: string, host: string, port: number, fingerprint: string): void;
}

export interface SshTargetOptions {
  pins: SshHostKeyPins;
  /** Key exchange only (the default runs `ssh-keyscan`); a fake in unit tests. */
  keyscan?: KeyScan;
  /** The `ssh` binary (default from PATH). */
  sshBin?: string;
  /** Seconds to wait for the TCP connection and the server's answers (default 15). */
  connectTimeoutS?: number;
}

/** Key types in the order a first-use pin prefers them. */
const KEY_ORDER = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'ssh-rsa'];
/** `HostKeyAlgorithms` for a key type (an RSA key signs with SHA-2). */
const hostKeyAlgorithms = (type: string) => (type === 'ssh-rsa' ? 'rsa-sha2-512,rsa-sha2-256,ssh-rsa' : type);
/** Stderr kept to explain a failed connection. */
const STDERR_TAIL = 2000;

type SshSettings = NonNullable<PipelineStep['target']['ssh']>;

function settings(step: PipelineStep): SshSettings {
  const t = step.target.ssh;
  if (!t) throw new Error(`step ${step.name} is not an ssh step`);
  return t;
}

/** The key a pin selects among the offered ones, or why it fails. */
export function chooseHostKey(
  host: string,
  offered: readonly string[],
  pinned: string | null,
): { key: string; fingerprint: string; fresh: boolean } {
  const withFp = offered.map((key) => ({ key, fingerprint: lineFingerprint(key), type: key.split(' ')[0]! }));
  const preferred = [...withFp].sort(
    (a, b) =>
      (KEY_ORDER.indexOf(a.type) + 1 || KEY_ORDER.length + 1) - (KEY_ORDER.indexOf(b.type) + 1 || KEY_ORDER.length + 1),
  )[0];
  if (!preferred) throw new Error(`${host} offered no host key`);
  if (!pinned) return { key: preferred.key, fingerprint: preferred.fingerprint, fresh: true };
  const match = withFp.find((k) => k.fingerprint === pinned.replace(/=+$/, ''));
  if (!match) {
    throw new Error(
      `host key of ${host} changed (pinned ${pinned}, got ${preferred.fingerprint}); not connecting. If the host was ` +
        `really reinstalled, check the new key out of band and set host_key on the step`,
    );
  }
  return { key: match.key, fingerprint: match.fingerprint, fresh: false };
}

export class SshTarget implements PipelineTargetRunner {
  /** Pins an earlier step of a run recorded: `<run>|<host>|<port>` → fingerprint (a run uses its own version). */
  private readonly runPins = new Map<string, string>();

  constructor(private readonly opts: SshTargetOptions) {}

  validate(step: PipelineStep): string[] {
    const t = settings(step);
    const out: string[] = [];
    if (t.via_node) out.push('via_node: connections from a node are not supported yet (VM-1151); leave it out');
    if (t.integration)
      out.push('integration: SSH-host integrations are not supported yet; give host, user and a secret');
    if (t.host.startsWith('-')) out.push('host: must not start with -');
    return out;
  }

  async dryRun(step: PipelineStep, pipeline: PipelineTargetPipeline): Promise<PipelineCheck[]> {
    const t = settings(step);
    const port = t.port ?? 22;
    const pinned = t.host_key ?? (pipeline.id ? this.opts.pins.get(pipeline.id, t.host, port) : null);
    try {
      const keys = await (this.opts.keyscan ?? sshKeyScan)(t.host, port);
      const chosen = chooseHostKey(t.host, keys, pinned);
      if (chosen.fresh && pipeline.id) {
        this.opts.pins.pin(pipeline.id, t.host, port, chosen.fingerprint);
        return [{ check: 'host key', status: 'ok', detail: `pinned ${chosen.fingerprint} of ${t.host} (first use)` }];
      }
      return [{ check: 'host key', status: 'ok', detail: `${t.host} offers the pinned ${chosen.fingerprint}` }];
    } catch (err) {
      return [{ check: 'host key', status: 'error', detail: err instanceof Error ? err.message : String(err) }];
    }
  }

  async run(ctx: PipelineStepContext): Promise<PipelineStepResult> {
    const t = settings(ctx.step);
    const problems = this.validate(ctx.step);
    if (problems.length) throw new Error(`ssh: ${problems.join('; ')}`);
    if (!t.user) throw new Error(`step ${ctx.step.name}: ssh needs a user`);
    if (!t.key_secret && !t.password_secret)
      throw new Error(`step ${ctx.step.name}: ssh needs key_secret or password_secret`);
    const port = t.port ?? 22;
    const runKey = `${ctx.run.id}|${t.host.toLowerCase()}|${port}`;
    const pinned =
      t.host_key ?? this.opts.pins.get(ctx.run.pipeline_id, t.host, port) ?? this.runPins.get(runKey) ?? null;
    const keys = await (this.opts.keyscan ?? sshKeyScan)(t.host, port);
    if (ctx.signal.aborted) throw new Error('aborted');
    const chosen = chooseHostKey(t.host, keys, pinned);
    if (chosen.fresh) {
      this.runPins.set(runKey, chosen.fingerprint);
      this.opts.pins.pin(ctx.run.pipeline_id, t.host, port, chosen.fingerprint);
      ctx.log(`vibem: pinned the host key of ${t.host} on first use: ${chosen.fingerprint}\n`);
    }

    const dir = mkdtempSync(join(tmpdir(), 'vibem-pipeline-ssh-'));
    chmodSync(dir, 0o700);
    try {
      const knownHosts = join(dir, 'known_hosts');
      writeFileSync(knownHosts, `${hostPattern({ host: t.host, port })} ${chosen.key}\n`, { mode: 0o600 });
      const args = [
        '-F',
        '/dev/null',
        '-T',
        '-p',
        String(port),
        '-o',
        'StrictHostKeyChecking=yes',
        '-o',
        `UserKnownHostsFile=${knownHosts}`,
        '-o',
        'GlobalKnownHostsFile=/dev/null',
        '-o',
        'UpdateHostKeys=no',
        '-o',
        `HostKeyAlgorithms=${hostKeyAlgorithms(chosen.key.split(' ')[0]!)}`,
        '-o',
        `ConnectTimeout=${this.opts.connectTimeoutS ?? 15}`,
        '-o',
        'ServerAliveInterval=15',
        '-o',
        'ServerAliveCountMax=4',
        '-o',
        'LogLevel=ERROR',
      ];
      const env: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir };
      if (t.key_secret) {
        const key = join(dir, 'id');
        // A PKCS#8 Ed25519 key (as VibeMachine generates them) in OpenSSH's own format, which every OpenSSH reads.
        const value = openSshPrivateKey(ctx.secret(t.key_secret).trim());
        writeFileSync(key, value.endsWith('\n') ? value : `${value}\n`, { mode: 0o600 });
        args.push(
          '-i',
          key,
          '-o',
          'IdentitiesOnly=yes',
          '-o',
          'IdentityAgent=none',
          '-o',
          'BatchMode=yes',
          '-o',
          'PasswordAuthentication=no',
          '-o',
          'KbdInteractiveAuthentication=no',
        );
      } else {
        const secretFile = join(dir, 'password');
        writeFileSync(secretFile, ctx.secret(t.password_secret!), { mode: 0o600 });
        const askpass = join(dir, 'askpass');
        writeFileSync(askpass, `#!/bin/sh\ncat ${shellQuote(secretFile)}\n`, { mode: 0o700 });
        Object.assign(env, { SSH_ASKPASS: askpass, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: 'none' });
        args.push(
          '-o',
          'PubkeyAuthentication=no',
          '-o',
          'IdentityAgent=none',
          '-o',
          'PreferredAuthentications=password,keyboard-interactive',
          '-o',
          'NumberOfPasswordPrompts=1',
        );
      }
      args.push('--', `${t.user}@${t.host}`, `sh -c ${shellQuote('eval "$(cat)"')}`);
      const marker = outputMarker();
      const script =
        exportPreamble(ctx.env) + wrapCommand(`sh -c ${shellQuote(ctx.step.run ?? 'true')} </dev/null`, marker);
      ctx.log(`vibem: ${t.user}@${t.host}:${port} (host key ${chosen.fingerprint})\n`);
      return await this.spawnSsh(args, env, script, marker, ctx, t.host);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  private spawnSsh(
    args: string[],
    env: Record<string, string>,
    script: string,
    marker: string,
    ctx: PipelineStepContext,
    host: string,
  ): Promise<PipelineStepResult> {
    return new Promise((resolve, reject) => {
      // Its own process group: an abort kills ssh and its helpers (askpass) together.
      const child = spawn(this.opts.sshBin ?? 'ssh', args, { env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
      const split = new MarkerSplitter(marker, (text) => ctx.log(text));
      let stderr = '';
      const kill = () => {
        try {
          process.kill(-child.pid!, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      };
      ctx.signal.addEventListener('abort', kill, { once: true });
      child.stdout.setEncoding('utf8').on('data', (s: string) => split.write(s));
      child.stderr.setEncoding('utf8').on('data', (s: string) => {
        stderr = (stderr + s).slice(-STDERR_TAIL);
        ctx.log(s);
      });
      child.stdin.on('error', () => undefined);
      child.stdin.end(script);
      child.on('error', (err) => {
        ctx.signal.removeEventListener('abort', kill);
        reject(new Error(`ssh could not start: ${err.message}`));
      });
      child.on('close', (code, signal) => {
        ctx.signal.removeEventListener('abort', kill);
        const output = split.end();
        if (ctx.signal.aborted) return reject(new Error('aborted'));
        // 255 without the marker: ssh itself failed (connection, host key, authentication).
        if (!split.done && (code === 255 || code === null)) {
          const why =
            stderr.trim().split('\n').filter(Boolean).at(-1) ?? (signal ? `killed by ${signal}` : 'no output');
          return reject(new Error(`ssh to ${host} failed: ${why}`));
        }
        resolve({ exit_code: code ?? 1, ...(output ? { output } : {}) });
      });
    });
  }

  cleanup(runId: string): Promise<void> {
    for (const key of [...this.runPins.keys()]) if (key.startsWith(`${runId}|`)) this.runPins.delete(key);
    return Promise.resolve();
  }
}
