// A master read proxy in front of a real smart HTTP git server (the built-in provider's), for tests outside the master
// package (task VM-804: `vibem repo clone/fetch` in packages/cli): projects by slug with named repos, runs by id.
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { BuiltinGitProvider } from '../src/git/builtin.js';
import { registerGitHttp } from '../src/git/http.js';
import {
  GitReadProxy,
  projectReadProxyUpstream,
  registerGitReadProxy,
  type ProxyPushAudit,
} from '../src/git/read-proxy.js';
import { SshBridge } from '../src/git/ssh-bridge.js';
import { generateDeployKey } from '../src/git/ssh.js';
import { listenOnTestPort } from './ports.js';

export interface ReadProxyStand {
  /** `http://127.0.0.1:<port>/git-proxy`. */
  proxyUrl: string;
  proxy: GitReadProxy;
  /** Commits into the upstream repos (by their upstream name). */
  seeder: BuiltinGitProvider;
  /** Pushes through the proxy (agent and node tokens; agents' `git.push_own` is denied here, VM-963). */
  pushes: ProxyPushAudit[];
  /** How often the proxy read the provider credential (VM-1355: per request, never a copy kept on the node). */
  credentialReads(): number;
  close(): Promise<void>;
}

const SECRET = 'vbm_stand-upstream-secret';

/** The SSH remote of an upstream repo in {@link startReadProxyStand}'s `ssh` option (scp-like). */
export const standSshRemote = (upstreamName: string) => `git@ssh.example.invalid:acme/${upstreamName}.git`;

/**
 * `projects`: slug → repo name → upstream repo name (created and seeded with one `seed` commit); `runs`: run id → the
 * slug of its project. `ssh` (task VM-961): slug → repo name → upstream repo name of repos with an SSH remote
 * ({@link standSshRemote}), served through the master's SSH bridge whose channel is a local `git upload-pack` (no sshd).
 */
export async function startReadProxyStand(
  root: string,
  projects: Record<string, Record<string, string>>,
  runs: Record<string, string>,
  ssh: Record<string, Record<string, string>> = {},
): Promise<ReadProxyStand> {
  const apps: FastifyInstance[] = [];
  const listen = (build: () => FastifyInstance) =>
    listenOnTestPort(async (p) => {
      const app = build();
      try {
        await app.listen({ port: p, host: '127.0.0.1' });
      } catch (err) {
        await app.close().catch(() => undefined);
        throw err;
      }
      apps.push(app);
    });
  const seeder = new BuiltinGitProvider({ root, baseUrl: 'http://127.0.0.1/' });
  for (const upstreamName of [...Object.values(projects), ...Object.values(ssh)].flatMap((r) => Object.values(r))) {
    await seeder.createRepo({ name: upstreamName });
    await seeder.seedFiles({
      repo: upstreamName,
      files: [{ path: 'README.md', content: `# ${upstreamName}\n` }],
      message: 'seed',
    });
  }
  const upPort = await listen(() => {
    const app = Fastify();
    registerGitHttp(app, new BuiltinGitProvider({ root, baseUrl: 'http://127.0.0.1/' }), (s) =>
      s === SECRET ? { kind: 'owner' } : undefined,
    );
    return app;
  });
  const up = `http://127.0.0.1:${upPort}/git`;
  const slugs = [...new Set([...Object.keys(projects), ...Object.keys(ssh)])];
  const rows = slugs.map((slug) => ({
    id: `p-${slug}`,
    slug,
    repos: [
      ...Object.entries(projects[slug] ?? {}).map(([name, upstreamName]) => ({
        name,
        remote: `${up}/${upstreamName}.git`,
        credential: null,
        provider_access: true,
      })),
      ...Object.entries(ssh[slug] ?? {}).map(([name, upstreamName]) => ({
        name,
        remote: standSshRemote(upstreamName),
        credential: null,
        provider_access: false,
      })),
    ],
  }));
  const deployKey = generateDeployKey();
  const bridge = new SshBridge({
    dir: join(root, 'ssh-bridge'),
    // The remote command is `git-upload-pack 'acme/<upstream>.git'` (or `git-receive-pack`, VM-963): the seeder's bare
    // repo of that name.
    spawnSsh: (argv, env) => {
      const m = /^git-(upload-pack|receive-pack) 'acme\/([A-Za-z0-9._-]+)\.git'$/.exec(argv.at(-1) ?? '');
      return spawn('git', [m?.[1] ?? 'upload-pack', seeder.repoDir(m?.[2] ?? 'missing')], {
        env: { ...process.env, ...env },
        stdio: 'pipe',
      });
    },
  });
  const proxy = new GitReadProxy();
  const pushes: ProxyPushAudit[] = [];
  let credentialReads = 0;
  const port = await listen(() => {
    const app = Fastify();
    registerGitReadProxy(
      app,
      proxy,
      projectReadProxyUpstream(
        {
          runs: { get: (id) => (runs[id] ? { project_id: `p-${runs[id]}` } : undefined) },
          projects: {
            get: (id) => rows.find((p) => p.id === id),
            getBySlug: (s) => rows.find((p) => p.slug === s),
          },
          repos: { list: (id) => rows.find((p) => p.id === id)?.repos ?? [] },
        },
        () => ({
          gitCredential: async () => {
            credentialReads++;
            return { username: 'owner', password: SECRET };
          },
        }),
        undefined,
        { key: () => deployKey, knownHosts: () => '' },
      ),
      undefined,
      undefined,
      // Agents may not push here: only node tokens (VM-963) get through, with the push rules.
      {
        mayPush: () => false,
        limits: () => ({ maxBlobBytes: 8 << 20, maxBytes: 64 << 20 }),
        onPush: (p) => pushes.push(p),
      },
      undefined,
      bridge,
    );
    return app;
  });
  return {
    proxyUrl: `http://127.0.0.1:${port}/git-proxy`,
    proxy,
    seeder,
    pushes,
    credentialReads: () => credentialReads,
    close: async () => {
      for (const app of apps) await app.close();
    },
  };
}

/**
 * A bare master git proxy for SSH ITs outside the master package (task VM-963: packages/node/test/ssh.it.test.ts): one
 * upstream resolver, a real {@link SshBridge} (real ssh), agents denied fetch and push (node tokens are not bound by
 * that), pushes recorded. `close` stops it.
 */
export async function startSshProxyStand(
  dir: string,
  upstream: Parameters<typeof registerGitReadProxy>[2],
): Promise<{ proxyUrl: string; proxy: GitReadProxy; pushes: ProxyPushAudit[]; close(): Promise<void> }> {
  const proxy = new GitReadProxy();
  const pushes: ProxyPushAudit[] = [];
  let app: FastifyInstance | undefined;
  const port = await listenOnTestPort(async (p) => {
    const a = Fastify();
    registerGitReadProxy(
      a,
      proxy,
      upstream,
      () => false,
      undefined,
      {
        mayPush: () => false,
        limits: () => ({ maxBlobBytes: 8 << 20, maxBytes: 64 << 20 }),
        onPush: (x) => pushes.push(x),
      },
      undefined,
      new SshBridge({ dir: join(dir, 'ssh-bridge') }),
    );
    try {
      await a.listen({ port: p, host: '127.0.0.1' });
    } catch (err) {
      await a.close().catch(() => undefined);
      throw err;
    }
    app = a;
  });
  return {
    proxyUrl: `http://127.0.0.1:${port}/git-proxy`,
    proxy,
    pushes,
    close: async () => void (await app?.close()),
  };
}
