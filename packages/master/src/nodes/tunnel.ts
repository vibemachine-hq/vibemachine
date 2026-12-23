/**
 * Master side of the tunnel (SPEC §17.10, task 158): one `TunnelClient` per node connection multiplexes HTTP and
 * WebSocket streams to ports inside runs over the node channel. Flow control mirrors the node: the request body waits
 * for credit (`tunnel.ack`) when `TUNNEL_WINDOW` bytes are in flight; the response body is a Readable whose consumed
 * bytes are acknowledged only as the HTTP client drains it, so a slow browser slows the target instead of filling
 * the master's memory.
 */
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  TUNNEL_CHUNK,
  TUNNEL_MAX_STREAMS,
  TUNNEL_WINDOW,
  type MasterToNodeMessage,
  type TunnelAckMessage,
  type TunnelDataMessage,
  type TunnelEndMessage,
  type TunnelErrorMessage,
  type TunnelResponseMessage,
} from '@vibem/shared';
import { HttpError } from '../errors.js';

export interface TunnelRequest {
  runId: string;
  port: number;
  method: string;
  /** Path + query on the target. */
  path: string;
  headers: [string, string][];
}

export interface TunnelHttpResponse {
  status: number;
  headers: [string, string][];
  body: Readable;
}

/**
 * A WebSocket relayed through the tunnel. What the target sends (and its close) before the handlers are set is kept
 * and handed over, in order, when they are (VM-2356).
 */
export interface TunnelSocket {
  send(data: Buffer, binary: boolean): void;
  close(code?: number): void;
  onMessage: ((data: Buffer, binary: boolean) => void) | undefined;
  onClose: ((code: number | undefined) => void) | undefined;
}

/** The tunnel's end of a {@link TunnelSocket}: takes what the node relays. */
interface TunnelSocketFeed {
  message(data: Buffer, binary: boolean): void;
  closed(code: number | undefined): void;
}

/** An attached terminal (task 480). */
export interface TunnelTerminal {
  input(data: Buffer): void;
  resize(cols: number, rows: number): void;
  /** The client took `bytes` of output (the node pauses the shell while too much is unacknowledged). */
  ack(bytes: number): void;
  /** Detaches (the terminal lives on). */
  close(): void;
}

/** Receives a terminal's output (scrollback first) and its end (terminal ended or stream failed). */
export interface TunnelTerminalHandlers {
  data(chunk: Buffer): void;
  closed(): void;
}

type NodeTunnelMessage =
  TunnelResponseMessage | TunnelDataMessage | TunnelEndMessage | TunnelAckMessage | TunnelErrorMessage;

interface Stream {
  kind: 'http' | 'ws' | 'terminal';
  /** Waiting for `tunnel.response`. */
  opened?: { resolve: (msg: TunnelResponseMessage) => void; reject: (err: Error) => void; timer: NodeJS.Timeout };
  body?: Readable;
  /** Response bytes pushed but not yet acknowledged to the node. */
  unacked: number;
  /** Request bytes sent but not yet acknowledged by the node. */
  inflight: number;
  credit?: () => void;
  socket?: TunnelSocketFeed;
  terminal?: TunnelTerminal & TunnelTerminalHandlers;
}

/** How long the target may take to answer, counted from the request or the last progress of its body. */
export const TUNNEL_RESPONSE_TIMEOUT_MS = 60_000;

export class TunnelClient {
  private readonly streams = new Map<string, Stream>();

  constructor(
    private readonly send: (msg: MasterToNodeMessage) => void,
    private readonly opts: { responseTimeoutMs?: number } = {},
  ) {}

  get size(): number {
    return this.streams.size;
  }

  /**
   * Sends a request (streaming `body` with flow control) and resolves with the response head and a body stream. The
   * answer does not wait for the body: a target may answer, and a stream may fail, while the upload still arrives.
   */
  async http(req: TunnelRequest, body?: AsyncIterable<Uint8Array>): Promise<TunnelHttpResponse> {
    const id = this.reserve();
    const stream = this.bodyStream(id);
    const head = this.awaitResponse(id, stream);
    this.send({
      type: 'tunnel.open',
      stream_id: id,
      kind: 'http',
      run_id: req.runId,
      port: req.port,
      method: req.method,
      path: req.path,
      headers: req.headers,
    });
    void this.relayBody(id, stream, body);
    const msg = await head;
    return { status: msg.status, headers: msg.headers, body: stream.body! };
  }

  /** Relays the request body; its failure fails the stream, so this never rejects. */
  private async relayBody(id: string, stream: Stream, body: AsyncIterable<Uint8Array> | undefined): Promise<void> {
    const live = () => this.streams.get(id) === stream;
    try {
      for await (const chunk of body ?? []) {
        const buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        // Once the stream is over the rest is read and dropped: ending the iteration would destroy the client's
        // connection before it got the answer.
        for (let off = 0; off < buf.length && live(); off += TUNNEL_CHUNK) {
          while (stream.inflight >= TUNNEL_WINDOW && live()) {
            await new Promise<void>((resolve) => (stream.credit = resolve));
          }
          if (!live()) break;
          const part = buf.subarray(off, off + TUNNEL_CHUNK);
          stream.inflight += part.length;
          stream.opened?.timer.refresh();
          this.send({ type: 'tunnel.data', stream_id: id, data: part.toString('base64') });
        }
      }
      if (!live()) return;
      stream.opened?.timer.refresh();
      this.send({ type: 'tunnel.end', stream_id: id });
    } catch (err) {
      this.abort(id, err as Error);
    }
  }

  /**
   * Follows a container's log on the node (`logs.open`, task 258); resolves with the log bytes once the node opened
   * it. The body ends when the container stops; destroying it stops the node side.
   */
  async logs(req: {
    container: string;
    tail: number;
    allowUnmanaged?: boolean;
    /** `node`: the node agent's own log as NDJSON lines (protocol 36, task VM-470). */
    source?: 'node';
  }): Promise<Readable> {
    const id = this.reserve();
    const stream = this.bodyStream(id);
    const head = this.awaitResponse(id, stream);
    this.send({
      type: 'logs.open',
      stream_id: id,
      container: req.container,
      tail: req.tail,
      ...(req.allowUnmanaged ? { allow_unmanaged: true } : {}),
      ...(req.source ? { source: req.source } : {}),
    });
    await head;
    return stream.body!;
  }

  /** Attaches to a terminal on the node (`terminal.attach`, task 480); resolves once the node accepted. */
  async terminal(id: string, handlers: TunnelTerminalHandlers): Promise<TunnelTerminal> {
    const streamId = this.reserve();
    const stream: Stream = { kind: 'terminal', unacked: 0, inflight: 0 };
    const live = () => this.streams.get(streamId) === stream;
    const terminal: TunnelTerminal = {
      input: (data) => {
        if (live() && data.length > 0)
          this.send({ type: 'tunnel.data', stream_id: streamId, data: data.toString('base64'), binary: true });
      },
      resize: (cols, rows) => {
        if (!live()) return;
        const ctl = Buffer.from(JSON.stringify({ cols, rows })).toString('base64');
        this.send({ type: 'tunnel.data', stream_id: streamId, data: ctl, binary: false });
      },
      ack: (bytes) => {
        if (live() && bytes > 0) this.send({ type: 'tunnel.ack', stream_id: streamId, bytes });
      },
      close: () => {
        if (!live()) return;
        this.streams.delete(streamId);
        this.send({ type: 'tunnel.end', stream_id: streamId });
      },
    };
    stream.terminal = { ...terminal, ...handlers };
    this.streams.set(streamId, stream);
    const head = this.awaitResponse(streamId, stream);
    this.send({ type: 'terminal.attach', stream_id: streamId, id });
    await head;
    return terminal;
  }

  /** A registered stream whose response body is acknowledged to the node as the consumer reads it. */
  private bodyStream(id: string): Stream {
    const stream: Stream = { kind: 'http', unacked: 0, inflight: 0 };
    stream.body = new Readable({
      read: () => this.ackBody(id, stream),
      destroy: (err, cb) => {
        // The consumer went away before the end: stop the node side.
        if (this.streams.get(id) === stream) {
          this.send({ type: 'tunnel.error', stream_id: id, code: 'aborted', message: 'client closed' });
          this.drop(id, stream);
        }
        cb(err);
      },
    });
    // The stream may fail before its consumer listens; the consumer still sees the error of the destroyed body.
    stream.body.on('error', () => undefined);
    this.streams.set(id, stream);
    return stream;
  }

  /** Opens a WebSocket to the target; resolves once the target accepted it. */
  async ws(req: TunnelRequest): Promise<TunnelSocket> {
    const id = this.reserve();
    const stream: Stream = { kind: 'ws', unacked: 0, inflight: 0 };
    const { socket, feed } = relaySocket({
      send: (data, binary) => {
        if (this.streams.get(id) !== stream) return;
        this.send({ type: 'tunnel.data', stream_id: id, data: data.toString('base64'), binary });
      },
      close: (code) => {
        if (this.streams.get(id) !== stream) return;
        this.streams.delete(id);
        this.send({
          type: 'tunnel.end',
          stream_id: id,
          ...(code !== undefined && code >= 1000 && code <= 4999 ? { code } : {}),
        });
      },
    });
    stream.socket = feed;
    this.streams.set(id, stream);
    const head = this.awaitResponse(id, stream);
    this.send({
      type: 'tunnel.open',
      stream_id: id,
      kind: 'ws',
      run_id: req.runId,
      port: req.port,
      method: 'GET',
      path: req.path,
      headers: req.headers,
    });
    const msg = await head;
    if (msg.status !== 101) {
      this.streams.delete(id);
      throw new HttpError(502, 'unavailable', `the target refused the WebSocket (${msg.status})`, {
        reason: 'tunnel_refused',
      });
    }
    return socket;
  }

  handle(msg: NodeTunnelMessage): void {
    const stream = this.streams.get(msg.stream_id);
    if (!stream) return;
    switch (msg.type) {
      case 'tunnel.response':
        if (stream.opened) {
          clearTimeout(stream.opened.timer);
          stream.opened.resolve(msg);
          stream.opened = undefined;
        }
        return;
      case 'tunnel.data': {
        const buf = Buffer.from(msg.data, 'base64');
        if (stream.kind === 'ws') {
          stream.socket?.message(buf, msg.binary === true);
          return;
        }
        if (stream.kind === 'terminal') {
          stream.terminal?.data(buf);
          return;
        }
        stream.unacked += buf.length;
        if (stream.body?.push(buf)) this.ackBody(msg.stream_id, stream);
        return;
      }
      case 'tunnel.ack':
        stream.inflight = Math.max(0, stream.inflight - msg.bytes);
        stream.opened?.timer.refresh();
        stream.credit?.();
        stream.credit = undefined;
        return;
      case 'tunnel.end':
        if (stream.opened) {
          this.fail(msg.stream_id, stream, tunnelError('aborted', 'the stream ended without an answer'));
          return;
        }
        this.drop(msg.stream_id, stream);
        if (stream.kind === 'ws') stream.socket?.closed(msg.code);
        else if (stream.kind === 'terminal') stream.terminal?.closed();
        else stream.body?.push(null);
        return;
      case 'tunnel.error':
        this.fail(msg.stream_id, stream, tunnelError(msg.code, msg.message));
        return;
    }
  }

  /** The node connection closed: every stream fails. */
  closeAll(): void {
    for (const [id, stream] of [...this.streams]) {
      this.fail(
        id,
        stream,
        new HttpError(503, 'unavailable', 'the node disconnected', { reason: 'node_disconnected' }),
      );
    }
  }

  private reserve(): string {
    if (this.streams.size >= TUNNEL_MAX_STREAMS) {
      throw new HttpError(503, 'unavailable', 'too many open tunnel streams to this node', { reason: 'tunnel_busy' });
    }
    return randomUUID();
  }

  private awaitResponse(id: string, stream: Stream): Promise<TunnelResponseMessage> {
    const head = new Promise<TunnelResponseMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.abort(
          id,
          new HttpError(504, 'unavailable', 'the target did not answer in time', { reason: 'tunnel_timeout' }),
        );
      }, this.opts.responseTimeoutMs ?? TUNNEL_RESPONSE_TIMEOUT_MS);
      timer.unref?.();
      stream.opened = { resolve, reject, timer };
    });
    // The caller gets the rejection from its own await, however late that comes.
    head.catch(() => undefined);
    return head;
  }

  private ackBody(id: string, stream: Stream): void {
    if (stream.unacked === 0 || this.streams.get(id) !== stream) return;
    const bytes = stream.unacked;
    stream.unacked = 0;
    this.send({ type: 'tunnel.ack', stream_id: id, bytes });
  }

  /** Aborts a stream from the master side (timeout, request body error). */
  private abort(id: string, err: Error): void {
    const stream = this.streams.get(id);
    if (!stream) return;
    this.send({ type: 'tunnel.error', stream_id: id, code: 'aborted', message: err.message.slice(0, 2000) });
    this.fail(id, stream, err);
  }

  /** Forgets a stream and wakes a body relay that waits for credit. */
  private drop(id: string, stream: Stream): void {
    this.streams.delete(id);
    stream.credit?.();
    stream.credit = undefined;
  }

  private fail(id: string, stream: Stream, err: Error): void {
    this.drop(id, stream);
    if (stream.opened) {
      clearTimeout(stream.opened.timer);
      stream.opened.reject(err);
      stream.opened = undefined;
    } else if (stream.kind === 'http') stream.body?.destroy(err);
    else if (stream.kind === 'terminal') stream.terminal?.closed();
    else stream.socket?.closed(1011);
  }
}

/**
 * The caller gets its socket from a promise, but the node's answer and the target's first messages often arrive in one
 * read and are handled before the caller runs: they wait here until it listens.
 */
function relaySocket(out: Pick<TunnelSocket, 'send' | 'close'>): { socket: TunnelSocket; feed: TunnelSocketFeed } {
  let onMessage: TunnelSocket['onMessage'];
  let onClose: TunnelSocket['onClose'];
  const early: { data: Buffer; binary: boolean }[] = [];
  let end: { code: number | undefined } | undefined;
  const flush = () => {
    while (onMessage && early.length > 0) {
      const { data, binary } = early.shift()!;
      onMessage(data, binary);
    }
    // The close comes after the last message, whichever handler is set first.
    if (!onClose || !end || early.length > 0) return;
    const { code } = end;
    end = undefined;
    onClose(code);
  };
  return {
    socket: {
      ...out,
      get onMessage() {
        return onMessage;
      },
      set onMessage(handler) {
        onMessage = handler;
        flush();
      },
      get onClose() {
        return onClose;
      },
      set onClose(handler) {
        onClose = handler;
        flush();
      },
    },
    feed: {
      message: (data, binary) => {
        early.push({ data, binary });
        flush();
      },
      closed: (code) => {
        end = { code };
        flush();
      },
    },
  };
}

function tunnelError(code: string, message: string): HttpError {
  if (code === 'not_found') return new HttpError(404, 'not_found', message, { reason: 'tunnel_not_found' });
  if (code === 'refused')
    return new HttpError(502, 'unavailable', `the target refused the connection: ${message}`, {
      reason: 'tunnel_refused',
    });
  if (code === 'forbidden') return new HttpError(403, 'forbidden', message);
  if (code === 'limit') return new HttpError(503, 'unavailable', message, { reason: 'tunnel_busy' });
  // A current node that was started without a tunnel (not an old protocol; task 254).
  if (code === 'unsupported') return new HttpError(409, 'conflict', message, { reason: 'node_unsupported' });
  return new HttpError(502, 'unavailable', message, { reason: `tunnel_${code}` });
}
