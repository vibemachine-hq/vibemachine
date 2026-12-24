// Host-runtime runs reach a TLS master's git proxy with git and git-lfs (VM-2902): the master's real certificate, the
// proxy address the node picks and the session git config it writes. Skipped without git-lfs.
import { execFile, spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localGitVersion, masterCertNames, readProxyBase } from '../../../node/src/master-tls.js';
import { sessionGitConfig } from '../../../node/src/workspace.js';
import { listenOnTestPort } from '../../test/ports.js';
import { NodeTls } from '../tls/node-tls.js';
import { BuiltinGitProvider } from './builtin.js';
import { registerGitHttp } from './http.js';
import { GitReadProxy, projectReadProxyUpstream, registerGitReadProxy } from './read-proxy.js';

const run = promisify(execFile);
const RUN = '01RUN0000000000000000000001';
const BRANCH = `vibem/run-${RUN}`;

let tmp: string;
let host: FastifyInstance;
let master: FastifyInstance;
let port: number;
let ca: string;
let proxy: GitReadProxy;
let provider: BuiltinGitProvider;

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-host-lfs-'));
  host = Fastify();
  let hostPort = 0;
  provider = new BuiltinGitProvider({
    root: join(tmp, 'git'),
    get baseUrl() {
      return `http://127.0.0.1:${hostPort}`;
    },
  });
  registerGitHttp(host, provider, () => undefined);
  hostPort = await listenOnTestPort((p) => host.listen({ port: p, host: '127.0.0.1' }));
  await provider.createRepo({ name: 'code', autoInit: true });

  // Its certificate names 127.0.0.1, but not 127.0.0.2: an address the owner forgot in VIBEM_PUBLIC_HOSTS.
  const tls = new NodeTls({
    dir: join(tmp, 'tls'),
    local: () => ({ dns: ['localhost'], ips: ['127.0.0.1'] }),
  }).ensure();
  ca = tls.caCert;
  await writeFile(join(tmp, 'ca.pem'), ca);
  master = Fastify({ https: { cert: tls.serverCert, key: tls.serverKey } }) as unknown as FastifyInstance;
  proxy = new GitReadProxy();
  registerGitReadProxy(
    master,
    proxy,
    projectReadProxyUpstream(
      {
        runs: { get: () => ({ project_id: 'p' }) },
        projects: { get: () => ({ id: 'p', slug: 'shop' }), getBySlug: () => undefined },
        repos: {
          list: () => [{ name: 'code', remote: provider.cloneUrl('code'), credential: null, provider_access: true }],
        },
      },
      () => provider,
    ),
    () => true,
    undefined,
    { mayPush: () => true, limits: () => ({ maxBlobBytes: 1 << 20, maxBytes: 8 << 20 }), onPush: () => undefined },
  );
  port = await listenOnTestPort((p) => master.listen({ port: p, host: '0.0.0.0' }));
});
afterAll(async () => {
  for (const app of [host, master]) {
    app.server.closeAllConnections();
    await app.close();
  }
  await rm(tmp, { recursive: true, force: true });
});

/** git as a host run on a node that knows the master as `masterUrl` has it. */
async function session(masterUrl: string, name: string) {
  const base = await readProxyBase({
    masterUrl,
    ca,
    restricted: false,
    host: true,
    certNames: () => masterCertNames(masterUrl, ca),
    resolve: () => Promise.resolve(null),
    gitVersion: localGitVersion,
  });
  const { username, token } = proxy.issue(RUN, 'project', { branch: BRANCH });
  const url = `${base.base}/git-proxy/`;
  const helper = join(tmp, `${name}-helper`);
  await writeFile(
    helper,
    `#!/bin/sh\n[ "$1" = get ] && printf 'username=%s\\npassword=%s\\n' '${username}' '${token}'\n`,
  );
  await chmod(helper, 0o755);
  const config = join(tmp, `${name}-gitconfig`);
  await writeFile(
    config,
    sessionGitConfig(helper, [], [], [{ remote: provider.cloneUrl('code'), proxy: `${url}code.git` }], {
      url,
      caFile: join(tmp, 'ca.pem'),
      ...(base.tls?.resolve ? { resolve: base.tls.resolve } : {}),
    }) +
      '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\tprocess = git-lfs filter-process\n\trequired = true\n',
  );
  const env = {
    ...process.env,
    HOME: tmp,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: config,
    GIT_TERMINAL_PROMPT: '0',
  };
  const git = (cwd: string, ...args: string[]) =>
    run('git', ['-C', cwd, ...args], { env }).then(
      (o) => ({ code: 0, out: `${o.stdout}${o.stderr}` }),
      (e: { code?: number; stdout?: string; stderr?: string }) => ({
        code: e.code ?? 1,
        out: `${e.stdout}${e.stderr}`,
      }),
    );
  return { base, git };
}

describe.skipIf(spawnSync('git-lfs', ['version']).status !== 0)('git-lfs in host runs over TLS (VM-2902)', () => {
  it('uploads with the push and downloads with a clone', async () => {
    const { git } = await session(`https://127.0.0.1:${port}`, 'covered');
    const dir = join(tmp, 'a');
    expect(await git(tmp, 'clone', '-q', provider.cloneUrl('code'), dir)).toMatchObject({ code: 0 });
    await git(dir, 'checkout', '-q', '-B', BRANCH);
    await writeFile(join(dir, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
    await writeFile(join(dir, 'model.bin'), 'weights '.repeat(1000));
    await git(dir, 'add', '.');
    expect(await git(dir, 'commit', '-q', '-m', 'model')).toMatchObject({ code: 0 });
    expect(await git(dir, 'push', '-q', 'origin', `HEAD:${BRANCH}`)).toMatchObject({ code: 0 });
    const clone = join(tmp, 'b');
    expect(await git(tmp, 'clone', '-q', '-b', BRANCH, provider.cloneUrl('code'), clone)).toMatchObject({ code: 0 });
    expect(await readFile(join(clone, 'model.bin'), 'utf8')).toBe('weights '.repeat(1000));
  });

  it('an address the certificate does not name still works for git, by the pinned name', async () => {
    const { base, git } = await session(`https://127.0.0.2:${port}`, 'pinned');
    expect(base.tls).toEqual({ resolve: `vibem-master:${port}:127.0.0.2` });
    expect(await git(tmp, 'ls-remote', provider.cloneUrl('code'))).toMatchObject({ code: 0 });
  });
});
