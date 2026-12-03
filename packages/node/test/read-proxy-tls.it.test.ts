// Real Docker check of git reaching the master's read proxy over TLS (task VM-580):
//   VIBEM_IT_DOCKER=1 VIBEM_IT_RUN_IMAGE=<run image> pnpm vitest run packages/node/test/read-proxy-tls.it.test.ts
// A stand-in for the master (TLS with a certificate of the master's internal CA, `NodeTls`) runs in a container on the
// project's network; run containers fetch `https://vibem-master:<port>/git-proxy/…` with the session git config:
// restricted through the egress sidecar's alias and TCP forward, `full` through an `/etc/hosts` entry. Everything is
// memory-capped, named `vibem-…` and removed; works in runs (containers reached by name, no published ports).
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EGRESS_MASTER_PORT, MASTER_TLS_NAME, planRunNetwork, projectNetworkName } from '@vibem/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeTls } from '../../master/src/tls/node-tls.js';
import { EGRESS_PROXY_SCRIPT } from '../src/egress/script.js';
import { sessionGitConfig } from '../src/workspace.js';

const enabled = process.env.VIBEM_IT_DOCKER === '1';
const image = process.env.VIBEM_IT_RUN_IMAGE ?? 'vibemachine-run:dev';
const tag = Math.random().toString(36).slice(2, 8).toLowerCase();
const project = `itrp${tag}`;
const net = projectNetworkName(project);
const server = `vibem-test-rptls-${tag}`;
const PORT = 8443;
const runId = (n: string) => `01ITRP${tag.toUpperCase()}${n}`;

// The stand-in: HTTPS with the master's server certificate, 401 for every git request (like the proxy without a
// token), each request path logged.
const SERVER = String.raw`
const https = require('node:https');
https.createServer({ cert: process.env.CERT, key: process.env.KEY }, (req, res) => {
  console.log('REQ ' + req.url);
  res.writeHead(401, { 'www-authenticate': 'Basic realm="vibem"' }).end('token needed\n');
}).listen(${PORT}, () => console.log('ready'));
`;

const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
let dir: string;
let ca: string;

beforeAll(() => {
  if (!enabled) return;
  dir = mkdtempSync(join(tmpdir(), 'vibem-rptls-'));
  const tls = new NodeTls({ dir, local: () => ({ dns: ['localhost'], ips: ['127.0.0.1'] }) });
  const m = tls.ensure();
  ca = m.caCert;
  docker('network', 'create', '--label', `rptls-it=${tag}`, net);
  docker(
    'run',
    '-d',
    '--name',
    server,
    '--network',
    net,
    '-m',
    '128m',
    '--label',
    `rptls-it=${tag}`,
    '-e',
    `CERT=${m.serverCert}`,
    '-e',
    `KEY=${m.serverKey}`,
    '--entrypoint',
    'node',
    image,
    '-e',
    SERVER,
  );
  const end = Date.now() + 20_000;
  while (!docker('logs', server).includes('ready')) {
    if (Date.now() > end) throw new Error(`stand-in did not start: ${docker('logs', server)}`);
    execFileSync('sleep', ['0.2']);
  }
}, 60_000);

afterAll(() => {
  if (!enabled) return;
  const ids = docker('ps', '-aq', '--filter', `label=rptls-it=${tag}`).split('\n').filter(Boolean);
  if (ids.length) docker('rm', '-f', ...ids);
  try {
    docker('network', 'rm', net);
  } catch {
    // already gone
  }
  rmSync(dir, { recursive: true, force: true });
});

const TLS_FAILED = /SSL|certificate|subject name/i;
const TLS_HELD = /terminal prompts disabled|could not read Username|Authentication failed/i;

/** git ls-remote of a proxied repo in a run-image container with the session git config (CA for `caFor` only). */
function gitIn(name: string, network: string, proxyUrl: string, caFor: string, extra: string[] = []): string {
  const config = sessionGitConfig(
    '/bin/true',
    [],
    [],
    [{ remote: 'https://git.example/o/code.git', proxy: proxyUrl }],
    {
      url: caFor,
      caFile: '/tmp/vibem-master-ca.pem',
    },
  );
  return docker(
    'run',
    '--rm',
    '--name',
    name,
    '--network',
    network,
    '-m',
    '128m',
    '--label',
    `rptls-it=${tag}`,
    ...extra,
    '-e',
    `GITCONFIG=${config}`,
    '-e',
    `CA=${ca}`,
    '--entrypoint',
    'sh',
    image,
    '-c',
    'printf "%s" "$CA" > /tmp/vibem-master-ca.pem; printf "%s" "$GITCONFIG" > /tmp/gitconfig; ' +
      'GIT_CONFIG_GLOBAL=/tmp/gitconfig GIT_TERMINAL_PROMPT=0 git ls-remote https://git.example/o/code.git 2>&1; echo "rc=$?"',
  );
}

describe.skipIf(!enabled)('git reaches the read proxy over TLS in run containers (task VM-580)', () => {
  it('restricted: vibem-master is the egress sidecar; its forward reaches the master, host name checked', () => {
    const plan = planRunNetwork({
      runId: runId('R'),
      projectId: project,
      policy: 'none',
      allow: [],
      provider: 'codex',
      masterUrl: `https://${server}:${PORT}`,
      masterCaPinned: true,
    });
    expect(plan.egress?.aliases).toEqual([MASTER_TLS_NAME]);
    // The run's internal network and its sidecar as the runtime sets them up (runtime.test.ts checks the API call).
    const internal = `vibem-test-rpint-${tag}`;
    const sidecar = `vibem-test-rpegress-${tag}`;
    docker('network', 'create', '--internal', '--label', `rptls-it=${tag}`, internal);
    try {
      docker(
        'create',
        '--name',
        sidecar,
        '--network',
        internal,
        ...plan.egress!.aliases!.flatMap((a) => ['--network-alias', a]),
        '-m',
        '128m',
        '--label',
        `rptls-it=${tag}`,
        '-e',
        `VIBEM_EGRESS_ALLOW=${JSON.stringify(plan.egress!.allow)}`,
        '-e',
        `VIBEM_EGRESS_FORWARDS=${JSON.stringify(plan.egress!.forwards)}`,
        '-e',
        `SCRIPT=${EGRESS_PROXY_SCRIPT}`,
        '--entrypoint',
        'sh',
        image,
        '-c',
        'node --input-type=module -e "$SCRIPT"',
      );
      docker('network', 'connect', net, sidecar);
      docker('start', sidecar);
      const end = Date.now() + 20_000;
      while (!docker('logs', sidecar).includes('"kind":"ready"')) {
        if (Date.now() > end) throw new Error(`sidecar did not start: ${docker('logs', sidecar)}`);
        execFileSync('sleep', ['0.2']);
      }
      const base = `https://${MASTER_TLS_NAME}:${EGRESS_MASTER_PORT}`;
      const text = gitIn(`vibem-test-rpgit-${tag}-r`, internal, `${base}/git-proxy/code.git`, `${base}/`);
      // TLS held (no certificate complaint); the stand-in answered 401, so git wanted a password it may not ask for.
      expect(text).not.toMatch(TLS_FAILED);
      expect(text).toMatch(TLS_HELD);
      expect(docker('logs', server)).toContain('REQ /git-proxy/code.git/info/refs');
      // The sidecar's own name is not in the certificate: git refuses it.
      const side = `https://${sidecar}:${EGRESS_MASTER_PORT}`;
      expect(gitIn(`vibem-test-rpgit-${tag}-s`, internal, `${side}/git-proxy/code.git`, `${side}/`)).toMatch(
        TLS_FAILED,
      );
    } finally {
      docker('rm', '-f', sidecar);
      docker('network', 'rm', internal);
    }
  }, 180_000);

  it('full: an /etc/hosts entry maps vibem-master to the master', () => {
    const ip = docker('inspect', '-f', `{{(index .NetworkSettings.Networks "${net}").IPAddress}}`, server);
    expect(ip).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    const base = `https://${MASTER_TLS_NAME}:${PORT}`;
    const hosts = ['--add-host', `${MASTER_TLS_NAME}:${ip}`];
    const text = gitIn(`vibem-test-rpgit-${tag}-f`, net, `${base}/git-proxy/code.git`, `${base}/`, hosts);
    expect(text).not.toMatch(TLS_FAILED);
    expect(text).toMatch(TLS_HELD);
    // Without the CA for that URL git trusts nothing of the internal CA.
    const other = gitIn(
      `vibem-test-rpgit-${tag}-g`,
      net,
      `${base}/git-proxy/code.git`,
      'https://elsewhere.example/',
      hosts,
    );
    expect(other).toMatch(TLS_FAILED);
  }, 180_000);
});
