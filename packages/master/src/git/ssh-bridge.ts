/**
 * SSH remotes through the master's git proxy (task VM-960, VM-954 option a1): the run talks smart HTTP to the proxy as
 * for https repos; for each request the master opens one SSH channel to the remote with the project's deploy key and
 * the pinned host keys only (`StrictHostKeyChecking=yes`) and runs `git-upload-pack '<path>'` (or `git-receive-pack`) there. No cache, no disk
 * beyond a per-request key file (0600 in a 0700 dir, removed when the channel ends); the key never leaves the master.
 *
 * Smart HTTP is stateless, the SSH service stateful (`gitprotocol-http(5)`, `gitprotocol-v2(5)`):
 * - `GET …/info/refs`: the remote's advertisement (up to its flush-pkt) is the answer; v0 gets git http-backend's
 *   `# service=` header first, v2 none. stdin then ends the session cleanly (`0000` for v0, EOF for v2).
 * - `POST …/git-upload-pack`: the advertisement is dropped, the (gunzipped) request body written, stdin closed and the
 *   answer streamed back. An intermediate v0 negotiation round makes upload-pack exit 128 after its ACK/NAK lines
 *   ("remote end hung up"): not a failure once bytes reached the client.
 * - `POST …/git-receive-pack` (task VM-962): the same, with the push the proxy buffered, inflated and checked first
 *   (VM-806 rules); receive-pack's report-status goes back as is, its exit code is the push's audited result.
 * - `GIT_PROTOCOL` from the client's `Git-Protocol` header (allow-listed) goes along with `SendEnv`; a server that drops
 *   it answers v0, which the client accepts.
 * Failures before any byte reached the client answer 502 with a hint (git prints a failed advertisement's body); a host
 * key mismatch also triggers {@link SshBridgeOptions.onHostKeyFailure} (the master's rescan + inbox flow, task 323).
 * Evidence: docs/research/vm-954/bridge-experiment.md.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createGunzip } from 'node:zlib';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { openSshPrivateKey } from '@vibem/node';
import type { GitProxySlot } from './proxy-limiter.js';
import { answerCapture, withNoThin } from './receive-pack.js';
import { HOST_KEY_FAILURE, sshRemote } from './ssh.js';

/** An SSH repo as the proxy's upstream resolves it. */
export interface SshUpstream {
  /** The record remote (`ssh://…` or scp-like). */
  remote: string;
  /** The project's deploy key (PKCS#8 PEM from the vault). */
  key: string;
  /** Pinned known_hosts lines of the remote's host ('' = not pinned: every connection fails host key checking). */
  knownHosts: string;
}

export interface SshBridgeOptions {
  /** Where per-request key dirs live (`<data>/ssh-bridge`, 0700). */
  dir: string;
  /** Starts `ssh` (tests run a local `git upload-pack` instead). */
  spawnSsh?: (argv: readonly string[], env: NodeJS.ProcessEnv) => ChildProcess;
  /** "Host key verification failed" for `remote`: the master rescans and asks the owner (KnownHosts.recheck). */
  onHostKeyFailure?: (remote: string) => void;
}

/** Where the remote's repo is: user, host, port and the path git runs the service in. */
export function sshTarget(remote: string): { user: string | null; host: string; port: number; path: string } | null {
  const r = sshRemote(remote);
  if (!r) return null;
  const trimmed = remote.trim();
  let path: string;
  const url = /^(?:ssh|git\+ssh|ssh\+git):\/\/[^/]+(\/.*)$/i.exec(trimmed);
  if (url) path = decodeURIComponent(url[1]!);
  else path = trimmed.slice(trimmed.indexOf(':') + 1);
  // Never an option to the remote shell or git (the path comes from the master DB, checked again here).
  if (!path || path.startsWith('-') || /[\0\n\r]/.test(path)) return null;
  return { ...r, path };
}

/** The remote command, quoted like git's own `sq_quote` (`git-upload-pack '<path>'`). */
export function remoteCommand(service: 'git-upload-pack' | 'git-receive-pack', path: string): string {
  return `${service} '${path.replace(/'/g, `'\\''`)}'`;
}

/** Only these `Git-Protocol` header values are passed on. */
const GIT_PROTOCOL = /^version=[0-2](?::[A-Za-z0-9_=.-]+)*$/;

/** ssh's argv: the locked-down options of the node's SSH (task 323) plus no proxies, forwards or local commands. */
export function sshArgv(
  target: NonNullable<ReturnType<typeof sshTarget>>,
  keyFile: string,
  knownFile: string,
  command: string,
): string[] {
  return [
    '-F',
    '/dev/null',
    '-i',
    keyFile,
    '-o',
    'IdentitiesOnly=yes',
    '-o',
    'IdentityAgent=none',
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    `UserKnownHostsFile=${knownFile}`,
    '-o',
    'GlobalKnownHostsFile=/dev/null',
    '-o',
    'ConnectTimeout=20',
    '-o',
    'ProxyCommand=none',
    '-o',
    'ClearAllForwardings=yes',
    '-o',
    'PermitLocalCommand=no',
    '-o',
    'SendEnv=GIT_PROTOCOL',
    '-p',
    String(target.port),
    ...(target.user ? ['-l', target.user] : []),
    '--',
    target.host,
    command,
  ];
}

const pkt = (s: string) => `${(Buffer.byteLength(s) + 4).toString(16).padStart(4, '0')}${s}`;

/** Reads pkt-lines until the first flush-pkt: `head` = the advertisement with the flush, `rest` = what came after. */
function untilFlush(stream: NodeJS.ReadableStream): Promise<{ head: Buffer; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const done = (err?: Error, value?: { head: Buffer; rest: Buffer }) => {
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('error', onError);
      if (err) reject(err);
      else resolve(value!);
    };
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      let i = 0;
      while (buf.length - i >= 4) {
        const len = Number.parseInt(buf.subarray(i, i + 4).toString(), 16);
        if (Number.isNaN(len)) return done(new Error('the remote did not answer with git pkt-lines'));
        if (len === 0) {
          stream.pause();
          return done(undefined, { head: buf.subarray(0, i + 4), rest: buf.subarray(i + 4) });
        }
        if (len < 4) return done(new Error('malformed pkt-line from the remote'));
        if (buf.length - i < len) break;
        i += len;
      }
      if (buf.length > 64 << 20) done(new Error('the ref advertisement is over 64 MiB'));
    };
    const onEnd = () => done(new Error('the remote closed the connection before its ref advertisement'));
    const onError = (err: Error) => done(err);
    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onError);
  });
}

/** What to tell git (and the owner) when the SSH side failed before any byte reached the client. */
export function sshFailureHint(stderr: string): string {
  if (HOST_KEY_FAILURE.test(stderr))
    return 'Host key verification failed: the SSH host key of the remote is not the pinned one. The owner was asked to check and accept it (vibem git known-hosts accept <host>).';
  if (/Permission denied \(publickey/i.test(stderr))
    return "The remote refused the project's deploy key: add it on the remote (Project › Repos › deploy key, GET /projects/:id/deploy-key).";
  if (/Could not resolve hostname|Connection refused|timed out|No route to host|Network is unreachable/i.test(stderr))
    return 'The master cannot reach the SSH host of this repo (it must, the bridge runs on the master).';
  if (/does not appear to be a git repository|not a git repository|No such file/i.test(stderr))
    return "The remote has no repository at this path: check the repo's remote (Project › Repos).";
  return 'The SSH remote failed; see the message above.';
}

/** What one request runs over the channel. */
export interface SshServeOptions {
  /** The remote service (default `git-upload-pack`; `git-receive-pack` for pushes, task VM-962). */
  service?: 'git-upload-pack' | 'git-receive-pack';
  /**
   * The request body, already read and inflated (a push the proxy checked first, VM-806); absent = the request's own
   * stream, gunzipped when needed.
   */
  body?: Buffer;
  /**
   * How the exchange ended: `ok` = the remote service exited 0 after the answer reached the client; `answer` = its
   * bytes with `capture` (a push's report-status, VM-1996; null when over the capture limit).
   */
  done?: (ok: boolean, reason?: string, answer?: Buffer | null) => void;
  capture?: boolean;
}

/** Serves one smart-HTTP request (fetch, or a checked push: VM-962) of an SSH repo over a fresh SSH channel. */
export class SshBridge {
  constructor(private readonly opts: SshBridgeOptions) {}

  /** Opens one SSH channel with the repo's key and pinned host keys only; `cleanup` removes the key file after it. */
  private start(
    up: SshUpstream,
    target: NonNullable<ReturnType<typeof sshTarget>>,
    command: string,
    extraEnv: NodeJS.ProcessEnv = {},
  ): { child: ChildProcess; cleanup: () => void } {
    const dir = join(this.opts.dir, randomBytes(8).toString('hex'));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const keyFile = join(dir, 'id_deploy');
    const knownFile = join(dir, 'known_hosts');
    const material = openSshPrivateKey(up.key);
    writeFileSync(keyFile, material.endsWith('\n') ? material : `${material}\n`, { mode: 0o600 });
    writeFileSync(knownFile, up.knownHosts, { mode: 0o600 });
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, ...extraEnv };
    const argv = sshArgv(target, keyFile, knownFile, command);
    const child = (this.opts.spawnSsh ?? ((a, e) => spawn('ssh', [...a], { env: e, stdio: 'pipe' })))(argv, env);
    return { child, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }

  /**
   * Runs a short command on the remote and returns its output, at most 64 KiB (VM-2888: `git-lfs-authenticate`).
   * `code` is ssh's: 255 = ssh itself failed, null = it was ended (after 30 s) or never started.
   */
  async run(up: SshUpstream, command: string): Promise<{ code: number | null; out: string }> {
    const target = sshTarget(up.remote);
    if (!target) return { code: null, out: '' };
    const { child, cleanup } = this.start(up, target, command);
    child.stdin?.on('error', () => undefined);
    child.stdin?.end();
    let out = '';
    let stderr = '';
    child.stdout?.on('data', (d: Buffer) => {
      if (out.length < 65_536) out += d.toString();
    });
    child.stderr?.on('data', (d: Buffer) => {
      if (stderr.length < 8192) stderr += d.toString();
    });
    const timer = setTimeout(() => child.kill('SIGTERM'), 30_000);
    timer.unref?.();
    const code = await new Promise<number | null>((resolve) => {
      child.once('close', resolve);
      child.once('error', () => resolve(null));
    });
    clearTimeout(timer);
    cleanup();
    if (code !== 0 && HOST_KEY_FAILURE.test(stderr)) this.opts.onHostKeyFailure?.(up.remote);
    return { code, out };
  }

  serve(
    request: FastifyRequest,
    reply: FastifyReply,
    up: SshUpstream,
    advertisement: boolean,
    slot?: GitProxySlot,
    options: SshServeOptions = {},
  ): Promise<void> {
    const service = options.service ?? 'git-upload-pack';
    const target = sshTarget(up.remote);
    if (!target) {
      options.done?.(false, 'not an SSH remote');
      return Promise.resolve(void reply.code(502).type('text/plain; charset=utf-8').send('not an SSH remote\n'));
    }
    const proto = String(request.headers['git-protocol'] ?? '');
    const { child, cleanup } = this.start(
      up,
      target,
      remoteCommand(service, target.path),
      GIT_PROTOCOL.test(proto) ? { GIT_PROTOCOL: proto } : {},
    );
    // The service may exit before it read everything we write (an advertisement's flush, v0 rounds, a remote that fails
    // early): EPIPE on its stdin is not an error of the bridge (VM-1158); the exit code reports the failure.
    child.stdin?.on('error', () => undefined);
    let stderr = '';
    child.stderr?.on('data', (d: Buffer) => {
      if (stderr.length < 8192) stderr += d.toString();
    });
    const exited = new Promise<number | null>((resolve) => {
      child.once('close', (code) => resolve(code));
      child.once('error', (err) => {
        stderr += err.message;
        resolve(null);
      });
    });
    void exited.then(cleanup, cleanup);
    reply.hijack();
    const res = reply.raw;
    res.on('close', () => {
      if (child.exitCode !== null) return;
      // A client gone mid-answer ends the channel now; after a complete answer the service gets a moment to exit on its
      // own (receive-pack has updated the refs by then; its exit code is the push's result).
      if (!res.writableFinished) return void child.kill('SIGTERM');
      const late = setTimeout(() => child.exitCode === null && child.kill('SIGTERM'), 30_000);
      late.unref?.();
      void exited.then(() => clearTimeout(late));
    });
    const failBeforeBytes = async (why: string) => {
      await exited;
      const text = `${stderr.trim() || why}`.slice(0, 2000);
      if (HOST_KEY_FAILURE.test(text)) this.opts.onHostKeyFailure?.(up.remote);
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`${text}\n${sshFailureHint(text)}\n`);
      slot?.release('error', text.split('\n')[0]);
      options.done?.(false, `${text.split('\n')[0]} (${sshFailureHint(text)})`);
    };
    return (async () => {
      let first: { head: Buffer; rest: Buffer };
      try {
        first = await untilFlush(child.stdout!);
      } catch (err) {
        child.stdin?.end();
        return failBeforeBytes(err instanceof Error ? err.message : String(err));
      }
      const v2 = first.head.subarray(4, 13).toString() === 'version 2';
      if (advertisement) {
        // Nothing more to ask: v0 "no wants" / "no commands" (a flush), v2 just EOF.
        child.stdin?.end(v2 ? '' : '0000');
        res.writeHead(200, {
          'content-type': `application/x-${service}-advertisement`,
          'cache-control': 'no-cache',
        });
        if (!v2) res.write(`${pkt(`# service=${service}\n`)}0000`);
        // Pushes get full objects, never thin deltas the push checks could not judge (VM-1271).
        res.end(service === 'git-receive-pack' ? withNoThin(first.head) : first.head);
        child.stdout?.resume();
        return;
      }
      res.writeHead(200, { 'content-type': `application/x-${service}-result`, 'cache-control': 'no-cache' });
      if (first.rest.length) {
        slot?.bytes('down', first.rest.length);
        res.write(first.rest);
      }
      const out = child.stdout!;
      if (slot) out.on('data', (chunk: Buffer) => slot.bytes('down', chunk.length));
      const captured = options.capture ? answerCapture() : undefined;
      if (captured) {
        captured.add(first.rest);
        out.on('data', captured.add);
      }
      out.resume();
      out.pipe(res);
      const body = request.body as NodeJS.ReadableStream | undefined;
      if (options.body) {
        slot?.bytes('up', options.body.length);
        child.stdin?.end(options.body);
      } else if (body && typeof body.pipe === 'function') {
        if (slot) body.on('data', (chunk: Buffer) => slot.bytes('up', chunk.length));
        const raw: NodeJS.ReadableStream =
          String(request.headers['content-encoding'] ?? '') === 'gzip' ? body.pipe(createGunzip()) : body;
        raw.on('error', () => child.kill('SIGTERM'));
        raw.pipe(child.stdin!);
      } else child.stdin?.end();
      const code = await exited;
      // receive-pack exits 0 once it sent its report (refs the remote refused are `ng` lines in it).
      if (code === 0) options.done?.(true, undefined, captured?.answer() ?? undefined);
      else
        options.done?.(
          false,
          `${service} over SSH exited ${code ?? 'abnormally'}${stderr.trim() ? `: ${stderr.trim().split('\n')[0]}` : ''}`,
        );
    })();
  }
}
