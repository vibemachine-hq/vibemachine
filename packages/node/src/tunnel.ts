/**
 * Node side of the master → node → session tunnel (SPEC §17.10, task 158). The master opens streams over the node
 * channel (`tunnel.open`); the node connects to the port inside the run (resolved by a {@link TunnelResolver}, e.g.
 * the run container's address) and relays bytes both ways. HTTP bodies are flow-controlled with credits: at most
 * `TUNNEL_WINDOW` unacknowledged bytes per stream and direction; the target's response is paused while the master
 * has not acknowledged enough. WebSocket messages are relayed one by one (≤ `TUNNEL_WS_MAX_MESSAGE`).
 */
import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http';
import type { Readable } from 'node:stream';
import type { TerminalAttachment, TerminalSink } from './terminals.js';
import {
  TUNNEL_CHUNK,
  TUNNEL_MAX_STREAMS,
  TUNNEL_WINDOW,
  TUNNEL_WS_MAX_MESSAGE,
  type LogsOpenMessage,
  type NodeToMasterMessage,
  type TerminalAttachMessage,
  type TunnelAckMessage,
  type TunnelDataMessage,
  type TunnelEndMessage,
  type TunnelErrorMessage,
  type TunnelOpenMessage,
} from '@vibem/shared';

export interface TunnelTarget {
  host: string;
  port: number;
  /** Headers the node adds to every request/upgrade (e.g. a browser session's forwarder token, task 361). */
  headers?: Record<string, string>;
}

/** Where `port` of a run is reachable from the node (throws when the run has no session here). */
export type TunnelResolver = (runId: string, port: number) => Promise<TunnelTarget>;

/** The part of a WHATWG WebSocket the tunnel uses. */
export interface WsLike {
  binaryType: string;
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export interface TunnelHandlerOptions {
  resolve: TunnelResolver;
  send: (msg: NodeToMasterMessage) => void;
  log?: (msg: string) => void;
  /** WebSocket client factory (default: the global WebSocket with headers as a non-standard init option). */
  webSocket?: (url: string, protocols: string[], headers: Record<string, string>) => WsLike;
  /** Idle streams are aborted after this long (default 5 min; log follows never idle out). */
  idleMs?: number;
  /**
   * Opens a followed container log (task 258): resolves with the decoded stdout+stderr stream, which ends when the
   * container stops; rejects with an error whose `code` is `not_found` / `forbidden` / `failed`. Without it
   * `logs.open` is refused (`unsupported`).
   */
  logs?: (msg: LogsOpenMessage) => Promise<Readable>;
  /**
   * Attaches to a terminal (task 480); throws an error whose `code` is `not_found` when there is no such terminal.
   * Without it `terminal.attach` is refused (`unsupported`).
   */
  terminal?: (id: string, sink: TerminalSink) => TerminalAttachment;
}

type TunnelMessage =
  | TunnelOpenMessage
  | LogsOpenMessage
  | TerminalAttachMessage
  | TunnelDataMessage
  | TunnelEndMessage
  | TunnelAckMessage
  | TunnelErrorMessage;

interface HttpStream {
  kind: 'http';
  req?: ClientRequest;
  res?: IncomingMessage;
  /** Request body chunks that arrived before the target connection existed. */
  pending: { data: Buffer; ended: boolean }[];
  inflight: number;
  paused: boolean;
  idle?: NodeJS.Timeout;
}

/** A followed container log (task 258): node → master only, under the same credit window as HTTP bodies. */
interface LogsStream {
  kind: 'logs';
  res?: Readable;
  inflight: number;
  paused: boolean;
  idle?: NodeJS.Timeout;
}

/** An attached terminal client (task 480): output node → master under the credit window, input and resizes back. */
interface TerminalStream {
  kind: 'terminal';
  attachment?: TerminalAttachment;
  idle?: NodeJS.Timeout;
}

interface WsStream {
  kind: 'ws';
  ws?: WsLike;
  pending: { data: Buffer; binary: boolean }[];
  idle?: NodeJS.Timeout;
}

/** Hop-by-hop and connection-specific headers never relayed. */
const HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-extensions',
  'sec-websocket-accept',
]);

const defaultWebSocket = (url: string, protocols: string[], headers: Record<string, string>): WsLike =>
  new (
    WebSocket as unknown as new (url: string, init: { protocols?: string[]; headers: Record<string, string> }) => WsLike
  )(url, { ...(protocols.length ? { protocols } : {}), headers });

export class TunnelHandler {
  private readonly streams = new Map<string, HttpStream | WsStream | LogsStream | TerminalStream>();

  constructor(private readonly opts: TunnelHandlerOptions) {}

  get size(): number {
    return this.streams.size;
  }

  handle(msg: TunnelMessage): void {
    switch (msg.type) {
      case 'tunnel.open':
        this.open(msg);
        return;
      case 'logs.open':
        this.openLogs(msg);
        return;
      case 'terminal.attach':
        this.openTerminal(msg);
        return;
      case 'tunnel.data':
        this.data(msg);
        return;
      case 'tunnel.end':
        this.end(msg);
        return;
      case 'tunnel.ack':
        this.ack(msg);
        return;
      case 'tunnel.error':
        this.abort(msg.stream_id);
        return;
    }
  }

  /** The channel is gone: every stream is aborted (the master fails its side the same way). */
  closeAll(): void {
    for (const id of [...this.streams.keys()]) this.abort(id);
  }

  private open(msg: TunnelOpenMessage): void {
    if (this.streams.has(msg.stream_id)) return this.fail(msg.stream_id, 'bad_request', 'stream id in use');
    if (this.streams.size >= TUNNEL_MAX_STREAMS) {
      return this.fail(msg.stream_id, 'limit', `more than ${TUNNEL_MAX_STREAMS} tunnel streams`, false);
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of msg.headers) {
      const key = k.toLowerCase();
      if (!HOP.has(key)) headers[key] = headers[key] !== undefined ? `${headers[key]}, ${v}` : v;
    }
    if (msg.kind === 'http') {
      const stream: HttpStream = { kind: 'http', pending: [], inflight: 0, paused: false };
      this.streams.set(msg.stream_id, stream);
      this.touch(msg.stream_id);
      void this.opts.resolve(msg.run_id, msg.port).then(
        (target) => this.startHttp(msg, stream, target, headers),
        (err: unknown) => this.fail(msg.stream_id, 'not_found', (err as Error).message),
      );
    } else {
      const stream: WsStream = { kind: 'ws', pending: [] };
      this.streams.set(msg.stream_id, stream);
      this.touch(msg.stream_id);
      void this.opts.resolve(msg.run_id, msg.port).then(
        (target) => this.startWs(msg, stream, target, headers),
        (err: unknown) => this.fail(msg.stream_id, 'not_found', (err as Error).message),
      );
    }
  }

  private openLogs(msg: LogsOpenMessage): void {
    const id = msg.stream_id;
    if (this.streams.has(id)) return this.fail(id, 'bad_request', 'stream id in use');
    if (this.streams.size >= TUNNEL_MAX_STREAMS) {
      return this.fail(id, 'limit', `more than ${TUNNEL_MAX_STREAMS} tunnel streams`, false);
    }
    if (!this.opts.logs) return this.fail(id, 'unsupported', 'this node does not follow container logs', false);
    const stream: LogsStream = { kind: 'logs', inflight: 0, paused: false };
    this.streams.set(id, stream);
    void this.opts.logs(msg).then(
      (res) => {
        if (this.streams.get(id) !== stream) {
          res.destroy(); // aborted meanwhile
          return;
        }
        stream.res = res;
        this.opts.send({ type: 'tunnel.response', stream_id: id, status: 200, headers: [] });
        res.on('data', (chunk: Buffer) => {
          for (let off = 0; off < chunk.length; off += TUNNEL_CHUNK) {
            const part = chunk.subarray(off, off + TUNNEL_CHUNK);
            stream.inflight += part.length;
            this.opts.send({ type: 'tunnel.data', stream_id: id, data: part.toString('base64') });
          }
          if (stream.inflight >= TUNNEL_WINDOW && !stream.paused) {
            stream.paused = true;
            res.pause();
          }
        });
        res.on('end', () => {
          if (this.streams.get(id) !== stream) return;
          this.opts.send({ type: 'tunnel.end', stream_id: id });
          this.forget(id);
        });
        res.on('error', (err) => this.fail(id, 'aborted', err.message));
      },
      (err: unknown) => {
        const code = (err as { code?: unknown }).code;
        this.fail(id, typeof code === 'string' && /^[a-z_]{1,32}$/.test(code) ? code : 'failed', String(err));
      },
    );
  }

  private openTerminal(msg: TerminalAttachMessage): void {
    const id = msg.stream_id;
    if (this.streams.has(id)) return this.fail(id, 'bad_request', 'stream id in use');
    if (this.streams.size >= TUNNEL_MAX_STREAMS) {
      return this.fail(id, 'limit', `more than ${TUNNEL_MAX_STREAMS} tunnel streams`, false);
    }
    if (!this.opts.terminal) return this.fail(id, 'unsupported', 'this node has no terminals', false);
    const stream: TerminalStream = { kind: 'terminal' };
    this.streams.set(id, stream);
    // The scrollback arrives synchronously during attach: it waits until the response head went out.
    let opened = false;
    const early: Buffer[] = [];
    const sendData = (chunk: Buffer) => {
      for (let off = 0; off < chunk.length; off += TUNNEL_CHUNK) {
        this.opts.send({
          type: 'tunnel.data',
          stream_id: id,
          data: chunk.subarray(off, off + TUNNEL_CHUNK).toString('base64'),
          binary: true,
        });
      }
    };
    try {
      stream.attachment = this.opts.terminal(msg.id, {
        data: (chunk) => {
          if (this.streams.get(id) !== stream) return;
          if (opened) sendData(chunk);
          else early.push(chunk);
        },
        end: () => {
          if (this.streams.get(id) !== stream) return;
          this.opts.send({ type: 'tunnel.end', stream_id: id });
          this.forget(id);
        },
      });
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      return this.fail(id, typeof code === 'string' && /^[a-z_]{1,32}$/.test(code) ? code : 'failed', String(err));
    }
    opened = true;
    this.opts.send({ type: 'tunnel.response', stream_id: id, status: 200, headers: [] });
    for (const chunk of early.splice(0)) sendData(chunk);
  }

  private startHttp(msg: TunnelOpenMessage, stream: HttpStream, target: TunnelTarget, headers: Record<string, string>) {
    if (this.streams.get(msg.stream_id) !== stream) return; // aborted meanwhile
    const id = msg.stream_id;
    const req = httpRequest({
      host: target.host,
      port: target.port,
      method: msg.method,
      path: msg.path,
      headers: { ...headers, ...target.headers, host: `${target.host}:${target.port}` },
    });
    stream.req = req;
    req.on('error', (err) => this.fail(id, 'refused', err.message));
    req.on('response', (res) => {
      stream.res = res;
      const pairs: [string, string][] = [];
      for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) {
        if (!HOP.has(res.rawHeaders[i]!.toLowerCase())) pairs.push([res.rawHeaders[i]!, res.rawHeaders[i + 1]!]);
      }
      this.opts.send({ type: 'tunnel.response', stream_id: id, status: res.statusCode ?? 502, headers: pairs });
      res.on('data', (chunk: Buffer) => {
        this.touch(id);
        for (let off = 0; off < chunk.length; off += TUNNEL_CHUNK) {
          const part = chunk.subarray(off, off + TUNNEL_CHUNK);
          stream.inflight += part.length;
          this.opts.send({ type: 'tunnel.data', stream_id: id, data: part.toString('base64') });
        }
        if (stream.inflight >= TUNNEL_WINDOW && !stream.paused) {
          stream.paused = true;
          res.pause();
        }
      });
      res.on('end', () => {
        this.opts.send({ type: 'tunnel.end', stream_id: id });
        this.forget(id);
      });
      res.on('error', (err) => this.fail(id, 'aborted', err.message));
    });
    for (const p of stream.pending.splice(0)) this.writeBody(id, stream, p.data, p.ended);
  }

  private startWs(msg: TunnelOpenMessage, stream: WsStream, target: TunnelTarget, headers: Record<string, string>) {
    if (this.streams.get(msg.stream_id) !== stream) return;
    const id = msg.stream_id;
    const protocols = (headers['sec-websocket-protocol'] ?? '')
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    delete headers['sec-websocket-protocol'];
    let ws: WsLike;
    try {
      ws = (this.opts.webSocket ?? defaultWebSocket)(`ws://${target.host}:${target.port}${msg.path}`, protocols, {
        ...headers,
        ...target.headers,
      });
    } catch (err) {
      return this.fail(id, 'refused', (err as Error).message);
    }
    stream.ws = ws;
    ws.binaryType = 'arraybuffer';
    let opened = false;
    ws.onopen = () => {
      opened = true;
      this.opts.send({ type: 'tunnel.response', stream_id: id, status: 101, headers: [] });
      for (const p of stream.pending.splice(0)) ws.send(p.binary ? p.data : p.data.toString('utf8'));
    };
    ws.onmessage = (ev) => {
      this.touch(id);
      const binary = typeof ev.data !== 'string';
      const buf = binary ? Buffer.from(ev.data as ArrayBuffer) : Buffer.from(ev.data as string, 'utf8');
      if (buf.length > TUNNEL_WS_MAX_MESSAGE) return this.fail(id, 'limit', 'WebSocket message too large');
      this.opts.send({ type: 'tunnel.data', stream_id: id, data: buf.toString('base64'), binary });
    };
    ws.onerror = () => {
      if (!opened) this.fail(id, 'refused', 'WebSocket connection failed');
    };
    ws.onclose = (ev) => {
      if (!this.streams.has(id)) return;
      if (opened)
        this.opts.send({ type: 'tunnel.end', stream_id: id, ...(validCode(ev.code) ? { code: ev.code } : {}) });
      else this.opts.send({ type: 'tunnel.error', stream_id: id, code: 'refused', message: 'WebSocket closed' });
      this.forget(id);
    };
  }

  private data(msg: TunnelDataMessage): void {
    const stream = this.streams.get(msg.stream_id);
    if (!stream) return;
    this.touch(msg.stream_id);
    if (stream.kind === 'logs') return; // the master sends nothing on a log stream
    const buf = Buffer.from(msg.data, 'base64');
    if (stream.kind === 'terminal') {
      if (msg.binary) return stream.attachment?.input(buf);
      try {
        const ctl = JSON.parse(buf.toString('utf8')) as { cols?: unknown; rows?: unknown };
        const ok = (v: unknown, min: number, max: number) =>
          Number.isInteger(v) && Number(v) >= min && Number(v) <= max;
        if (ok(ctl.cols, 10, 500) && ok(ctl.rows, 4, 200))
          stream.attachment?.resize(Number(ctl.cols), Number(ctl.rows));
      } catch {
        // not a control frame
      }
      return;
    }
    if (stream.kind === 'http') {
      if (!stream.req) stream.pending.push({ data: buf, ended: false });
      else this.writeBody(msg.stream_id, stream, buf, false);
      return;
    }
    const binary = msg.binary === true;
    if (!stream.ws || stream.ws.readyState !== 1) stream.pending.push({ data: buf, binary });
    else stream.ws.send(binary ? buf : buf.toString('utf8'));
  }

  private end(msg: TunnelEndMessage): void {
    const stream = this.streams.get(msg.stream_id);
    if (!stream) return;
    if (stream.kind === 'logs' || stream.kind === 'terminal') return this.abort(msg.stream_id);
    if (stream.kind === 'http') {
      if (!stream.req) stream.pending.push({ data: Buffer.alloc(0), ended: true });
      else this.writeBody(msg.stream_id, stream, Buffer.alloc(0), true);
      return;
    }
    closeQuietly(stream.ws, msg.code);
    this.forget(msg.stream_id);
  }

  /** Request body → target; the master gets credit once the bytes are handed to the socket. */
  private writeBody(id: string, stream: HttpStream, data: Buffer, ended: boolean): void {
    const req = stream.req!;
    if (data.length > 0) {
      req.write(data, () => this.opts.send({ type: 'tunnel.ack', stream_id: id, bytes: data.length }));
    }
    if (ended) req.end();
  }

  private ack(msg: TunnelAckMessage): void {
    const stream = this.streams.get(msg.stream_id);
    if (!stream || stream.kind === 'ws') return;
    if (stream.kind === 'terminal') return stream.attachment?.ack(msg.bytes);
    stream.inflight = Math.max(0, stream.inflight - msg.bytes);
    if (stream.paused && stream.inflight < TUNNEL_WINDOW) {
      stream.paused = false;
      stream.res?.resume();
    }
  }

  private fail(id: string, code: string, message: string, known = true): void {
    if (known && !this.streams.has(id)) return;
    this.opts.send({ type: 'tunnel.error', stream_id: id, code, message: message.slice(0, 2000) });
    this.abort(id);
  }

  private abort(id: string): void {
    const stream = this.streams.get(id);
    if (!stream) return;
    this.forget(id);
    if (stream.kind === 'http') {
      stream.req?.destroy();
      stream.res?.destroy();
    } else if (stream.kind === 'logs') {
      stream.res?.destroy();
    } else if (stream.kind === 'terminal') {
      stream.attachment?.detach();
    } else {
      closeQuietly(stream.ws, 1000);
    }
  }

  private forget(id: string): void {
    const stream = this.streams.get(id);
    if (stream?.idle) clearTimeout(stream.idle);
    this.streams.delete(id);
  }

  private touch(id: string): void {
    const stream = this.streams.get(id);
    // A followed log may be silent for hours; it ends with the container or the master's abort.
    if (!stream || stream.kind === 'logs' || stream.kind === 'terminal') return;
    if (stream.idle) clearTimeout(stream.idle);
    stream.idle = setTimeout(() => this.fail(id, 'timeout', 'tunnel stream idle'), this.opts.idleMs ?? 300_000);
    stream.idle.unref?.();
  }
}

/** Close codes a WebSocket may send (1005/1006/1015 are reserved for reporting). */
/**
 * Closes the node's WebSocket client to the target. The WHATWG client (undici) only accepts 1000 or 3000–4999 and
 * throws `InvalidAccessError` for anything else (e.g. the 1001 of a browser tab that went away) — an uncaught throw
 * here killed the whole node process (task 166). Other codes close with 1000.
 */
export function closeQuietly(ws: WsLike | undefined, code: number | undefined): void {
  if (!ws) return;
  try {
    ws.close(code !== undefined && (code === 1000 || (code >= 3000 && code <= 4999)) ? code : 1000);
  } catch {
    // already closed
  }
}

const validCode = (code: number | undefined): code is number =>
  code !== undefined &&
  ((code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code)) || (code >= 3000 && code <= 4999));
