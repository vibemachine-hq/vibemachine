/**
 * A minimal Docker Engine API client over the unix socket (task 36): the few endpoints the runtime needs, with no
 * dependency (dockerode would add a dependency tree to the master image, which is at its size budget). Streams:
 * `attach` is a hijacked (HTTP upgrade) connection carrying stdin one way and multiplexed stdout/stderr frames the
 * other way (`Tty: false`).
 */
import { request, type IncomingMessage } from 'node:http';
import { Readable, Transform, pipeline, type Duplex } from 'node:stream';

export class DockerApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'DockerApiError';
  }
}

export interface DockerEngineOptions {
  /** Unix socket (default `$DOCKER_HOST` unix path, else `/var/run/docker.sock`). */
  socketPath?: string;
  /** Per-request timeout for non-streaming calls (default 60 s). */
  timeoutMs?: number;
}

export interface ContainerSummary {
  Id: string;
  Names: string[];
  State: string;
  Labels: Record<string, string> | null;
  /** When it was created (seconds since the epoch). */
  Created?: number;
}

export class DockerEngine {
  readonly socketPath: string;
  private readonly timeoutMs: number;

  constructor(opts: DockerEngineOptions = {}) {
    this.socketPath =
      opts.socketPath ?? ((process.env.DOCKER_HOST ?? '').replace(/^unix:\/\//, '') || '/var/run/docker.sock');
    this.timeoutMs = opts.timeoutMs ?? 60_000;
  }

  /** JSON request; resolves the parsed body (or undefined for empty bodies), rejects on status ≥ 400. */
  async json<T>(method: string, path: string, body?: unknown, timeoutMs = this.timeoutMs): Promise<T> {
    const res = await this.raw(
      method,
      path,
      body === undefined ? undefined : JSON.stringify(body),
      {
        'content-type': 'application/json',
      },
      timeoutMs,
    );
    const text = await readAll(res);
    if ((res.statusCode ?? 500) >= 400) {
      let message = text;
      try {
        message = (JSON.parse(text) as { message?: string }).message ?? text;
      } catch {
        // plain text error
      }
      throw new DockerApiError(res.statusCode ?? 500, `${method} ${path.split('?')[0]}: ${message.trim()}`);
    }
    return (text ? JSON.parse(text) : undefined) as T;
  }

  /** Uploads a tar archive into a container (`PUT /containers/{id}/archive`). */
  async putArchive(id: string, path: string, tar: Buffer | Readable): Promise<void> {
    const res = await this.raw('PUT', `/containers/${id}/archive?path=${encodeURIComponent(path)}`, tar, {
      'content-type': 'application/x-tar',
    });
    const text = await readAll(res);
    if ((res.statusCode ?? 500) >= 400) throw new DockerApiError(res.statusCode ?? 500, `archive: ${text.trim()}`);
  }

  /** Downloads a path as a Docker tar stream (`GET /containers/{id}/archive`). */
  async getArchive(id: string, path: string): Promise<Readable> {
    const res = await this.raw('GET', `/containers/${id}/archive?path=${encodeURIComponent(path)}`, undefined, {}, 0);
    if ((res.statusCode ?? 500) >= 400) {
      throw new DockerApiError(res.statusCode ?? 500, `archive: ${(await readAll(res)).trim()}`);
    }
    return res;
  }

  /**
   * stdout+stderr written so far by a container (`GET /containers/{id}/logs`), decoded; `tail` = last lines only,
   * `tty` = the container has a TTY (its log is a raw stream, not multiplexed frames).
   */
  /**
   * Past events between `since` and `until` (unix seconds, may be fractional; keep `until` <= now) matching the filters, e.g. `{container: [id], event: ['oom']}`
   * (the daemon answers from its event buffer and closes the stream because `until` is set).
   */
  async events(
    filters: Record<string, string[]>,
    since: number,
    until: number,
  ): Promise<{ Type?: string; Action?: string; Actor?: { ID?: string } }[]> {
    const q = `since=${since}&until=${until}&filters=${encodeURIComponent(JSON.stringify(filters))}`;
    const res = await this.raw('GET', `/events?${q}`, undefined, {});
    const text = await readAll(res);
    if ((res.statusCode ?? 500) >= 400) throw new DockerApiError(res.statusCode ?? 500, `events: ${text.trim()}`);
    return text
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as { Type?: string; Action?: string; Actor?: { ID?: string } });
  }

  async logs(id: string, opts: { tail?: number; tty?: boolean } = {}): Promise<string> {
    const tail = opts.tail ? `&tail=${opts.tail}` : '';
    const res = await this.raw('GET', `/containers/${id}/logs?stdout=1&stderr=1${tail}`, undefined, {});
    const chunks: Buffer[] = [];
    for await (const c of res) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    if ((res.statusCode ?? 500) >= 400)
      throw new DockerApiError(res.statusCode ?? 500, `logs: ${body.toString().trim()}`);
    if (opts.tty) return body.toString('utf8');
    const out: Buffer[] = [];
    const decoder = new FrameDecoder((_s, payload) => out.push(payload));
    decoder.push(body);
    return Buffer.concat(out).toString('utf8');
  }

  /**
   * A finished container's stdout and stderr apart, each cut at `maxBytes` (task VM-136): reading stops once both
   * are full, so a command that printed gigabytes does not fill the node's memory.
   */
  async logsSplit(id: string, maxBytes: number): Promise<{ stdout: string; stderr: string; truncated: boolean }> {
    const res = await this.raw('GET', `/containers/${id}/logs?stdout=1&stderr=1`, undefined, {});
    if ((res.statusCode ?? 500) >= 400) {
      throw new DockerApiError(res.statusCode ?? 500, `logs: ${(await readAll(res)).trim()}`);
    }
    const out = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    const size = { stdout: 0, stderr: 0 };
    let truncated = false;
    const decoder = new FrameDecoder((stream, payload) => {
      const room = maxBytes - size[stream];
      if (payload.length > room) truncated = true;
      if (room <= 0) return;
      const part = payload.length > room ? payload.subarray(0, room) : payload;
      out[stream].push(Buffer.from(part));
      size[stream] += part.length;
    });
    await new Promise<void>((resolve, reject) => {
      res.on('data', (c: Buffer) => {
        decoder.push(c);
        if (size.stdout >= maxBytes && size.stderr >= maxBytes) {
          truncated = true;
          res.destroy();
          resolve();
        }
      });
      res.on('end', resolve);
      res.on('close', resolve);
      res.on('error', reject);
    });
    return {
      stdout: Buffer.concat(out.stdout).toString('utf8'),
      stderr: Buffer.concat(out.stderr).toString('utf8'),
      truncated,
    };
  }

  /**
   * Follows a non-TTY container's whole output split by stream until it ends (task VM-347: a root command's output
   * streams to the master while it runs). No socket timeout.
   */
  async followSplit(id: string, onData: (stream: 'stdout' | 'stderr', chunk: Buffer) => void): Promise<void> {
    const q = 'stdout=1&stderr=1&follow=1';
    const res = await this.raw('GET', `/containers/${encodeURIComponent(id)}/logs?${q}`, undefined, {}, 0);
    if ((res.statusCode ?? 500) >= 400) {
      throw new DockerApiError(res.statusCode ?? 500, `logs: ${(await readAll(res)).trim()}`);
    }
    const decoder = new FrameDecoder((stream, payload) => onData(stream, Buffer.from(payload)));
    await new Promise<void>((resolve, reject) => {
      res.on('data', (c: Buffer) => decoder.push(c));
      res.on('end', resolve);
      res.on('close', resolve);
      res.on('error', reject);
    });
  }

  /**
   * Runs a command in a running container and follows its output split by stream until it ends (task VM-534: a script
   * in a test machine streams to the master while it runs); resolves its exit code (null when Docker does not know it).
   * `idleMs` is the socket idle timeout (0 = none).
   */
  async execFollow(
    id: string,
    cmd: readonly string[],
    onData: (stream: 'stdout' | 'stderr', chunk: Buffer) => void,
    opts: { user?: string; env?: readonly string[]; idleMs?: number; stdin?: Buffer } = {},
  ): Promise<number | null> {
    const created = await this.json<{ Id: string }>('POST', `/containers/${encodeURIComponent(id)}/exec`, {
      AttachStdout: true,
      AttachStderr: true,
      ...(opts.stdin ? { AttachStdin: true } : {}),
      Cmd: cmd,
      ...(opts.user ? { User: opts.user } : {}),
      ...(opts.env ? { Env: opts.env } : {}),
    });
    const decoder = new FrameDecoder((stream, payload) => onData(stream, Buffer.from(payload)));
    if (opts.stdin) {
      const body = JSON.stringify({ Detach: false, Tty: false });
      const socket = await new Promise<Duplex>((resolve, reject) => {
        const req = request({
          socketPath: this.socketPath,
          method: 'POST',
          path: `/exec/${created.Id}/start`,
          headers: {
            Connection: 'Upgrade',
            Upgrade: 'tcp',
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
          },
        });
        req.on('upgrade', (_res, sock, head) => {
          if (head.length) decoder.push(head);
          resolve(sock);
        });
        req.on('response', (res: IncomingMessage) => {
          void readAll(res).then((text) => reject(new DockerApiError(res.statusCode ?? 500, `exec: ${text.trim()}`)));
        });
        req.on('error', reject);
        req.end(body);
      });
      await new Promise<void>((resolve, reject) => {
        socket.on('data', (chunk: Buffer) => decoder.push(chunk));
        socket.on('end', resolve);
        socket.on('close', resolve);
        socket.on('error', reject);
        socket.end(opts.stdin);
      });
    } else {
      const res = await this.raw(
        'POST',
        `/exec/${created.Id}/start`,
        JSON.stringify({ Detach: false, Tty: false }),
        { 'content-type': 'application/json' },
        opts.idleMs ?? 0,
      );
      if ((res.statusCode ?? 500) >= 400) {
        throw new DockerApiError(res.statusCode ?? 500, `exec: ${(await readAll(res)).trim()}`);
      }
      await new Promise<void>((resolve, reject) => {
        res.on('data', (c: Buffer) => decoder.push(c));
        res.on('end', resolve);
        res.on('close', resolve);
        res.on('error', reject);
      });
    }
    const info = await this.json<{ ExitCode?: number | null; Running?: boolean }>('GET', `/exec/${created.Id}/json`);
    return info.Running ? null : (info.ExitCode ?? null);
  }

  /**
   * Builds an image with the classic builder from a tar context (`POST /build?…`, task VM-534); `query` carries the
   * tag, memory cap and labels. Build output lines go to `onLine`; an `error` line rejects.
   */
  async buildImage(context: Buffer, query: string, timeoutMs: number, onLine?: (line: string) => void): Promise<void> {
    const res = await this.raw('POST', `/build?${query}`, context, { 'content-type': 'application/x-tar' }, timeoutMs);
    if ((res.statusCode ?? 500) >= 400) {
      throw new DockerApiError(res.statusCode ?? 500, `build: ${(await readAll(res)).trim()}`);
    }
    let partial = '';
    let failure: string | null = null;
    const handle = (line: string) => {
      if (!line.trim()) return;
      try {
        const msg = JSON.parse(line) as { stream?: string; error?: string; status?: string };
        if (msg.error) failure = msg.error;
        const text = (msg.stream ?? msg.status ?? msg.error ?? '').trimEnd();
        if (text) onLine?.(text);
      } catch {
        onLine?.(line);
      }
    };
    await new Promise<void>((resolve, reject) => {
      res.setEncoding('utf8').on('data', (c: string) => {
        partial += c;
        const lines = partial.split('\n');
        partial = lines.pop() ?? '';
        for (const l of lines) handle(l);
      });
      res.on('end', resolve);
      res.on('error', reject);
    });
    handle(partial);
    if (failure) throw new DockerApiError(500, `build: ${String(failure).trim()}`);
  }

  /**
   * Follows a container's log (`follow=1`, task 258): the last `tail` lines, then everything it writes, decoded to
   * plain stdout+stderr bytes (multiplexed frames unless `tty`). Ends when the container stops; destroy it to stop
   * following. No socket timeout: a quiet container may log nothing for hours.
   */
  async followLogs(id: string, opts: { tail: number; tty?: boolean }): Promise<Readable> {
    const q = `stdout=1&stderr=1&follow=1&tail=${opts.tail}`;
    const res = await this.raw('GET', `/containers/${encodeURIComponent(id)}/logs?${q}`, undefined, {}, 0);
    if ((res.statusCode ?? 500) >= 400) {
      throw new DockerApiError(res.statusCode ?? 500, `logs: ${(await readAll(res)).trim()}`);
    }
    if (opts.tty) return res;
    const out = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        decoder.push(chunk);
        cb();
      },
    });
    const decoder = new FrameDecoder((_stream, payload) => out.push(payload));
    // Backpressure from `out` pauses the Docker response; destroying `out` closes it.
    pipeline(res, out, () => undefined);
    return out;
  }

  /**
   * The whole log of a container, then everything it writes (`follow=1`, no tail; VM-1661: a re-adopted run reads the
   * output its node missed): the raw multiplexed stream (frames unless the container has a TTY). Ends when the
   * container stops; no socket timeout.
   */
  async logStream(id: string): Promise<Readable> {
    const res = await this.raw(
      'GET',
      `/containers/${encodeURIComponent(id)}/logs?stdout=1&stderr=1&follow=1`,
      undefined,
      {},
      0,
    );
    if ((res.statusCode ?? 500) >= 400) {
      throw new DockerApiError(res.statusCode ?? 500, `logs: ${(await readAll(res)).trim()}`);
    }
    return res;
  }

  /**
   * Runs a short command in a running container and returns its stdout (`POST /containers/{id}/exec` + start;
   * task 183). Output beyond `maxBytes` is dropped; stderr is ignored.
   */
  async exec(id: string, cmd: readonly string[], opts: { user?: string; maxBytes?: number } = {}): Promise<string> {
    const created = await this.json<{ Id: string }>('POST', `/containers/${encodeURIComponent(id)}/exec`, {
      AttachStdout: true,
      AttachStderr: false,
      Cmd: cmd,
      ...(opts.user ? { User: opts.user } : {}),
    });
    const res = await this.raw('POST', `/exec/${created.Id}/start`, JSON.stringify({ Detach: false, Tty: false }), {
      'content-type': 'application/json',
    });
    const max = opts.maxBytes ?? 1024 * 1024;
    const out: Buffer[] = [];
    let size = 0;
    const decoder = new FrameDecoder((stream, payload) => {
      if (stream !== 'stdout' || size >= max) return;
      out.push(payload.subarray(0, max - size));
      size += Math.min(payload.length, max - size);
    });
    for await (const c of res) decoder.push(c as Buffer);
    if ((res.statusCode ?? 500) >= 400) throw new DockerApiError(res.statusCode ?? 500, `exec: failed`);
    return Buffer.concat(out).toString('utf8');
  }

  /**
   * Starts an interactive command with a TTY in a running container (task 480): `POST /containers/{id}/exec` with
   * `Tty: true`, then a hijacked `/exec/{id}/start`. The returned socket carries raw input one way and raw terminal
   * output the other (no frame multiplexing with a TTY); it ends when the command exits.
   */
  async execTty(
    id: string,
    cmd: readonly string[],
    opts: { user?: string; env?: readonly string[]; cols: number; rows: number },
  ): Promise<{ execId: string; socket: Duplex }> {
    const created = await this.json<{ Id: string }>('POST', `/containers/${encodeURIComponent(id)}/exec`, {
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: true,
      Cmd: cmd,
      ConsoleSize: [opts.rows, opts.cols],
      ...(opts.env ? { Env: opts.env } : {}),
      ...(opts.user ? { User: opts.user } : {}),
    });
    const body = JSON.stringify({ Detach: false, Tty: true, ConsoleSize: [opts.rows, opts.cols] });
    const socket = await new Promise<Duplex>((resolve, reject) => {
      const req = request({
        socketPath: this.socketPath,
        method: 'POST',
        path: `/exec/${created.Id}/start`,
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'tcp',
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      });
      req.on('upgrade', (_res, sock) => resolve(sock));
      req.on('response', (res: IncomingMessage) => {
        void readAll(res).then((t) => reject(new DockerApiError(res.statusCode ?? 500, `exec start: ${t.trim()}`)));
      });
      req.on('error', reject);
      req.end(body);
    });
    return { execId: created.Id, socket };
  }

  /**
   * Starts a long command in a running container with stdin and multiplexed stdout/stderr frames (VM-2121: a session
   * in a shared session container): `POST /containers/{id}/exec` (no TTY), then a hijacked `/exec/{id}/start`. The
   * stream ends when the command exits; {@link execInspect} has its exit code then.
   */
  async execAttach(
    id: string,
    cmd: readonly string[],
    opts: { user?: string; env?: readonly string[]; workingDir?: string },
  ): Promise<{ execId: string; stream: Duplex }> {
    const created = await this.json<{ Id: string }>('POST', `/containers/${encodeURIComponent(id)}/exec`, {
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
      Cmd: cmd,
      ...(opts.env ? { Env: opts.env } : {}),
      ...(opts.user ? { User: opts.user } : {}),
      ...(opts.workingDir ? { WorkingDir: opts.workingDir } : {}),
    });
    const body = JSON.stringify({ Detach: false, Tty: false });
    const stream = await new Promise<Duplex>((resolve, reject) => {
      const req = request({
        socketPath: this.socketPath,
        method: 'POST',
        path: `/exec/${created.Id}/start`,
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'tcp',
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      });
      req.on('upgrade', (_res, sock) => resolve(sock));
      req.on('response', (res: IncomingMessage) => {
        void readAll(res).then((t) => reject(new DockerApiError(res.statusCode ?? 500, `exec start: ${t.trim()}`)));
      });
      req.on('error', reject);
      req.end(body);
    });
    return { execId: created.Id, stream };
  }

  /** An exec's state (`GET /exec/{id}/json`): running, and its exit code once it ended. */
  async execInspect(execId: string): Promise<{ running: boolean; exitCode: number | null }> {
    const info = await this.json<{ Running?: boolean; ExitCode?: number | null }>(
      'GET',
      `/exec/${encodeURIComponent(execId)}/json`,
    );
    return { running: info.Running === true, exitCode: typeof info.ExitCode === 'number' ? info.ExitCode : null };
  }

  /** Resizes the TTY of an exec started with {@link execTty}. */
  async resizeExec(execId: string, cols: number, rows: number): Promise<void> {
    await this.json('POST', `/exec/${encodeURIComponent(execId)}/resize?h=${rows}&w=${cols}`);
  }

  /** Hijacked attach stream (stdin + multiplexed output). Call before `start` so no output is missed. */
  attach(id: string, stdin: boolean): Promise<Duplex> {
    return new Promise((resolve, reject) => {
      const req = request({
        socketPath: this.socketPath,
        method: 'POST',
        path: `/containers/${id}/attach?stream=1&stdout=1&stderr=1${stdin ? '&stdin=1' : ''}`,
        headers: { Connection: 'Upgrade', Upgrade: 'tcp', 'content-type': 'application/vnd.docker.raw-stream' },
      });
      req.on('upgrade', (_res, socket) => resolve(socket));
      req.on('response', (res: IncomingMessage) => {
        void readAll(res).then((t) => reject(new DockerApiError(res.statusCode ?? 500, `attach: ${t.trim()}`)));
      });
      req.on('error', reject);
      req.end();
    });
  }

  /** The image's platform architecture (`amd64`, `arm64`, …), or null when the daemon does not have it. */
  async imageArch(name: string): Promise<string | null> {
    try {
      const img = await this.json<{ Architecture?: string }>('GET', `/images/${encodeURIComponent(name)}/json`);
      return img?.Architecture ?? null;
    } catch (err) {
      if (err instanceof DockerApiError && err.status === 404) return null;
      throw err;
    }
  }

  /** Whether the daemon has the image `name`. */
  async imageExists(name: string): Promise<boolean> {
    try {
      await this.json('GET', `/images/${encodeURIComponent(name)}/json`);
      return true;
    } catch (err) {
      if (err instanceof DockerApiError && err.status === 404) return false;
      throw err;
    }
  }

  /**
   * Pulls `ref` (`repo:tag`) with an optional `X-Registry-Auth` (task VM-298). The daemon answers 200 and reports a
   * failure inside its progress stream, so the stream's last `error` rejects too. Waits up to `timeoutMs` (15 min).
   */
  async imagePull(ref: string, auth?: string, timeoutMs = 15 * 60_000): Promise<void> {
    // A reference pinned by digest (`name[:tag]@sha256:<hex>`, VM-62) pulls that digest: the Engine takes it as `tag`.
    const pin = ref.indexOf('@');
    const named = pin >= 0 ? ref.slice(0, pin) : ref;
    const at = named.lastIndexOf(':');
    const name = at > named.lastIndexOf('/') ? named.slice(0, at) : named;
    const [repo, tag] =
      pin >= 0
        ? [name, ref.slice(pin + 1)]
        : at > named.lastIndexOf('/')
          ? [name, named.slice(at + 1)]
          : [named, 'latest'];
    const q = `fromImage=${encodeURIComponent(repo)}&tag=${encodeURIComponent(tag)}`;
    const res = await this.raw('POST', `/images/create?${q}`, '', auth ? { 'x-registry-auth': auth } : {}, timeoutMs);
    const text = await readAll(res);
    let error: string | null = null;
    for (const line of text.split('\n')) {
      try {
        const m = JSON.parse(line) as { error?: string; message?: string };
        if (m.error) error = m.error;
      } catch {
        // not JSON (an error body is checked below)
      }
    }
    if ((res.statusCode ?? 500) >= 400) {
      let message = text.trim();
      try {
        message = (JSON.parse(text) as { message?: string }).message ?? message;
      } catch {
        // plain text
      }
      throw new DockerApiError(res.statusCode ?? 500, `pull ${ref}: ${message}`);
    }
    if (error) throw new DockerApiError(500, `pull ${ref}: ${error}`);
  }

  /** Tags the image `source` as `target` (`repo:tag`). */
  async imageTag(source: string, target: string): Promise<void> {
    const at = target.lastIndexOf(':');
    const [repo, tag] = at > target.lastIndexOf('/') ? [target.slice(0, at), target.slice(at + 1)] : [target, 'latest'];
    await this.json(
      'POST',
      `/images/${encodeURIComponent(source)}/tag?repo=${encodeURIComponent(repo)}&tag=${encodeURIComponent(tag)}`,
    );
  }

  /** `docker save` of one image as a tar stream (task 514: the master serves its node image to new machines). */
  async imageSave(name: string): Promise<Readable> {
    const res = await this.raw('GET', `/images/get?names=${encodeURIComponent(name)}`, undefined, {}, 0);
    if ((res.statusCode ?? 500) >= 400) {
      throw new DockerApiError(res.statusCode ?? 500, `image save: ${(await readAll(res)).trim()}`);
    }
    return res;
  }

  private raw(
    method: string,
    path: string,
    body: string | Buffer | Readable | undefined,
    headers: Record<string, string>,
    timeoutMs = this.timeoutMs,
  ): Promise<IncomingMessage> {
    return new Promise((resolve, reject) => {
      const req = request({
        socketPath: this.socketPath,
        method,
        path,
        headers:
          body === undefined || body instanceof Readable
            ? headers
            : { ...headers, 'content-length': Buffer.byteLength(body) },
        timeout: timeoutMs,
      });
      req.on('response', resolve);
      req.on('timeout', () => req.destroy(new Error(`docker ${method} ${path.split('?')[0]} timed out`)));
      req.on('error', reject);
      if (body instanceof Readable) pipeline(body, req, (err) => err && reject(err));
      else req.end(body);
    });
  }
}

function readAll(res: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    res.on('error', reject);
  });
}

/**
 * Splits Docker's multiplexed stream (8-byte header: stream type, 3 zero bytes, big-endian length) into payloads.
 * Feed chunks with `push`; `flush` is not needed — frames are complete or still buffered.
 */
export class FrameDecoder {
  private buf: Buffer = Buffer.alloc(0);
  constructor(private readonly onFrame: (stream: 'stdout' | 'stderr', payload: Buffer) => void) {}

  push(chunk: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (this.buf.length >= 8) {
      const len = this.buf.readUInt32BE(4);
      if (this.buf.length < 8 + len) break;
      const type = this.buf[0];
      const payload = this.buf.subarray(8, 8 + len);
      this.buf = this.buf.subarray(8 + len);
      if (type === 1 || type === 2) this.onFrame(type === 2 ? 'stderr' : 'stdout', payload);
    }
  }
}

/**
 * A ustar archive of regular files (path → content, mode 0644, `.sh` 0755), owned by `uid:gid` (default 1000, the
 * run user of `vibemachine-run`). No directory entries: extracting one would re-own an existing directory such as
 * `/home`; missing parents are created by Docker.
 */
export function tarFiles(files: Readonly<Record<string, string | Buffer>>, opts: { uid?: number; gid?: number } = {}) {
  const blocks: Buffer[] = [];
  const header = (name: string, size: number, mode: number, type: '0') => {
    const h = Buffer.alloc(512);
    let prefix = '';
    let base = name;
    if (Buffer.byteLength(name) > 100) {
      const cut = name.lastIndexOf('/', 155);
      if (cut <= 0 || Buffer.byteLength(name.slice(cut + 1)) > 100) throw new Error(`path too long for tar: ${name}`);
      prefix = name.slice(0, cut);
      base = name.slice(cut + 1);
    }
    h.write(base, 0, 100, 'utf8');
    h.write(mode.toString(8).padStart(7, '0'), 100);
    h.write((opts.uid ?? 1000).toString(8).padStart(7, '0'), 108);
    h.write((opts.gid ?? 1000).toString(8).padStart(7, '0'), 116);
    h.write(size.toString(8).padStart(11, '0'), 124);
    h.write(
      Math.floor(Date.now() / 1000)
        .toString(8)
        .padStart(11, '0'),
      136,
    );
    h.write('        ', 148);
    h.write(type, 156);
    h.write('ustar\u000000', 257);
    h.write(prefix, 345, 155, 'utf8');
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, '0')}\u0000 `, 148);
    return h;
  };
  for (const [rawPath, content] of Object.entries(files)) {
    const path = rawPath.replace(/^\/+/, '');
    if (!path || path.split('/').some((p) => p === '..' || p === '')) throw new Error(`invalid file path: ${rawPath}`);
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    blocks.push(header(path, data.length, path.endsWith('.sh') ? 0o755 : 0o644, '0'));
    blocks.push(data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}
