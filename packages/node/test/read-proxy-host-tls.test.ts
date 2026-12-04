// Host-runtime runs reach the master's read proxy over TLS (task VM-660): no `/etc/hosts` of their own, so the session
// git config pins `vibem-master:<port>` to the master's address with `http.<proxy>/.curloptResolve`. This machine's
// git (the host runtime's git) fetches from a local HTTPS stand-in with a certificate of the master's internal CA that
// names only `vibem-master` and `localhost`, through the generated config, on a loopback address like a host run.
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MASTER_TLS_NAME } from '@vibem/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeTls } from '../../master/src/tls/node-tls.js';
import { listenOnTestPort } from '../../master/test/ports.js';
import { CURLOPT_RESOLVE_GIT, gitAtLeast, localGitVersion, readProxyBase } from '../src/master-tls.js';
import { sessionGitConfig } from '../src/workspace.js';

let dir: string;
let ca: string;
let server: Server;
let port: number;
const requests: string[] = [];
const version = await localGitVersion();
const enabled = gitAtLeast(version, CURLOPT_RESOLVE_GIT);

beforeAll(async () => {
  if (!enabled) return;
  dir = mkdtempSync(join(tmpdir(), 'vibem-rphost-'));
  const m = new NodeTls({ dir, local: () => ({ dns: ['localhost'], ips: [] }) }).ensure();
  ca = m.caCert;
  writeFileSync(join(dir, 'ca.pem'), ca);
  // Like the proxy without a token: 401 for every git request.
  server = createServer({ cert: m.serverCert, key: m.serverKey }, (req, res) => {
    requests.push(req.url ?? '');
    res.writeHead(401, { 'www-authenticate': 'Basic realm="vibem"' }).end('token needed\n');
  });
  port = await listenOnTestPort(
    (p) =>
      new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(p, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      }),
  );
});

afterAll(async () => {
  if (!enabled) return;
  await new Promise((r) => server.close(r));
  rmSync(dir, { recursive: true, force: true });
});

const TLS_FAILED = /SSL|certificate|subject name|no alternative/i;
const TLS_HELD = /terminal prompts disabled|could not read Username|Authentication failed/i;

/** git ls-remote of a proxied repo with the session git config of `base` (async: the stand-in shares this process). */
function lsRemote(base: string, resolve?: string): Promise<string> {
  const config = sessionGitConfig(
    '/bin/true',
    [],
    [],
    [{ remote: 'https://git.example/o/code.git', proxy: `${base}/git-proxy/code.git` }],
    { url: `${base}/git-proxy/`, caFile: join(dir, 'ca.pem'), ...(resolve ? { resolve } : {}) },
  );
  const file = join(dir, `gitconfig-${Math.random().toString(36).slice(2)}`);
  writeFileSync(file, config);
  return new Promise((done) =>
    execFile(
      'git',
      ['ls-remote', 'https://git.example/o/code.git'],
      {
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          GIT_CONFIG_GLOBAL: file,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_TERMINAL_PROMPT: '0',
        },
        timeout: 20_000,
      },
      (err, stdout, stderr) => done(`${stdout}${stderr}${err ? `\nrc=${err.code ?? 'killed'}` : ''}`),
    ),
  );
}

describe.skipIf(!enabled)(`host-runtime git reaches the read proxy over TLS (VM-660; git ${version})`, () => {
  it('readProxyBase gives a host run vibem-master with curloptResolve to the loopback master address', async () => {
    const base = await readProxyBase({
      masterUrl: `https://127.0.0.1:${port}`,
      ca,
      restricted: false,
      host: true,
      certNames: async () => ['localhost', MASTER_TLS_NAME],
      resolve: async () => null,
      gitVersion: localGitVersion,
    });
    expect(base).toEqual({
      base: `https://${MASTER_TLS_NAME}:${port}`,
      tls: { resolve: `${MASTER_TLS_NAME}:${port}:127.0.0.1` },
    });
    const text = await lsRemote(base.base, base.tls!.resolve);
    // TLS held with the host name checked; the stand-in answered 401, so git wanted a password it may not ask for.
    expect(text).not.toMatch(TLS_FAILED);
    expect(text).toMatch(TLS_HELD);
    expect(requests).toContain('/git-proxy/code.git/info/refs?service=git-upload-pack');
  }, 60_000);

  it('without curloptResolve git cannot even resolve vibem-master; the bare address fails the name check', async () => {
    expect(await lsRemote(`https://${MASTER_TLS_NAME}:${port}`)).toMatch(/resolve|rc=/i);
    expect(await lsRemote(`https://127.0.0.1:${port}`)).toMatch(TLS_FAILED);
  }, 60_000);
});
