// A master read proxy in front of a real smart HTTP git server (the built-in provider's), for tests outside the master
// package (task VM-804: `vibem repo clone/fetch` in packages/cli): projects by slug with named repos, runs by id.
import Fastify, { type FastifyInstance } from 'fastify';
import { BuiltinGitProvider } from '../src/git/builtin.js';
import { registerGitHttp } from '../src/git/http.js';
import { GitReadProxy, projectReadProxyUpstream, registerGitReadProxy } from '../src/git/read-proxy.js';
import { listenOnTestPort } from './ports.js';

export interface ReadProxyStand {
  /** `http://127.0.0.1:<port>/git-proxy`. */
  proxyUrl: string;
  proxy: GitReadProxy;
  /** Commits into the upstream repos (by their upstream name). */
  seeder: BuiltinGitProvider;
  close(): Promise<void>;
}

const SECRET = 'vbm_stand-upstream-secret';

/**
 * `projects`: slug → repo name → upstream repo name (created and seeded with one `seed` commit); `runs`: run id → the
 * slug of its project.
 */
export async function startReadProxyStand(
  root: string,
  projects: Record<string, Record<string, string>>,
  runs: Record<string, string>,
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
  for (const upstreamName of Object.values(projects).flatMap((r) => Object.values(r))) {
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
  const rows = Object.entries(projects).map(([slug, repos]) => ({
    id: `p-${slug}`,
    slug,
    repos: Object.entries(repos).map(([name, upstreamName]) => ({
      name,
      remote: `${up}/${upstreamName}.git`,
      credential: null,
      provider_access: true,
    })),
  }));
  const proxy = new GitReadProxy();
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
        () => ({ gitCredential: async () => ({ username: 'owner', password: SECRET }) }),
      ),
    );
    return app;
  });
  return {
    proxyUrl: `http://127.0.0.1:${port}/git-proxy`,
    proxy,
    seeder,
    close: async () => {
      for (const app of apps) await app.close();
    },
  };
}
