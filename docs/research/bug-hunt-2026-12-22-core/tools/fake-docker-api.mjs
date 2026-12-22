// VM-2222 (VM-2231): a fake Docker Engine API (no containers), enough for the real `docker-compose run` to create, attach,
// start and wait; it logs how many bytes of stdin the "container" received. Usage: node fake-docker-api.mjs <socket> <log>,
// then DOCKER_HOST=unix://<socket> with a compose file of one service (image x:1, network_mode none).
import http from 'node:http';
import { rmSync, appendFileSync } from 'node:fs';
const sock = process.argv[2];
rmSync(sock, { force: true });
const log = (l) => appendFileSync(process.argv[3], l + '\n');
let stdinBytes = 0;
let exited;
const done = new Promise((r) => (exited = r));
let created = null;
const inspect = () => ({
  Id: 'c1'.padEnd(64, '0'), Name: '/x-run', Created: new Date().toISOString(), Path: 'sh', Args: [], Image: 'sha256:' + 'a'.repeat(64),
  State: { Status: 'created', Running: false, ExitCode: 0, StartedAt: '', FinishedAt: '' },
  Config: { ...(created ?? {}), Labels: created?.Labels ?? {}, OpenStdin: created?.OpenStdin ?? false, Tty: false },
  HostConfig: { NetworkMode: 'none', AutoRemove: false }, NetworkSettings: { Networks: {} }, Mounts: [],
});
const srv = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', async () => {
    const path = req.url.replace(/^\/v1\.\d+/, '');
    log(`${req.method} ${path.slice(0, 160)}`);
    const json = (code, o) => { res.writeHead(code, { 'content-type': 'application/json', 'api-version': '1.47', ostype: 'linux' }); res.end(req.method === 'HEAD' ? undefined : JSON.stringify(o)); };
    if (path.startsWith('/_ping')) return json(200, 'OK');
    if (path.startsWith('/version')) return json(200, { Version: '27.4.0', ApiVersion: '1.47', MinAPIVersion: '1.24', Os: 'linux', Arch: 'arm64' });
    if (path.startsWith('/info')) return json(200, { OSType: 'linux', ServerVersion: '27.4.0', Architecture: 'aarch64' });
    if (path.startsWith('/containers/json')) return json(200, []);
    if (path.startsWith('/images/json')) return json(200, []);
    if (path.startsWith('/images/')) return json(200, { Id: 'sha256:' + 'a'.repeat(64), RepoTags: ['x:1'], RepoDigests: [], Architecture: 'arm64', Os: 'linux', Config: {} });
    if (path.startsWith('/networks')) return json(200, []);
    if (path.startsWith('/volumes')) return json(200, { Volumes: [] });
    if (path.startsWith('/containers/create')) { created = JSON.parse(body); log('OpenStdin=' + created.OpenStdin + ' AttachStdin=' + created.AttachStdin); return json(201, { Id: 'c1'.padEnd(64, '0'), Warnings: [] }); }
    if (/^\/containers\/[^/]+\/json/.test(path)) return json(200, inspect());
    if (/\/start/.test(path)) { setTimeout(exited, 700); res.writeHead(204); return res.end(); }
    if (/\/wait/.test(path)) { res.writeHead(200, { 'content-type': 'application/json' }); res.flushHeaders(); await done; log('stdin bytes received by the container: ' + stdinBytes); return res.end(JSON.stringify({ StatusCode: 0 })); }
    if (path.startsWith('/events')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.flushHeaders(); }
    if (req.method === 'DELETE') { res.writeHead(204); return res.end(); }
    json(404, { message: 'no ' + path });
  });
});
srv.on('upgrade', (req, socket, head) => {
  log(`UPGRADE ${req.url.slice(0, 160)}`);
  socket.write('HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n');
  stdinBytes += head.length;
  socket.on('data', (d) => (stdinBytes += d.length));
  socket.on('error', () => {});
  done.then(() => { const p = Buffer.from('0\n'); const h = Buffer.alloc(8); h[0] = 1; h.writeUInt32BE(p.length, 4); socket.end(Buffer.concat([h, p])); });
});
srv.listen(sock, () => log('listening'));
