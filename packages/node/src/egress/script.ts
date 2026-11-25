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

const server = createServer((req, res) => {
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
      res.writeHead(up.statusCode || 502, up.headers);
      up.pipe(res);
    },
  );
  upstream.on('error', (err) => {
    if (!res.headersSent) res.writeHead(502).end('upstream error: ' + err.message + '\n');
    else res.destroy();
  });
  req.pipe(upstream);
});

server.on('connect', (req, socket, head) => {
  const target = splitHostPort(req.url || '', 443);
  const ok = !!target && hostAllowed(target.host, allow);
  log({ kind: 'connect', host: target ? target.host : req.url, port: target ? target.port : null, allowed: ok });
  if (!ok) {
    socket.end('HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\nblocked by the run network policy\n');
    return;
  }
  const up = connect(target.port, target.host, () => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head && head.length) up.write(head);
    up.pipe(socket);
    socket.pipe(up);
  });
  up.on('error', () => socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
  socket.on('error', () => up.destroy());
});

for (const f of forwards) {
  const t = splitHostPort(f.target, 80);
  createTcpServer((client) => {
    log({ kind: 'forward', port: f.port, target: f.target });
    const up = connect(t.port, t.host);
    client.pipe(up);
    up.pipe(client);
    up.on('error', () => client.destroy());
    client.on('error', () => up.destroy());
  }).listen(f.port, '0.0.0.0');
}

server.listen(port, '0.0.0.0', () => log({ kind: 'ready', port, allow, forwards }));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));
`;
