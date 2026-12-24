/**
 * The `ssh` pipeline target (SPEC §17.45.2, task VM-848): a step's command on a host over SSH, from the master with
 * the OpenSSH client (`ssh`, `ssh-keyscan`; both in the master image).
 *
 * - **Host key pinning** (`host-keys.ts`). The pin is the step's `host_key`, else what the pipeline pinned for that
 *   host and port since (the current definition), else what an earlier step of the same run pinned. A pin recorded
 *   with its public key (`host_public_key`, VM-1203) opens no extra connection: `ssh` trusts only that one key
 *   (`StrictHostKeyChecking=yes`, a known_hosts file of one line) in the connection that logs in, so a changed key
 *   fails there and nothing runs. Without the key (unpinned, or a fingerprint the owner set) one key exchange per host
 *   (`ssh-keyscan`, one key type at a time) finds it, shared by the run's steps; a pin no offered key matches fails the
 *   step with "host key of <host> changed (pinned SHA256:…, got SHA256:…)" before connecting. Without a pin the
 *   preferred key (ed25519, ecdsa, rsa) is pinned on the pipeline with its public key (a new version, owner-visible).
 * - **sshd closed the connection before login** (MaxStartups, PerSourcePenalties of OpenSSH >= 9.8): retried with a
 *   backoff longer than the default penalty; the last error says so. Nothing ran on the host then.
 * - **Credentials only from secrets**: the private key (`key_secret`) or the password (`password_secret`, through an
 *   askpass helper that reads a file) live in a private temp dir for the attempt and are removed after it.
 * - **The command**: the remote side runs `sh -c 'eval "$(cat)"'`; the script comes on stdin inside the encrypted
 *   channel: an `export` preamble with the step's env (shell-quoted, never logged, never in argv), the `$VIBEM_OUTPUT`
 *   wrapper and `sh -c '<command>'`. Its stdin is then at its end.
 * - **Abort** (timeout, cancel, shutdown) kills the local `ssh`, which closes the channel.
 * - **`via_node`** (VM-1151, `via-node.ts`): key scans and the login run in a container on that node instead, with
 *   the same pins, checks and retries (project pipelines only).
 */
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSshPrivateKey } from '@vibem/node';
import type { PipelineCheck, PipelineStep } from '@vibem/shared';
import { hostPattern, type KeyScan } from '../../git/ssh.js';
import type {
  DryRunSecret,
  PipelineStepContext,
  PipelineStepResult,
  PipelineTargetPipeline,
  PipelineTargetRunner,
} from '../targets.js';
import {
  CLOSED_BEFORE_LOGIN,
  HostKeys,
  HostKeyUnchecked,
  hostPublicKeyProblem,
  penaltyHint,
  RETRY_DELAYS_MS,
  sleep,
  type SshHostKeyPins,
} from './host-keys.js';
import { exportPreamble, MarkerSplitter, outputMarker, shellQuote, unstopped, wrapCommand } from './shell.js';
import {
  nodeKeyScan,
  retryDelaysS,
  sshViaNodeScript,
  VIA_NODE_ENV,
  VIA_NODE_MEMORY_MB,
  viaNodeProblem,
  type NodeTransport,
} from './via-node.js';

export { chooseHostKey, type HostKeyPin, type SshHostKeyPins } from './host-keys.js';

export interface SshTargetOptions {
  pins: SshHostKeyPins;
  /** Key exchange only (the default runs `ssh-keyscan`); a fake in unit tests. */
  keyscan?: KeyScan;
  /** Shared with the docker target (one scan cache per master); default: its own from `pins` and `keyscan`. */
  hostKeys?: HostKeys;
  /** The `ssh` binary (default from PATH). */
  sshBin?: string;
  /** Seconds to wait for the TCP connection and the server's answers (default 15). */
  connectTimeoutS?: number;
  /** Waits before retrying a connection sshd closed before login (default 16 s, 32 s). */
  retryDelaysMs?: readonly number[];
  /** Steps `via_node` (VM-1151): the node target's `script.run`; without it such steps are refused. */
  node?: NodeTransport;
}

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

export class SshTarget implements PipelineTargetRunner {
  private readonly hostKeys: HostKeys;

  constructor(private readonly opts: SshTargetOptions) {
    this.hostKeys =
      opts.hostKeys ??
      new HostKeys({
        pins: opts.pins,
        ...(opts.keyscan ? { keyscan: opts.keyscan } : {}),
        ...(opts.retryDelaysMs ? { retryDelaysMs: opts.retryDelaysMs } : {}),
      });
  }

  validate(step: PipelineStep, pipeline?: PipelineTargetPipeline): string[] {
    const t = settings(step);
    const out: string[] = [];
    const via = viaNodeProblem(t.via_node, pipeline ? pipeline.project_id : '', this.opts.node);
    if (via) out.push(via);
    if (t.integration)
      out.push('integration: SSH-host integrations are not supported yet; give host, user and a secret');
    if (t.host.startsWith('-')) out.push('host: must not start with -');
    const keyProblem = hostPublicKeyProblem(t.host_key, t.host_public_key);
    if (keyProblem) out.push(keyProblem);
    return out;
  }

  async dryRun(
    step: PipelineStep,
    pipeline: PipelineTargetPipeline,
    signal?: AbortSignal,
    secret?: DryRunSecret,
  ): Promise<PipelineCheck[]> {
    const t = settings(step);
    if (t.via_node) {
      // A dry-run starts no containers: the key is checked from the node when the step runs.
      const pinned =
        t.host_key ?? (pipeline.id ? this.opts.pins.get(pipeline.id, t.host, t.port ?? 22)?.fingerprint : null);
      return [
        {
          check: 'host key',
          status: 'ok',
          detail: pinned
            ? `${t.host} is checked against the pinned ${pinned} from node ${t.via_node} when the step runs`
            : `${t.host} is reached from node ${t.via_node}: its key is pinned on first use when the step runs`,
        },
      ];
    }
    const port = t.port ?? 22;
    let chosen: { key: string; fingerprint: string; fresh?: boolean };
    let hostCheck: PipelineCheck;
    try {
      chosen = await this.hostKeys.resolve({
        pipelineId: pipeline.id || null,
        host: t.host,
        port,
        hostKey: t.host_key,
        hostPublicKey: t.host_public_key,
        verify: true,
        ...(signal ? { signal } : {}),
      });
      hostCheck =
        chosen.fresh && pipeline.id
          ? { check: 'host key', status: 'ok', detail: `pinned ${chosen.fingerprint} of ${t.host} (first use)` }
          : { check: 'host key', status: 'ok', detail: `${t.host} offers the pinned ${chosen.fingerprint}` };
    } catch (err) {
      const status = err instanceof HostKeyUnchecked ? 'warn' : 'error';
      return [{ check: 'host key', status, detail: err instanceof Error ? err.message : String(err) }];
    }
    // The login itself (VM-2192): `true` as the step's user, nothing else runs.
    if (!secret || !t.user || (!t.key_secret && !t.password_secret)) return [hostCheck];
    return [hostCheck, await this.loginCheck(t, port, chosen, secret, signal)];
  }

  /** Logs in as the step would and runs `true` (VM-2192): ok, or why the host refused with the fix. */
  private async loginCheck(
    t: SshSettings,
    port: number,
    chosen: { key: string; fingerprint: string },
    secret: DryRunSecret,
    signal?: AbortSignal,
  ): Promise<PipelineCheck> {
    const what = t.key_secret ? `key ${t.key_secret}` : `password ${t.password_secret}`;
    let value: string | null;
    try {
      value = secret((t.key_secret ?? t.password_secret)!);
    } catch (err) {
      return { check: 'login', status: 'error', detail: err instanceof Error ? err.message : String(err) };
    }
    if (value === null) {
      return { check: 'login', status: 'warn', detail: `not checked: ${what} is an external ref, read only by a run` };
    }
    const dir = mkdtempSync(join(tmpdir(), 'vibem-pipeline-ssh-'));
    chmodSync(dir, 0o700);
    try {
      const { args, env } = sshConnectArgs(dir, t, port, chosen.key, () => value, this.opts.connectTimeoutS);
      args.push('--', `${t.user}@${t.host}`, 'true');
      const timeoutMs = ((this.opts.connectTimeoutS ?? 15) + 15) * 1000;
      const res = await sshOnce(this.opts.sshBin ?? 'ssh', args, env, timeoutMs, signal);
      if (res.code === 0) return { check: 'login', status: 'ok', detail: `logged in as ${t.user}@${t.host} (${what})` };
      const why = res.stderr.trim().split('\n').filter(Boolean).at(-1) ?? `exit code ${res.code ?? 'none'}`;
      if (CLOSED_BEFORE_LOGIN.test(res.stderr)) {
        return { check: 'login', status: 'warn', detail: `not checked: ${unstopped(why)}. ${penaltyHint(t.host)}` };
      }
      if (
        /permission denied|authentication fail|too many authentication failures|no supported authentication/i.test(
          res.stderr,
        )
      ) {
        return {
          check: 'login',
          status: 'error',
          detail:
            `${t.host} refused the login of ${t.user} with ${what}: ${unstopped(why)}. Fix: check the user and the secret` +
            (t.key_secret
              ? `; the key's public part must be in ~${t.user}/.ssh/authorized_keys on the host`
              : '; the host must allow password logins for this user'),
        };
      }
      return { check: 'login', status: 'error', detail: `ssh to ${t.host} failed: ${why}` };
    } catch (err) {
      return { check: 'login', status: 'error', detail: err instanceof Error ? err.message : String(err) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async run(ctx: PipelineStepContext): Promise<PipelineStepResult> {
    const t = settings(ctx.step);
    const problems = this.validate(ctx.step, { id: ctx.run.pipeline_id, project_id: ctx.run.project_id, name: '' });
    if (problems.length) throw new Error(`ssh: ${problems.join('; ')}`);
    if (!t.user) throw new Error(`step ${ctx.step.name}: ssh needs a user`);
    if (!t.key_secret && !t.password_secret)
      throw new Error(`step ${ctx.step.name}: ssh needs key_secret or password_secret`);
    const port = t.port ?? 22;
    if (t.via_node) return this.runViaNode(ctx, t, t.via_node, port);
    const chosen = await this.hostKeys.resolve({
      runId: ctx.run.id,
      pipelineId: ctx.run.pipeline_id,
      host: t.host,
      port,
      hostKey: t.host_key,
      hostPublicKey: t.host_public_key,
      signal: ctx.signal,
      log: ctx.log,
    });
    if (ctx.signal.aborted) throw new Error('aborted');
    if (chosen.fresh) ctx.log(`vibem: pinned the host key of ${t.host} on first use: ${chosen.fingerprint}\n`);

    const dir = mkdtempSync(join(tmpdir(), 'vibem-pipeline-ssh-'));
    chmodSync(dir, 0o700);
    try {
      const { args, env } = sshConnectArgs(
        dir,
        t,
        port,
        chosen.key,
        (name) => ctx.secret(name),
        this.opts.connectTimeoutS,
      );
      args.push('--', `${t.user}@${t.host}`, `sh -c ${shellQuote('eval "$(cat)"')}`);
      const marker = outputMarker();
      const script =
        exportPreamble(ctx.env) + wrapCommand(`sh -c ${shellQuote(ctx.step.run ?? 'true')} </dev/null`, marker);
      ctx.log(`vibem: ${t.user}@${t.host}:${port} (host key ${chosen.fingerprint})\n`);
      const delays = this.opts.retryDelaysMs ?? RETRY_DELAYS_MS;
      for (let attempt = 0; ; attempt++) {
        const res = await this.spawnSsh(args, env, script, marker, ctx, t.host, chosen.fingerprint);
        if (!('closedBeforeLogin' in res)) return res;
        const delay = delays[attempt];
        if (delay === undefined)
          throw new Error(`ssh to ${t.host} failed: ${unstopped(res.closedBeforeLogin)}. ${penaltyHint(t.host)}`);
        ctx.log(`vibem: ${penaltyHint(t.host)}; connecting again in ${Math.round(delay / 1000)} s\n`);
        await sleep(delay, ctx.signal);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** The step from a container on `viaNode` (VM-1151): key scans and the login there. */
  private async runViaNode(
    ctx: PipelineStepContext,
    t: SshSettings,
    viaNode: string,
    port: number,
  ): Promise<PipelineStepResult> {
    const node = this.opts.node;
    if (!node) throw new Error('via_node: this master has no node transport');
    // Its own key scans (from the node), the same pins: a scan from the master may see another host or none.
    const hostKeys = new HostKeys({
      pins: this.opts.pins,
      keyscan: nodeKeyScan(node, ctx, viaNode),
      ...(this.opts.retryDelaysMs ? { retryDelaysMs: this.opts.retryDelaysMs } : {}),
    });
    const chosen = await hostKeys.resolve({
      runId: ctx.run.id,
      pipelineId: ctx.run.pipeline_id,
      host: t.host,
      port,
      hostKey: t.host_key,
      hostPublicKey: t.host_public_key,
      signal: ctx.signal,
      log: ctx.log,
    });
    if (ctx.signal.aborted) throw new Error('aborted');
    if (chosen.fresh) ctx.log(`vibem: pinned the host key of ${t.host} on first use: ${chosen.fingerprint}\n`);
    const marker = outputMarker();
    const env: Record<string, string> = {
      [VIA_NODE_ENV.knownHosts]: `${hostPattern({ host: t.host, port })} ${chosen.key}`,
      [VIA_NODE_ENV.script]:
        exportPreamble(ctx.env) + wrapCommand(`sh -c ${shellQuote(ctx.step.run ?? 'true')} </dev/null`, marker),
    };
    if (t.key_secret) env[VIA_NODE_ENV.sshKey] = openSshPrivateKey(ctx.secret(t.key_secret).trim());
    else env[VIA_NODE_ENV.password] = ctx.secret(t.password_secret!);
    const script = sshViaNodeScript({
      host: t.host,
      port,
      user: t.user!,
      knownHosts: env[VIA_NODE_ENV.knownHosts]!,
      keyType: chosen.key.split(' ')[0]!,
      fingerprint: chosen.fingerprint,
      auth: t.key_secret ? 'key' : 'password',
      connectTimeoutS: this.opts.connectTimeoutS ?? 15,
      retryDelaysS: retryDelaysS(this.opts.retryDelaysMs),
      marker,
    });
    return node.runOnNode(
      // The step's env goes only into the remote script (inside the encrypted channel), not the container's env.
      { ...ctx, env: {} },
      { node: viaNode, memory_mb: VIA_NODE_MEMORY_MB },
      {
        what: 'ssh via_node',
        scratch: true,
        env,
        command: { script, display: `${t.user}@${t.host}:${port} (from node ${viaNode}): ${ctx.step.run ?? 'true'}` },
      },
    );
  }

  private spawnSsh(
    args: string[],
    env: Record<string, string>,
    script: string,
    marker: string,
    ctx: PipelineStepContext,
    host: string,
    fingerprint: string,
  ): Promise<PipelineStepResult | { closedBeforeLogin: string }> {
    return new Promise((resolve, reject) => {
      // Its own process group: an abort kills ssh and its helpers (askpass) together.
      const child = spawn(this.opts.sshBin ?? 'ssh', args, { env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
      const split = new MarkerSplitter(marker, (text) => ctx.log(text));
      let stderr = '';
      let stdout = false;
      const kill = () => {
        try {
          process.kill(-child.pid!, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      };
      ctx.signal.addEventListener('abort', kill, { once: true });
      child.stdout.setEncoding('utf8').on('data', (s: string) => {
        stdout = true;
        split.write(s);
      });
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
          // sshd hung up before any login (MaxStartups, PerSourcePenalties): nothing ran, so another try is safe.
          if (code === 255 && !stdout && CLOSED_BEFORE_LOGIN.test(stderr) && !/Connection to \S+ closed/.test(stderr))
            return resolve({ closedBeforeLogin: why });
          // The pinned key alone is trusted: a host that offers another one fails in the key exchange, before login.
          if (/host key verification failed|identification has changed|no matching host key type/i.test(stderr))
            return reject(
              new Error(
                `host key of ${host} changed (pinned ${fingerprint}): ${unstopped(why)}; not logged in. If the host was really ` +
                  `reinstalled, check the new key out of band and set host_key on the step`,
              ),
            );
          return reject(new Error(`ssh to ${host} failed: ${why}`));
        }
        resolve({ exit_code: code ?? 1, ...(output ? { output } : {}) });
      });
    });
  }

  cleanup(runId: string): Promise<void> {
    this.hostKeys.forgetRun(runId);
    return Promise.resolve();
  }
}

/**
 * The `ssh` options of a login to the step's host (one pinned host key, the step's key or password only); the files
 * go into `dir`, which the caller removes.
 */
export function sshConnectArgs(
  dir: string,
  t: Pick<SshSettings, 'host' | 'key_secret' | 'password_secret'>,
  port: number,
  hostKey: string,
  secret: (name: string) => string,
  connectTimeoutS = 15,
): { args: string[]; env: Record<string, string> } {
  const knownHosts = join(dir, 'known_hosts');
  writeFileSync(knownHosts, `${hostPattern({ host: t.host, port })} ${hostKey}\n`, { mode: 0o600 });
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
    `HostKeyAlgorithms=${hostKeyAlgorithms(hostKey.split(' ')[0]!)}`,
    '-o',
    `ConnectTimeout=${connectTimeoutS}`,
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
    const value = openSshPrivateKey(secret(t.key_secret).trim());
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
    writeFileSync(secretFile, secret(t.password_secret!), { mode: 0o600 });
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
  return { args, env };
}

/** One `ssh` with stdin closed: its exit code, stdout head and stderr tail; killed after `timeoutMs` or on abort. */
export function sshOnce(
  bin: string,
  args: string[],
  env: Record<string, string>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let stdout = '';
    let stderr = '';
    const kill = () => {
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };
    const timer = setTimeout(kill, timeoutMs);
    signal?.addEventListener('abort', kill, { once: true });
    child.stdout.setEncoding('utf8').on('data', (d: string) => {
      if (stdout.length < STDERR_TAIL) stdout += d;
    });
    child.stderr.setEncoding('utf8').on('data', (d: string) => {
      stderr = (stderr + d).slice(-STDERR_TAIL);
    });
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', kill);
    };
    child.on('error', (err) => {
      done();
      reject(new Error(`ssh could not start: ${err.message}`));
    });
    child.on('close', (code) => {
      done();
      resolve({ code, stdout: stdout.slice(0, STDERR_TAIL), stderr });
    });
  });
}

/** ssh's own refusal of a login (not the remote command's). */
export const SSH_LOGIN_REFUSED =
  /permission denied \((?:publickey|password|keyboard-interactive|[a-z,-]+)\)|authentication fail|too many authentication failures|no supported authentication/i;
/** ssh could not reach the host at all. */
export const SSH_UNREACHABLE =
  /could not resolve hostname|connection refused|connection timed out|operation timed out|no route to host|network is unreachable/i;
