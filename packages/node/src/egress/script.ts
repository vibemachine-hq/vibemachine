/**
 * The egress proxy of a run with network policy `allowlist`/`none` (SPEC §17.26, task 178). It runs as a small
 * sidecar container attached to the run's internal network (no route out) and to the default bridge, and is the run's
 * only way out:
 * - HTTP proxy on `VIBEM_EGRESS_PORT` (default 3128): `CONNECT host:port` tunnels (HTTPS, git, provider CLIs) and
 *   absolute-URI HTTP requests, both only to allowed hosts (403 otherwise);
 * - TCP forwards `VIBEM_EGRESS_FORWARDS` (`[{port, target: "host:port"}]`), e.g. the master API for clients that do
 *   not use a proxy (the run's `VIBEM_API` points at the sidecar).
 * Allow rules (`VIBEM_EGRESS_ALLOW`, JSON array): `example.com` (exactly), `*.example.com` (sub-domains only),
 * `1.2.3.4`, `10.0.0.0/8` (IPv4 literals/CIDRs; names are matched by name only). Every decision is logged as a JSON
 * line on stdout (`docker logs`).
 *
 * The script is plain JavaScript with only `node:` imports, copied into the sidecar (any image with Node 22).
 */
export const EGRESS_PROXY_SCRIPT = String.raw`
import { createServer, request as httpRequest } from 'node:http';
import { connect, createServer as createTcpServer, isIPv4 } from 'node:net';

const allow = JSON.parse(process.env.VIBEM_EGRESS_ALLOW || '[]');
const forwards = JSON.parse(process.env.VIBEM_EGRESS_FORWARDS || '[]');
const port = Number(process.env.VIBEM_EGRESS_PORT || 3128);

function log(entry) {
  process.stdout.write(JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
}

function ipv4(s) {
  return s.split('.').reduce((n, o) => n * 256 + Number(o), 0);
}

export function hostAllowed(host, rules) {
  const h = String(host).toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  for (const raw of rules) {
    const r = String(raw).toLowerCase().trim();
    if (!r) continue;
    if (r.includes('/')) {
      const [net, bits] = r.split('/');
      if (!isIPv4(h) || !isIPv4(net)) continue;
      const b = Number(bits);
      const mask = b === 0 ? 0 : (0xffffffff << (32 - b)) >>> 0;
      if (((ipv4(h) & mask) >>> 0) === ((ipv4(net) & mask) >>> 0)) return true;
    } else if (r.startsWith('*.')) {
      if (h.endsWith(r.slice(1)) && h.length > r.length - 1) return true;
    } else if (h === r) {
      return true;
    }
  }
  return false;
}

function splitHostPort(s, defaultPort) {
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(s) || /^([^:]+)(?::(\d+))?$/.exec(s);
  if (!m) return null;
  return { host: m[1], port: Number(m[2] || defaultPort) };
}

// Every socket of the proxy has an error listener before anything is written to it: a client that resets the
// connection right after a refusal (curl sends its TLS hello, then RST) must never crash the proxy (task 311).
function quiet(...streams) {
  for (const s of streams) s.on('error', () => s.destroy());
}

// Tunnels and forwards notice a dead peer (VM-1560): a half-open connection (the master restarted, a NAT entry gone)
// otherwise stalls the run's git or CLI forever. TCP keepalive ends it within about a minute without cutting
// connections that are merely idle; an upstream that does not accept within CONNECT_MS is given up.
const KEEPALIVE_MS = 30000;
const CONNECT_MS = 30000;
function keepAlive(...sockets) {
  for (const s of sockets) s.setKeepAlive(true, KEEPALIVE_MS);
}
function connectWithTimeout(port, host, onConnect) {
  const up = connect(port, host, () => {
    up.setTimeout(0);
    onConnect && onConnect();
  });
  up.setTimeout(CONNECT_MS, () => up.destroy(new Error('connect timeout')));
  keepAlive(up);
  return up;
}

const server = createServer((req, res) => {
  quiet(req, res);
  let url;
  try {
    url = new URL(req.url);
  } catch {
    res.writeHead(400).end('absolute URL expected (use this as an HTTP proxy)\n');
    return;
  }
  const ok = url.protocol === 'http:' && hostAllowed(url.hostname, allow);
  log({ kind: 'http', host: url.hostname, port: Number(url.port || 80), allowed: ok });
  if (!ok) {
    res.writeHead(403, { 'content-type': 'text/plain' }).end('blocked by the run network policy: ' + url.hostname + '\n');
    return;
  }
  const headers = { ...req.headers };
  delete headers['proxy-connection'];
  delete headers['proxy-authorization'];
  const upstream = httpRequest(
    { host: url.hostname, port: url.port || 80, method: req.method, path: url.pathname + url.search, headers },
    (up) => {
      quiet(up);
      up.on('error', () => res.destroy());
      res.writeHead(up.statusCode || 502, up.headers);
      up.pipe(res);
    },
  );
  upstream.on('error', (err) => {
    if (!res.headersSent) res.writeHead(502).end('upstream error: ' + err.message + '\n');
    else res.destroy();
  });
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
});

server.on('clientError', (_err, socket) => {
  quiet(socket);
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  else socket.destroy();
});

server.on('connect', (req, socket, head) => {
  quiet(socket);
  const target = splitHostPort(req.url || '', 443);
  const ok = !!target && hostAllowed(target.host, allow);
  log({ kind: 'connect', host: target ? target.host : req.url, port: target ? target.port : null, allowed: ok });
  if (!ok) {
    socket.end('HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\nblocked by the run network policy\n');
    return;
  }
  let established = false;
  keepAlive(socket);
  const up = connectWithTimeout(target.port, target.host, () => {
    if (socket.destroyed) return up.destroy();
    established = true;
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head && head.length) up.write(head);
    up.pipe(socket);
    socket.pipe(up);
  });
  up.on('error', () => {
    if (socket.writable) socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    else socket.destroy();
  });
  up.on('close', () => {
    if (established) socket.destroy();
  });
  socket.on('close', () => up.destroy());
});

for (const f of forwards) {
  const t = splitHostPort(f.target, 80);
  const fw = createTcpServer((client) => {
    quiet(client);
    log({ kind: 'forward', port: f.port, target: f.target });
    keepAlive(client);
    const up = connectWithTimeout(t.port, t.host);
    quiet(up);
    client.pipe(up);
    up.pipe(client);
    up.on('close', () => client.destroy());
    client.on('close', () => up.destroy());
  });
  fw.on('error', (err) => log({ kind: 'error', where: 'forward ' + f.port, message: String(err && err.message) }));
  fw.listen(f.port, '0.0.0.0');
}

// Safety net: a stray socket error is logged, never fatal — a dead proxy would cut the run off its registries, git
// and the master for the rest of the session (task 311). Listen errors still exit (the node sees the exit).
server.on('error', (err) => {
  log({ kind: 'error', where: 'listen', message: String(err && err.message) });
  process.exit(1);
});
process.on('uncaughtException', (err) => log({ kind: 'error', where: 'uncaught', message: String(err && err.message) }));
server.listen(port, '0.0.0.0', () => log({ kind: 'ready', port, allow, forwards }));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));
`;
