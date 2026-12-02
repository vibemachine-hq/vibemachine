/**
 * One port, two protocols (task 260): the master's HTTP server looks at the first byte of every connection and hands
 * TLS handshakes (`0x16`) to an HTTPS server with the internal CA's certificate; everything else stays plain HTTP.
 * Browsers keep `http://<host>:3100`, nodes use `https://<host>:3100` with the pinned CA — no second port to open or
 * forward. Requests and WebSocket upgrades of both end up in the same Fastify app (`request.protocol` is `https` for
 * TLS sockets, which is what lets session secrets use the node channel).
 */
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { Socket } from 'node:net';
import type { SecureContextOptions } from 'node:tls';

export type RequestHandler = (req: IncomingMessage, res: ServerResponse) => void;

export interface PolyglotServer {
  /** The server Fastify listens on (plain HTTP plus the TLS hand-over). */
  server: Server;
  /** New certificate (rotation); open connections keep theirs. */
  setContext(ctx: SecureContextOptions): void;
}

const TLS_HANDSHAKE = 0x16;
const FIRST_BYTE_TIMEOUT_MS = 30_000;
const HANDSHAKE_TIMEOUT_MS = 15_000;

export function polyglotServer(handler: RequestHandler, tls: SecureContextOptions): PolyglotServer {
  const server = createHttpServer(handler);
  // TLS responses in flight: when the server closes they end their connection instead of keeping it alive (the inner
  // HTTPS server never listens itself, so Node's own closing logic does not reach it).
  const active = new Set<ServerResponse>();
  let closing = false;
  // Raw sockets handed to the TLS side: Node's TLS layer does not notice a client that hangs up during the handshake
  // of a socket it got this way (e.g. one rejecting our certificate), so those are dropped on close and time out.
  const handed = new Set<Socket>();
  const secure = createHttpsServer({ ...tls, handshakeTimeout: HANDSHAKE_TIMEOUT_MS }, (req, res) => {
    if (closing) res.shouldKeepAlive = false;
    active.add(res);
    res.on('close', () => active.delete(res));
    handler(req, res);
  });
  // WebSocket upgrades and client errors of TLS connections go to the listeners Fastify (and its ws plugin) put on the
  // HTTP server.
  secure.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) =>
    server.emit('upgrade', req, socket, head),
  );
  secure.on('tlsClientError', (_err: Error, socket: Socket) => {
    // Handshake failures and timeouts: the raw socket under it goes too (see `handed`).
    const raw = (socket as { _parent?: Socket })._parent;
    socket.destroy();
    if (raw) {
      raw.destroy();
      handed.delete(raw);
    }
  });
  const plain = server.listeners('connection') as ((socket: Socket) => void)[];
  server.removeAllListeners('connection');
  // Connections that have not sent their first byte yet: neither server tracks them, so `close` would wait for them
  // (up to the first-byte timeout) — e.g. the in-process node's WebSocket aborted while connecting (VM-331).
  const silent = new Set<Socket>();
  server.on('connection', (socket: Socket) => {
    // Until the first byte neither server's timeouts apply: a silent connection is closed after a while.
    const idle = () => socket.destroy();
    // The HTTP server allows half-open sockets, so a client hanging up before its first byte would linger.
    const hungUp = () => socket.destroy();
    if (closing) return void socket.destroy();
    silent.add(socket);
    socket.once('close', () => silent.delete(socket));
    socket.setTimeout(FIRST_BYTE_TIMEOUT_MS, idle);
    socket.once('end', hungUp);
    socket.once('data', (first: Buffer) => {
      silent.delete(socket);
      socket.setTimeout(0);
      socket.off('timeout', idle);
      socket.off('end', hungUp);
      socket.pause();
      socket.unshift(first);
      if (first[0] === TLS_HANDSHAKE) {
        handed.add(socket);
        socket.once('close', () => handed.delete(socket));
        secure.emit('connection', socket);
      } else for (const l of plain) l.call(server, socket);
      process.nextTick(() => socket.resume());
    });
  });
  // Fastify sets these on the server it listens on; the TLS side follows them.
  const sync = () => {
    secure.requestTimeout = server.requestTimeout;
    secure.headersTimeout = server.headersTimeout;
    secure.keepAliveTimeout = server.keepAliveTimeout;
  };
  server.on('listening', sync);
  // Connection tracking of the HTTPS side (idle/all lists) starts with its `listening` event.
  server.on('listening', () => secure.emit('listening'));
  // Closing covers the TLS connections the HTTPS side holds: idle ones close now, busy ones after their response.
  const closeIdle = server.closeIdleConnections.bind(server);
  const closeAll = server.closeAllConnections.bind(server);
  server.closeIdleConnections = () => {
    closeIdle();
    secure.closeIdleConnections();
  };
  server.closeAllConnections = () => {
    closeAll();
    secure.closeAllConnections();
  };
  const close = server.close.bind(server);
  server.close = (cb?: (err?: Error) => void) => {
    closing = true;
    for (const res of active) res.shouldKeepAlive = false;
    secure.closeIdleConnections();
    // TLS connections without a response in flight (stuck handshakes; idle ones are gone already) end now.
    const busy = new Set([...active].map((res) => (res.socket as { _parent?: Socket } | null)?._parent));
    for (const raw of handed) if (!busy.has(raw)) raw.destroy();
    // Connections that never said anything have no request to finish.
    for (const socket of silent) socket.destroy();
    return close(cb);
  };
  return { server, setContext: (ctx) => secure.setSecureContext({ ...ctx }) };
}
