# VM-954 experiment: stateless smart HTTP in front of a stateful git service

Date: 2026-12-06, research run 01M95QRD6QJNTHJSD08M71Q3QK, node steamdeck (amd64), git 2.39.5 as client and as
server. Scratch code in `/tmp`, not product code. No containers were started.

## Question

Option (a) of [VM-954](../../proposals/VM-954-ssh-remotes.md) has the master's git proxy serve SSH remotes over
smart HTTP. Smart HTTP is stateless: one HTTP request = one exchange (`gitprotocol-http(5)`). SSH runs the
**stateful** service: `ssh host "git-upload-pack '<path>'"` is plain stdio of `git upload-pack <path>`. Can the proxy
open one SSH channel per HTTP request, drop the ref advertisement on POSTs, write the request body, close stdin and
stream the answer back, with no cache on the master?

## Stand-in

SSH only carries bytes, so a local `git upload-pack <dir>` / `git receive-pack <dir>` child with the same stdio stands
in for the SSH channel. The SSH layer itself (deploy key, pinned host keys) is already proven by
`packages/node/test/ssh.it.test.ts`. The bridge sets `GIT_PROTOCOL` in the child's env from the client's
`Git-Protocol` header, as `ssh -o SendEnv=GIT_PROTOCOL` would when the server's sshd has `AcceptEnv GIT_PROTOCOL`.
A second variant never passes it, like a stock sshd.

Upstream: a bare `--no-local` clone of this repo (2374 commits, 29 MiB packed). The bridge listened on 127.0.0.1:3111.

```js
// bridge.mjs <port> <bare repo> (experiment only)
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createGunzip } from 'node:zlib';
const [, , port, repoDir] = process.argv;
const log = [];
function upstream(service, proto) {
  const env = { ...process.env };
  if (proto) env.GIT_PROTOCOL = proto; else delete env.GIT_PROTOCOL; // variant 2: always delete
  return spawn('git', [service.replace(/^git-/, ''), repoDir], { env, stdio: ['pipe', 'pipe', 'pipe'] });
}
// Reads pkt-lines until the first flush-pkt: {head = advertisement incl. flush, rest = bytes after it}.
function untilFlush(stream) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      let i = 0;
      while (buf.length - i >= 4) {
        const len = parseInt(buf.subarray(i, i + 4).toString(), 16);
        if (len === 0) { stream.off('data', onData); stream.pause(); return resolve({ head: buf.subarray(0, i + 4), rest: buf.subarray(i + 4) }); }
        if (buf.length - i < len) break;
        i += len;
      }
    };
    stream.on('data', onData);
    stream.on('end', () => reject(new Error('eof before flush')));
  });
}
const pkt = (s) => (s.length + 4).toString(16).padStart(4, '0') + s;
createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const proto = req.headers['git-protocol'];
  const m = /\/(info\/refs|git-upload-pack|git-receive-pack)$/.exec(u.pathname);
  const service = m[1] === 'info/refs' ? u.searchParams.get('service') : m[1];
  log.push(`${req.method} ${m[1]} ${service} proto=${proto ?? '-'}`);
  const p = upstream(service, proto);
  p.stderr.on('data', (d) => log.push(`  stderr: ${d.toString().trim()}`));
  const { head, rest } = await untilFlush(p.stdout);
  const v2 = head.subarray(4, 13).toString() === 'version 2';
  if (m[1] === 'info/refs') {
    p.stdin.end(v2 ? '' : '0000'); // v0: "no wants / no commands" ends the session cleanly
    res.writeHead(200, { 'content-type': `application/x-${service}-advertisement`, 'cache-control': 'no-cache' });
    if (!v2) res.write(pkt(`# service=${service}\n`) + '0000'); // like git http-backend: no service line for v2
    res.end(head);
    return;
  }
  res.writeHead(200, { 'content-type': `application/x-${service}-result`, 'cache-control': 'no-cache' });
  if (rest.length) res.write(rest);
  p.stdout.resume();
  p.stdout.pipe(res);
  const body = req.headers['content-encoding'] === 'gzip' ? req.pipe(createGunzip()) : req;
  body.pipe(p.stdin);
  p.on('exit', (code) => log.push(`  exit ${code}`));
}).listen(Number(port), '127.0.0.1');
process.on('SIGTERM', () => { console.log(log.join('\n')); process.exit(0); });
```

## Results

| Case | Result |
| --- | --- |
| `git -c protocol.version=0 clone` | OK, 2.2 s, `fsck --connectivity-only` clean |
| `git -c protocol.version=2 clone` | OK, 2.3 s, clean |
| Fetch after the upstream got 3 commits while the client had reset 50 back and made 300 local commits (multi-round `have` negotiation), v0 and v2 | OK, `origin/main` = upstream tip, clean |
| Push of a new branch (receive-pack, v0/v1 only; `gitprotocol-v2(5)` defines no push command) | OK, upstream ref = local `HEAD` |
| Client asks for v2, upstream ignores `GIT_PROTOCOL` (stock sshd) | OK: the client falls back to v0 (clone and diverged fetch) |

For comparison, VM-805's handoff measured a 2.2 s full clone of the same repo through today's https proxy.

HTTP requests per operation. Each request is one SSH channel in a real bridge:

| Operation | v0 | v2 |
| --- | --- | --- |
| clone | 1 GET + 1 POST | 1 GET + 2 POST |
| fetch, 300 diverged local commits | 1 GET + 6 POST | 1 GET + 6 POST |
| fetch, nothing new | 1 GET | 1 GET + 1 POST |
| push | 1 GET + 1 POST | (push is v0) |

Behaviour to handle in product code:

- **v0 negotiation rounds.** The stateful `upload-pack` dies on EOF after its ACK/NAK lines: stderr `fatal: the remote end
  hung up unexpectedly`, exit 128. The client already has its answer, so this is not an error. All 5 such exits in the
  run were intermediate v0 rounds. v2 and receive-pack always exited 0. The bridge must not report or audit these exits
  as failures. It should judge success by the bytes sent, and show stderr only when nothing reached the client.
- **gzip bodies.** git compresses large upload-pack POST bodies (`Content-Encoding: gzip`). The bridge must gunzip,
  because the SSH side takes raw pkt-lines.
- **v2 advertisement.** `git http-backend` sends no `# service=` line for v2. The bridge does the same, and the
  client accepted it.
- **Connection count.** Every HTTP request opens a new SSH connection: about 2–3 handshakes per clone, up to about 7 for
  a fetch with heavy negotiation. OpenSSH connection sharing on the master (`ControlMaster auto`, short
  `ControlPersist`) can cut this to one handshake per host and minute if handshakes turn out slow or rate-limited.
